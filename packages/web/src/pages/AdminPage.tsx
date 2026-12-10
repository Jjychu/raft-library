import { useState, type FormEvent } from "react";
import type { Book, BookInput, Loan, PublicUser, WriteResponse } from "@raft-library/shared";
import { read, write } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useAsync } from "../lib/store";
import { ErrorBanner, Notice, PageTitle, WriteInfo, formatDate } from "../components/ui";

type Tab = "books" | "users" | "loans";

export function AdminPage() {
  const [tab, setTab] = useState<Tab>("books");
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<{ what: string; info: WriteResponse } | null>(null);

  /** Run an admin write and report where it committed. */
  async function run(what: string, fn: () => Promise<WriteResponse>): Promise<boolean> {
    setError(null);
    setLast(null);
    try {
      setLast({ what, info: await fn() });
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }

  return (
    <div>
      <PageTitle title="Admin" subtitle="Every change here is a command in the Raft log, replicated to all nodes before it is confirmed.">
        <div className="flex gap-1 rounded-md bg-slate-100 p-1">
          {(["books", "users", "loans"] as const).map((t) => (
            <button
              key={t}
              className={`rounded px-3 py-1.5 text-sm font-medium capitalize ${tab === t ? "bg-white shadow-sm" : "text-slate-500"}`}
              onClick={() => setTab(t)}
            >
              {t === "loans" ? "Active loans" : t}
            </button>
          ))}
        </div>
      </PageTitle>
      <ErrorBanner error={error} />
      {last && (
        <Notice>
          {last.what}. <WriteInfo info={last.info} />
        </Notice>
      )}
      {tab === "books" && <BooksAdmin run={run} />}
      {tab === "users" && <UsersAdmin run={run} />}
      {tab === "loans" && <LoansAdmin run={run} />}
    </div>
  );
}

type Run = (what: string, fn: () => Promise<WriteResponse>) => Promise<boolean>;

const EMPTY: BookInput = { title: "", author: "", isbn: "", genre: "", year: new Date().getFullYear(), totalCopies: 1 };

function BooksAdmin({ run }: { run: Run }) {
  const books = useAsync(() => read<Book[]>("/api/books"), []);
  const [editing, setEditing] = useState<{ id: string | null; book: BookInput } | null>(null);
  const [filter, setFilter] = useState("");

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const { id, book } = editing;
    const ok = await run(id ? `Updated "${book.title}"` : `Added "${book.title}"`, () =>
      id ? write("PUT", `/api/admin/books/${id}`, { ...book }) : write("POST", "/api/admin/books", { ...book }),
    );
    if (ok) {
      setEditing(null);
      books.reload();
    }
  }

  async function remove(b: Book) {
    if (!confirm(`Delete "${b.title}"?`)) return;
    if (await run(`Deleted "${b.title}"`, () => write("DELETE", `/api/admin/books/${b.id}`))) books.reload();
  }

  const shown = (books.data ?? []).filter((b) => `${b.title} ${b.author} ${b.isbn}`.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div>
      <div className="mb-3 flex gap-2">
        <input className="input w-72" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button className="btn-primary" onClick={() => setEditing({ id: null, book: { ...EMPTY } })}>
          Add book
        </button>
      </div>

      {editing && (
        <form onSubmit={save} className="card mb-4 grid grid-cols-2 gap-3 p-4 md:grid-cols-6">
          {(
            [
              ["title", "Title", "md:col-span-2"],
              ["author", "Author", "md:col-span-2"],
              ["isbn", "ISBN", ""],
              ["genre", "Genre", ""],
            ] as const
          ).map(([key, label, span]) => (
            <label key={key} className={`text-sm ${span}`}>
              {label}
              <input
                className="input mt-1"
                value={editing.book[key]}
                onChange={(e) => setEditing({ ...editing, book: { ...editing.book, [key]: e.target.value } })}
                required
              />
            </label>
          ))}
          <label className="text-sm">
            Year
            <input
              className="input mt-1"
              type="number"
              value={editing.book.year}
              onChange={(e) => setEditing({ ...editing, book: { ...editing.book, year: Number(e.target.value) } })}
            />
          </label>
          <label className="text-sm">
            Total copies
            <input
              className="input mt-1"
              type="number"
              min={0}
              value={editing.book.totalCopies}
              onChange={(e) => setEditing({ ...editing, book: { ...editing.book, totalCopies: Number(e.target.value) } })}
            />
          </label>
          <div className="col-span-2 flex items-end gap-2 md:col-span-4">
            <button className="btn-primary">{editing.id ? "Save changes" : "Add book"}</button>
            <button type="button" className="btn-secondary" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
            <tr>
              <th className="px-3 py-2">Title</th>
              <th className="px-3 py-2">Author</th>
              <th className="px-3 py-2">Genre</th>
              <th className="px-3 py-2">ISBN</th>
              <th className="px-3 py-2 text-right">Available</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {shown.map((b) => (
              <tr key={b.id} className="border-t border-slate-100">
                <td className="px-3 py-2 font-medium">{b.title}</td>
                <td className="px-3 py-2 text-slate-600">{b.author}</td>
                <td className="px-3 py-2 text-slate-600">{b.genre}</td>
                <td className="px-3 py-2 font-mono text-xs text-slate-500">{b.isbn}</td>
                <td className="px-3 py-2 text-right">
                  {b.availableCopies} / {b.totalCopies}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right">
                  <button
                    className="btn-secondary mr-1"
                    onClick={() => {
                      const { id, availableCopies: _a, ...book } = b;
                      setEditing({ id, book });
                    }}
                  >
                    Edit
                  </button>
                  <button className="btn-secondary text-rose-600" onClick={() => remove(b)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function UsersAdmin({ run }: { run: Run }) {
  const { user: me } = useAuth();
  const users = useAsync(() => read<(PublicUser & { activeLoans: number })[]>("/api/admin/users"), []);

  async function toggleRole(u: PublicUser) {
    const role = u.role === "admin" ? "member" : "admin";
    if (await run(`${u.username} is now ${role === "admin" ? "an admin" : "a member"}`, () => write("PUT", `/api/admin/users/${u.id}/role`, { role })))
      users.reload();
  }

  async function remove(u: PublicUser) {
    if (!confirm(`Delete user ${u.username}?`)) return;
    if (await run(`Deleted ${u.username}`, () => write("DELETE", `/api/admin/users/${u.id}`))) users.reload();
  }

  return (
    <div className="card overflow-x-auto">
      <ErrorBanner error={users.error} />
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
          <tr>
            <th className="px-3 py-2">Username</th>
            <th className="px-3 py-2">Name</th>
            <th className="px-3 py-2">Role</th>
            <th className="px-3 py-2">Joined</th>
            <th className="px-3 py-2 text-right">On loan</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {users.data?.map((u) => (
            <tr key={u.id} className="border-t border-slate-100">
              <td className="px-3 py-2 font-medium">{u.username}</td>
              <td className="px-3 py-2 text-slate-600">{u.displayName}</td>
              <td className="px-3 py-2">
                <span className={`rounded px-1.5 py-0.5 text-xs ${u.role === "admin" ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-600"}`}>{u.role}</span>
              </td>
              <td className="px-3 py-2 text-slate-600">{formatDate(u.createdAt)}</td>
              <td className="px-3 py-2 text-right">{u.activeLoans}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right">
                <button className="btn-secondary mr-1" onClick={() => toggleRole(u)}>
                  {u.role === "admin" ? "Make member" : "Make admin"}
                </button>
                <button className="btn-secondary text-rose-600" disabled={u.id === me?.id} onClick={() => remove(u)}>
                  Delete
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LoansAdmin({ run }: { run: Run }) {
  const loans = useAsync(() => read<(Loan & { username: string })[]>("/api/admin/loans"), []);
  const now = Date.now();

  async function giveBack(l: Loan & { username: string }) {
    if (await run(`Returned "${l.bookTitle}" for ${l.username}`, () => write("POST", `/api/loans/${l.id}/return`))) loans.reload();
  }

  return (
    <div className="card overflow-x-auto">
      <ErrorBanner error={loans.error} />
      {loans.data?.length === 0 && <p className="px-4 py-3 text-sm text-slate-500">No books are on loan.</p>}
      {!!loans.data?.length && (
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
            <tr>
              <th className="px-3 py-2">Book</th>
              <th className="px-3 py-2">Borrower</th>
              <th className="px-3 py-2">Borrowed</th>
              <th className="px-3 py-2">Due</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {loans.data.map((l) => (
              <tr key={l.id} className="border-t border-slate-100">
                <td className="px-3 py-2 font-medium">{l.bookTitle}</td>
                <td className="px-3 py-2">{l.username}</td>
                <td className="px-3 py-2 text-slate-600">{formatDate(l.borrowedAt)}</td>
                <td className={`px-3 py-2 ${l.dueAt < now ? "font-medium text-rose-600" : "text-slate-600"}`}>{formatDate(l.dueAt)}</td>
                <td className="px-3 py-2 text-right">
                  <button className="btn-secondary" onClick={() => giveBack(l)}>
                    Mark returned
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
