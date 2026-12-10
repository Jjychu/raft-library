import { useEffect, useRef, useState } from "react";
import type { NodeStatus } from "@raft-library/shared";
import { getNodes, isChaosEnabled, nodeCall, requestLog, write } from "../lib/api";
import { clusterStore, currentLeader, refreshCluster, type NodeView } from "../lib/cluster";
import { usePoll } from "../lib/store";
import { ErrorBanner, PageTitle } from "../components/ui";

interface ReplicaSummary {
  node: string;
  appliedIndex: number;
  summary: { users: number; books: number; copies: number; available: number; activeLoans: number; totalLoans: number };
}

const TERM_COLORS = ["bg-sky-500", "bg-violet-500", "bg-emerald-500", "bg-amber-500", "bg-rose-500", "bg-teal-500", "bg-fuchsia-500", "bg-lime-600"];
const termColor = (t: number) => TERM_COLORS[t % TERM_COLORS.length]!;

export function ClusterPage() {
  usePoll(() => void refreshCluster(), 400);
  const views = clusterStore.use();
  const chaos = isChaosEnabled();
  const leader = currentLeader(views);
  const leaderStatus = views.find((v) => v.id === leader)?.status ?? null;
  const [error, setError] = useState<string | null>(null);

  async function act(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
    void refreshCluster();
  }

  const ids = getNodes().map((n) => n.id);
  const blockedOf = (id: string) => views.find((v) => v.id === id)?.status?.blockedPeers ?? [];
  const setBlocked = (id: string, blocked: string[]) => nodeCall(id, "PUT", "/api/chaos/partition", { blocked });

  /** Cut or restore the link between two nodes (both directions). */
  async function toggleLink(a: string, b: string) {
    const cut = blockedOf(a).includes(b) || blockedOf(b).includes(a);
    const update = (x: string, y: string) => {
      const cur = new Set(blockedOf(x));
      if (cut) cur.delete(y);
      else cur.add(y);
      return setBlocked(x, [...cur]);
    };
    await act(() => Promise.all([update(a, b), update(b, a)]));
  }

  async function partition(groups: string[][]) {
    await act(() =>
      Promise.all(
        ids.map((id) => {
          const mine = groups.find((g) => g.includes(id)) ?? [id];
          return setBlocked(
            id,
            ids.filter((x) => !mine.includes(x)),
          );
        }),
      ),
    );
  }

  const followers = ids.filter((id) => id !== leader);

  return (
    <div>
      <PageTitle
        title="Cluster"
        subtitle="Live state of every node, polled from each node directly. Crash nodes or cut links and watch Raft elect a leader and repair the logs."
      />
      <ErrorBanner error={error} />

      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Leader" value={leader ?? "none"} tone={leader ? "ok" : "bad"} />
        <Stat label="Term" value={String(leaderStatus?.term ?? Math.max(0, ...views.map((v) => v.status?.term ?? 0)))} />
        <Stat label="Commit index" value={String(leaderStatus?.commitIndex ?? "–")} />
        <Stat
          label="Nodes up"
          value={`${views.filter((v) => v.status && !v.status.crashed).length} / ${views.length}`}
          tone={views.filter((v) => v.status && !v.status.crashed).length > views.length / 2 ? "ok" : "bad"}
        />
        <Stat label="Quorum" value={`${Math.floor(views.length / 2) + 1} of ${views.length}`} />
      </div>

      {chaos && (
        <div className="card mb-5 flex flex-wrap items-center gap-2 p-3">
          <span className="mr-1 text-sm font-medium text-slate-600">Scenarios:</span>
          <button className="btn-danger" disabled={!leader} onClick={() => act(() => nodeCall(leader!, "POST", "/api/chaos/crash"))}>
            Crash the leader
          </button>
          <button className="btn-secondary" disabled={!leader} onClick={() => partition([[leader!], followers])}>
            Isolate the leader
          </button>
          <button className="btn-secondary" disabled={!leader} onClick={() => partition([[leader!, followers[0]!], followers.slice(1)])}>
            Split 2 | 3 (leader in minority)
          </button>
          <button className="btn-secondary" onClick={() => partition([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)])}>
            Split 2 | 2 | 1 (no majority)
          </button>
          <button
            className="btn-primary"
            onClick={() =>
              act(() =>
                Promise.all(
                  ids.flatMap((id) => [
                    setBlocked(id, []),
                    views.find((v) => v.id === id)?.status?.crashed ? nodeCall(id, "POST", "/api/chaos/restart") : Promise.resolve(),
                  ]),
                ),
              )
            }
          >
            Heal everything
          </button>
          <WriteLoad />
        </div>
      )}

      <div className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {views.map((v) => (
          <NodeCard key={v.id} view={v} leaderStatus={leaderStatus} chaos={chaos} act={act} />
        ))}
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        <ConnectivityMatrix ids={ids} views={views} chaos={chaos} onToggle={toggleLink} />
        <ReplicaPanel ids={ids} />
        <RequestFeed />
      </div>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "ok" | "bad" }) {
  return (
    <div className="card px-4 py-3">
      <div className="text-xs uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-1 text-xl font-semibold ${tone === "ok" ? "text-emerald-700" : tone === "bad" ? "text-rose-600" : ""}`}>{value}</div>
    </div>
  );
}

