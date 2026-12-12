// Coordination with the sibling engines (douphealth/index-engine, aeo-optimization,
// backlink-command-center, amazon-optimization). They publish what they did per domain
// as `data/coord/<domain>.json` (schema "portfolio-coord/1", see aeo-optimization
// docs/coordination.md) in their public repositories. GrowthPilot reads those files and
// amazon-optimization's site list, so it never repeats an IndexNow send a sibling owns or
// already made. Reads are cached; a file that cannot be read counts as "unknown", never as
// permission to skip work silently.
import { config } from '../config.js';
import { getJson, http } from '../lib/http.js';
import { canonicalUrl } from '../lib/text.js';
import { getSettings } from '../settings.js';
import { logger } from '../lib/log.js';

const log = logger('siblings');
const SCHEMA = 'portfolio-coord/1';
const CLAIM_DAYS = 30;
const TTL_MS = 60 * 60 * 1000;
const cache = new Map();
const inFlight = new Map();
const MAX_CACHE_ENTRIES = 2000;

function settings() {
  const s = getSettings().siblings || {};
  return {
    enabled: s.enabled !== false,
    owner: s.owner || 'douphealth',
    branch: s.branch || 'main',
    repos: Array.isArray(s.repos) ? s.repos : ['index-engine', 'aeo-optimization', 'backlink-command-center', 'amazon-optimization'],
    indexnowOwner: s.indexnow_owner ?? 'amazon-optimization',
  };
}

const rawUrl = (s, repo, path) => `${config.apiBase.githubRaw}/${s.owner}/${repo}/${s.branch}/${path}`;
const bareDomain = (d) => String(d || '').toLowerCase().replace(/^www\./, '');

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  if (inFlight.has(key)) return inFlight.get(key);
  const pending = Promise.resolve().then(load).then(value => {
    if (inFlight.get(key) === pending) {
      const unknown = value === null || value?.state === 'unknown';
      if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(key, { expires: Date.now() + (unknown ? 60_000 : TTL_MS), value });
    }
    return value;
  }).finally(() => { if (inFlight.get(key) === pending) inFlight.delete(key); });
  inFlight.set(key, pending);
  return pending;
}

export function clearSiblingCache() {
  cache.clear();
  inFlight.clear();
}

/** One sibling's coord file for a domain: { repo, state: ok|none|unknown, acts, claims, updated, note }. */
async function readCoord(s, repo, domain) {
  return cached(`coord:${s.owner}:${s.branch}:${repo}:${domain}`, async () => {
    try {
      const doc = await getJson(rawUrl(s, repo, `data/coord/${domain}.json`), { retries: 1, timeoutMs: 8000 });
      if (doc?.schema !== SCHEMA || bareDomain(doc.domain) !== domain) {
        return { repo, state: 'unknown', acts: [], claims: [], note: `Unexpected schema or domain (${doc?.schema || 'none'})` };
      }
      const claims = (Array.isArray(doc.claims) ? doc.claims : []).filter((c) => c && typeof c.kind === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.day || ''));
      return { repo, state: 'ok', acts: Array.isArray(doc.acts) ? doc.acts : [], covers: Array.isArray(doc.covers) ? doc.covers : [], claims, updated: doc.updated || null };
    } catch (err) {
      if (err.status === 404) return { repo, state: 'none', acts: [], claims: [], note: 'Publishes no coordination file for this domain' };
      log.warn(`Could not read ${repo} coordination file for ${domain}: ${err.message}`);
      return { repo, state: 'unknown', acts: [], claims: [], note: err.message };
    }
  });
}

