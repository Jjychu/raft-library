import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { PublicUser, WriteResponse } from "@raft-library/shared";
import { clearLogin, read, saveLogin, write } from "./api";
import { useEvent } from "./store";

interface AuthState {
  user: PublicUser | null;
  ready: boolean;
  login(username: string, password: string): Promise<void>;
  register(username: string, displayName: string, password: string): Promise<void>;
  logout(): void;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [ready, setReady] = useState(false);
  const authEvents = useEvent("auth");

  useEffect(() => {
    if (!localStorage.getItem("token")) {
      setUser(null);
      setReady(true);
      return;
    }
    read<PublicUser>("/api/me")
      .then(setUser, () => setUser(null))
      .finally(() => setReady(true));
  }, [authEvents]);

  const value: AuthState = {
    user,
    ready,
    async login(username, password) {
      // Login only reads the local replica (no Raft write), but it is a POST
      // with a body, so it reuses write()'s retry-on-another-node logic.
      const out = (await write<never>("POST", "/api/auth/login", { username, password })) as unknown as {
        token: string;
      };
      saveLogin(out.token);
    },
    async register(username, displayName, password) {
      const out = (await write<PublicUser>("POST", "/api/auth/register", { username, displayName, password })) as WriteResponse<PublicUser> & {
        token: string;
      };
      saveLogin(out.token, out.index);
    },
    logout() {
      clearLogin();
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}
