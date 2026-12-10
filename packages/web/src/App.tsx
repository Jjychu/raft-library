import { NavLink, Navigate, Route, Routes } from "react-router";
import { useAuth } from "./lib/auth";
import { session, setConsistency } from "./lib/api";
import { ClusterPill } from "./components/ClusterPill";
import { CataloguePage } from "./pages/CataloguePage";
import { LoansPage } from "./pages/LoansPage";
import { LoginPage } from "./pages/LoginPage";
import { AdminPage } from "./pages/AdminPage";
import { ClusterPage } from "./pages/ClusterPage";

function Tab({ to, children }: { to: string; children: string }) {
  return (
    <NavLink
      to={to}
      end
      className={({ isActive }) =>
        `rounded-md px-3 py-1.5 text-sm font-medium ${isActive ? "bg-indigo-50 text-indigo-700" : "text-slate-600 hover:text-slate-900"}`
      }
    >
      {children}
    </NavLink>
  );
}

export function App() {
  const { user, ready, logout } = useAuth();
  const s = session.use();
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-3 px-4 py-3">
          <span className="mr-2 text-lg font-semibold">📚 Raft Library</span>
          <nav className="flex gap-1">
            <Tab to="/">Catalogue</Tab>
            {user && <Tab to="/loans">My loans</Tab>}
            {user?.role === "admin" && <Tab to="/admin">Admin</Tab>}
            <Tab to="/cluster">Cluster</Tab>
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <ClusterPill />
            <label className="flex items-center gap-1 text-xs text-slate-500" title="Session: read-your-writes from any node. Strict: linearizable reads (each read confirms with the leader first).">
              Reads
              <select
                className="rounded border border-slate-300 bg-white px-1 py-0.5 text-xs"
                value={s.consistency}
                onChange={(e) => setConsistency(e.target.value as "session" | "strict")}
              >
                <option value="session">session</option>
                <option value="strict">strict</option>
              </select>
            </label>
            {user ? (
              <span className="flex items-center gap-2 text-sm">
                <span className="text-slate-600">
                  {user.displayName}
                  {user.role === "admin" && <span className="ml-1 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800">admin</span>}
                </span>
                <button className="btn-secondary" onClick={logout}>
                  Log out
                </button>
              </span>
            ) : (
              <NavLink to="/login" className="btn-primary">
                Log in
              </NavLink>
            )}
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">
        <Routes>
          <Route path="/" element={<CataloguePage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/loans" element={ready && !user ? <Navigate to="/login" /> : <LoansPage />} />
          <Route path="/admin" element={ready && user?.role !== "admin" ? <Navigate to="/" /> : <AdminPage />} />
          <Route path="/cluster" element={<ClusterPage />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </main>
    </div>
  );
}
