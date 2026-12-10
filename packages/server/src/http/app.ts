import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import {
  APPLIED_INDEX_HEADER,
  MIN_INDEX_HEADER,
  SERVED_BY_HEADER,
  type BookInput,
  type ClusterConfig,
  type Command,
  type Envelope,
  type PublicUser,
  type Role,
  type WriteResponse,
} from "@raft-library/shared";
import { ClusterNode, HttpError } from "../cluster.ts";
import { hashPassword, signToken, verifyPassword, verifyToken } from "../library/auth.ts";
import type { Message } from "../raft/types.ts";

const STATUS_FOR_CODE = { not_found: 404, conflict: 409, invalid: 400, forbidden: 403 } as const;

export function buildApp(node: ClusterNode) {
  const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
  const cfg = node.config;

  void app.register(cors, {
    origin: true,
    exposedHeaders: [SERVED_BY_HEADER, APPLIED_INDEX_HEADER],
    allowedHeaders: ["content-type", "authorization", MIN_INDEX_HEADER, "x-consistency"],
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  });

  app.addHook("onSend", async (_req, reply) => {
    reply.header(SERVED_BY_HEADER, node.id);
    reply.header(APPLIED_INDEX_HEADER, String(node.state.lastApplied));
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.status).send({ error: err.message, servedBy: node.id, ...err.extra });
    }
    const e = err as { statusCode?: number; message: string };
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: e.message, servedBy: node.id });
    console.error(err);
    return reply.status(500).send({ error: "internal error", servedBy: node.id });
  });

  // ------------------------------------------------------------- helpers

  /** Wait until this replica is fresh enough for the client (see readBarrier). */
  async function barrier(req: FastifyRequest): Promise<void> {
    const minIndex = Number(req.headers[MIN_INDEX_HEADER] ?? 0) || 0;
    const strict = req.headers["x-consistency"] === "strict";
    await node.readBarrier({ minIndex, strict });
  }

  function currentUser(req: FastifyRequest): PublicUser {
    const auth = req.headers.authorization;
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    const uid = token ? verifyToken(token, cfg.secret) : null;
    if (!uid) throw new HttpError(401, "Please log in");
    const user = node.state.user(uid);
    if (!user) throw new HttpError(401, "Account not found on this replica; log in again");
    return user;
  }

  function requireAdmin(req: FastifyRequest): PublicUser {
    const user = currentUser(req);
    if (user.role !== "admin") throw new HttpError(403, "Admins only");
    return user;
  }

  async function commit<T = unknown>(
    reply: FastifyReply,
    requestId: unknown,
    command: Command,
  ): Promise<WriteResponse<T>> {
    const env: Envelope = {
      requestId: typeof requestId === "string" && requestId.length > 0 && requestId.length <= 100 ? requestId : randomUUID(),
      timestamp: Date.now(),
      command,
    };
    const out = await node.write(env);
    const body: WriteResponse<T> = {
      ok: out.result.ok,
      index: out.index,
      servedBy: node.id,
      leader: out.leader,
    };
    if (out.result.ok) {
      body.value = out.result.value as T;
    } else {
      body.error = out.result.error;
      reply.status(STATUS_FOR_CODE[out.result.code]);
    }
    return body;
  }

  // ------------------------------------------------------------ internal

  app.post("/internal/raft", async (req) => {
    node.checkInternal(req.headers["x-cluster-secret"] as string | undefined);
    const { from, messages } = req.body as { from: string; messages: Message[] };
    node.receive(from, messages);
    return { ok: true };
  });

  app.post("/internal/propose", async (req) => {
    node.checkInternal(req.headers["x-cluster-secret"] as string | undefined);
    return node.proposeLocal(req.body as Envelope);
  });

  app.get("/internal/read-index", async (req) => {
    node.checkInternal(req.headers["x-cluster-secret"] as string | undefined);
    if (node.crashed) throw new HttpError(503, "node is down");
    return { index: await node.readIndex() };
  });

  // -------------------------------------------------------------- cluster

  app.get("/api/config", async (): Promise<ClusterConfig> => ({
    self: node.id,
    nodes: cfg.nodes.map((n) => ({ id: n.id, url: n.publicUrl })),
    chaosEnabled: cfg.chaos,
  }));

  app.get("/api/status", async () => node.status());

  /** Raw view of this replica's data, for the dashboard's convergence panel. Ignores consistency. */
  app.get("/api/replica", async () => {
    if (node.crashed) throw new HttpError(503, "node is down");
    return {
      node: node.id,
      appliedIndex: node.state.lastApplied,
      summary: node.state.summary(),
      books: node.state.books().map((b) => ({ id: b.id, title: b.title, available: b.availableCopies, total: b.totalCopies })),
    };
  });

  const chaosGuard = () => {
    if (!cfg.chaos) throw new HttpError(404, "chaos controls are disabled (set CHAOS=1)");
  };
  app.post("/api/chaos/crash", async () => {
    chaosGuard();
    node.crash();
    return node.status();
  });
  app.post("/api/chaos/restart", async () => {
    chaosGuard();
    node.restart();
    return node.status();
  });
  app.put("/api/chaos/partition", async (req) => {
    chaosGuard();
    const { blocked } = req.body as { blocked: string[] };
    node.setBlocked(Array.isArray(blocked) ? blocked : []);
    return node.status();
  });

  /** Commit an empty command, so the dashboard can show log entries flowing. */
  app.post("/api/demo/write", async (req, reply) => {
    chaosGuard();
    const { requestId } = (req.body ?? {}) as { requestId?: string };
    return commit(reply, `demo:${typeof requestId === "string" ? requestId : randomUUID()}`, { type: "noop" });
  });

  // ----------------------------------------------------------------- auth

  app.post("/api/auth/register", async (req, reply) => {
    const { username, displayName, password, requestId } = (req.body ?? {}) as Record<string, string>;
    if (!username || !/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      throw new HttpError(400, "Username must be 3-32 letters, digits, dots, dashes or underscores");
    }
    if (!password || password.length < 6) throw new HttpError(400, "Password must be at least 6 characters");
    const res = await commit<PublicUser>(reply, requestId, {
      type: "createUser",
      userId: randomUUID(),
      username,
      displayName: displayName?.trim() || username,
      passwordHash: hashPassword(password),
      role: "member",
    });
    if (res.ok && res.value) return { ...res, token: signToken(res.value.id, cfg.secret) };
    return res;
  });

  app.post("/api/auth/login", async (req) => {
    await barrier(req);
    const { username, password } = (req.body ?? {}) as Record<string, string>;
    const user = username ? node.state.userByUsername(username) : undefined;
    if (!user || !password || !verifyPassword(password, user.passwordHash)) {
      throw new HttpError(401, "Wrong username or password");
    }
    const { passwordHash: _omit, ...pub } = user;
    return { user: pub, token: signToken(user.id, cfg.secret), servedBy: node.id };
  });

  app.get("/api/me", async (req) => {
    await barrier(req);
    return currentUser(req);
  });

  // ---------------------------------------------------------------- books

  app.get("/api/books", async (req) => {
    await barrier(req);
    const { q, genre } = req.query as { q?: string; genre?: string };
    return node.state.books({ q, genre });
  });

  app.get("/api/genres", async (req) => {
    await barrier(req);
    return node.state.genres();
  });

  app.get("/api/books/:id", async (req) => {
    await barrier(req);
    const book = node.state.book((req.params as { id: string }).id);
    if (!book) throw new HttpError(404, "Book not found");
    return book;
  });

  app.post("/api/books/:id/borrow", async (req, reply) => {
    await barrier(req);
    const user = currentUser(req);
    const { requestId, loanDays } = (req.body ?? {}) as { requestId?: string; loanDays?: number };
    return commit(reply, requestId, {
      type: "borrow",
      loanId: randomUUID(),
      userId: user.id,
      bookId: (req.params as { id: string }).id,
      loanDays: Number.isInteger(loanDays) ? loanDays! : 14,
    });
  });

  app.post("/api/loans/:id/return", async (req, reply) => {
    await barrier(req);
    const user = currentUser(req);
    const { requestId } = (req.body ?? {}) as { requestId?: string };
    return commit(reply, requestId, { type: "return", loanId: (req.params as { id: string }).id, userId: user.id });
  });

  app.get("/api/me/loans", async (req) => {
    await barrier(req);
    const user = currentUser(req);
    return node.state.loansForUser(user.id);
  });

  // ---------------------------------------------------------------- admin

  app.post("/api/admin/books", async (req, reply) => {
    await barrier(req);
    requireAdmin(req);
    const { requestId, ...book } = (req.body ?? {}) as BookInput & { requestId?: string };
    return commit(reply, requestId, { type: "createBook", bookId: randomUUID(), book: cleanBook(book) });
  });

  app.put("/api/admin/books/:id", async (req, reply) => {
    await barrier(req);
    requireAdmin(req);
    const { requestId, ...book } = (req.body ?? {}) as BookInput & { requestId?: string };
    return commit(reply, requestId, { type: "updateBook", bookId: (req.params as { id: string }).id, book: cleanBook(book) });
  });

  app.delete("/api/admin/books/:id", async (req, reply) => {
    await barrier(req);
    requireAdmin(req);
    const { requestId } = (req.query ?? {}) as { requestId?: string };
    return commit(reply, requestId, { type: "deleteBook", bookId: (req.params as { id: string }).id });
  });

  app.get("/api/admin/users", async (req) => {
    await barrier(req);
    requireAdmin(req);
    return node.state.users();
  });

  app.put("/api/admin/users/:id/role", async (req, reply) => {
    await barrier(req);
    requireAdmin(req);
    const { role, requestId } = (req.body ?? {}) as { role?: Role; requestId?: string };
    if (role !== "admin" && role !== "member") throw new HttpError(400, "role must be admin or member");
    return commit(reply, requestId, { type: "setUserRole", userId: (req.params as { id: string }).id, role });
  });

  app.delete("/api/admin/users/:id", async (req, reply) => {
    await barrier(req);
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    if (id === admin.id) throw new HttpError(400, "You cannot delete your own account");
    const { requestId } = (req.query ?? {}) as { requestId?: string };
    return commit(reply, requestId, { type: "deleteUser", userId: id });
  });

  app.get("/api/admin/loans", async (req) => {
    await barrier(req);
    requireAdmin(req);
    return node.state.activeLoans();
  });

  // --------------------------------------------------------------- web app

  if (cfg.staticDir && existsSync(cfg.staticDir)) {
    void app.register(fastifyStatic, { root: cfg.staticDir, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api") && !req.url.startsWith("/internal")) {
        return reply.sendFile("index.html");
      }
      return reply.status(404).send({ error: "not found" });
    });
  }

  return app;
}

function cleanBook(b: Partial<BookInput>): BookInput {
  return {
    title: String(b.title ?? "").trim(),
    author: String(b.author ?? "").trim(),
    isbn: String(b.isbn ?? "").replace(/[\s-]/g, ""),
    genre: String(b.genre ?? "").trim(),
    year: Number(b.year),
    totalCopies: Number(b.totalCopies),
  };
}
