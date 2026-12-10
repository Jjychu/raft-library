import type {
  AppendRequest,
  AppendResponse,
  LogEntry,
  Message,
  NodeId,
  PreVoteRequest,
  PreVoteResponse,
  RaftRole,
  RaftStorage,
  VoteRequest,
  VoteResponse,
} from "./types.ts";

export interface RaftOptions {
  id: NodeId;
  /** Every other member of the cluster. */
  peers: NodeId[];
  storage: RaftStorage;
  /** Deliver a message to another node. Delivery may be delayed, dropped or reordered. */
  send: (msg: Message) => void;
  /**
   * Called once per committed entry, in log order. Must be durable: when it
   * returns, the effect of the entry and the fact that it was applied must
   * both be saved, so the entry is not applied twice after a restart.
   */
  apply: (entry: LogEntry) => void;
  /** Index of the last entry the state machine already applied (from disk). */
  appliedIndex?: number;
  /** Payload for the empty entry a new leader appends to commit earlier terms. */
  noopData: string;
  /** Election timeout is randomized in [electionTicks, 2 * electionTicks). */
  electionTicks?: number;
  heartbeatTicks?: number;
  /** Max entries per AppendEntries message. */
  maxBatch?: number;
  random?: () => number;
  onEvent?: (event: RaftEvent) => void;
}

export type RaftEvent =
  | { type: "role"; role: RaftRole; term: number; leader: NodeId | null }
  | { type: "commit"; commitIndex: number };

interface PendingRead {
  index: number;
  seq: number;
  resolve: (index: number) => void;
  reject: (err: Error) => void;
}

export class NotLeaderError extends Error {
  constructor(readonly leader: NodeId | null) {
    super(leader ? `not the leader; leader is ${leader}` : "no leader elected yet");
  }
}

/**
 * A Raft consensus module (Ongaro & Ousterhout, "In Search of an
 * Understandable Consensus Algorithm"), with the pre-vote and check-quorum
 * extensions from the Raft thesis.
 *
 * The node is driven from outside: call `tick()` on a fixed interval and
 * `receive()` for every incoming message. It never touches timers or the
 * network itself, which keeps it deterministic and lets the tests run whole
 * clusters on a simulated network.
 */
export class RaftNode {
  readonly id: NodeId;
  readonly peers: NodeId[];

  private readonly storage: RaftStorage;
  private readonly sendFn: (msg: Message) => void;
  private readonly applyFn: (entry: LogEntry) => void;
  private readonly onEvent: (event: RaftEvent) => void;
  private readonly random: () => number;
  private readonly noopData: string;
  readonly electionTicks: number;
  readonly heartbeatTicks: number;
  private readonly maxBatch: number;

  // Persistent state (mirrored in storage).
  private _term: number;
  private _votedFor: NodeId | null;

  // Volatile state.
  private _role: RaftRole = "follower";
  private _leader: NodeId | null = null;
  private _commitIndex = 0;
  private _lastApplied: number;
  private electionElapsed = 0;
  private heartbeatElapsed = 0;
  private randomizedElectionTimeout = 0;
  private votes = new Map<NodeId, boolean>();

  // Leader state.
  private nextIndex = new Map<NodeId, number>();
  private matchIndex = new Map<NodeId, number>();
  private recentActive = new Set<NodeId>();
  private heartbeatSeq = 0;
  private ackedSeq = new Map<NodeId, number>();
  private pendingReads: PendingRead[] = [];

  constructor(opts: RaftOptions) {
    this.id = opts.id;
    this.peers = opts.peers.filter((p) => p !== opts.id);
    this.storage = opts.storage;
    this.sendFn = opts.send;
    this.applyFn = opts.apply;
    this.onEvent = opts.onEvent ?? (() => {});
    this.random = opts.random ?? Math.random;
    this.noopData = opts.noopData;
    this.electionTicks = opts.electionTicks ?? 10;
    this.heartbeatTicks = opts.heartbeatTicks ?? 2;
    this.maxBatch = opts.maxBatch ?? 64;

    const hard = this.storage.loadHardState();
    this._term = hard.term;
    this._votedFor = hard.votedFor;
    // Everything up to appliedIndex was committed before the restart.
    this._lastApplied = opts.appliedIndex ?? 0;
    this._commitIndex = this._lastApplied;
    this.resetElectionTimer();
  }

