import { useCallback, useEffect, useRef, useState } from 'react';

export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-gp-csrf': '1' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 401 && !path.startsWith('/auth')) window.dispatchEvent(new Event('gp:unauthorized'));
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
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
export function useLive(types, cb, delay = 600) {
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => {
    let t;
    const l = (type, payload) => {
      if (types && !types.includes(type)) return;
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
  const reload = useCallback(async () => {
    if (!path) return;
    try {
      const data = await api(path);
      setState({ data, error: null, loading: false });
    } catch (error) {
      setState((s) => ({ ...s, error, loading: false }));
    }
  }, [path, ...deps]);
  useEffect(() => {
    setState((s) => ({ ...s, loading: true }));
    reload();
  }, [reload]);
  useLive(live, reload);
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
