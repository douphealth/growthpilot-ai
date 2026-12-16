import { useCallback, useEffect, useRef, useState } from 'react';

export async function api(path, { method = 'GET', body, text, signal } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    signal,
    headers: { 'content-type': text !== undefined ? 'text/csv' : 'application/json', 'x-gp-csrf': '1' },
    body: text !== undefined ? text : body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 401 && !path.startsWith('/auth')) window.dispatchEvent(new Event('gp:unauthorized'));
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { status: res.status, data });
  return data;
}

// ---- live events (one shared EventSource)
const listeners = new Set();
let source;
export function connectEvents() {
  if (source) return;
  source = new EventSource('/api/events');
  for (const type of ['log', 'job', 'action', 'site', 'kill_switch', 'hello']) {
    source.addEventListener(type, (e) => {
      let payload = null;
      try {
        payload = JSON.parse(e.data);
      } catch {
        /* ignore */
      }
      for (const l of listeners) l(type, payload);
    });
  }
  source.onerror = () => {
    // EventSource reconnects automatically; nothing to do.
  };
}
export function disconnectEvents() {
  source?.close();
  source = undefined;
}

/** Subscribe to live events; the callback is debounced so bursts cause one refresh. */
export function useLive(types, cb, delay = 600, accept = null) {
  const acceptRef = useRef(accept);
  acceptRef.current = accept;
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => {
    let t;
    const l = (type, payload) => {
      if (types && !types.includes(type)) return;
      if (acceptRef.current && !acceptRef.current(type, payload)) return;
      clearTimeout(t);
      t = setTimeout(() => ref.current(type, payload), delay);
    };
    listeners.add(l);
    return () => {
      listeners.delete(l);
      clearTimeout(t);
    };
  }, [types?.join(','), delay]);
}

/** Fetches `path`, refetches when deps change or when matching live events arrive. */
export function useApi(path, { live = ['job', 'action', 'site'], deps = [] } = {}) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  // Only the newest request may set state: an earlier, slower response (say, for the previous
  // filter) is aborted and, if it still lands, ignored.
  const seq = useRef(0);
  const inflight = useRef(null);
  const reload = useCallback(async () => {
    if (!path) return;
    const mine = ++seq.current;
    inflight.current?.abort();
    const ac = new AbortController();
    inflight.current = ac;
    try {
      const data = await api(path, { signal: ac.signal });
      if (mine === seq.current) setState({ data, error: null, loading: false });
    } catch (error) {
      if (mine !== seq.current || error.name === 'AbortError') return;
      setState((s) => ({ ...s, error, loading: false }));
    }
  }, [path, ...deps]);
  useEffect(() => {
    setState((s) => ({ ...s, loading: true }));
    reload();
  }, [reload]);
  useEffect(() => () => inflight.current?.abort(), []);
  // Site pages refresh only for events about their own site (or events that name no site).
  const scope = /^\/sites\/(\d+)/.exec(path || '')?.[1];
  useLive(live, reload, 600, scope ? (type, p) => {
    const sid = type === 'site' ? p?.id : p?.siteId;
    return sid == null || String(sid) === scope;
  } : null);
  return { ...state, reload };
}

// ---- tiny hash router
export function useRoute() {
  const [hash, setHash] = useState(window.location.hash || '#/');
  useEffect(() => {
    const on = () => setHash(window.location.hash || '#/');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const [pathPart, query = ''] = hash.slice(1).split('?');
  return { parts: pathPart.split('/').filter(Boolean), query: new URLSearchParams(query) };
}
export const go = (path) => {
  window.location.hash = path;
};
