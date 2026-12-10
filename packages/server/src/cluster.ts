import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { CommandResult, Envelope, NodeStatus } from "@raft-library/shared";
import { NotLeaderError, RaftNode } from "./raft/node.ts";
import { SqliteStorage } from "./raft/storage.ts";
import type { LogEntry, Message, NodeId } from "./raft/types.ts";
import { LibraryState, NOOP_DATA } from "./library/state.ts";
import { hashPassword } from "./library/auth.ts";
import { SEED_BOOKS } from "./library/seed.ts";
import type { NodeConfig } from "./config.ts";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface WriteOutcome {
  result: CommandResult;
  index: number;
  leader: NodeId;
}

interface Proposal {
  term: number;
  resolve: (r: CommandResult) => void;
  reject: (e: Error) => void;
}

const INTERNAL_HEADER = "x-cluster-secret";

/**
 * One member of the cluster: the Raft module, its durable log, the library
 * state machine, and the network glue around them (HTTP transport, write
 * forwarding, read barriers and the chaos switches used by the dashboard).
 */
export class ClusterNode {
  readonly id: NodeId;
  readonly db: DatabaseSync;
  readonly state: LibraryState;
  raft: RaftNode;

  crashed = false;
  readonly blocked = new Set<NodeId>();
  readonly stats = { reads: 0, writes: 0, forwarded: 0 };

  private readonly storage: SqliteStorage;
  private readonly startedAt = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private outbox = new Map<NodeId, Message[]>();
  private proposals = new Map<number, Proposal>();
  private applyWaiters: { index: number; resolve: () => void }[] = [];
  private readonly peerUrls: Map<NodeId, string>;

  constructor(readonly config: NodeConfig) {
    this.id = config.id;
    mkdirSync(config.dataDir, { recursive: true });
    this.db = new DatabaseSync(join(config.dataDir, `${config.id}.db`));
    // WAL + synchronous=FULL: every committed transaction is durable on return.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.storage = new SqliteStorage(this.db);
    this.state = new LibraryState(this.db);
    this.peerUrls = new Map(config.nodes.filter((n) => n.id !== config.id).map((n) => [n.id, n.internalUrl]));
    this.raft = this.createRaft();
  }

