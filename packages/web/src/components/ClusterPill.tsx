import { NavLink } from "react-router";
import { clusterStore, currentLeader, refreshCluster } from "../lib/cluster";
import { usePoll } from "../lib/store";

export function ClusterPill() {
  usePoll(() => void refreshCluster(), 1500);
  const views = clusterStore.use();
  const up = views.filter((v) => v.status && !v.status.crashed).length;
  const leader = currentLeader(views);
  const healthy = leader && up > views.length / 2;
  return (
    <NavLink
      to="/cluster"
      className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${healthy ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}
    >
      <span className={`h-2 w-2 rounded-full ${healthy ? "bg-emerald-500" : "animate-pulse bg-rose-500"}`} />
      {leader ? `leader ${leader}` : "electing…"} · {up}/{views.length || "?"} up
    </NavLink>
  );
}
