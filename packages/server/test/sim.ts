// A deterministic simulated network for testing RaftNode.
// Time advances in ticks; messages are delayed, dropped, reordered and
// partitioned according to a seeded random number generator.
import { RaftNode } from "../src/raft/node.ts";
import { MemoryStorage } from "../src/raft/storage.ts";
import type { LogEntry, Message, NodeId } from "../src/raft/types.ts";

/** Mulberry32: tiny seeded PRNG so failures are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SimOptions {
  size: number;
  seed: number;
  dropRate?: number;
  maxDelay?: number;
}

interface InFlight {
  at: number;
  msg: Message;
}

export class Cluster {
  readonly ids: NodeId[];
  readonly nodes = new Map<NodeId, RaftNode>();
  readonly storage = new Map<NodeId, MemoryStorage>();
  /** Durable "state machine": the data of every applied entry, per node. */
  readonly applied = new Map<NodeId, string[]>();
  readonly crashed = new Set<NodeId>();
  /** Leader seen for each term, to check Election Safety. */
  readonly leadersByTerm = new Map<number, NodeId>();
  now = 0;
  dropRate: number;
  maxDelay: number;

  private readonly random: () => number;
  private queue: InFlight[] = [];
  private blocked = new Set<string>();

  constructor(opts: SimOptions) {
    this.random = rng(opts.seed);
    this.dropRate = opts.dropRate ?? 0;
    this.maxDelay = opts.maxDelay ?? 1;
    this.ids = Array.from({ length: opts.size }, (_, i) => `n${i + 1}`);
    for (const id of this.ids) {
      this.storage.set(id, new MemoryStorage());
      this.applied.set(id, []);
      this.start(id);
    }
  }

  private start(id: NodeId): void {
    const node = new RaftNode({
      id,
      peers: this.ids,
      storage: this.storage.get(id)!,
      noopData: "noop",
      appliedIndex: this.applied.get(id)!.length,
      random: this.random,
      send: (msg) => this.enqueue(msg),
      apply: (entry: LogEntry) => {
        const list = this.applied.get(id)!;
        if (entry.index !== list.length + 1) throw new Error(`${id} applied ${entry.index} after ${list.length}`);
        list.push(entry.data);
      },
      onEvent: (e) => {
        if (e.type === "role" && e.role === "leader") {
          const prev = this.leadersByTerm.get(e.term);
          if (prev && prev !== id) throw new Error(`two leaders in term ${e.term}: ${prev} and ${id}`);
          this.leadersByTerm.set(e.term, id);
        }
      },
    });
    this.nodes.set(id, node);
  }

  private enqueue(msg: Message): void {
    if (this.random() < this.dropRate) return;
    const delay = 1 + Math.floor(this.random() * this.maxDelay);
    this.queue.push({ at: this.now + delay, msg });
  }

  private canDeliver(msg: Message): boolean {
    if (this.crashed.has(msg.from) || this.crashed.has(msg.to)) return false;
    return !this.blocked.has(`${msg.from}->${msg.to}`);
  }

  /** Advance one tick: deliver due messages (in random order), then tick every live node. */
  step(): void {
    this.now++;
    const due = this.queue.filter((m) => m.at <= this.now);
    this.queue = this.queue.filter((m) => m.at > this.now);
    for (let i = due.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [due[i], due[j]] = [due[j]!, due[i]!];
    }
    for (const { msg } of due) {
      if (this.canDeliver(msg)) this.nodes.get(msg.to)!.receive(msg);
    }
    for (const id of this.ids) {
      if (!this.crashed.has(id)) this.nodes.get(id)!.tick();
    }
  }

  run(ticks: number): void {
    for (let i = 0; i < ticks; i++) this.step();
  }

  /** Run until `pred` holds, or throw after `max` ticks. */
  runUntil(pred: () => boolean, max = 2000): void {
    for (let i = 0; i < max; i++) {
      if (pred()) return;
      this.step();
    }
    if (!pred()) throw new Error(`condition not reached after ${max} ticks`);
  }

  crash(id: NodeId): void {
    this.crashed.add(id);
    this.nodes.get(id)!.abortPending("crashed");
  }

  /** Restart from durable storage, losing all volatile state. */
  restart(id: NodeId): void {
    this.crashed.delete(id);
    this.start(id);
  }

  /** Split the cluster: nodes in different groups cannot talk. */
  partition(...groups: NodeId[][]): void {
    this.blocked.clear();
    for (const a of groups) {
      for (const b of groups) {
        if (a === b) continue;
        for (const x of a) for (const y of b) this.blocked.add(`${x}->${y}`);
      }
    }
  }

  heal(): void {
    this.blocked.clear();
  }

  liveLeaders(): NodeId[] {
    return this.ids.filter((id) => !this.crashed.has(id) && this.nodes.get(id)!.role === "leader");
  }

  /** The leader that a majority of live nodes agree on, if any. */
  stableLeader(): NodeId | null {
    const leaders = this.liveLeaders();
    if (leaders.length !== 1) return null;
    const leader = leaders[0]!;
    const term = this.nodes.get(leader)!.term;
    const agree = this.ids.filter((id) => {
      const n = this.nodes.get(id)!;
      return !this.crashed.has(id) && n.term === term && n.leader === leader;
    });
    return agree.length >= Math.floor(this.ids.length / 2) + 1 ? leader : null;
  }

  /** Propose on the current leader; returns false if there is none. */
  propose(data: string): boolean {
    const leader = this.stableLeader();
    if (!leader) return false;
    this.nodes.get(leader)!.propose(data);
    return true;
  }

  /** State Machine Safety: every node applied a prefix of the same sequence. */
  checkSafety(): void {
    const lists = [...this.applied.values()];
    const longest = lists.reduce((a, b) => (b.length > a.length ? b : a), []);
    for (const [id, list] of this.applied) {
      for (let i = 0; i < list.length; i++) {
        if (list[i] !== longest[i]) {
          throw new Error(`${id} applied ${list[i]} at ${i + 1}, another node applied ${longest[i]}`);
        }
      }
    }
    // Log Matching: identical (index, term) means identical entry.
    for (const a of this.ids) {
      for (const b of this.ids) {
        const sa = this.storage.get(a)!;
        const sb = this.storage.get(b)!;
        const n = Math.min(sa.lastIndex(), sb.lastIndex());
        for (let i = n; i >= 1; i--) {
          if (sa.term(i) === sb.term(i)) {
            const ea = sa.entries(1, i);
            const eb = sb.entries(1, i);
            for (let k = 0; k < i; k++) {
              if (ea[k]!.term !== eb[k]!.term || ea[k]!.data !== eb[k]!.data) {
                throw new Error(`log matching violated between ${a} and ${b} at ${k + 1}`);
              }
            }
            break;
          }
        }
      }
    }
  }

  userEntries(id: NodeId): string[] {
    return this.applied.get(id)!.filter((d) => d !== "noop");
  }
}
