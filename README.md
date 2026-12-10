# raft-library

A fault-tolerant library management system built on a from-scratch implementation of the [Raft consensus algorithm](https://raft.github.io/raft.pdf) in TypeScript. Five nodes replicate one log of library operations. You can borrow and return books, run an admin console, and use a live dashboard to crash nodes and partition the network while you watch the cluster recover.

![Cluster dashboard during a 2 | 3 network partition](docs/cluster-partition.png)

*The dashboard during a 2 | 3 partition. The old leader's side (n1, n2) can't win an election, so its pre-votes fail and its term stays at 1. The majority (n3, n4, n5) elected n4 in term 2 and keeps committing writes. The amber cells show the two replicas that are behind.*

## What it does

- **Library:** search the catalogue, borrow and return books, see due dates and history, and log in with a password.
- **Admin console:** add, edit and delete books (copy counts can't drop below the number on loan), promote or demote users, and close loans on a member's behalf. Every admin change is a replicated command.
- **Cluster dashboard:** for each node, its role, term, commit and applied index, replication progress, and recent log entries colored by term. Scenario buttons crash the leader, isolate it or split the cluster. A clickable matrix cuts individual network links, a per-replica data table shows convergence, and a request feed shows which node served each request.

## Architecture

```mermaid
flowchart LR
  B[Browser] -- "reads: any node<br/>(round-robin)" --> F1[Follower]
  B -- "writes: any node" --> F2[Follower]
  F2 -- forwards write --> L[Leader]
  L -- "AppendEntries<br/>(majority = 3 of 5)" --> F1 & F2 & F3[Follower] & F4[Follower]
  subgraph Node
    direction TB
    H[HTTP API<br/>Fastify] --> R[Raft module<br/>tick-driven, deterministic]
    R -- committed entries --> S[State machine<br/>SQLite]
    R --> W[(Raft log + term/vote<br/>SQLite)]
  end
```

Each node runs the same code: an HTTP API, the Raft module, and a library state machine in its own SQLite file.

| Concern | How it works |
| --- | --- |
| Leader election | Raft elections with randomized timeouts and terms. Votes only go to candidates whose log is at least as up to date, so a committed write can never be lost on failover. |
| Disruptive nodes | **Pre-vote:** a node that was partitioned away first checks whether it could win before raising its term, so it can't depose a healthy leader when it reconnects. **Check-quorum:** a leader that can't reach a majority steps down. |
| Writes | Any node accepts a write and forwards it to the leader. The write is acknowledged only after a majority of all 5 nodes has stored the entry and it has been applied. |
| Exactly-once | Each command carries a client request id. Applying an entry, recording its result under that id, and advancing `last_applied` happen in one SQLite transaction. Retries return the original result, and a crash can't apply an entry twice. |
| No double booking | Borrows are serialized by the log. The availability check runs when the entry is applied, so no locks or lock timeouts are needed. |
| Reads | Served by **any** node. In the default *session* mode the client sends the index of its last write (`X-Min-Index`) and the node waits until it has applied that index (read-your-writes). In *strict* mode the node gets a ReadIndex from the leader first, which makes the read linearizable while the follower still does the work. |
| Determinism | IDs, timestamps and password hashes are chosen once by the node that accepts the request, before the command enters the log. Every replica then applies identical bytes. |

### Project layout

```
packages/
  server/src/raft/      Raft: node.ts (election, replication, ReadIndex), storage.ts, types.ts
  server/src/library/   state machine (SQLite), password hashing + tokens, seed catalogue
  server/src/cluster.ts transport, write forwarding, read barriers, chaos controls
  server/src/http/      REST API (Fastify)
  server/test/          simulated-network Raft tests, state machine tests, end-to-end test
  web/                  React + Vite + Tailwind client and dashboard
  shared/               types shared by server and client
```

## Running it

### Docker (recommended)

```bash
docker compose up --build
```

Open http://localhost:8001 (any of ports 8001 to 8005 works) and log in as `admin` / `admin`. Five containers start, elect a leader, and the first leader seeds 24 books.

For real process crashes, on top of the dashboard's simulated ones:

```bash
docker compose kill n3     # SIGKILL the process
docker compose start n3    # it restarts from disk and catches up from the leader
docker compose down -v     # stop and wipe all data
```

### Without Docker

Requires Node.js 22.

```bash
npm install
npm run build                # build the web app (served by every node)
npm run cluster              # 5 nodes on ports 8001-8005, data in ./data
npm run cluster -- 3 --fresh # 3 nodes, wipe data first
```

For frontend development, run `npm run dev:web` (Vite on :5173) alongside `npm run cluster`.

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `NODE_ID` | (required) | This node's id, e.g. `n1` |
| `NODES` | (required) | `id=url` for every node, as nodes reach each other |
| `PUBLIC_NODES` | `NODES` | `id=url` as the browser reaches each node |
| `CLUSTER_SECRET` | dev default | Shared secret for node-to-node calls and session tokens |
| `ADMIN_PASSWORD` | `admin` | Password of the seeded admin account |
| `CHAOS` | off (`1` in compose and `npm run cluster`) | Enables crash, partition and write-load controls |
| `TICK_MS` | `50` | Raft tick. Election timeout is 10 to 20 ticks, heartbeat every 2 |

## Testing

```bash
npm test          # Raft + state machine unit tests (67)
npm run test:e2e  # starts a real 5-process cluster and attacks it
```

- **Simulated network.** The Raft module never touches timers or sockets. Tests drive whole clusters in memory, tick by tick, over a seeded network that delays, drops, reorders and partitions messages.
- **Randomized fault injection.** 40 seeds of random crashes, restarts and partitions with 10% message loss. After every step the tests check Election Safety (at most one leader per term), Log Matching and State Machine Safety. They then heal the cluster and check that no acknowledged write was lost.
- **End-to-end.** Twelve users borrow the last 3 copies of a book while the leader is crashed mid-burst. Exactly 3 borrows succeed and every replica agrees. A 2 | 3 partition then shows the minority can neither commit nor serve strict reads, and the cluster converges after healing.

## Screenshots

| Catalogue | Admin |
| --- | --- |
| ![Catalogue](docs/catalogue.png) | ![Admin](docs/admin.png) |

![Healthy cluster with write load](docs/cluster.png)

## Background

This is a rewrite of a CPSC 559 (Distributed Systems) group project. The original was a leader/follower system using the Bully algorithm. In that design a write could be acknowledged before any follower stored it, and a stale node could win an election and lose committed writes. Raft fixes both by design, and this version proves it with tests instead of a live demo.

## Not implemented (yet)

- Log compaction and snapshots: the log grows without bound.
- Cluster membership changes at runtime.
