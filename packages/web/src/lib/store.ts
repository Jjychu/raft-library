import { useEffect, useState, useSyncExternalStore } from "react";

/** A tiny observable value usable from plain modules and React components. */
export interface Store<T> {
  get(): T;
  set(v: T): void;
  subscribe(fn: () => void): () => void;
  use(): T;
}

export function useStore<T>(initial: T): Store<T> {
  let value = initial;
  const subs = new Set<() => void>();
  const store: Store<T> = {
    get: () => value,
    set: (v) => {
      value = v;
      for (const s of subs) s();
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    // eslint-disable-next-line react-hooks/rules-of-hooks
    use: () => useSyncExternalStore(store.subscribe, store.get),
  };
  return store;
}

const listeners = new Map<string, Set<() => void>>();

export function emit(event: string) {
  for (const fn of listeners.get(event) ?? []) fn();
}

/** Re-render when an event fires (e.g. "auth", "config", "data"). */
export function useEvent(event: string): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((x) => x + 1);
    let set = listeners.get(event);
    if (!set) listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }, [event]);
  return n;
}

/** Load data, re-running when deps change; exposes loading/error/reload. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ data?: T; error?: Error; loading: boolean }>({ loading: true });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    fn().then(
      (data) => alive && setState({ data, loading: false }),
      (error: Error) => alive && setState((s) => ({ ...s, error, loading: false })),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);
  return { ...state, reload: () => setNonce((n) => n + 1) };
}

/** Call fn every `ms` while mounted. */
export function usePoll(fn: () => void, ms: number) {
  useEffect(() => {
    fn();
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms]);
}