function roleBadge(s: NodeStatus | null) {
  if (!s) return { text: "unreachable", cls: "bg-slate-200 text-slate-600" };
  if (s.crashed) return { text: "crashed", cls: "bg-rose-100 text-rose-700" };
  if (s.role === "leader") return { text: "leader", cls: "bg-amber-100 text-amber-800" };
  if (s.role === "candidate") return { text: "candidate", cls: "bg-violet-100 text-violet-700" };
  return { text: "follower", cls: "bg-sky-100 text-sky-700" };
}

function NodeCard({
  view,
  leaderStatus,
  chaos,
  act,
}: {
  view: NodeView;
  leaderStatus: NodeStatus | null;
  chaos: boolean;
  act: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const s = view.status;
  const badge = roleBadge(s);
  const target = leaderStatus?.lastLogIndex ?? s?.lastLogIndex ?? 0;
  const replicated = leaderStatus?.matchIndex?.[view.id] ?? s?.lastLogIndex ?? 0;
  const lag = s && !s.crashed ? Math.max(0, (leaderStatus?.commitIndex ?? s.commitIndex) - s.lastApplied) : null;
  const isolated = s ? s.blockedPeers.length >= getNodes().length - 1 : false;

  return (
    <div className={`card flex flex-col p-3 ${s?.role === "leader" && !s.crashed ? "ring-2 ring-amber-400" : ""} ${!s || s.crashed ? "opacity-70" : ""}`}>
      <div className="flex items-center justify-between">
        <span className="font-mono text-lg font-semibold">{view.id}</span>
        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${badge.cls}`}>{badge.text}</span>
      </div>
      {s ? (
        <>
          <dl className="mt-2 grid grid-cols-3 gap-1 text-center text-xs">
            <div className="rounded bg-slate-50 py-1">
              <dt className="text-slate-500">term</dt>
              <dd className="font-mono font-semibold">{s.term}</dd>
            </div>
            <div className="rounded bg-slate-50 py-1">
              <dt className="text-slate-500">commit</dt>
              <dd className="font-mono font-semibold">{s.commitIndex}</dd>
            </div>
            <div className="rounded bg-slate-50 py-1">
              <dt className="text-slate-500">applied</dt>
              <dd className="font-mono font-semibold">{s.lastApplied}</dd>
            </div>
          </dl>
          <div className="mt-2 text-xs text-slate-500">
            leader: <b className="text-slate-700">{s.leader ?? "unknown"}</b> · voted: {s.votedFor ?? "–"}
          </div>
          <div className="mt-2">
            <div className="flex justify-between text-xs text-slate-500">
              <span>log {s.lastLogIndex}</span>
              <span>{lag === null ? "down" : lag > 0 ? `${lag} behind` : "in sync"}</span>
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded bg-slate-100">
              <div
                className={`h-full ${lag ? "bg-amber-400" : "bg-emerald-500"}`}
                style={{ width: `${target ? Math.min(100, (Math.min(replicated, s.lastLogIndex) / target) * 100) : 100}%` }}
              />
            </div>
          </div>
          <div className="mt-2 flex flex-wrap gap-0.5" title="Most recent log entries; colour = term">
            {s.recentLog.slice(-12).map((e) => (
              <span
                key={e.index}
                className={`rounded px-1 font-mono text-[10px] text-white ${termColor(e.term)} ${e.index > s.commitIndex ? "opacity-40" : ""}`}
                title={`#${e.index} term ${e.term} ${e.type}${e.index > s.commitIndex ? " (uncommitted)" : ""}`}
              >
                {e.type === "noop" ? "·" : e.type.slice(0, 6)}
              </span>
            ))}
          </div>
          <div className="mt-2 text-xs text-slate-500">
            served {s.stats.reads} reads · {s.stats.writes} writes ({s.stats.forwarded} forwarded)
          </div>
          {s.blockedPeers.length > 0 && <div className="mt-1 text-xs text-rose-600">cut off from {s.blockedPeers.join(", ")}</div>}
          {chaos && (
            <div className="mt-auto flex gap-1 pt-3">
              {s.crashed ? (
                <button className="btn-primary flex-1" onClick={() => act(() => nodeCall(view.id, "POST", "/api/chaos/restart"))}>
                  Restart
                </button>
              ) : (
                <button className="btn-danger flex-1" onClick={() => act(() => nodeCall(view.id, "POST", "/api/chaos/crash"))}>
                  Crash
                </button>
              )}
              <button
                className="btn-secondary flex-1"
                onClick={() =>
                  act(async () => {
                    const others = getNodes().map((n) => n.id).filter((x) => x !== view.id);
                    const statuses = clusterStore.get();
                    await Promise.all([
                      nodeCall(view.id, "PUT", "/api/chaos/partition", { blocked: isolated ? [] : others }),
                      ...others.map((o) => {
                        const cur = new Set(statuses.find((v) => v.id === o)?.status?.blockedPeers ?? []);
                        if (isolated) cur.delete(view.id);
                        else cur.add(view.id);
                        return nodeCall(o, "PUT", "/api/chaos/partition", { blocked: [...cur] }).catch(() => null);
                      }),
                    ]);
                  })
                }
              >
                {isolated ? "Reconnect" : "Isolate"}
              </button>
            </div>
          )}
        </>
      ) : (
        <p className="mt-3 text-xs text-slate-500">Process not reachable. Start it again to rejoin.</p>
      )}
    </div>
  );
}