  // ---------------------------------------------------------------- getters

  get role(): RaftRole {
    return this._role;
  }
  get term(): number {
    return this._term;
  }
  get leader(): NodeId | null {
    return this._leader;
  }
  get votedFor(): NodeId | null {
    return this._votedFor;
  }
  get commitIndex(): number {
    return this._commitIndex;
  }
  get lastApplied(): number {
    return this._lastApplied;
  }
  get lastLogIndex(): number {
    return this.storage.lastIndex();
  }
  get lastLogTerm(): number {
    return this.storage.term(this.storage.lastIndex()) ?? 0;
  }
  get quorum(): number {
    return Math.floor((this.peers.length + 1) / 2) + 1;
  }

  /** Leader only: highest index known to be replicated on each node. */
  replicationProgress(): Record<NodeId, number> | null {
    if (this._role !== "leader") return null;
    const out: Record<NodeId, number> = { [this.id]: this.storage.lastIndex() };
    for (const p of this.peers) out[p] = this.matchIndex.get(p) ?? 0;
    return out;
  }

  // ------------------------------------------------------------- public API

  /** Advance logical time by one tick. */
  tick(): void {
    if (this._role === "leader") {
      this.heartbeatElapsed++;
      this.electionElapsed++;
      if (this.heartbeatElapsed >= this.heartbeatTicks) {
        this.heartbeatElapsed = 0;
        this.broadcastAppend();
      }
      // Check quorum: a leader that cannot reach a majority for a whole
      // election timeout steps down, so it stops accepting writes it can
      // never commit and clients go find the real leader.
      if (this.electionElapsed >= this.electionTicks) {
        this.electionElapsed = 0;
        const active = this.recentActive.size + 1;
        this.recentActive.clear();
        if (active < this.quorum) {
          this.becomeFollower(this._term, null);
        }
      }
      return;
    }

    this.electionElapsed++;
    if (this.electionElapsed >= this.randomizedElectionTimeout) {
      this.startPreVote();
    }
  }

  /**
   * Append a command to the log. Returns its index and term; the entry is
   * committed once `apply` is called for that index with the same term.
   */
  propose(data: string): { index: number; term: number } {
    if (this._role !== "leader") throw new NotLeaderError(this._leader);
    const entry = this.appendLocal(data);
    this.broadcastAppend();
    this.maybeCommit();
    return { index: entry.index, term: entry.term };
  }

  /**
   * ReadIndex (Raft thesis section 6.4). Resolves with a log index such that
   * any node that has applied up to it can serve a linearizable read. The
   * leader confirms it is still the leader with a round of heartbeats first.
   */
  readIndex(): Promise<number> {
    if (this._role !== "leader") return Promise.reject(new NotLeaderError(this._leader));
    // A new leader does not know the commit index until an entry from its
    // own term commits (the no-op it appends on election).
    if (this.storage.term(this._commitIndex) !== this._term) {
      return Promise.reject(new Error("leader has not committed an entry in its term yet"));
    }
    const index = this._commitIndex;
    if (this.peers.length === 0) return Promise.resolve(index);
    return new Promise((resolve, reject) => {
      this.heartbeatSeq++;
      this.pendingReads.push({ index, seq: this.heartbeatSeq, resolve, reject });
      this.broadcastAppend();
    });
  }

