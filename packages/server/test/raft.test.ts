import { describe, expect, it } from "vitest";
import { Cluster, rng } from "./sim.ts";
import { RaftNode, NotLeaderError } from "../src/raft/node.ts";
import { MemoryStorage } from "../src/raft/storage.ts";

describe("leader election", () => {
  it("elects exactly one leader in a 5-node cluster", () => {
    const c = new Cluster({ size: 5, seed: 1 });
    c.runUntil(() => c.stableLeader() !== null);
    expect(c.liveLeaders()).toHaveLength(1);
    c.run(200);
    // A healthy cluster keeps its leader: no spurious elections.
    expect(c.liveLeaders()).toHaveLength(1);
    expect(c.leadersByTerm.size).toBe(1);
  });

  it("a single node elects itself", () => {
    const c = new Cluster({ size: 1, seed: 2 });
    c.runUntil(() => c.stableLeader() === "n1");
    c.propose("a");
    expect(c.userEntries("n1")).toEqual(["a"]);
  });

  it("elects a new leader after the leader crashes", () => {
    const c = new Cluster({ size: 5, seed: 3 });
    c.runUntil(() => c.stableLeader() !== null);
    const first = c.stableLeader()!;
    c.crash(first);
    c.runUntil(() => c.stableLeader() !== null && c.stableLeader() !== first);
    expect(c.nodes.get(c.stableLeader()!)!.term).toBeGreaterThan(c.nodes.get(first)!.term);
  });

  it("survives two failures out of five but not three", () => {
    const c = new Cluster({ size: 5, seed: 4 });
    c.runUntil(() => c.stableLeader() !== null);
    const [a, b, d] = c.ids.filter((id) => id !== c.stableLeader());
    c.crash(c.stableLeader()!);
    c.crash(a!);
    c.runUntil(() => c.stableLeader() !== null);
    expect(c.propose("still-works")).toBe(true);
    c.run(50);
    c.crash(b!);
    c.run(300);
    // Two nodes left: nobody can win an election.
    expect(c.liveLeaders()).toHaveLength(0);
    expect(c.userEntries(d!)).toEqual(["still-works"]);
  });

  it("pre-vote stops a rejoining partitioned node from disrupting the leader", () => {
    const c = new Cluster({ size: 5, seed: 5 });
    c.runUntil(() => c.stableLeader() !== null);
    const leader = c.stableLeader()!;
    const loner = c.ids.find((id) => id !== leader)!;
    const term = c.nodes.get(leader)!.term;
    c.partition([loner], c.ids.filter((id) => id !== loner));
    c.run(500);
    // Without pre-vote the loner's term would have climbed with every timeout.
    expect(c.nodes.get(loner)!.term).toBe(term);
    c.heal();
    c.run(200);
    expect(c.stableLeader()).toBe(leader);
    expect(c.nodes.get(leader)!.term).toBe(term);
  });

  it("only votes for candidates with an up-to-date log", () => {
    const c = new Cluster({ size: 3, seed: 6 });
    c.runUntil(() => c.stableLeader() !== null);
    const leader = c.stableLeader()!;
    const [x, y] = c.ids.filter((id) => id !== leader);
    // Cut y off, commit entries with leader + x, then kill the leader.
    c.partition([y!], [leader, x!]);
    for (let i = 0; i < 5; i++) c.propose(`e${i}`);
    c.run(30);
    expect(c.userEntries(x!)).toHaveLength(5);
    c.crash(leader);
    c.heal();
    c.runUntil(() => c.stableLeader() !== null);
    // y is missing committed entries, so only x can have won.
    expect(c.stableLeader()).toBe(x);
    c.run(50);
    expect(c.userEntries(y!)).toEqual(["e0", "e1", "e2", "e3", "e4"]);
  });
});

describe("log replication", () => {
  it("replicates and applies entries on every node", () => {
    const c = new Cluster({ size: 5, seed: 10 });
    c.runUntil(() => c.stableLeader() !== null);
    for (let i = 0; i < 20; i++) c.propose(`cmd${i}`);
    c.run(50);
    for (const id of c.ids) expect(c.userEntries(id)).toHaveLength(20);
    c.checkSafety();
  });

  it("does not commit on the minority side of a partition", () => {
    const c = new Cluster({ size: 5, seed: 11 });
    c.runUntil(() => c.stableLeader() !== null);
    const oldLeader = c.stableLeader()!;
    const minority = [oldLeader, c.ids.find((id) => id !== oldLeader)!];
    const majority = c.ids.filter((id) => !minority.includes(id));
    c.partition(minority, majority);

    // The old leader still thinks it leads for a moment; its write must never commit.
    c.nodes.get(oldLeader)!.propose("lost-write");
    c.runUntil(() => majority.some((id) => c.nodes.get(id)!.role === "leader"));
    const newLeader = majority.find((id) => c.nodes.get(id)!.role === "leader")!;
    c.nodes.get(newLeader)!.propose("kept-write");
    c.run(100);

    // Check quorum: the isolated leader stepped down.
    expect(c.nodes.get(oldLeader)!.role).not.toBe("leader");
    for (const id of c.ids) expect(c.userEntries(id)).not.toContain("lost-write");

    c.heal();
    c.run(200);
    for (const id of c.ids) {
      expect(c.userEntries(id)).toEqual(["kept-write"]);
    }
    c.checkSafety();
  });

  it("catches up a node that was down for a long time", () => {
    const c = new Cluster({ size: 5, seed: 12 });
    c.runUntil(() => c.stableLeader() !== null);
    const leader = c.stableLeader()!;
    const sleeper = c.ids.find((id) => id !== leader)!;
    c.crash(sleeper);
    for (let i = 0; i < 300; i++) c.propose(`x${i}`);
    c.run(50);
    c.restart(sleeper);
    c.run(200);
    expect(c.userEntries(sleeper)).toHaveLength(300);
    c.checkSafety();
  });

  it("keeps applied state across restarts without re-applying", () => {
    const c = new Cluster({ size: 3, seed: 13 });
    c.runUntil(() => c.stableLeader() !== null);
    c.propose("a");
    c.propose("b");
    c.run(30);
    for (const id of c.ids) {
      c.crash(id);
      c.restart(id);
    }
    c.runUntil(() => c.stableLeader() !== null);
    c.propose("c");
    c.run(30);
    for (const id of c.ids) expect(c.userEntries(id)).toEqual(["a", "b", "c"]);
  });

  it("rejects proposals on followers", () => {
    const c = new Cluster({ size: 3, seed: 14 });
    c.runUntil(() => c.stableLeader() !== null);
    const follower = c.ids.find((id) => id !== c.stableLeader())!;
    expect(() => c.nodes.get(follower)!.propose("x")).toThrow(NotLeaderError);
  });
});

