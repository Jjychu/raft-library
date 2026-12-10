import type { NodeStatus } from "@raft-library/shared";
import { getNodes, nodeCall } from "./api";
import { useStore } from "./store";

export type NodeView = { id: string; url: string; status: NodeStatus | null };

/** Latest /api/status from every node, polled by whoever is on screen. */
export const clusterStore = useStore<NodeView[]>([]);

let inflight = false;
export async function refreshCluster(): Promise<void> {
  if (inflight) return;
  inflight = true;
  try {
    const out = await Promise.all(
      getNodes().map(async (n) => ({
        ...n,
        status: await nodeCall<NodeStatus>(n.id, "GET", "/api/status").catch(() => null),
      })),
    );
    clusterStore.set(out);
  } finally {
    inflight = false;
  }
}

/** The leader that most reachable, non-crashed nodes agree on. */
export function currentLeader(views: NodeView[]): string | null {
  const votes = new Map<string, number>();
  for (const v of views) {
    if (!v.status || v.status.crashed || !v.status.leader) continue;
    votes.set(v.status.leader, (votes.get(v.status.leader) ?? 0) + 1);
  }
  let best: string | null = null;
  let max = 0;
  for (const [id, n] of votes) if (n > max) [best, max] = [id, n];
  return best;
}