  receive(msg: Message): void {
    if (msg.to !== this.id) return;

    if (msg.term > this._term) {
      if (msg.type === "preVote") {
        // Pre-votes carry the term the sender *would* use; they never bump ours.
      } else if (msg.type === "preVoteResp" && msg.granted) {
        // A granted pre-vote echoes our proposed term; handled below.
      } else if (msg.type === "vote" && this.inLease()) {
        // We heard from a live leader recently: ignore the disruptive vote.
        return;
      } else {
        this.becomeFollower(msg.term, msg.type === "append" ? msg.from : null);
      }
    } else if (msg.term < this._term) {
      // Stale sender. Tell leaders and candidates about the newer term so
      // they step down; drop stale responses.
      if (msg.type === "append") {
        this.send<AppendResponse>({
          type: "appendResp",
          from: this.id,
          to: msg.from,
          term: this._term,
          success: false,
          matchIndex: 0,
          conflictIndex: 0,
          seq: msg.seq,
        });
      } else if (msg.type === "preVote") {
        this.send<PreVoteResponse>({ type: "preVoteResp", from: this.id, to: msg.from, term: this._term, granted: false });
      } else if (msg.type === "vote") {
        this.send<VoteResponse>({ type: "voteResp", from: this.id, to: msg.from, term: this._term, granted: false });
      }
      return;
    }

    switch (msg.type) {
      case "preVote":
        return this.handlePreVote(msg);
      case "preVoteResp":
        return this.handlePreVoteResponse(msg);
      case "vote":
        return this.handleVote(msg);
      case "voteResp":
        return this.handleVoteResponse(msg);
      case "append":
        return this.handleAppend(msg);
      case "appendResp":
        return this.handleAppendResponse(msg);
    }
  }

  /** Reject outstanding reads, e.g. when the node is being shut down. */
  abortPending(reason: string): void {
    const reads = this.pendingReads;
    this.pendingReads = [];
    for (const r of reads) r.reject(new Error(reason));
  }

  // -------------------------------------------------------- role transitions

  private becomeFollower(term: number, leader: NodeId | null): void {
    const changed = this._role !== "follower" || term !== this._term || leader !== this._leader;
    if (term !== this._term) {
      this._term = term;
      this._votedFor = null;
      this.persistHardState();
    }
    this._role = "follower";
    this._leader = leader;
    this.electionElapsed = 0;
    this.resetElectionTimer();
    this.abortPending("leadership lost");
    if (changed) this.emitRole();
  }

  private startPreVote(): void {
    this.electionElapsed = 0;
    this.resetElectionTimer();
    if (this.peers.length === 0) {
      this.startElection();
      return;
    }
    this._role = "precandidate";
    this._leader = null;
    this.votes = new Map([[this.id, true]]);
    this.emitRole();
    for (const peer of this.peers) {
      this.send<PreVoteRequest>({
        type: "preVote",
        from: this.id,
        to: peer,
        term: this._term + 1,
        lastLogIndex: this.lastLogIndex,
        lastLogTerm: this.lastLogTerm,
      });
    }
  }

  private startElection(): void {
    this._role = "candidate";
    this._term += 1;
    this._votedFor = this.id;
    this._leader = null;
    this.persistHardState();
    this.electionElapsed = 0;
    this.resetElectionTimer();
    this.votes = new Map([[this.id, true]]);
    this.emitRole();
    if (this.peers.length === 0) {
      this.becomeLeader();
      return;
    }
    for (const peer of this.peers) {
      this.send<VoteRequest>({
        type: "vote",
        from: this.id,
        to: peer,
        term: this._term,
        lastLogIndex: this.lastLogIndex,
        lastLogTerm: this.lastLogTerm,
      });
    }
  }

  private becomeLeader(): void {
    this._role = "leader";
    this._leader = this.id;
    this.electionElapsed = 0;
    this.heartbeatElapsed = 0;
    this.recentActive.clear();
    this.ackedSeq.clear();
    const next = this.storage.lastIndex() + 1;
    for (const p of this.peers) {
      this.nextIndex.set(p, next);
      this.matchIndex.set(p, 0);
    }
    this.emitRole();
    // Committing a no-op from the new term also commits every earlier entry
    // (Raft only counts replicas for entries from the current term).
    this.appendLocal(this.noopData);
    this.broadcastAppend();
    this.maybeCommit();
  }

  // ----------------------------------------------------------------- voting

  /** Section 5.4.1: only vote for candidates whose log is at least as up to date. */
  private logUpToDate(lastLogIndex: number, lastLogTerm: number): boolean {
    const myTerm = this.lastLogTerm;
    return lastLogTerm > myTerm || (lastLogTerm === myTerm && lastLogIndex >= this.lastLogIndex);
  }

