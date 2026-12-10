export type NodeId = string;

export interface LogEntry {
  term: number;
  index: number;
  /** Opaque payload. The library layer stores a JSON-encoded Envelope here. */
  data: string;
}

interface Base {
  from: NodeId;
  to: NodeId;
  term: number;
}

/**
 * Pre-vote round (Raft thesis section 9.6). A node that wants to start an
 * election first asks whether it *could* win, without bumping its term. This
 * stops a node that was partitioned away from disrupting a healthy leader
 * when it reconnects with an inflated term.
 */
export interface PreVoteRequest extends Base {
  type: "preVote";
  lastLogIndex: number;
  lastLogTerm: number;
}

export interface PreVoteResponse extends Base {
  type: "preVoteResp";
  granted: boolean;
}

export interface VoteRequest extends Base {
  type: "vote";
  lastLogIndex: number;
  lastLogTerm: number;
}

export interface VoteResponse extends Base {
  type: "voteResp";
  granted: boolean;
}

export interface AppendRequest extends Base {
  type: "append";
  prevLogIndex: number;
  prevLogTerm: number;
  entries: LogEntry[];
  leaderCommit: number;
  /** Heartbeat round number, echoed back so the leader can confirm ReadIndex requests. */
  seq: number;
}

export interface AppendResponse extends Base {
  type: "appendResp";
  success: boolean;
  /** On success: highest index known to match the leader. */
  matchIndex: number;
  /** On failure: where the leader should retry from. */
  conflictIndex: number;
  seq: number;
}

export type Message =
  | PreVoteRequest
  | PreVoteResponse
  | VoteRequest
  | VoteResponse
  | AppendRequest
  | AppendResponse;

export type RaftRole = "follower" | "precandidate" | "candidate" | "leader";

export interface HardState {
  term: number;
  votedFor: NodeId | null;
}

/**
 * Durable storage for the Raft log and hard state. Every method is
 * synchronous: when a call returns, the data must be on disk. Raft's safety
 * depends on that (a vote or an accepted entry must survive a crash).
 */
export interface RaftStorage {
  loadHardState(): HardState;
  saveHardState(state: HardState): void;
  lastIndex(): number;
  /** Term of the entry at `index`; 0 for index 0; undefined if absent. */
  term(index: number): number | undefined;
  /** Entries in [from, to] inclusive, at most `max` of them. */
  entries(from: number, to: number, max?: number): LogEntry[];
  append(entries: LogEntry[]): void;
  /** Delete every entry with index >= `index`. */
  truncateFrom(index: number): void;
}