function ConnectivityMatrix({
  ids,
  views,
  chaos,
  onToggle,
}: {
  ids: string[];
  views: NodeView[];
  chaos: boolean;
  onToggle: (a: string, b: string) => void;
}) {
  const blocked = (a: string, b: string) => {
    const sa = views.find((v) => v.id === a)?.status;
    const sb = views.find((v) => v.id === b)?.status;
    return !!(sa?.blockedPeers.includes(b) || sb?.blockedPeers.includes(a));
  };
  return (
    <section className="card p-4">
      <h2 className="font-medium">Network links</h2>
      <p className="mb-3 text-xs text-slate-500">{chaos ? "Click a cell to cut or restore the link between two nodes." : "Chaos controls are disabled."}</p>
      <table className="mx-auto text-center text-xs">
        <thead>
          <tr>
            <th />
            {ids.map((id) => (
              <th key={id} className="px-1 font-mono">
                {id}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ids.map((a) => (
            <tr key={a}>
              <th className="pr-2 font-mono">{a}</th>
              {ids.map((b) => (
                <td key={b} className="p-0.5">
                  {a === b ? (
                    <div className="h-8 w-8 rounded bg-slate-100" />
                  ) : (
                    <button
                      disabled={!chaos}
                      onClick={() => onToggle(a, b)}
                      className={`h-8 w-8 rounded ${blocked(a, b) ? "bg-rose-400 hover:bg-rose-500" : "bg-emerald-300 hover:bg-emerald-400"}`}
                      title={blocked(a, b) ? `${a} ↮ ${b} cut` : `${a} ↔ ${b} connected`}
                    />
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function ReplicaPanel({ ids }: { ids: string[] }) {
  const [rows, setRows] = useState<Record<string, ReplicaSummary | null>>({});
  usePoll(() => {
    void Promise.all(
      ids.map(async (id) => [id, await nodeCall<ReplicaSummary>(id, "GET", "/api/replica").catch(() => null)] as const),
    ).then((pairs) => setRows(Object.fromEntries(pairs)));
  }, 1000);
  const live = Object.values(rows).filter((r): r is ReplicaSummary => r !== null);
  const newest = live.reduce<ReplicaSummary | null>((a, b) => (!a || b.appliedIndex > a.appliedIndex ? b : a), null);
  const fields = ["appliedIndex", "users", "books", "available", "activeLoans"] as const;
  const val = (r: ReplicaSummary, f: (typeof fields)[number]) => (f === "appliedIndex" ? r.appliedIndex : r.summary[f]);

  return (
    <section className="card p-4">
      <h2 className="font-medium">Replica data</h2>
      <p className="mb-3 text-xs text-slate-500">What each node's own database says right now. Amber cells differ from the most up-to-date replica.</p>
      <table className="w-full text-xs">
        <thead className="text-left text-slate-500">
          <tr>
            <th className="py-1">node</th>
            <th>applied</th>
            <th>users</th>
            <th>books</th>
            <th>copies free</th>
            <th>loans</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {ids.map((id) => {
            const r = rows[id];
            return (
              <tr key={id} className="border-t border-slate-100">
                <td className="py-1">{id}</td>
                {r
                  ? fields.map((f) => (
                      <td key={f} className={newest && val(r, f) !== val(newest, f) ? "bg-amber-100" : ""}>
                        {val(r, f)}
                      </td>
                    ))
                  : fields.map((f) => (
                      <td key={f} className="text-slate-400">
                        –
                      </td>
                    ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function RequestFeed() {
  const log = requestLog.use();
  const counts = new Map<string, number>();
  for (const r of log) if (r.kind === "read") counts.set(r.node, (counts.get(r.node) ?? 0) + 1);
  return (
    <section className="card p-4">
      <h2 className="font-medium">This browser's requests</h2>
      <p className="mb-2 text-xs text-slate-500">
        Reads are spread across nodes:{" "}
        {[...counts].sort().map(([n, c]) => `${n}×${c}`).join(" · ") || "none yet"}
      </p>
      <div className="max-h-72 overflow-y-auto">
        <table className="w-full text-xs">
          <tbody className="font-mono">
            {log.map((r) => (
              <tr key={r.id} className="border-t border-slate-100">
                <td className="py-0.5 pr-1 text-slate-400">{new Date(r.at).toLocaleTimeString()}</td>
                <td className={r.kind === "write" ? "text-indigo-600" : "text-slate-500"}>{r.method}</td>
                <td className="max-w-[9rem] truncate" title={r.path}>
                  {r.path.replace(/\?.*/, "")}
                </td>
                <td>
                  {r.node}
                  {r.leader && r.leader !== r.node ? `→${r.leader}` : ""}
                </td>
                <td className={r.status >= 400 ? "text-rose-600" : "text-emerald-700"}>{r.status}</td>
                <td className="text-right text-slate-400">{r.ms}ms</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Steady stream of harmless writes so the logs visibly move during a demo. */
function WriteLoad() {
  const [on, setOn] = useState(false);
  const [stats, setStats] = useState({ ok: 0, failed: 0 });
  const running = useRef(false);
  useEffect(() => {
    running.current = on;
    if (!on) return;
    let stop = false;
    (async () => {
      while (!stop && running.current) {
        try {
          await write("POST", "/api/demo/write");
          setStats((s) => ({ ...s, ok: s.ok + 1 }));
        } catch {
          setStats((s) => ({ ...s, failed: s.failed + 1 }));
        }
        await new Promise((r) => setTimeout(r, 300));
      }
    })();
    return () => {
      stop = true;
    };
  }, [on]);
  return (
    <span className="ml-auto flex items-center gap-2 text-xs text-slate-600">
      <label className="flex items-center gap-1">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> Write load
      </label>
      {(stats.ok > 0 || stats.failed > 0) && (
        <span>
          {stats.ok} committed{stats.failed ? `, ${stats.failed} failed` : ""}
        </span>
      )}
    </span>
  );
}
