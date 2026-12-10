// Types shared by the server and the web client.

export type NodeId = string;

export type Role = "member" | "admin";

export interface Book {
  id: string;
  title: string;
  author: string;
  isbn: string;
  genre: string;
  year: number;
  totalCopies: number;
  availableCopies: number;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  createdAt: number;
}

export interface Loan {
  id: string;
  userId: string;
  bookId: string;
  bookTitle: string;
  bookAuthor: string;
  borrowedAt: number;
  dueAt: number;
  returnedAt: number | null;
}

/** Fields an admin can set on a book. */
export interface BookInput {
  title: string;
  author: string;
  isbn: string;
  genre: string;
  year: number;
  totalCopies: number;
}

/**
 * Every state change in the library is one of these commands. Commands are
 * appended to the Raft log and applied in log order on every node, so they
 * must be deterministic: ids, timestamps and password hashes are filled in by
 * the node that accepts the request, before the command is proposed.
 */
export type Command =
  | { type: "noop" }
  | {
      type: "createUser";
      userId: string;
      username: string;
      displayName: string;
      passwordHash: string;
      role: Role;
    }
  | { type: "setUserRole"; userId: string; role: Role }
  | { type: "deleteUser"; userId: string }
  | { type: "createBook"; bookId: string; book: BookInput }
  | { type: "updateBook"; bookId: string; book: BookInput }
  | { type: "deleteBook"; bookId: string }
  | { type: "borrow"; loanId: string; userId: string; bookId: string; loanDays: number }
  | { type: "return"; loanId: string; userId: string };

/** A command plus the metadata the accepting node attaches to it. */
export interface Envelope {
  /** Client-chosen id used to make retries idempotent. */
  requestId: string;
  /** Wall-clock time chosen once by the accepting node (replicas reuse it). */
  timestamp: number;
  command: Command;
}

export type CommandResult =
  | { ok: true; value?: unknown }
  | { ok: false; error: string; code: "not_found" | "conflict" | "invalid" | "forbidden" };

/** Response body for every write endpoint. */
export interface WriteResponse<T = unknown> {
  ok: boolean;
  value?: T;
  error?: string;
  /** Raft log index of the write; send it back as X-Min-Index on later reads. */
  index: number;
  /** Node that served the request and the leader that committed it. */
  servedBy: NodeId;
  leader: NodeId;
}

export type RaftRole = "follower" | "candidate" | "leader";

export interface NodeStatus {
  id: NodeId;
  role: RaftRole;
  term: number;
  leader: NodeId | null;
  votedFor: NodeId | null;
  commitIndex: number;
  lastApplied: number;
  lastLogIndex: number;
  lastLogTerm: number;
  /** Leader only: highest log index known to be stored on each peer. */
  matchIndex: Record<NodeId, number> | null;
  /** Chaos state for the dashboard. */
  crashed: boolean;
  blockedPeers: NodeId[];
  /** Recent log entries, newest last. */
  recentLog: { index: number; term: number; type: string; requestId: string }[];
  stats: { reads: number; writes: number; forwarded: number };
  uptimeMs: number;
}

export interface ClusterConfig {
  self: NodeId;
  nodes: { id: NodeId; url: string }[];
  chaosEnabled: boolean;
}

export const MIN_INDEX_HEADER = "x-min-index";
export const SERVED_BY_HEADER = "x-served-by";
export const APPLIED_INDEX_HEADER = "x-applied-index";
