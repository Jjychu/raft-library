import type { DatabaseSync } from "node:sqlite";
import type { HardState, LogEntry, RaftStorage } from "./types.ts";

/** In-memory storage, used by the simulated-network tests. */
export class MemoryStorage implements RaftStorage {
  private hard: HardState = { term: 0, votedFor: null };
  private log: LogEntry[] = [];

  loadHardState(): HardState {
    return { ...this.hard };
  }

  saveHardState(state: HardState): void {
    this.hard = { ...state };
  }

  lastIndex(): number {
    return this.log.length;
  }

  term(index: number): number | undefined {
    if (index === 0) return 0;
    return this.log[index - 1]?.term;
  }

  entries(from: number, to: number, max = Infinity): LogEntry[] {
    const end = Math.min(to, from + max - 1, this.log.length);
    return this.log.slice(from - 1, end);
  }

  append(entries: LogEntry[]): void {
    for (const e of entries) {
      if (e.index !== this.log.length + 1) {
        throw new Error(`non-contiguous append: got ${e.index}, expected ${this.log.length + 1}`);
      }
      this.log.push(e);
    }
  }

  truncateFrom(index: number): void {
    this.log.length = Math.max(0, index - 1);
  }
}

/** SQLite-backed storage. Shares the node's database file with the library state. */
export class SqliteStorage implements RaftStorage {
  private last: number;
  private readonly stmts;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS raft_log (
        idx  INTEGER PRIMARY KEY,
        term INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS raft_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.stmts = {
      getMeta: db.prepare("SELECT value FROM raft_meta WHERE key = ?"),
      setMeta: db.prepare(
        "INSERT INTO raft_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ),
      last: db.prepare("SELECT MAX(idx) AS idx FROM raft_log"),
      term: db.prepare("SELECT term FROM raft_log WHERE idx = ?"),
      range: db.prepare("SELECT idx, term, data FROM raft_log WHERE idx BETWEEN ? AND ? ORDER BY idx LIMIT ?"),
      insert: db.prepare("INSERT INTO raft_log (idx, term, data) VALUES (?, ?, ?)"),
      truncate: db.prepare("DELETE FROM raft_log WHERE idx >= ?"),
    };
    const row = this.stmts.last.get() as { idx: number | null };
    this.last = row.idx ?? 0;
  }

  loadHardState(): HardState {
    const row = this.stmts.getMeta.get("hard_state") as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as HardState) : { term: 0, votedFor: null };
  }

  saveHardState(state: HardState): void {
    this.stmts.setMeta.run("hard_state", JSON.stringify(state));
  }

  lastIndex(): number {
    return this.last;
  }

  term(index: number): number | undefined {
    if (index === 0) return 0;
    const row = this.stmts.term.get(index) as { term: number } | undefined;
    return row?.term;
  }

  entries(from: number, to: number, max = 1_000_000): LogEntry[] {
    const rows = this.stmts.range.all(from, to, max) as { idx: number; term: number; data: string }[];
    return rows.map((r) => ({ index: r.idx, term: r.term, data: r.data }));
  }

  append(entries: LogEntry[]): void {
    if (entries.length === 0) return;
    this.db.exec("BEGIN");
    try {
      for (const e of entries) {
        if (e.index !== this.last + 1) {
          throw new Error(`non-contiguous append: got ${e.index}, expected ${this.last + 1}`);
        }
        this.stmts.insert.run(e.index, e.term, e.data);
        this.last = e.index;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      const row = this.stmts.last.get() as { idx: number | null };
      this.last = row.idx ?? 0;
      throw err;
    }
  }

  truncateFrom(index: number): void {
    this.stmts.truncate.run(index);
    this.last = Math.min(this.last, index - 1);
  }
}