  private inLease(): boolean {
    if (this._role === "leader") return true;
    return this._leader !== null && this.electionElapsed < this.electionTicks;
  }

  private handlePreVote(msg: PreVoteRequest): void {
    const granted = msg.term > this._term && !this.inLease() && this.logUpToDate(msg.lastLogIndex, msg.lastLogTerm);
    this.send<PreVoteResponse>({
      type: "preVoteResp",
      from: this.id,
      to: msg.from,
      term: granted ? msg.term : this._term,
      granted,
    });
  }

  private handlePreVoteResponse(msg: PreVoteResponse): void {
    if (this._role !== "precandidate" || msg.term !== this._term + 1) return;
    this.votes.set(msg.from, msg.granted);
    if (this.tally() >= this.quorum) this.startElection();
  }

  private handleVote(msg: VoteRequest): void {
    const canVote = this._votedFor === null || this._votedFor === msg.from;
    const granted = canVote && this.logUpToDate(msg.lastLogIndex, msg.lastLogTerm);
    if (granted) {
      this._votedFor = msg.from;
      this.persistHardState();
      this.electionElapsed = 0;
    }
    this.send<VoteResponse>({ type: "voteResp", from: this.id, to: msg.from, term: this._term, granted });
  }

  private handleVoteResponse(msg: VoteResponse): void {
    if (this._role !== "candidate") return;
    this.votes.set(msg.from, msg.granted);
    if (this.tally() >= this.quorum) this.becomeLeader();
  }

  private tally(): number {
    let n = 0;
    for (const v of this.votes.values()) if (v) n++;
    return n;
  }

  // ------------------------------------------------------------ replication

  private handleAppend(msg: AppendRequest): void {
    // Same term: whoever sent this is the leader for the term.
    if (this._role !== "follower" || this._leader !== msg.from) {
      this.becomeFollower(this._term, msg.from);
    }
    this.electionElapsed = 0;

    const reply = (success: boolean, matchIndex: number, conflictIndex: number) =>
      this.send<AppendResponse>({
        type: "appendResp",
        from: this.id,
        to: msg.from,
        term: this._term,
        success,
        matchIndex,
        conflictIndex,
        seq: msg.seq,
      });

    // Consistency check: our log must contain prevLogIndex with prevLogTerm.
    const last = this.storage.lastIndex();
    if (msg.prevLogIndex > last) {
      return reply(false, 0, last + 1);
    }
    const prevTerm = this.storage.term(msg.prevLogIndex);
    if (prevTerm !== msg.prevLogTerm) {
      // Skip back over the whole conflicting term in one round trip.
      let conflict = msg.prevLogIndex;
      while (conflict > this._commitIndex + 1 && this.storage.term(conflict - 1) === prevTerm) conflict--;
      return reply(false, 0, Math.max(1, conflict));
    }

    // Append new entries, truncating any conflicting suffix.
    let toAppend: LogEntry[] = [];
    for (let i = 0; i < msg.entries.length; i++) {
      const e = msg.entries[i]!;
      const existing = this.storage.term(e.index);
      if (existing === undefined) {
        toAppend = msg.entries.slice(i);
        break;
      }
      if (existing !== e.term) {
        if (e.index <= this._commitIndex) {
          // Would violate Leader Completeness; indicates a bug, never truncate committed entries.
          throw new Error(`refusing to truncate committed entry ${e.index}`);
        }
        this.storage.truncateFrom(e.index);
        toAppend = msg.entries.slice(i);
        break;
      }
    }
    if (toAppend.length > 0) this.storage.append(toAppend);

    const matchIndex = msg.prevLogIndex + msg.entries.length;
    const newCommit = Math.min(msg.leaderCommit, matchIndex);
    if (newCommit > this._commitIndex) {
      this._commitIndex = newCommit;
      this.emit({ type: "commit", commitIndex: newCommit });
      this.applyCommitted();
    }
    reply(true, matchIndex, 0);
  }