  private createRaft(): RaftNode {
    return new RaftNode({
      id: this.id,
      peers: [...this.peerUrls.keys()],
      storage: this.storage,
      appliedIndex: this.state.lastApplied,
      noopData: NOOP_DATA,
      electionTicks: this.config.electionTicks,
      heartbeatTicks: this.config.heartbeatTicks,
      send: (msg) => this.enqueue(msg),
      apply: (entry) => this.onApply(entry),
      onEvent: (e) => {
        if (e.type === "role") {
          console.log(`[${this.id}] ${e.role} term=${e.term} leader=${e.leader ?? "-"}`);
          if (e.role === "leader") setTimeout(() => void this.seedIfEmpty(), 0);
        }
      },
    });
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), this.config.tickMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.raft.abortPending("shutting down");
    this.db.close();
  }

  private tick(): void {
    if (this.crashed) return;
    this.raft.tick();
    this.flush();
  }

  // ------------------------------------------------------------ transport

  private enqueue(msg: Message): void {
    if (this.crashed || this.blocked.has(msg.to)) return;
    let list = this.outbox.get(msg.to);
    if (!list) this.outbox.set(msg.to, (list = []));
    list.push(msg);
    // Flush on the next turn of the event loop so a burst of messages is
    // batched into one request per peer, without waiting for the next tick.
    if (this.outbox.size === 1 && list.length === 1) queueMicrotask(() => this.flush());
  }

  private flush(): void {
    const batches = this.outbox;
    this.outbox = new Map();
    for (const [peer, messages] of batches) {
      const url = this.peerUrls.get(peer);
      if (!url || messages.length === 0) continue;
      fetch(`${url}/internal/raft`, {
        method: "POST",
        headers: { "content-type": "application/json", [INTERNAL_HEADER]: this.config.secret },
        body: JSON.stringify({ from: this.id, messages }),
        signal: AbortSignal.timeout(1000),
      }).catch(() => {
        // Unreachable peer: Raft retries on its own (heartbeats resend).
      });
    }
  }

  /** Messages arriving from a peer over HTTP. */
  receive(from: NodeId, messages: Message[]): void {
    if (this.crashed || this.blocked.has(from)) return;
    for (const m of messages) this.raft.receive(m);
    this.flush();
  }

  checkInternal(secret: string | undefined): void {
    if (secret !== this.config.secret) throw new HttpError(403, "bad cluster secret");
  }

  // ---------------------------------------------------------------- apply

  private onApply(entry: LogEntry): void {
    const result = this.state.apply(entry);
    const p = this.proposals.get(entry.index);
    if (p) {
      this.proposals.delete(entry.index);
      if (p.term === entry.term) p.resolve(result);
      else p.reject(new HttpError(503, "leadership changed before the write committed; retry with the same requestId"));
    }
    if (this.applyWaiters.length) {
      const ready = this.applyWaiters.filter((w) => w.index <= entry.index);
      this.applyWaiters = this.applyWaiters.filter((w) => w.index > entry.index);
      for (const w of ready) w.resolve();
    }
  }

  /** Resolve once this node has applied `index`, or fail after `timeoutMs`. */
  waitApplied(index: number, timeoutMs = 3000): Promise<void> {
    if (this.state.lastApplied >= index) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        index,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        this.applyWaiters = this.applyWaiters.filter((w) => w !== waiter);
        reject(
          new HttpError(503, `node ${this.id} has not caught up to index ${index} yet`, {
            appliedIndex: this.state.lastApplied,
          }),
        );
      }, timeoutMs);
      this.applyWaiters.push(waiter);
    });
  }

  // ---------------------------------------------------------------- writes

  /**
   * Commit a command through Raft. On the leader the command is appended to
   * the log; on a follower it is forwarded to the leader. Resolves after the
   * entry is committed by a majority and applied on the node that proposed it.
   */
  async write(env: Envelope): Promise<WriteOutcome> {
    this.assertUp();
    this.stats.writes++;
    const deadline = Date.now() + 8000;
    for (;;) {
      if (this.raft.role === "leader") return this.proposeLocal(env);
      const leader = this.raft.leader;
      if (leader && leader !== this.id) {
        try {
          this.stats.forwarded++;
          return await this.forward(leader, env);
        } catch (err) {
          // The leader moved, crashed or is unreachable: wait for the cluster to
          // elect a new one and retry. Safe because the request id makes the
          // write idempotent even if the first attempt did commit.
          if (!(err instanceof HttpError) || ![421, 503].includes(err.status) || Date.now() > deadline) throw err;
        }
      }
      if (Date.now() > deadline) throw new HttpError(503, "no leader available; try again shortly");
      await sleep(100);
      this.assertUp();
    }
  }

  async proposeLocal(env: Envelope): Promise<WriteOutcome> {
    this.assertUp();
    const done = env.requestId ? this.state.lookupRequest(env.requestId) : undefined;
    if (done) return { result: done.result, index: done.index, leader: this.id };
    let pos: { index: number; term: number };
    try {
      pos = this.raft.propose(JSON.stringify(env));
    } catch (err) {
      if (err instanceof NotLeaderError) throw new HttpError(421, err.message, { leader: err.leader });
      throw err;
    }
    this.flush();
    const result = await new Promise<CommandResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.proposals.delete(pos.index);
        reject(new HttpError(503, "write was not committed in time (no quorum?); retry with the same requestId"));
      }, 5000);
      this.proposals.set(pos.index, {
        term: pos.term,
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
    return { result, index: pos.index, leader: this.id };
  }

  private async forward(leader: NodeId, env: Envelope): Promise<WriteOutcome> {
    const url = this.peerUrls.get(leader);
    if (!url || this.blocked.has(leader)) throw new HttpError(503, `cannot reach leader ${leader}`);
    let res: Response;
    try {
      res = await fetch(`${url}/internal/propose`, {
        method: "POST",
        headers: { "content-type": "application/json", [INTERNAL_HEADER]: this.config.secret },
        body: JSON.stringify(env),
        signal: AbortSignal.timeout(7000),
      });
    } catch {
      throw new HttpError(503, `cannot reach leader ${leader}`);
    }
    const body = (await res.json()) as WriteOutcome & { error?: string };
    if (!res.ok) throw new HttpError(res.status, body.error ?? "forwarded write failed");
    // Make the write visible here too before answering, so the client can
    // immediately read it back from this node.
    await this.waitApplied(body.index).catch(() => {});
    return body;
  }

  // ----------------------------------------------------------------- reads

  /**
   * Wait until this node can serve a read.
   * - default: read-your-writes, i.e. this node has applied `minIndex`
   *   (the index of the client's latest write).
   * - strict: linearizable. Ask the leader for a ReadIndex and wait until
   *   this node has applied up to it. Still served by this node.
   */
  async readBarrier(opts: { minIndex: number; strict: boolean }): Promise<void> {
    this.assertUp();
    this.stats.reads++;
    let index = opts.minIndex;
    if (opts.strict) index = Math.max(index, await this.readIndex());
    await this.waitApplied(index);
  }

  async readIndex(): Promise<number> {
    if (this.raft.role === "leader") {
      try {
        return await withTimeout(this.raft.readIndex(), 2000, "leader could not confirm a quorum");
      } catch (err) {
        throw new HttpError(503, (err as Error).message);
      }
    }
    const leader = this.raft.leader;
    const url = leader ? this.peerUrls.get(leader) : undefined;
    if (!leader || !url || this.blocked.has(leader)) throw new HttpError(503, "no reachable leader for a strict read");
    try {
      const res = await fetch(`${url}/internal/read-index`, {
        headers: { [INTERNAL_HEADER]: this.config.secret },
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) throw new Error(`leader answered ${res.status}`);
      return ((await res.json()) as { index: number }).index;
    } catch (err) {
      throw new HttpError(503, `strict read failed: ${(err as Error).message}`);
    }
  }

  // ----------------------------------------------------------------- chaos

  /** Simulate a crash: stop ticking, drop all traffic, forget volatile state. */
  crash(): void {
    if (this.crashed) return;
    this.crashed = true;
    this.outbox.clear();
    this.raft.abortPending("node crashed");
    for (const p of this.proposals.values()) p.reject(new HttpError(503, "node crashed"));
    this.proposals.clear();
    console.log(`[${this.id}] CRASHED (chaos)`);
  }

  /** Restart from what is on disk, like a fresh process would. */
  restart(): void {
    if (!this.crashed) return;
    this.raft = this.createRaft();
    this.crashed = false;
    console.log(`[${this.id}] restarted from disk at applied index ${this.state.lastApplied}`);
  }

  setBlocked(peers: NodeId[]): void {
    this.blocked.clear();
    for (const p of peers) if (p !== this.id && this.peerUrls.has(p)) this.blocked.add(p);
  }

  private assertUp(): void {
    if (this.crashed) throw new HttpError(503, `node ${this.id} is down (simulated crash)`);
  }

  // ---------------------------------------------------------------- status

  status(): NodeStatus {
    const r = this.raft;
    const last = r.lastLogIndex;
    const recent = this.storage.entries(Math.max(1, last - 11), last).map((e) => {
      let type = "?";
      let requestId = "";
      try {
        const env = JSON.parse(e.data) as Envelope;
        type = env.requestId.startsWith("demo:") ? "demo" : env.command.type;
        requestId = env.requestId;
      } catch {
        /* ignore */
      }
      return { index: e.index, term: e.term, type, requestId };
    });
    return {
      id: this.id,
      role: this.crashed ? "follower" : r.role === "precandidate" ? "candidate" : r.role,
      term: r.term,
      leader: this.crashed ? null : r.leader,
      votedFor: r.votedFor,
      commitIndex: r.commitIndex,
      lastApplied: this.state.lastApplied,
      lastLogIndex: last,
      lastLogTerm: r.lastLogTerm,
      matchIndex: this.crashed ? null : r.replicationProgress(),
      crashed: this.crashed,
      blockedPeers: [...this.blocked],
      recentLog: recent,
      stats: { ...this.stats },
      uptimeMs: Date.now() - this.startedAt,
    };
  }

  // ------------------------------------------------------------------ seed

  /**
   * Load the admin account and the starter catalogue into an empty cluster.
   * Runs on whichever node becomes leader; the fixed request ids make it
   * idempotent, so a second leader re-running it changes nothing.
   */
  private async seedIfEmpty(): Promise<void> {
    if (!this.config.seed || this.state.userCount() > 0) return;
    const now = Date.now();
    const envs: Envelope[] = [
      {
        requestId: "seed:admin",
        timestamp: now,
        command: {
          type: "createUser",
          userId: randomUUID(),
          username: "admin",
          displayName: "Administrator",
          passwordHash: hashPassword(this.config.adminPassword),
          role: "admin",
        },
      },
      ...SEED_BOOKS.map(
        (book): Envelope => ({
          requestId: `seed:book:${book.isbn}`,
          timestamp: now,
          command: { type: "createBook", bookId: randomUUID(), book },
        }),
      ),
    ];
    try {
      await Promise.all(envs.map((e) => this.proposeLocal(e)));
      console.log(`[${this.id}] seeded admin account and ${SEED_BOOKS.length} books`);
    } catch (err) {
      console.log(`[${this.id}] seeding deferred: ${(err as Error).message}`);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
