import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "../lib/auth";
import { ErrorBanner } from "../components/ui";

export function LoginPage() {
  const { login, register } = useAuth();
  const navigate = useNavigate();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "login") await login(username, password);
      else await register(username, displayName, password);
      navigate("/");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto mt-10 max-w-sm">
      <div className="card p-6">
        <div className="mb-5 flex gap-1 rounded-md bg-slate-100 p-1">
          {(["login", "register"] as const).map((m) => (
            <button
              key={m}
              className={`flex-1 rounded px-3 py-1.5 text-sm font-medium ${mode === m ? "bg-white shadow-sm" : "text-slate-500"}`}
              onClick={() => setMode(m)}
            >
              {m === "login" ? "Log in" : "Create account"}
            </button>
          ))}
        </div>
        <ErrorBanner error={error} />
        <form onSubmit={submit} className="space-y-3">
          <label className="block text-sm">
            Username
            <input className="input mt-1" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
          </label>
          {mode === "register" && (
            <label className="block text-sm">
              Display name
              <input className="input mt-1" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </label>
          )}
          <label className="block text-sm">
            Password
            <input
              className="input mt-1"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              required
            />
          </label>
          <button className="btn-primary w-full" disabled={busy}>
            {busy ? "Working…" : mode === "login" ? "Log in" : "Create account"}
          </button>
        </form>
        {mode === "login" && <p className="mt-4 text-xs text-slate-500">Demo admin: <code>admin</code> / <code>admin</code> (unless ADMIN_PASSWORD is set).</p>}
      </div>
    </div>
  );
}
