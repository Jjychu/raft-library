// End-to-end test against a real 5-process cluster on localhost.
// Run with: npm run test:e2e
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NodeStatus, WriteResponse } from "@raft-library/shared";

const BASE = 9101;
const SIZE = 5;
const urls = Array.from({ length: SIZE }, (_, i) => `http://127.0.0.1:${BASE + i}`);
const dataDir = mkdtempSync(join(tmpdir(), "raft-library-e2e-"));
let proc: ChildProcess;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function json<T>(url: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: (await res.json()) as T };
}

async function statuses(): Promise<NodeStatus[]> {
  const out = await Promise.all(urls.map((u) => json<NodeStatus>(`${u}/api/status`).then((r) => r.body).catch(() => null)));
  return out.filter((s): s is NodeStatus => s !== null);
}

async function leaderUrl(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const s = (await statuses()).find((x) => x.role === "leader" && !x.crashed);
    if (s) return urls[Number(s.id.slice(1)) - 1]!;
    await sleep(100);
  }
  throw new Error("no leader");
}

/** A client that retries on 503 with the same request id, like the web app does. */
async function write<T>(path: string, body: Record<string, unknown>, token: string, via: string): Promise<{ status: number; body: WriteResponse<T> }> {
  const requestId = crypto.randomUUID();
  for (let attempt = 0; attempt < 20; attempt++) {
    const target = attempt === 0 ? via : urls[attempt % SIZE]!;
    try {
      const r = await json<WriteResponse<T>>(`${target}${path}`, {
        method: "POST",
        body: JSON.stringify({ ...body, requestId }),
        headers: { authorization: `Bearer ${token}` },
      });
      if (r.status !== 503) return r;
    } catch {
      /* node down; try another */
    }
    await sleep(200);
  }
  throw new Error("write never succeeded");
}

beforeAll(async () => {
  proc = spawn(process.execPath, ["--import", "tsx", "scripts/cluster.ts", String(SIZE)], {
    cwd: resolve(import.meta.dirname, "../../.."),
    env: { ...process.env, BASE_PORT: String(BASE), DATA_DIR: dataDir, CHAOS: "1", ADMIN_PASSWORD: "admin-pass", STATIC_DIR: "/nonexistent" },
    stdio: "ignore",
  });
  // Wait for an elected leader and the seeded catalogue on every node.
  for (let i = 0; i < 200; i++) {
    const s = await statuses();
    if (s.length === SIZE && s.some((x) => x.role === "leader") && s.every((x) => x.lastApplied >= 26)) return;
    await sleep(100);
  }
  throw new Error("cluster did not start");
});

afterAll(async () => {
  proc?.kill("SIGTERM");
  await sleep(500);
  rmSync(dataDir, { recursive: true, force: true });
});

describe("5-node cluster", () => {
  it("never double-books while the leader crashes mid-burst", async () => {
    const admin = await json<{ token: string }>(`${urls[0]}/api/auth/login`, {
      method: "POST",
      body: JSON.stringify({ username: "admin", password: "admin-pass" }),
    });
    expect(admin.status).toBe(200);
    const created = await write<{ id: string }>(
      "/api/admin/books",
      { title: "Raft Paper", author: "Ongaro", isbn: "raft-1", genre: "Computer Science", year: 2014, totalCopies: 3 },
      admin.body.token,
      urls[1]!,
    );
    expect(created.body.ok).toBe(true);
    const bookId = created.body.value!.id;

    const users = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const r = await json<{ token: string; index: number }>(`${urls[i % SIZE]}/api/auth/register`, {
          method: "POST",
          body: JSON.stringify({ username: `reader${i}`, password: "password1", requestId: `reg-${i}` }),
        });
        expect(r.status).toBe(200);
        return r.body;
      }),
    );

    const leader = await leaderUrl();
    const others = urls.filter((u) => u !== leader);
    const borrows = users.map((u, i) =>
      sleep(i * 40).then(() => write(`/api/books/${bookId}/borrow`, {}, u.token, others[i % others.length]!)),
    );
    await sleep(150);
    await json(`${leader}/api/chaos/crash`, { method: "POST" });
    const results = await Promise.all(borrows);
    await json(`${leader}/api/chaos/restart`, { method: "POST" });

    const ok = results.filter((r) => r.body.ok);
    const conflicts = results.filter((r) => r.status === 409);
    expect(ok).toHaveLength(3);
    expect(conflicts).toHaveLength(9);

    // Every replica converges on the same answer, including the restarted one.
    const maxIndex = Math.max(...results.map((r) => r.body.index));
    for (const u of urls) {
      const book = await json<{ availableCopies: number }>(`${u}/api/books/${bookId}`, {
        headers: { "x-min-index": String(maxIndex) },
      });
      expect(book.status).toBe(200);
      expect(book.body.availableCopies).toBe(0);
    }
  });

  it("keeps serving writes on the majority side of a partition and heals", async () => {
    const leader = await leaderUrl();
    const leaderId = `n${urls.indexOf(leader) + 1}`;
    const all = urls.map((_, i) => `n${i + 1}`);
    // Isolate the leader and one follower from the other three.
    const minority = [leaderId, all.find((id) => id !== leaderId)!];
    const majority = all.filter((id) => !minority.includes(id));
    for (const [i, u] of urls.entries()) {
      const id = `n${i + 1}`;
      const blocked = minority.includes(id) ? majority : minority;
      await json(`${u}/api/chaos/partition`, { method: "PUT", body: JSON.stringify({ blocked }) });
    }
    const majorityUrl = urls[Number(majority[0]!.slice(1)) - 1]!;
    const minorityUrl = urls[Number(minority[1]!.slice(1)) - 1]!;

    const reg = await json<{ ok: boolean; index: number }>(`${majorityUrl}/api/auth/register`, {
      method: "POST",
      body: JSON.stringify({ username: "partitioned", password: "password1", requestId: "reg-part" }),
    });
    expect(reg.body.ok).toBe(true);

    // The minority cannot commit, and cannot serve a strict (linearizable) read.
    const minorityWrite = await json(`${minorityUrl}/api/auth/register`, {
      method: "POST",
      body: JSON.stringify({ username: "lost", password: "password1", requestId: "reg-lost" }),
    });
    expect(minorityWrite.status).toBe(503);
    const strict = await json(`${minorityUrl}/api/books`, { headers: { "x-consistency": "strict" } });
    expect(strict.status).toBe(503);

    for (const u of urls) await json(`${u}/api/chaos/partition`, { method: "PUT", body: JSON.stringify({ blocked: [] }) });
    await sleep(1500);
    const s = await statuses();
    expect(new Set(s.map((x) => x.leader)).size).toBe(1);
    expect(new Set(s.map((x) => x.lastApplied)).size).toBe(1);
    const login = await json(`${minorityUrl}/api/auth/login`, {
      method: "POST",
      body: JSON.stringify({ username: "partitioned", password: "password1" }),
      headers: { "x-min-index": String(reg.body.index) },
    });
    expect(login.status).toBe(200);
  });
});
