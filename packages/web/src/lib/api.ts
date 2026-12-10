// Cluster-aware HTTP client.
//
// - Reads are spread round-robin over every node that is up, so followers do
//   real work. Each read carries X-Min-Index (the index of this browser's
//   latest write) so a lagging follower waits until it has caught up:
//   read-your-writes. In "strict" mode reads also ask for a linearizable
//   ReadIndex barrier.
// - Writes go to any node (followers forward to the leader) and are retried
//   on other nodes with the same request id, so a retry never applies twice.
import {
  MIN_INDEX_HEADER,
  SERVED_BY_HEADER,
  type ClusterConfig,
  type WriteResponse,
} from "@raft-library/shared";
import { emit, useStore } from "./store";

export type Consistency = "session" | "strict";

export interface NodeInfo {
  id: string;
  url: string;
}

export interface RequestRecord {
  id: number;
  at: number;
  method: string;
  path: string;
  node: string;
  leader?: string;
  status: number;
  ms: number;
  kind: "read" | "write";
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const DEFAULT_NODES: NodeInfo[] = (import.meta.env.VITE_NODES as string | undefined)
  ? (import.meta.env.VITE_NODES as string).split(",").map((s) => {
      const [id, url] = s.split("=");
      return { id: id!, url: url! };
    })
  : [1, 2, 3, 4, 5].map((i) => ({ id: `n${i}`, url: `http://localhost:${8000 + i}` }));

let nodes: NodeInfo[] = DEFAULT_NODES;
let chaosEnabled = true;
let rr = 0;
let reqSeq = 0;
/** Nodes that failed recently are skipped until this time. */
const downUntil = new Map<string, number>();

export const requestLog = useStore<RequestRecord[]>([]);
export const session = useStore<{ minIndex: number; consistency: Consistency }>({
  minIndex: Number(localStorage.getItem("minIndex") ?? 0),
  consistency: (localStorage.getItem("consistency") as Consistency) ?? "session",
});

export function setConsistency(c: Consistency) {
  localStorage.setItem("consistency", c);
  session.set({ ...session.get(), consistency: c });
}

function noteIndex(index: number) {
  if (index > session.get().minIndex) {
    localStorage.setItem("minIndex", String(index));
    session.set({ ...session.get(), minIndex: index });
  }
}

/** Discover the cluster from whichever node served this page, if any. */
export async function loadConfig(): Promise<void> {
  const candidates = [window.location.origin, ...DEFAULT_NODES.map((n) => n.url)];
  for (const base of candidates) {
    try {
      const res = await fetch(`${base}/api/config`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) continue;
      const cfg = (await res.json()) as ClusterConfig;
      nodes = cfg.nodes;
      chaosEnabled = cfg.chaosEnabled;
      emit("config");
      return;
    } catch {
      /* try next */
    }
  }
}

export function getNodes(): NodeInfo[] {
  return nodes;
}

export function isChaosEnabled(): boolean {
  return chaosEnabled;
}

export function nodeUrl(id: string): string {
  return nodes.find((n) => n.id === id)?.url ?? "";
}

function upNodes(): NodeInfo[] {
  const now = Date.now();
  const up = nodes.filter((n) => (downUntil.get(n.id) ?? 0) < now);
  return up.length ? up : nodes;
}

function pickNode(): NodeInfo {
  const up = upNodes();
  return up[rr++ % up.length]!;
}

function token(): string | null {
  return localStorage.getItem("token");
}

function record(r: Omit<RequestRecord, "id" | "at">) {
  const list = [{ ...r, id: ++reqSeq, at: Date.now() }, ...requestLog.get()].slice(0, 40);
  requestLog.set(list);
}

async function send(node: NodeInfo, method: string, path: string, body: unknown, kind: "read" | "write") {
  const headers: Record<string, string> = { [MIN_INDEX_HEADER]: String(session.get().minIndex) };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (session.get().consistency === "strict" && kind === "read") headers["x-consistency"] = "strict";
  const t = token();
  if (t) headers.authorization = `Bearer ${t}`;
  const started = performance.now();
  const res = await fetch(`${node.url}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(kind === "write" ? 12_000 : 6_000),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const served = res.headers.get(SERVED_BY_HEADER) ?? node.id;
  record({
    method,
    path,
    node: served,
    leader: typeof data.leader === "string" ? data.leader : undefined,
    status: res.status,
    ms: Math.round(performance.now() - started),
    kind,
  });
  return { res, data };
}

/** GET from any node, retrying elsewhere if a node is down or behind. */
export async function read<T>(path: string): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < nodes.length + 2; attempt++) {
    const node = pickNode();
    try {
      const { res, data } = await send(node, "GET", path, undefined, "read");
      if (res.status === 503) {
        downUntil.set(node.id, Date.now() + 1500);
        lastError = new ApiError(503, String(data.error ?? "unavailable"));
        continue;
      }
      if (!res.ok) throw new ApiError(res.status, String(data.error ?? res.statusText));
      return data as T;
    } catch (err) {
      if (err instanceof ApiError && err.status !== 503) throw err;
      downUntil.set(node.id, Date.now() + 3000);
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new ApiError(503, "No node could serve the request");
}

/**
 * Send a write. A fixed request id makes retries safe: if the first attempt
 * actually committed, the retry returns the stored result instead of
 * applying the command again.
 */
export async function write<T>(method: "POST" | "PUT" | "DELETE", path: string, body: Record<string, unknown> = {}): Promise<WriteResponse<T>> {
  const requestId = crypto.randomUUID();
  const fullPath = method === "DELETE" ? `${path}?requestId=${requestId}` : path;
  const payload = method === "DELETE" ? undefined : { ...body, requestId };
  const deadline = Date.now() + 15_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const node = pickNode();
    try {
      const { res, data } = await send(node, method, fullPath, payload, "write");
      if (res.status === 503) {
        lastError = new ApiError(503, String(data.error ?? "unavailable"));
        downUntil.set(node.id, Date.now() + 1000);
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      const out = data as unknown as WriteResponse<T>;
      if (typeof out.index === "number") noteIndex(out.index);
      if (!res.ok || out.ok === false) throw new ApiError(res.status, String(data.error ?? res.statusText));
      return out;
    } catch (err) {
      if (err instanceof ApiError && err.status !== 503) throw err;
      downUntil.set(node.id, Date.now() + 3000);
      lastError = err;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw lastError instanceof Error ? lastError : new ApiError(503, "The cluster is unavailable");
}

/** Direct call to one specific node (dashboard, chaos controls). No retries. */
export async function nodeCall<T>(id: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${nodeUrl(id)}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(1500),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data;
}

export function saveLogin(t: string, minIndex?: number) {
  localStorage.setItem("token", t);
  if (minIndex) noteIndex(minIndex);
  emit("auth");
}

export function clearLogin() {
  localStorage.removeItem("token");
  emit("auth");
}