describe("ReadIndex", () => {
  it("resolves on the leader after a majority heartbeat", async () => {
    const c = new Cluster({ size: 5, seed: 20 });
    c.runUntil(() => c.stableLeader() !== null);
    c.run(10);
    const leader = c.nodes.get(c.stableLeader()!)!;
    leader.propose("w");
    c.run(10);
    let result: number | null = null;
    void leader.readIndex().then((i) => (result = i));
    c.run(5);
    await Promise.resolve();
    expect(result).toBe(leader.commitIndex);
  });

  it("never resolves on an isolated leader", async () => {
    const c = new Cluster({ size: 5, seed: 21 });
    c.runUntil(() => c.stableLeader() !== null);
    c.run(10);
    const id = c.stableLeader()!;
    const leader = c.nodes.get(id)!;
    c.partition([id], c.ids.filter((x) => x !== id));
    let outcome = "pending";
    leader.readIndex().then(
      () => (outcome = "resolved"),
      () => (outcome = "rejected"),
    );
    c.run(100);
    await Promise.resolve();
    expect(outcome).toBe("rejected");
  });
});

describe("randomized fault injection", () => {
  // Many seeds of crashes, restarts, partitions, drops and delays. Checks
  // Election Safety (in Cluster) and State Machine Safety, then heals the
  // cluster and checks that every acknowledged write survived.
  for (let seed = 100; seed < 140; seed++) {
    it(`stays safe and live (seed ${seed})`, () => {
      const c = new Cluster({ size: 5, seed, dropRate: 0.1, maxDelay: 3 });
      const r = rng(seed * 7919);
      const committed = new Set<string>();
      let n = 0;
      for (let round = 0; round < 60; round++) {
        const action = r();
        if (action < 0.1) {
          const live = c.ids.filter((id) => !c.crashed.has(id));
          if (c.crashed.size < 2 && live.length) c.crash(live[Math.floor(r() * live.length)]!);
        } else if (action < 0.2) {
          const dead = [...c.crashed];
          if (dead.length) c.restart(dead[Math.floor(r() * dead.length)]!);
        } else if (action < 0.27) {
          const shuffled = [...c.ids].sort(() => r() - 0.5);
          const cut = 1 + Math.floor(r() * 4);
          c.partition(shuffled.slice(0, cut), shuffled.slice(cut));
        } else if (action < 0.35) {
          c.heal();
        } else {
          for (const id of c.ids) {
            const node = c.nodes.get(id)!;
            if (!c.crashed.has(id) && node.role === "leader") {
              node.propose(`v${n++}`);
            }
          }
        }
        c.run(5 + Math.floor(r() * 20));
        c.checkSafety();
        // Anything applied on any node counts as acknowledged to a client.
        for (const id of c.ids) for (const d of c.userEntries(id)) committed.add(d);
      }

      c.heal();
      c.dropRate = 0;
      for (const id of [...c.crashed]) c.restart(id);
      c.runUntil(() => c.stableLeader() !== null, 5000);
      c.propose("final");
      c.runUntil(() => c.ids.every((id) => c.userEntries(id).at(-1) === "final"), 5000);
      c.checkSafety();
      for (const id of c.ids) {
        const applied = new Set(c.userEntries(id));
        for (const v of committed) expect(applied.has(v), `${id} lost ${v}`).toBe(true);
      }
    });
  }
});

describe("RaftNode basics", () => {
  it("persists term and vote before answering", () => {
    const storage = new MemoryStorage();
    const sent: unknown[] = [];
    const node = new RaftNode({
      id: "a",
      peers: ["b", "c"],
      storage,
      noopData: "noop",
      send: (m) => sent.push(m),
      apply: () => {},
    });
    node.receive({ type: "vote", from: "b", to: "a", term: 3, lastLogIndex: 0, lastLogTerm: 0 });
    expect(storage.loadHardState()).toEqual({ term: 3, votedFor: "b" });
    expect(sent).toEqual([{ type: "voteResp", from: "a", to: "b", term: 3, granted: true }]);
    // Second candidate in the same term is refused.
    node.receive({ type: "vote", from: "c", to: "a", term: 3, lastLogIndex: 5, lastLogTerm: 2 });
    expect(sent.at(-1)).toMatchObject({ to: "c", granted: false });
  });
});
