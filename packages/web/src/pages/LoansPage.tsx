import { useState } from "react";
import type { Loan, WriteResponse } from "@raft-library/shared";
import { read, write } from "../lib/api";
import { useAsync } from "../lib/store";
import { ErrorBanner, Notice, PageTitle, WriteInfo, formatDate } from "../components/ui";

export function LoansPage() {
  const loans = useAsync(() => read<Loan[]>("/api/me/loans"), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ title: string; info: WriteResponse } | null>(null);
  const active = loans.data?.filter((l) => l.returnedAt === null) ?? [];
  const history = loans.data?.filter((l) => l.returnedAt !== null) ?? [];
  const now = Date.now();

  async function giveBack(loan: Loan) {
    setBusy(loan.id);
    setError(null);
    try {
      const info = await write("POST", `/api/loans/${loan.id}/return`);
      setDone({ title: loan.bookTitle, info });
      loans.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <PageTitle title="My loans" />
      <ErrorBanner error={error ?? loans.error} />
      {done && (
        <Notice>
          Returned <b>{done.title}</b>. <WriteInfo info={done.info} />
        </Notice>
      )}
      <section className="card mb-6 overflow-hidden">
        <h2 className="border-b border-slate-200 px-4 py-2 font-medium">On loan ({active.length})</h2>
        {active.length === 0 ? (
          <p className="px-4 py-3 text-sm text-slate-500">Nothing on loan.</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {active.map((l) => (
                <tr key={l.id} className="border-b border-slate-100 last:border-0">
                  <td className="px-4 py-2">
                    <div className="font-medium">{l.bookTitle}</div>
                    <div className="text-xs text-slate-500">{l.bookAuthor}</div>
                  </td>
                  <td className="px-4 py-2 text-slate-600">Borrowed {formatDate(l.borrowedAt)}</td>
                  <td className={`px-4 py-2 ${l.dueAt < now ? "font-medium text-rose-600" : "text-slate-600"}`}>
                    {l.dueAt < now ? "Overdue since" : "Due"} {formatDate(l.dueAt)}
                  </td>
                  <td className="px-4 py-2 text-right">
                    <button className="btn-secondary" disabled={busy !== null} onClick={() => giveBack(l)}>
                      {busy === l.id ? "Committing…" : "Return"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="card overflow-hidden">
        <h2 className="border-b border-slate-200 px-4 py-2 font-medium">History</h2>
        {history.length === 0 ? (
          <p className="px-4 py-3 text-sm text-slate-500">No returned books yet.</p>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {history.map((l) => (
                <tr key={l.id} className="border-b border-slate-100 last:border-0">
                  <td className="px-4 py-2 font-medium">{l.bookTitle}</td>
                  <td className="px-4 py-2 text-slate-600">
                    {formatDate(l.borrowedAt)} – {formatDate(l.returnedAt!)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