/** Domains listed in a sibling's sites.yaml (`- domain: example.com`); [] when it has none, null when unreadable. */
async function siteList(s, repo) {
  return cached(`sites:${s.owner}:${s.branch}:${repo}`, async () => {
    try {
      const { text } = await http(rawUrl(s, repo, 'sites.yaml'), { retries: 1, timeoutMs: 8000 });
      return [...text.matchAll(/^\s*-\s*domain:\s*["']?([a-z0-9.-]+)["']?/gim)].map((m) => bareDomain(m[1]));
    } catch (err) {
      if (err.status === 404) return [];
      log.warn(`Could not read ${repo} site list: ${err.message}`);
      return null;
    }
  });
}

/** Which sibling engine owns IndexNow for this domain: { repo } when it does, { unknown: source } when its list cannot be read, else null. */
export async function indexnowOwner(domain) {
  const s = settings();
  if (!s.enabled || !s.indexnowOwner) return null;
  const list = await siteList(s, s.indexnowOwner);
  if (list === null) return { unknown: `${s.owner}/${s.indexnowOwner}` };
  return list.includes(bareDomain(domain)) ? { repo: `${s.owner}/${s.indexnowOwner}` } : null;
}

const dayOf = (iso) => String(iso || '').slice(0, 10);

/**
 * May GrowthPilot send `url` to IndexNow? Held when a sibling owns IndexNow for the domain,
 * or when a sibling sent this exact URL within 30 days and on or after the day the page
 * last changed (`changedAt`). Claims marked `exact: false` hold nothing (their day is only
 * an upper bound). Unreadable ownership or claims hold the send ({ go: false, defer: true }).
 * Returns { go, defer?, reason, unknown[] }.
 */
export async function indexnowDecision(domain, url, { changedAt = null, today = new Date() } = {}) {
  const s = settings();
  if (!s.enabled) return { go: true, reason: 'Sibling coordination is off', unknown: [] };
  const d = bareDomain(domain);
  const owner = await indexnowOwner(d);
  if (owner?.repo) return { go: false, reason: `IndexNow for ${d} is handled by ${owner.repo}`, unknown: [] };
  const key = canonicalUrl(url);
  const since = new Date(today.getTime() - CLAIM_DAYS * 86400000).toISOString().slice(0, 10);
  const changed = changedAt ? dayOf(changedAt) : null;
  const unknown = owner?.unknown ? [owner.unknown] : [];
  for (const repo of s.repos) {
    const f = await readCoord(s, repo, d);
    if (f.state === 'unknown') unknown.push(repo);
    for (const c of f.claims) {
      if (c.kind !== 'indexnow' || c.exact === false || !c.url || canonicalUrl(c.url) !== key) continue;
      if (c.day < since || (changed && c.day < changed)) continue;
      return { go: false, reason: `${s.owner}/${repo} sent this URL to IndexNow on ${c.day}`, unknown };
    }
  }
  // Fail closed: when ownership or a sibling's claims cannot be read, nothing is sent; the
  // ping is held and retried later rather than risking a duplicate submission.
  if (unknown.length) return { go: false, defer: true, reason: `Could not confirm no sibling engine handles this (unreadable: ${unknown.join(', ')})`, unknown };
  return { go: true, reason: 'No sibling has sent this URL since it changed', unknown };
}

/** Per-sibling summary for the dashboard. */
export async function siblingReport(domain) {
  const s = settings();
  if (!s.enabled) return { enabled: false, siblings: [] };
  const d = bareDomain(domain);
  const since = new Date(Date.now() - CLAIM_DAYS * 86400000).toISOString().slice(0, 10);
  const siblings = await Promise.all(s.repos.map(async (repo) => {
    const f = await readCoord(s, repo, d);
    const recent = f.claims.filter((c) => c.day >= since);
    const byKind = {};
    for (const c of recent) byKind[c.kind] = (byKind[c.kind] || 0) + 1;
    return { repo: `${s.owner}/${repo}`, state: f.state, acts: f.acts, updated: f.updated || null, claims30d: byKind, note: f.note || null };
  }));
  const owner = await indexnowOwner(d);
  return { enabled: true, domain: d, indexnowOwner: owner?.repo || null, indexnowOwnerUnknown: Boolean(owner?.unknown), siblings };
}
