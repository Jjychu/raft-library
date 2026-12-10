import { ClusterNode } from "./cluster.ts";
import { loadConfig } from "./config.ts";
import { buildApp } from "./http/app.ts";

const config = loadConfig();
const node = new ClusterNode(config);
const app = buildApp(node);

await app.listen({ port: config.port, host: config.host });
node.start();
console.log(
  `[${config.id}] listening on ${config.host}:${config.port}; peers: ${config.nodes
    .filter((n) => n.id !== config.id)
    .map((n) => n.id)
    .join(", ")}${config.chaos ? "; chaos controls ON" : ""}`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void app.close().finally(() => {
      node.stop();
      process.exit(0);
    });
  });
}