  private handleAppendResponse(msg: AppendResponse): void {
    if (this._role !== "leader") return;
    this.recentActive.add(msg.from);
    if (msg.seq > (this.ackedSeq.get(msg.from) ?? 0)) this.ackedSeq.set(msg.from, msg.seq);

    if (msg.success) {
      if (msg.matchIndex > (this.matchIndex.get(msg.from) ?? 0)) {
        this.matchIndex.set(msg.from, msg.matchIndex);
      }
      this.nextIndex.set(msg.from, Math.max(this.nextIndex.get(msg.from) ?? 1, msg.matchIndex + 1));
      this.maybeCommit();
      if ((this.nextIndex.get(msg.from) ?? 1) <= this.storage.lastIndex()) this.sendAppend(msg.from);
    } else if (msg.conflictIndex > 0) {
      const current = this.nextIndex.get(msg.from) ?? 1;
      const next = Math.max(1, Math.min(current - 1, msg.conflictIndex), (this.matchIndex.get(msg.from) ?? 0) + 1);
      this.nextIndex.set(msg.from, next);
      this.sendAppend(msg.from);
    }
    this.resolveReads();
  }

  private appendLocal(data: string): LogEntry {
    const entry: LogEntry = { term: this._term, index: this.storage.lastIndex() + 1, data };
    this.storage.append([entry]);
    return entry;
  }

  private broadcastAppend(): void {
    for (const p of this.peers) this.sendAppend(p);
  }

  private sendAppend(peer: NodeId): void {
    const next = this.nextIndex.get(peer) ?? this.storage.lastIndex() + 1;
    const prevLogIndex = next - 1;
    const prevLogTerm = this.storage.term(prevLogIndex) ?? 0;
    const entries = this.storage.entries(next, this.storage.lastIndex(), this.maxBatch);
    this.send<AppendRequest>({
      type: "append",
      from: this.id,
      to: peer,
      term: this._term,
      prevLogIndex,
      prevLogTerm,
      entries,
      leaderCommit: this._commitIndex,
      seq: this.heartbeatSeq,
    });
  }

  /** Section 5.3/5.4.2: commit the highest current-term index stored on a majority. */
  private maybeCommit(): void {
    for (let n = this.storage.lastIndex(); n > this._commitIndex; n--) {
      if (this.storage.term(n) !== this._term) break;
      let replicas = 1;
      for (const p of this.peers) if ((this.matchIndex.get(p) ?? 0) >= n) replicas++;
      if (replicas >= this.quorum) {
        this._commitIndex = n;
        this.emit({ type: "commit", commitIndex: n });
        this.applyCommitted();
        this.resolveReads();
        return;
      }
    }
  }

  private applyCommitted(): void {
    while (this._lastApplied < this._commitIndex) {
      const idx = this._lastApplied + 1;
      const [entry] = this.storage.entries(idx, idx, 1);
      if (!entry) throw new Error(`missing committed entry ${idx}`);
      this.applyFn(entry);
      this._lastApplied = idx;
    }
  }

  private resolveReads(): void {
    if (this.pendingReads.length === 0) return;
    // Highest heartbeat round acknowledged by a majority (counting ourselves).
    const acks = [this.heartbeatSeq, ...this.peers.map((p) => this.ackedSeq.get(p) ?? 0)].sort((a, b) => b - a);
    const confirmedSeq = acks[this.quorum - 1] ?? 0;
    const ready = this.pendingReads.filter((r) => r.seq <= confirmedSeq);
    if (ready.length === 0) return;
    this.pendingReads = this.pendingReads.filter((r) => r.seq > confirmedSeq);
    for (const r of ready) r.resolve(r.index);
  }

  // ---------------------------------------------------------------- helpers

  private send<T extends Message>(msg: T): void {
    this.sendFn(msg);
  }

  private persistHardState(): void {
    this.storage.saveHardState({ term: this._term, votedFor: this._votedFor });
  }

  private resetElectionTimer(): void {
    this.randomizedElectionTimeout = this.electionTicks + Math.floor(this.random() * this.electionTicks);
  }

  private emitRole(): void {
    this.emit({ type: "role", role: this._role, term: this._term, leader: this._leader });
  }

  private emit(event: RaftEvent): void {
    this.onEvent(event);
  }
}
