// Run a local cluster as separate processes, one per node.
//
//   npm run cluster            # 5 nodes on ports 8001-8005
//   npm run cluster -- 3       # 3 nodes
//   npm run cluster -- 5 --fresh   # wipe ./data first
//
// Each node keeps its SQLite file in ./data/<id>.db, so stopping and
// restarting the script keeps the library's state.
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const size = Number(args.find((a) => /^\d+$/.test(a)) ?? 5);
const fresh = args.includes("--fresh");
const basePort = Number(process.env.BASE_PORT ?? 8001);
const dataDir = resolve(process.env.DATA_DIR ?? "data");
const webDist = resolve("packages/web/dist");

if (fresh) rmSync(dataDir, { recursive: true, force: true });

const ids = Array.from({ length: size }, (_, i) => `n${i + 1}`);
const nodes = ids.map((id, i) => `${id}=http://127.0.0.1:${basePort + i}`).join(",");
const publicNodes = ids.map((id, i) => `${id}=http://localhost:${basePort + i}`).join(",");
const colors = [31, 32, 33, 34, 35, 36, 91, 92, 93];
const children: ChildProcess[] = [];

ids.forEach((id, i) => {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "packages/server/src/main.ts"], {
    env: {
      ...process.env,
      NODE_ID: id,
      PORT: String(basePort + i),
      NODES: nodes,
      PUBLIC_NODES: publicNodes,
      DATA_DIR: dataDir,
      CHAOS: process.env.CHAOS ?? "1",
      CLUSTER_SECRET: process.env.CLUSTER_SECRET ?? "local-dev-secret",
      STATIC_DIR: process.env.STATIC_DIR ?? webDist,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tag = `\x1b[${colors[i % colors.length]}m${id}\x1b[0m`;
  for (const stream of [child.stdout!, child.stderr!]) {
    let buf = "";
    stream.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const line of lines) console.log(`${tag} | ${line}`);
    });
  }
  child.on("exit", (code) => console.log(`${tag} | exited with code ${code}`));
  children.push(child);
});

console.log(`Started ${size} nodes on ports ${basePort}-${basePort + size - 1}. Ctrl+C to stop.`);
const stop = () => {
  for (const c of children) c.kill("SIGTERM");
  setTimeout(() => process.exit(0), 500);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
