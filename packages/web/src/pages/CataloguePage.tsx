import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { Book, Loan, WriteResponse } from "@raft-library/shared";
import { read, requestLog, write } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useAsync } from "../lib/store";
import { ErrorBanner, Notice, PageTitle, WriteInfo } from "../components/ui";

export function CataloguePage() {
  const { user } = useAuth();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [genre, setGenre] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ title: string; info: WriteResponse<Loan> } | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 250);
    return () => clearTimeout(t);
  }, [q]);

  const genres = useAsync(() => read<string[]>("/api/genres"), []);
  const books = useAsync(
    () => read<Book[]>(`/api/books?${new URLSearchParams({ q: debounced, genre })}`),
    [debounced, genre],
  );
  const log = requestLog.use();
  const lastRead = log.find((r) => r.path.startsWith("/api/books?"));

  async function borrow(book: Book) {
    setBusy(book.id);
    setError(null);
    setDone(null);
    try {
      const info = await write<Loan>("POST", `/api/books/${book.id}/borrow`);
      setDone({ title: book.title, info });
      books.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <PageTitle title="Catalogue" subtitle={lastRead ? `This list was served by node ${lastRead.node} in ${lastRead.ms} ms` : undefined}>
        <div className="flex gap-2">
          <input className="input w-64" placeholder="Search title, author, ISBN…" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="input w-44" value={genre} onChange={(e) => setGenre(e.target.value)}>
            <option value="">All genres</option>
            {genres.data?.map((g) => (
              <option key={g}>{g}</option>
            ))}
          </select>
        </div>
      </PageTitle>
      <ErrorBanner error={error ?? books.error} />
      {done && (
        <Notice>
          Borrowed <b>{done.title}</b>. <WriteInfo info={done.info} /> ·{" "}
          <Link to="/loans" className="underline">
            My loans
          </Link>
        </Notice>
      )}
      {!user && (
        <p className="mb-4 text-sm text-slate-500">
          <Link to="/login" className="text-indigo-600 underline">
            Log in
          </Link>{" "}
          to borrow books.
        </p>
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {books.data?.map((b) => (
          <div key={b.id} className="card flex flex-col p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-semibold leading-snug">{b.title}</h3>
                <p className="text-sm text-slate-600">{b.author}</p>
              </div>
              <span className="shrink-0 rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">{b.genre}</span>
            </div>
            <p className="mt-2 text-xs text-slate-400">
              {b.year} · ISBN {b.isbn}
            </p>
            <div className="mt-auto flex items-center justify-between pt-4">
              <span className={`text-sm ${b.availableCopies > 0 ? "text-emerald-700" : "text-rose-600"}`}>
                {b.availableCopies} of {b.totalCopies} available
              </span>
              {user && (
                <button className="btn-primary" disabled={b.availableCopies === 0 || busy !== null} onClick={() => borrow(b)}>
                  {busy === b.id ? "Committing…" : "Borrow"}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      {books.data?.length === 0 && <p className="text-sm text-slate-500">No books match.</p>}
    </div>
  );
}
