import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import type { BookInput, Command, CommandResult } from "@raft-library/shared";
import { LibraryState } from "../src/library/state.ts";
import { hashPassword, signToken, verifyPassword, verifyToken } from "../src/library/auth.ts";

const BOOK: BookInput = { title: "Dune", author: "Frank Herbert", isbn: "9780441172719", genre: "Science Fiction", year: 1965, totalCopies: 1 };

let state: LibraryState;
let index: number;

function apply(command: Command, requestId: string = `r${index + 1}`): CommandResult {
  index++;
  return state.apply({ index, term: 1, data: JSON.stringify({ requestId, timestamp: 1_000_000 + index, command }) });
}

function setup() {
  apply({ type: "createUser", userId: "admin", username: "admin", displayName: "Admin", passwordHash: "x", role: "admin" });
  apply({ type: "createUser", userId: "alice", username: "alice", displayName: "Alice", passwordHash: "x", role: "member" });
  apply({ type: "createUser", userId: "bob", username: "bob", displayName: "Bob", passwordHash: "x", role: "member" });
  apply({ type: "createBook", bookId: "dune", book: BOOK });
}

beforeEach(() => {
  state = new LibraryState(new DatabaseSync(":memory:"));
  index = 0;
  setup();
});

describe("library state machine", () => {
  it("tracks the last applied index durably", () => {
    expect(state.lastApplied).toBe(4);
  });

  it("prevents double booking of the last copy", () => {
    const a = apply({ type: "borrow", loanId: "l1", userId: "alice", bookId: "dune", loanDays: 14 });
    const b = apply({ type: "borrow", loanId: "l2", userId: "bob", bookId: "dune", loanDays: 14 });
    expect(a.ok).toBe(true);
    expect(b).toMatchObject({ ok: false, code: "conflict", error: "No copies available" });
    expect(state.book("dune")!.availableCopies).toBe(0);
  });

  it("makes retries idempotent by request id", () => {
    const first = apply({ type: "borrow", loanId: "l1", userId: "alice", bookId: "dune", loanDays: 14 }, "req-1");
    apply({ type: "updateBook", bookId: "dune", book: { ...BOOK, totalCopies: 3 } });
    // Same request id again (a client retry after a timeout): no second loan.
    const retry = apply({ type: "borrow", loanId: "l1-retry", userId: "alice", bookId: "dune", loanDays: 14 }, "req-1");
    expect(retry).toEqual(first);
    expect(state.loansForUser("alice")).toHaveLength(1);
    expect(state.book("dune")!.availableCopies).toBe(2);
    expect(state.lookupRequest("req-1")?.index).toBe(5);
  });

  it("returns books and restores availability", () => {
    apply({ type: "borrow", loanId: "l1", userId: "alice", bookId: "dune", loanDays: 14 });
    expect(apply({ type: "return", loanId: "l1", userId: "bob" })).toMatchObject({ ok: false, code: "forbidden" });
    expect(apply({ type: "return", loanId: "l1", userId: "alice" }).ok).toBe(true);
    expect(apply({ type: "return", loanId: "l1", userId: "alice" })).toMatchObject({ ok: false, code: "conflict" });
    expect(state.book("dune")!.availableCopies).toBe(1);
    expect(state.loansForUser("alice")[0]!.returnedAt).not.toBeNull();
  });

  it("lets admins return on behalf of a member", () => {
    apply({ type: "borrow", loanId: "l1", userId: "alice", bookId: "dune", loanDays: 14 });
    expect(apply({ type: "return", loanId: "l1", userId: "admin" }).ok).toBe(true);
  });

  it("uses the leader's timestamp so every replica stores the same due date", () => {
    apply({ type: "borrow", loanId: "l1", userId: "alice", bookId: "dune", loanDays: 7 });
    const loan = state.loan("l1")!;
    expect(loan.borrowedAt).toBe(1_000_005);
    expect(loan.dueAt).toBe(1_000_005 + 7 * 24 * 60 * 60 * 1000);
  });

  it("keeps copy counts consistent when admins edit books", () => {
    apply({ type: "updateBook", bookId: "dune", book: { ...BOOK, totalCopies: 3 } });
    apply({ type: "borrow", loanId: "l1", userId: "alice", bookId: "dune", loanDays: 14 });
    apply({ type: "borrow", loanId: "l2", userId: "bob", bookId: "dune", loanDays: 14 });
    expect(apply({ type: "updateBook", bookId: "dune", book: { ...BOOK, totalCopies: 1 } })).toMatchObject({ ok: false });
    expect(apply({ type: "updateBook", bookId: "dune", book: { ...BOOK, totalCopies: 2 } }).ok).toBe(true);
    expect(state.book("dune")!.availableCopies).toBe(0);
    expect(apply({ type: "deleteBook", bookId: "dune" })).toMatchObject({ ok: false, code: "conflict" });
  });

  it("rejects duplicate usernames case-insensitively and duplicate ISBNs", () => {
    const r = apply({ type: "createUser", userId: "a2", username: "ALICE", displayName: "x", passwordHash: "x", role: "member" });
    expect(r).toMatchObject({ ok: false, code: "conflict" });
    expect(apply({ type: "createBook", bookId: "d2", book: BOOK })).toMatchObject({ ok: false, code: "conflict" });
  });

  it("never removes the last admin", () => {
    expect(apply({ type: "setUserRole", userId: "admin", role: "member" })).toMatchObject({ ok: false });
    apply({ type: "setUserRole", userId: "alice", role: "admin" });
    expect(apply({ type: "setUserRole", userId: "admin", role: "member" }).ok).toBe(true);
  });

  it("searches by text and genre", () => {
    apply({ type: "createBook", bookId: "hobbit", book: { ...BOOK, title: "The Hobbit", author: "Tolkien", isbn: "1", genre: "Fantasy" } });
    expect(state.books({ q: "tolk" }).map((b) => b.id)).toEqual(["hobbit"]);
    expect(state.books({ genre: "Science Fiction" }).map((b) => b.id)).toEqual(["dune"]);
    expect(state.genres()).toEqual(["Fantasy", "Science Fiction"]);
  });

  it("validates book input", () => {
    expect(apply({ type: "createBook", bookId: "x", book: { ...BOOK, isbn: "2", title: " " } })).toMatchObject({ ok: false, code: "invalid" });
  });
});

describe("auth helpers", () => {
  it("hashes and verifies passwords", () => {
    const h = hashPassword("hunter22");
    expect(verifyPassword("hunter22", h)).toBe(true);
    expect(verifyPassword("hunter23", h)).toBe(false);
  });

  it("signs and verifies tokens", () => {
    const t = signToken("u1", "secret");
    expect(verifyToken(t, "secret")).toBe("u1");
    expect(verifyToken(t, "other")).toBeNull();
    expect(verifyToken(t.slice(0, -2) + "xx", "secret")).toBeNull();
    expect(verifyToken(signToken("u1", "secret", -1), "secret")).toBeNull();
  });
});
