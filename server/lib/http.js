import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from '../config.js';
import { runtime } from './runtime.js';

export class HttpError extends Error {
  constructor(message, { status = 0, body = '', retryAfterMs = 0, url = '', network = false, circuit = false, permanent = false } = {}) {
    super(message);
    // A refusal (e.g. credentials to a non-HTTPS host) that retrying cannot fix.
    this.permanent = permanent;
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
    this.url = url;
    // network=true means we do not know whether the remote side processed the request.
    this.network = network;
    // circuit=true: refused locally because the host keeps failing; nothing was sent.
    this.circuit = circuit;
  }
  get retryable() {
    return this.network || this.circuit || this.status === 429 || this.status >= 500;
  }
}

const lastHit = new Map();
const HOST_INTERVAL_MS = { 'www.reddit.com': 1100, 'oauth.reddit.com': 700, 'api.github.com': 400, 'api.stackexchange.com': 300 };

async function politeness(host) {
  const gap = HOST_INTERVAL_MS[host] ?? 150;
  const last = lastHit.get(host) || 0;
  const wait = last + gap - Date.now();
  lastHit.set(host, Math.max(Date.now(), last + gap));
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

function isPrivateV4(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224 ||
    (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

/** Eight 16-bit groups of an IPv6 address (embedded dotted IPv4 included), or null. */
export function ipv6Groups(v) {
  let s = v.toLowerCase().split('%')[0];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    if (!net.isIPv4(dotted[1])) return null;
    const [w, x, y, z] = dotted[1].split('.').map(Number);
    s = `${s.slice(0, -dotted[1].length)}${((w << 8) | x).toString(16)}:${((y << 8) | z).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const fill = s.includes('::') ? 8 - h.length - t.length : 0;
  const groups = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return isPrivateV4(ip);
  const g = ipv6Groups(ip);
  if (!g) return true; // unparseable: refuse
  const v4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  const zeros = (n) => g.slice(0, n).every((x) => x === 0);
  if (zeros(8) || (zeros(7) && g[7] === 1)) return true; // :: and ::1
  if (zeros(5) && g[5] === 0xffff) return isPrivateV4(v4()); // ::ffff:a.b.c.d, in any notation
  if (zeros(6)) return isPrivateV4(v4()); // ::a.b.c.d (IPv4-compatible)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPrivateV4(v4()); // NAT64 64:ff9b::/96
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

export { isPrivateIp };

/** Blocks requests to loopback/private networks (SSRF guard) for URLs that come from users or third parties. */
export async function assertPublicUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(`Unsupported protocol ${u.protocol}`, { url: rawUrl });
  if (config.allowPrivateFetch) return u;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw new HttpError(`Refusing to fetch private or unresolvable address: ${u.hostname}`, { url: rawUrl });
  }
  return u;
}

/**
 * Node only: a fetch whose connection is made to an address validated at connect time.
 * assertPublicUrl checks DNS before the request, but a hostname can re-resolve to a private
 * address a moment later (DNS rebinding); here the socket only ever opens to an address that
 * passed the check. (Cloudflare Workers cannot reach private networks, so they use fetch.)
 */
export async function fetchPinned(url, { method = 'GET', headers = {}, body, signal } = {}) {
  const u = new URL(url);
  const mod = process.getBuiltinModule(u.protocol === 'https:' ? 'node:https' : 'node:http');
  const { Readable } = process.getBuiltinModule('node:stream');
  const lookup = (hostname, opts, cb) => {
    dns.lookup(hostname, { all: true }).then((addrs) => {
      if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
        return cb(Object.assign(new Error(`${hostname} resolves to a private address`), { code: 'EPRIVATE' }));
      }
      return opts?.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family);
    }, cb);
  };
  return new Promise((resolve, reject) => {
    // Compressed bodies are not decoded here, so ask for none.
    const req = mod.request(u, { method, headers: { ...headers, 'accept-encoding': 'identity' }, lookup, signal }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) for (const x of [].concat(v)) h.append(k, x);
      const empty = method === 'HEAD' || [204, 205, 304].includes(res.statusCode);
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage, headers: h }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function readCapped(res, maxBytes) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function retryAfter(res) {
  const h = res.headers.get('retry-after');
  if (!h) return 0;
  const n = Number(h);
  if (!Number.isNaN(n)) return n * 1000;
  const d = Date.parse(h);
  return Number.isNaN(d) ? 0 : Math.max(0, d - Date.now());
}

// Per-host circuit breaker: after repeated failures (network errors, 429, 5xx) a host is
// skipped for a cool-down that doubles while it keeps failing, so a provider outage turns
// into fast deferrals instead of every job burning its timeout and retries on it.
const CIRCUIT_THRESHOLD = 5;
const CIRCUIT_BASE_MS = 60_000;
const CIRCUIT_MAX_MS = 15 * 60_000;
const circuits = new Map();
export function circuitState(host) {
  return circuits.get(host) || { failures: 0, openUntil: 0, opens: 0 };
}
function recordOutcome(host, ok, retryAfterMs = 0) {
  if (ok) return void circuits.delete(host);
  const c = circuitState(host);
  c.failures++;
  if (c.failures >= CIRCUIT_THRESHOLD || retryAfterMs > CIRCUIT_BASE_MS) {
    const wait = Math.max(retryAfterMs, Math.min(CIRCUIT_MAX_MS, CIRCUIT_BASE_MS * 2 ** c.opens));
    c.openUntil = Date.now() + wait;
    c.opens++;
    c.failures = 0;
  }
  circuits.set(host, c);
}
export const resetCircuits = () => circuits.clear();

/**
 * fetch with timeouts, capped bodies, polite per-host pacing, retries for idempotent
 * requests on network errors / 429 / 5xx, and optional SSRF protection across redirects.
 */
/** Outbound requests made by this process, per host (observability and benchmarks). */
export const httpStats = { total: 0, byHost: {} };

/** Header names that carry a secret: requests with any of them are treated as credentialed. */
export const CREDENTIAL_HEADERS = new Set(['authorization', 'api-key', 'x-api-key', 'x-subscription-token', 'x-goog-api-key', 'cookie']);

export async function http(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    json,
    body,
    timeoutMs = 20000,
    retries = method === 'GET' ? 2 : 0,
    signal,
    maxBytes = 5_000_000,
    publicOnly: publicOnlyOpt = false,
    redirects = 5,
    // Credentials (an Authorization header, or a password in the body) go only to public HTTPS
    // hosts and never follow a redirect to another origin. allowPrivate is a per-integration
    // opt-in for a self-hosted server on a private network.
    credentialed: credentialedOpt = false,
    allowPrivate = false,
  } = opts;
  const credentialed = credentialedOpt || Object.keys(headers).some((k) => CREDENTIAL_HEADERS.has(k.toLowerCase()));
  const privateOk = allowPrivate || config.allowPrivateFetch;
  if (credentialed && !privateOk && new URL(url).protocol !== 'https:') {
    throw new HttpError(`Refusing to send credentials over ${new URL(url).protocol.replace(':', '')} to ${new URL(url).host} (HTTPS required)`, { url, permanent: true });
  }
  const publicOnly = publicOnlyOpt || (credentialed && !privateOk);
  const h = { 'user-agent': config.userAgent, accept: 'application/json, text/html;q=0.9, */*;q=0.5', ...headers };
  let payload = body;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    h['content-type'] = 'application/json';
  }

  const host = new URL(url).host;
  httpStats.total++;
  httpStats.byHost[host] = (httpStats.byHost[host] || 0) + 1;
  const breaker = circuitState(host);
  if (breaker.openUntil > Date.now()) {
    throw new HttpError(`${host} is failing repeatedly; requests paused for ${Math.ceil((breaker.openUntil - Date.now()) / 1000)}s`, { url, circuit: true, retryAfterMs: breaker.openUntil - Date.now() });
  }
  let attempt = 0;
  for (;;) {
    let current = url;
    try {
      let res;
      for (let hop = 0; ; hop++) {
        if (publicOnly) await assertPublicUrl(current);
        await politeness(new URL(current).host);
        const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        try {
          const pinned = publicOnly && !config.allowPrivateFetch && runtime.kind === 'node';
          res = pinned
            ? await fetchPinned(current, { method, headers: h, body: payload, signal: sig })
            : await fetch(current, { method, headers: h, body: payload, signal: sig, redirect: publicOnly || credentialed ? 'manual' : 'follow' });
        } catch (err) {
          if (signal?.aborted) throw err;
          // Name the real cause (TLS, DNS, reset, timeout…): "Error" alone is undiagnosable.
          const why = [err.cause?.code, err.cause?.message, err.name === 'TimeoutError' ? 'timed out' : null, err.message].filter((x) => x && x !== 'Error' && x !== 'fetch failed')[0] || 'connection failed';
          throw new HttpError(`Network error for ${new URL(current).host}: ${why}`, { url: current, network: true });
        }
        if ((publicOnly || credentialed) && res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          if (hop >= redirects) throw new HttpError('Too many redirects', { url: current });
          const nextUrl = new URL(res.headers.get('location'), current);
          if (credentialed && nextUrl.origin !== new URL(current).origin) {
            throw new HttpError(`Refusing to follow a redirect from ${new URL(current).host} to ${nextUrl.host} with credentials`, { url: current, permanent: true });
          }
          current = nextUrl.toString();
          continue;
        }
        break;
      }
      const text = await readCapped(res, maxBytes);
      if (!res.ok) {
        const snippet = /^\s*</.test(text || '') ? '' : (text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        throw new HttpError(`HTTP ${res.status} from ${new URL(current).host}${snippet ? `: ${snippet}` : ''}`, {
          status: res.status, body: text, retryAfterMs: retryAfter(res), url: current,
        });
      }
      recordOutcome(host, true);
      return {
        status: res.status,
        url: current,
        headers: res.headers,
        text,
        json() {
          try {
            return JSON.parse(text);
          } catch {
            throw new HttpError(`Invalid JSON from ${new URL(current).host}`, { status: res.status, body: text.slice(0, 300), url: current });
          }
        },
      };
    } catch (err) {
      if (err instanceof HttpError && !err.circuit && !signal?.aborted) {
        // A 4xx answer means the host is up; only the final retryable failure counts against it.
        if (!err.retryable) recordOutcome(host, true);
        else if (attempt >= retries) recordOutcome(host, false, err.retryAfterMs);
      }
      if (!(err instanceof HttpError) || !err.retryable || attempt >= retries || signal?.aborted) throw err;
      attempt++;
      const backoff = Math.min(30000, err.retryAfterMs || 500 * 2 ** attempt + Math.random() * 300);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
}

export const getJson = async (url, opts) => (await http(url, opts)).json();
