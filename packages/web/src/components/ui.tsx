import type { ReactNode } from "react";

export function ErrorBanner({ error }: { error?: Error | string | null }) {
  if (!error) return null;
  return (
    <div className="mb-4 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
      {typeof error === "string" ? error : error.message}
    </div>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return <div className="mb-4 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{children}</div>;
}

export function PageTitle({ title, subtitle, children }: { title: string; subtitle?: string; children?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-slate-500">{subtitle}</p>}
      </div>
      {children}
    </div>
  );
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** "committed at #42 via n3 (leader n1)" */
export function WriteInfo({ info }: { info: { index: number; servedBy: string; leader: string } | null }) {
  if (!info) return null;
  return (
    <span className="text-xs text-slate-500">
      committed at log index #{info.index} · sent to {info.servedBy}
      {info.servedBy !== info.leader && <> · forwarded to leader {info.leader}</>}
    </span>
  );
}
