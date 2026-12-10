import type { DatabaseSync } from "node:sqlite";
import type {
  Book,
  BookInput,
  Command,
  CommandResult,
  Envelope,
  Loan,
  PublicUser,
  Role,
} from "@raft-library/shared";
import type { LogEntry } from "../raft/types.ts";

export const NOOP_DATA = JSON.stringify({ requestId: "", timestamp: 0, command: { type: "noop" } } satisfies Envelope);

export interface UserRecord extends PublicUser {
  passwordHash: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

class CommandError extends Error {
  constructor(
    readonly code: "not_found" | "conflict" | "invalid" | "forbidden",
    message: string,
  ) {
    super(message);
  }
}

/**
 * The replicated state machine: the library's data, stored in SQLite.
 *
 * `apply` runs each committed log entry inside one transaction that also
 * records the entry's index as applied and stores the command's result under
 * its request id. So an entry is applied exactly once even across crashes,
 * and a client retry with the same request id gets the original result back
 * instead of borrowing a second copy.
 */
export class LibraryState {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id            TEXT PRIMARY KEY,
        username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name  TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role          TEXT NOT NULL,
        created_at    INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS books (
        id         TEXT PRIMARY KEY,
        title      TEXT NOT NULL,
        author     TEXT NOT NULL,
        isbn       TEXT NOT NULL UNIQUE,
        genre      TEXT NOT NULL,
        year       INTEGER NOT NULL,
        total      INTEGER NOT NULL CHECK (total >= 0),
        available  INTEGER NOT NULL CHECK (available >= 0 AND available <= total)
      );
      CREATE TABLE IF NOT EXISTS loans (
        id          TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL,
        book_id     TEXT NOT NULL,
        borrowed_at INTEGER NOT NULL,
        due_at      INTEGER NOT NULL,
        returned_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS loans_user ON loans (user_id);
      CREATE INDEX IF NOT EXISTS loans_book ON loans (book_id);
      CREATE TABLE IF NOT EXISTS requests (
        request_id TEXT PRIMARY KEY,
        log_index  INTEGER NOT NULL,
        result     TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS state_meta (
        key   TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `);
  }

  // --------------------------------------------------------------- apply

  get lastApplied(): number {
    const row = this.db.prepare("SELECT value FROM state_meta WHERE key = 'last_applied'").get() as
      | { value: number }
      | undefined;
    return row?.value ?? 0;
  }

  /** Apply one committed log entry. Never throws for a bad command: the error becomes the result. */
  apply(entry: LogEntry): CommandResult {
    const env = JSON.parse(entry.data) as Envelope;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let result: CommandResult;
      const previous = env.requestId ? this.lookupRequest(env.requestId) : undefined;
      if (previous) {
        result = previous.result;
      } else {
        result = this.execute(env);
        if (env.requestId) {
          this.db
            .prepare("INSERT INTO requests (request_id, log_index, result) VALUES (?, ?, ?)")
            .run(env.requestId, entry.index, JSON.stringify(result));
        }
      }
      this.setLastApplied(entry.index);
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      // An unexpected failure must still advance last_applied, deterministically
      // on every node, or the replicas would stop agreeing on what was applied.
      const result: CommandResult = { ok: false, code: "invalid", error: `internal error: ${(err as Error).message}` };
      this.db.exec("BEGIN IMMEDIATE");
      if (env.requestId) {
        this.db
          .prepare("INSERT OR IGNORE INTO requests (request_id, log_index, result) VALUES (?, ?, ?)")
          .run(env.requestId, entry.index, JSON.stringify(result));
      }
      this.setLastApplied(entry.index);
      this.db.exec("COMMIT");
      return result;
    }
  }

  /** Result of a request id that was already applied, if any. */
  lookupRequest(requestId: string): { index: number; result: CommandResult } | undefined {
    const row = this.db.prepare("SELECT log_index, result FROM requests WHERE request_id = ?").get(requestId) as
      | { log_index: number; result: string }
      | undefined;
    return row ? { index: row.log_index, result: JSON.parse(row.result) as CommandResult } : undefined;
  }

  private setLastApplied(index: number): void {
    this.db
      .prepare(
        "INSERT INTO state_meta (key, value) VALUES ('last_applied', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(index);
  }

  private execute(env: Envelope): CommandResult {
    try {
      const value = this.run(env.command, env.timestamp);
      return value === undefined ? { ok: true } : { ok: true, value };
    } catch (err) {
      if (err instanceof CommandError) return { ok: false, code: err.code, error: err.message };
      throw err;
    }
  }

  private run(cmd: Command, now: number): unknown {
    switch (cmd.type) {
      case "noop":
        return undefined;

      case "createUser": {
        if (this.userByUsername(cmd.username)) throw new CommandError("conflict", "Username is already taken");
        this.db
          .prepare(
            "INSERT INTO users (id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(cmd.userId, cmd.username, cmd.displayName, cmd.passwordHash, cmd.role, now);
        return this.user(cmd.userId);
      }

      case "setUserRole": {
        const user = this.requireUser(cmd.userId);
        if (user.role === "admin" && cmd.role !== "admin" && this.adminCount() <= 1) {
          throw new CommandError("conflict", "Cannot remove the last admin");
        }
        this.db.prepare("UPDATE users SET role = ? WHERE id = ?").run(cmd.role, cmd.userId);
        return this.user(cmd.userId);
      }

      case "deleteUser": {
        const user = this.requireUser(cmd.userId);
        if (this.activeLoanCount({ userId: user.id }) > 0) {
          throw new CommandError("conflict", "User still has books on loan");
        }
        if (user.role === "admin" && this.adminCount() <= 1) {
          throw new CommandError("conflict", "Cannot delete the last admin");
        }
        this.db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
        return undefined;
      }

      case "createBook": {
        validateBook(cmd.book);
        if (this.bookByIsbn(cmd.book.isbn)) throw new CommandError("conflict", "A book with this ISBN already exists");
        const b = cmd.book;
        this.db
          .prepare(
            "INSERT INTO books (id, title, author, isbn, genre, year, total, available) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(cmd.bookId, b.title, b.author, b.isbn, b.genre, b.year, b.totalCopies, b.totalCopies);
        return this.book(cmd.bookId);
      }

      case "updateBook": {
        validateBook(cmd.book);
        const current = this.requireBook(cmd.bookId);
        const other = this.bookByIsbn(cmd.book.isbn);
        if (other && other.id !== cmd.bookId) throw new CommandError("conflict", "A book with this ISBN already exists");
        const onLoan = current.totalCopies - current.availableCopies;
        if (cmd.book.totalCopies < onLoan) {
          throw new CommandError("conflict", `${onLoan} copies are on loan; total cannot go below that`);
        }
        const b = cmd.book;
        this.db
          .prepare(
            "UPDATE books SET title = ?, author = ?, isbn = ?, genre = ?, year = ?, total = ?, available = ? WHERE id = ?",
          )
          .run(b.title, b.author, b.isbn, b.genre, b.year, b.totalCopies, b.totalCopies - onLoan, cmd.bookId);
        return this.book(cmd.bookId);
      }

      case "deleteBook": {
        this.requireBook(cmd.bookId);
        if (this.activeLoanCount({ bookId: cmd.bookId }) > 0) {
          throw new CommandError("conflict", "Copies of this book are still on loan");
        }
        this.db.prepare("DELETE FROM books WHERE id = ?").run(cmd.bookId);
        return undefined;
      }

      case "borrow": {
        this.requireUser(cmd.userId);
        const book = this.requireBook(cmd.bookId);
        // Concurrent borrows are ordered by the log, so this check is enough to
        // prevent double booking: no locks needed.
        if (book.availableCopies <= 0) throw new CommandError("conflict", "No copies available");
        const already = this.db
          .prepare("SELECT 1 FROM loans WHERE user_id = ? AND book_id = ? AND returned_at IS NULL")
          .get(cmd.userId, cmd.bookId);
        if (already) throw new CommandError("conflict", "You already have this book on loan");
        if (cmd.loanDays < 1 || cmd.loanDays > 60) throw new CommandError("invalid", "Loan length must be 1-60 days");
        this.db.prepare("UPDATE books SET available = available - 1 WHERE id = ?").run(cmd.bookId);
        this.db
          .prepare("INSERT INTO loans (id, user_id, book_id, borrowed_at, due_at, returned_at) VALUES (?, ?, ?, ?, ?, NULL)")
          .run(cmd.loanId, cmd.userId, cmd.bookId, now, now + cmd.loanDays * DAY_MS);
        return this.loan(cmd.loanId);
      }

      case "return": {
        const loan = this.loan(cmd.loanId);
        if (!loan) throw new CommandError("not_found", "Loan not found");
        const actor = this.requireUser(cmd.userId);
        if (loan.userId !== actor.id && actor.role !== "admin") {
          throw new CommandError("forbidden", "This loan belongs to someone else");
        }
        if (loan.returnedAt !== null) throw new CommandError("conflict", "This loan was already returned");
        this.db.prepare("UPDATE loans SET returned_at = ? WHERE id = ?").run(now, cmd.loanId);
        // The book may have been deleted in the meantime only if no loans were
        // active, so it still exists here.
        this.db.prepare("UPDATE books SET available = available + 1 WHERE id = ?").run(loan.bookId);
        return this.loan(cmd.loanId);
      }
    }
  }

  // ---------------------------------------------------------------- reads

  user(id: string): PublicUser | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    return row ? toPublicUser(row) : undefined;
  }

  userByUsername(username: string): UserRecord | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined;
    return row ? { ...toPublicUser(row), passwordHash: row.password_hash } : undefined;
  }

  users(): (PublicUser & { activeLoans: number })[] {
    const rows = this.db
      .prepare(
        `SELECT u.*, (SELECT COUNT(*) FROM loans l WHERE l.user_id = u.id AND l.returned_at IS NULL) AS active
         FROM users u ORDER BY u.created_at, u.username`,
      )
      .all() as unknown as (UserRow & { active: number })[];
    return rows.map((r) => ({ ...toPublicUser(r), activeLoans: r.active }));
  }

  userCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }

  book(id: string): Book | undefined {
    const row = this.db.prepare("SELECT * FROM books WHERE id = ?").get(id) as BookRow | undefined;
    return row ? toBook(row) : undefined;
  }

  bookByIsbn(isbn: string): Book | undefined {
    const row = this.db.prepare("SELECT * FROM books WHERE isbn = ?").get(isbn) as BookRow | undefined;
    return row ? toBook(row) : undefined;
  }

  /** Search by free text (title, author, ISBN, genre) and/or exact genre. */
  books(opts: { q?: string; genre?: string } = {}): Book[] {
    const where: string[] = [];
    const params: string[] = [];
    if (opts.q?.trim()) {
      where.push("(title LIKE ? OR author LIKE ? OR isbn LIKE ? OR genre LIKE ?)");
      const like = `%${opts.q.trim()}%`;
      params.push(like, like, like, like);
    }
    if (opts.genre) {
      where.push("genre = ?");
      params.push(opts.genre);
    }
    const sql = `SELECT * FROM books ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY title`;
    return (this.db.prepare(sql).all(...params) as unknown as BookRow[]).map(toBook);
  }

  genres(): string[] {
    return (this.db.prepare("SELECT DISTINCT genre FROM books ORDER BY genre").all() as { genre: string }[]).map(
      (r) => r.genre,
    );
  }

  loan(id: string): Loan | undefined {
    const row = this.db.prepare(`${LOAN_SELECT} WHERE l.id = ?`).get(id) as LoanRow | undefined;
    return row ? toLoan(row) : undefined;
  }

  loansForUser(userId: string): Loan[] {
    return (this.db.prepare(`${LOAN_SELECT} WHERE l.user_id = ? ORDER BY l.borrowed_at DESC`).all(userId) as unknown as LoanRow[]).map(
      toLoan,
    );
  }

  activeLoans(): (Loan & { username: string })[] {
    const rows = this.db
      .prepare(
        `${LOAN_SELECT.replace("FROM loans l", ", u.username AS username FROM loans l LEFT JOIN users u ON u.id = l.user_id")}
         WHERE l.returned_at IS NULL ORDER BY l.due_at`,
      )
      .all() as unknown as (LoanRow & { username: string })[];
    return rows.map((r) => ({ ...toLoan(r), username: r.username }));
  }

  /** Small summary used by the dashboard to show replicas converging. */
  summary(): { users: number; books: number; copies: number; available: number; activeLoans: number; totalLoans: number } {
    const b = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS t, COALESCE(SUM(available),0) AS a FROM books").get() as {
      n: number;
      t: number;
      a: number;
    };
    const l = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN returned_at IS NULL THEN 1 ELSE 0 END),0) AS active FROM loans")
      .get() as { n: number; active: number };
    return { users: this.userCount(), books: b.n, copies: b.t, available: b.a, activeLoans: l.active, totalLoans: l.n };
  }

  private requireUser(id: string): PublicUser {
    const u = this.user(id);
    if (!u) throw new CommandError("not_found", "User not found");
    return u;
  }

  private requireBook(id: string): Book {
    const b = this.book(id);
    if (!b) throw new CommandError("not_found", "Book not found");
    return b;
  }

  private adminCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as { n: number }).n;
  }

  private activeLoanCount(by: { userId?: string; bookId?: string }): number {
    const [col, val] = by.userId ? ["user_id", by.userId] : ["book_id", by.bookId!];
    return (
      this.db.prepare(`SELECT COUNT(*) AS n FROM loans WHERE ${col} = ? AND returned_at IS NULL`).get(val) as { n: number }
    ).n;
  }
}

function validateBook(b: BookInput): void {
  const fail = (msg: string) => {
    throw new CommandError("invalid", msg);
  };
  if (!b.title?.trim()) fail("Title is required");
  if (!b.author?.trim()) fail("Author is required");
  if (!b.isbn?.trim()) fail("ISBN is required");
  if (!b.genre?.trim()) fail("Genre is required");
  if (!Number.isInteger(b.year)) fail("Year must be a whole number");
  if (!Number.isInteger(b.totalCopies) || b.totalCopies < 0 || b.totalCopies > 1000) {
    fail("Total copies must be between 0 and 1000");
  }
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  created_at: number;
}

interface BookRow {
  id: string;
  title: string;
  author: string;
  isbn: string;
  genre: string;
  year: number;
  total: number;
  available: number;
}

interface LoanRow {
  id: string;
  user_id: string;
  book_id: string;
  title: string | null;
  author: string | null;
  borrowed_at: number;
  due_at: number;
  returned_at: number | null;
}

const LOAN_SELECT = `SELECT l.id, l.user_id, l.book_id, b.title AS title, b.author AS author,
  l.borrowed_at, l.due_at, l.returned_at FROM loans l LEFT JOIN books b ON b.id = l.book_id`;

function toPublicUser(r: UserRow): PublicUser {
  return { id: r.id, username: r.username, displayName: r.display_name, role: r.role, createdAt: r.created_at };
}

function toBook(r: BookRow): Book {
  return {
    id: r.id,
    title: r.title,
    author: r.author,
    isbn: r.isbn,
    genre: r.genre,
    year: r.year,
    totalCopies: r.total,
    availableCopies: r.available,
  };
}

function toLoan(r: LoanRow): Loan {
  return {
    id: r.id,
    userId: r.user_id,
    bookId: r.book_id,
    bookTitle: r.title ?? "(deleted book)",
    bookAuthor: r.author ?? "",
    borrowedAt: r.borrowed_at,
    dueAt: r.due_at,
    returnedAt: r.returned_at,
  };
}
