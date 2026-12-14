// Coordination with the sibling engines (douphealth/index-engine, aeo-optimization,
// backlink-command-center, amazon-optimization). Engines that publish their actions do so
// per domain as `data/coord/<domain>.json` (schema "portfolio-coord/1", JSON schema in
// index-engine contracts/portfolio-coord.v1.schema.json) in their public repositories.
// The portfolio's ownership matrix (aeo-optimization contracts/ownership.yaml) names
// index-engine as the owner of IndexNow submission: GrowthPilot holds a send while that
// owner is active on the domain (its file is fresh and holds IndexNow claims within the
// contract's windows). amazon-optimization still submits IndexNow for the domains in its
// sites.yaml, so those are held too. Any file that cannot be read holds the send
// (fail closed). alexios-hermes-control-plane publishes no coordination file and is not read.
import { config } from '../config.js';
import { getJson, http } from '../lib/http.js';
import { canonicalUrl } from '../lib/text.js';
import { getSettings } from '../settings.js';
import { logger } from '../lib/log.js';

const log = logger('siblings');
const SCHEMA = 'portfolio-coord/1';
const CLAIM_DAYS = 30;
const TTL_MS = 15 * 60 * 1000;
const cache = new Map();

function settings() {
  const s = getSettings().siblings || {};
  return {
    enabled: s.enabled !== false,
    owner: s.owner || 'douphealth',
    branch: s.branch || 'main',
    repos: Array.isArray(s.repos) ? s.repos : ['index-engine', 'aeo-optimization', 'backlink-command-center', 'amazon-optimization'],
    indexnowOwner: s.indexnow_owner ?? 'amazon-optimization',
    contractRepo: s.contract_repo ?? 'aeo-optimization',
  };
}

const rawUrl = (s, repo, path) => `${config.apiBase.githubRaw}/${s.owner}/${repo}/${s.branch}/${path}`;
const bareDomain = (d) => String(d || '').toLowerCase().replace(/^www\./, '');

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && hit.at > Date.now() - TTL_MS) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}

export function clearSiblingCache() {
  cache.clear();
}

/** One sibling's coord file for a domain: { repo, state: ok|none|unknown, acts, claims, updated, note }. */
async function readCoord(s, repo, domain) {
  return cached(`coord:${repo}:${domain}`, async () => {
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
  return cached(`sites:${repo}`, async () => {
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

/**
 * The ownership matrix's IndexNow entry: { owner, freshDays, activeDays }, null when the
 * matrix names none, { unknown } when it cannot be read.
 */
async function indexnowContract(s) {
  if (!s.contractRepo) return null;
  return cached(`contract:${s.contractRepo}`, async () => {
    try {
      const { text } = await http(rawUrl(s, s.contractRepo, 'contracts/ownership.yaml'), { retries: 1, timeoutMs: 8000 });
      const m = text.match(/^\s*indexnow:\s*\{([^}]*)\}/m);
      if (!m) return null;
      const field = (k) => (m[1].match(new RegExp(`${k}:\\s*([\\w.-]+)`)) || [])[1];
      const owner = field('owner');
      if (!owner) return null;
      return { owner, freshDays: Number(field('fresh_days')) || 2, activeDays: Number(field('active_days')) || 7 };
    } catch (err) {
      if (err.status === 404) return null;
      log.warn(`Could not read ${s.contractRepo} ownership matrix: ${err.message}`);
      return { unknown: `${s.owner}/${s.contractRepo}` };
    }
  });
}

const daysAgo = (today, n) => new Date(today.getTime() - n * 86400000).toISOString().slice(0, 10);

/**
 * Is the contract's IndexNow owner active on this domain? { active, unknown?, repo }.
 * Active means its coordination file is readable, updated within freshDays and holds its own
 * IndexNow claims within activeDays. No file means not active; an unreadable one is unknown.
 */
async function contractOwnerActive(s, domain, today = new Date()) {
  const c = await indexnowContract(s);
  if (!c) return { active: false };
  if (c.unknown) return { active: false, unknown: c.unknown };
  const f = await readCoord(s, c.owner, domain);
  const repo = `${s.owner}/${c.owner}`;
  if (f.state === 'unknown') return { active: false, unknown: c.owner, repo };
  if (f.state !== 'ok' || !f.updated || f.updated < daysAgo(today, c.freshDays)) return { active: false, repo };
  const since = daysAgo(today, c.activeDays);
  return { active: f.claims.some((x) => x.kind === 'indexnow' && x.day >= since), repo };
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
  const contract = await contractOwnerActive(s, d, today);
  if (contract.active) return { go: false, reason: `IndexNow for ${d} is handled by ${contract.repo} (owner in the portfolio's ownership matrix, active on this domain)`, unknown: [] };
  const key = canonicalUrl(url);
  const since = daysAgo(today, CLAIM_DAYS);
  const changed = changedAt ? dayOf(changedAt) : null;
  const unknown = owner?.unknown ? [owner.unknown] : [];
  if (contract.unknown && !unknown.includes(contract.unknown)) unknown.push(contract.unknown);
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
  const contract = await contractOwnerActive(s, d);
  const handledBy = owner?.repo || (contract.active ? contract.repo : null);
  return { enabled: true, domain: d, indexnowOwner: handledBy, indexnowOwnerUnknown: Boolean(owner?.unknown || contract.unknown), siblings };
}

/**
 * GrowthPilot's own coordination file for a domain, in the shared portfolio-coord/1 format,
 * so sibling engines can hold an IndexNow send GrowthPilot already made. Only IndexNow has a
 * kind in the contract; promotion work is not described (the contract has no kind for it).
 * Served publicly at /coord/<domain>.json only when settings.siblings.publish is on; it holds
 * nothing the sibling engines don't already publish about themselves (URL and day sent).
 */
export function ownCoordDoc(q, domain) {
  const d = bareDomain(domain);
  const site = q.get(`SELECT id, domain FROM sites WHERE lower(replace(domain, 'www.', '')) = ?`, d);
  if (!site) return null;
  const since = new Date(Date.now() - CLAIM_DAYS * 86400_000).toISOString();
  const rows = q.all(
    `SELECT target_url, COALESCE(finished_at, updated_at) AS at FROM actions
     WHERE site_id = ? AND connector = 'indexnow' AND status IN ('submitted', 'published', 'verified') AND COALESCE(finished_at, updated_at) >= ?`,
    site.id, since,
  );
  const newest = new Map();
  const usage = {};
  for (const r of rows) {
    if (!r.target_url) continue;
    const day = r.at.slice(0, 10);
    usage[day] = (usage[day] || 0) + 1;
    if ((newest.get(r.target_url) || '') < day) newest.set(r.target_url, day);
  }
  const s = settings();
  return {
    schema: SCHEMA, repo: `${s.owner}/growthpilot-ai`, domain: d, updated: new Date().toISOString().slice(0, 10), keep_days: CLAIM_DAYS,
    acts: ['indexnow'], covers: ['indexnow'], usage: { indexnow: usage },
    claims: [...newest].map(([url, day]) => ({ kind: 'indexnow', url, day, exact: true, detail: 'growthpilot' })),
  };
}
