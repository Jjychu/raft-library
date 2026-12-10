export interface NodeConfig {
  id: string;
  port: number;
  host: string;
  /** Every node, including this one. */
  nodes: { id: string; internalUrl: string; publicUrl: string }[];
  dataDir: string;
  secret: string;
  adminPassword: string;
  tickMs: number;
  electionTicks: number;
  heartbeatTicks: number;
  chaos: boolean;
  seed: boolean;
  staticDir: string | null;
}

/**
 * Parse a list like "n1=http://n1:8001,n2=http://n2:8002".
 */
function parseNodeList(value: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of value.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq < 1) throw new Error(`bad node entry "${part}", expected id=url`);
    out.set(part.slice(0, eq), part.slice(eq + 1).replace(/\/$/, ""));
  }
  return out;
}

/**
 * Configuration comes from environment variables:
 *
 *   NODE_ID         this node's id, e.g. n1
 *   NODES           id=url for every node, as other nodes reach it
 *   PUBLIC_NODES    id=url as the browser reaches each node (defaults to NODES)
 *   PORT, HOST      where to listen (default 8001, 0.0.0.0)
 *   DATA_DIR        where the SQLite file lives (default ./data)
 *   CLUSTER_SECRET  shared secret for node-to-node calls and session tokens
 *   ADMIN_PASSWORD  password for the seeded "admin" account
 *   TICK_MS         Raft tick length (default 50ms; election timeout 10-20 ticks)
 *   CHAOS           "1" to enable the crash/partition controls
 *   SEED            "0" to skip loading the starter catalogue
 *   STATIC_DIR      built web app to serve (optional)
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): NodeConfig {
  const id = env.NODE_ID;
  if (!id) throw new Error("NODE_ID is required");
  const internal = parseNodeList(env.NODES ?? "");
  if (!internal.has(id)) throw new Error(`NODES must include this node (${id})`);
  const pub = env.PUBLIC_NODES ? parseNodeList(env.PUBLIC_NODES) : internal;
  const secret = env.CLUSTER_SECRET ?? "dev-secret-change-me";
  if (secret === "dev-secret-change-me") {
    console.warn(`[${id}] CLUSTER_SECRET not set; using an insecure development default`);
  }
  return {
    id,
    port: Number(env.PORT ?? 8001),
    host: env.HOST ?? "0.0.0.0",
    nodes: [...internal].map(([nid, url]) => ({ id: nid, internalUrl: url, publicUrl: pub.get(nid) ?? url })),
    dataDir: env.DATA_DIR ?? "./data",
    secret,
    adminPassword: env.ADMIN_PASSWORD ?? "admin",
    tickMs: Number(env.TICK_MS ?? 50),
    electionTicks: Number(env.ELECTION_TICKS ?? 10),
    heartbeatTicks: Number(env.HEARTBEAT_TICKS ?? 2),
    chaos: env.CHAOS === "1" || env.CHAOS === "true",
    seed: env.SEED !== "0",
    staticDir: env.STATIC_DIR ?? null,
  };
}
