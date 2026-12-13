import { q, now } from '../db.js';
import { getJson, http } from './http.js';
import { sha256 } from './crypto.js';

/** Unix seconds at the start of the current UTC day: keeps time filters in URLs stable for a day. */
export const dayStart = (nowMs = Date.now()) => Math.floor(nowMs / 86400_000) * 86400;

export const CACHE_TTL_MS = 6 * 3600_000;
export const cacheStats = { hits: 0, misses: 0 };

/**
 * GET JSON through a persistent cache (SQLite / Durable Object storage): a public search made
 * by any site or cycle within the TTL is answered from storage instead of calling the API
 * again. Only for unauthenticated public endpoints; failures are never cached.
 */
export async function cachedJson(url, opts = {}, ttlMs = CACHE_TTL_MS) {
  const key = sha256(url);
  const hit = q.get('SELECT body, fetched_at FROM http_cache WHERE key = ?', key);
  if (hit && Date.now() - Date.parse(hit.fetched_at) < ttlMs) {
    cacheStats.hits++;
    return JSON.parse(hit.body);
  }
  cacheStats.misses++;
  const body = await getJson(url, opts);
  q.run('INSERT INTO http_cache (key, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at', key, JSON.stringify(body), now());
  return body;
}

/** Like cachedJson for a text body (a README, a page): only for public, unauthenticated URLs. */
export async function cachedText(url, opts = {}, ttlMs = CACHE_TTL_MS) {
  const key = sha256(`text:${url}`);
  const hit = q.get('SELECT body, fetched_at FROM http_cache WHERE key = ?', key);
  if (hit && Date.now() - Date.parse(hit.fetched_at) < ttlMs) {
    cacheStats.hits++;
    return hit.body;
  }
  cacheStats.misses++;
  const { text } = await http(url, opts);
  q.run('INSERT INTO http_cache (key, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at', key, text, now());
  return text;
}

/** Remembers that a source refused access, for the cache TTL (a negative cache entry). */
export function markRefused(name) {
  q.run('INSERT INTO http_cache (key, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET fetched_at = excluded.fetched_at', `refused:${name}`, '1', now());
}

export function recentlyRefused(name, ttlMs = CACHE_TTL_MS) {
  const hit = q.get('SELECT fetched_at FROM http_cache WHERE key = ?', `refused:${name}`);
  return Boolean(hit && Date.now() - Date.parse(hit.fetched_at) < ttlMs);
}

/** Drops cache entries older than two days. */
export function pruneCache() {
  return q.run('DELETE FROM http_cache WHERE fetched_at < ?', new Date(Date.now() - 2 * 86400_000).toISOString()).changes;
}
