import { q, now, tx, parseJson } from '../db.js';
import { http } from '../lib/http.js';
import { parseCsv } from '../lib/csv.js';
import { canonicalUrl, tokenize, truncate } from '../lib/text.js';
import { logger } from '../lib/log.js';
import { cohortOf } from './experiment.js';

/**
 * Page inventory: every page of a site with what is known about it, so promotion targets the
 * page that deserves it (indexable, relevant, earning) instead of the home page.
 *
 * Sources, all optional and merged per page:
 * - the site's sitemaps (robots.txt Sitemap: lines, /sitemap.xml, /sitemap_index.xml);
 * - index-engine's out/urls.csv: Google's verdict per URL (index-engine owns index state);
 * - amazon-optimization's reports/<date>/pages.csv: Amazon links and clicks, GA sessions,
 *   Search Console clicks per page (amazon-optimization owns earnings).
 * GrowthPilot never writes index state itself: it reads it.
 */

export const STATES = ['indexed', 'not_indexed', 'blocked', 'unknown'];

const bare = (d) => String(d || '').toLowerCase().replace(/^www\./, '');
const keyOf = (url) => canonicalUrl(url);
const int = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// index-engine buckets (engine/triage.py). Blocked pages are never promoted.
const IE_BUCKET = {
  INDEXED: 'indexed',
  DISCOVERED_NOT_INDEXED: 'not_indexed', CRAWLED_NOT_INDEXED: 'not_indexed', UNKNOWN_TO_GOOGLE: 'not_indexed',
  NOINDEX: 'blocked', REDIRECTS: 'blocked', GOOGLE_PICKED_OTHER: 'blocked', BLOCKED: 'blocked', NOT_FOUND: 'blocked', ERRORS: 'blocked', ROBOTS_BLOCKED: 'blocked',
  GOOGLE_STALE: 'unknown', NOT_INSPECTED: 'unknown',
};

function ieState(bucket) {
  const b = String(bucket || '').toUpperCase();
  if (IE_BUCKET[b]) return IE_BUCKET[b];
  if (/NOT_INDEXED/.test(b)) return 'not_indexed';
  if (/NOINDEX|REDIRECT|404|ERROR|BLOCK|CANONICAL/.test(b)) return 'blocked';
  return 'unknown';
}

/** Google's coverage text (as amazon-optimization's report quotes it). */
export function verdictState(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return 'unknown';
  if (/submitted and indexed|indexed, not submitted|^indexed/.test(t)) return 'indexed';
  if (/noindex|not found|404|redirect|alternate page|duplicate|blocked|soft 404|server error|5xx/.test(t)) return 'blocked';
  if (/unknown to google|discovered|crawled - currently not indexed|crawled, currently not indexed/.test(t)) return 'not_indexed';
  return 'unknown';
}

function detectFormat(header) {
  const h = new Set(header);
  if (h.has('url') && h.has('bucket')) return 'index-engine';
  if (h.has('url') && (h.has('ga_amazon_clicks') || h.has('amazon_links'))) return 'amazon-optimization';
  if (h.has('url')) return 'generic';
  return null;
}

/**
 * Imports a CSV report. Rows are matched to sites by domain ("www." ignored); rows for domains
 * that are not sites here are counted and skipped. Returns a summary per site.
 */
export function importPagesCsv(text, { siteId = null } = {}) {
  const { header, rows } = parseCsv(text);
  const format = detectFormat(header);
  if (!format) throw Object.assign(new Error('Unrecognised CSV: it needs a "url" column (index-engine urls.csv or amazon-optimization pages.csv)'), { status: 400 });
  const sites = siteId ? q.all('SELECT id, domain, url FROM sites WHERE id = ?', siteId) : q.all('SELECT id, domain, url FROM sites');
  const byDomain = new Map(sites.map((s) => [bare(s.domain), s]));
  const out = { format, rows: rows.length, updated: 0, sites: {}, skipped: { other_domain: 0, bad_url: 0 } };
  const ts = now();
  tx(() => {
    for (const r of rows) {
      let u;
      try {
        u = new URL(r.url);
        if (!/^https?:$/.test(u.protocol)) throw new Error('scheme');
      } catch {
        out.skipped.bad_url++;
        continue;
      }
      const site = byDomain.get(bare(u.hostname));
      if (!site) {
        out.skipped.other_domain++;
        continue;
      }
      upsertPage(site.id, r.url, rowFields(format, r), format, ts);
      out.updated++;
      out.sites[site.domain] = (out.sites[site.domain] || 0) + 1;
    }
  });
  logger('pages').info(`Imported ${out.updated} pages from ${format} CSV`, out);
  return out;
}

function rowFields(format, r) {
  if (format === 'index-engine') {
    const checked = /checked (\d{4}-\d{2}-\d{2})/i.exec(r.reason || '')?.[1] || null;
    return {
      index: { state: ieState(r.bucket), reason: truncate(r.google || r.reason || r.bucket || '', 300), checked_at: checked },
      title: r.title || null, words: int(r.words), in_sitemap: r.in_sitemap === '' ? null : /^(1|true|yes)$/i.test(r.in_sitemap) ? 1 : 0,
    };
  }
  if (format === 'amazon-optimization') {
    const status = int(r.status);
    let state = verdictState(r.google_index || r.google_verdict);
    if (status && status !== 200) state = 'blocked';
    return {
      index: { state, reason: truncate(r.google_index || '', 300), checked_at: r.google_last_crawl || null, weak: true },
      http_status: status, words: int(r.words), commercial: int(r.commercial_intent),
      amazon_links: int(r.amazon_links), amazon_clicks: int(r.ga_amazon_clicks), ga_sessions: int(r.ga_sessions),
      gsc_clicks: int(r.gsc_clicks), gsc_impressions: int(r.gsc_impressions), gsc_position: num(r.gsc_position),
    };
  }
  return { title: r.title || null, index: r.index_state && STATES.includes(r.index_state) ? { state: r.index_state, reason: r.index_reason || null } : null };
}

/**
 * Merges what one source knows about a page. index-engine's verdict wins over a verdict quoted
 * second-hand (amazon-optimization's), which only fills a page index-engine has not reported.
 */
export function upsertPage(siteId, url, f, source, ts = now()) {
  const key = keyOf(url);
  if (!key) return;
  const row = q.get('SELECT * FROM pages WHERE site_id = ? AND url_key = ?', siteId, key);
  const sources = parseJson(row?.sources, {});
  sources[source] = ts;
  const set = {};
  for (const k of ['title', 'words', 'in_sitemap', 'http_status', 'commercial', 'amazon_links', 'amazon_clicks', 'ga_sessions', 'gsc_clicks', 'gsc_impressions', 'gsc_position', 'image_url']) {
    if (f[k] !== undefined && f[k] !== null) set[k] = f[k];
  }
  if (f.index && !(f.index.weak && sources['index-engine'])) {
    set.index_state = f.index.state;
    set.index_reason = f.index.reason || null;
    set.index_checked_at = f.index.checked_at || null;
  }
  if (!row) {
    q.run(
      `INSERT INTO pages (site_id, url, url_key, title, words, in_sitemap, http_status, index_state, index_reason, index_checked_at, commercial, amazon_links, amazon_clicks, gsc_clicks, gsc_impressions, gsc_position, ga_sessions, image_url, sources, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      siteId, url, key, set.title ?? null, set.words ?? null, set.in_sitemap ?? null, set.http_status ?? null, set.index_state || 'unknown', set.index_reason ?? null, set.index_checked_at ?? null,
      set.commercial ?? null, set.amazon_links ?? null, set.amazon_clicks ?? null, set.gsc_clicks ?? null, set.gsc_impressions ?? null, set.gsc_position ?? null, set.ga_sessions ?? null, set.image_url ?? null, JSON.stringify(sources), ts,
    );
    return;
  }
  const cols = Object.keys(set);
  q.run(`UPDATE pages SET ${cols.map((c) => `${c} = ?`).join(', ')}${cols.length ? ', ' : ''}sources = ?, updated_at = ? WHERE id = ?`, ...cols.map((c) => set[c]), JSON.stringify(sources), ts, row.id);
}

// ---------------------------------------------------------------- sitemaps

export const SITEMAP_LIMITS = { files: 20, urls: 5000 };

const locs = (xml, tag) => [...String(xml).matchAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<loc>\\s*([^<\\s]+)\\s*</loc>`, 'gi'))].map((m) => m[1].replace(/&amp;/g, '&'));

/** Reads the site's sitemaps (same host only) into the inventory. Index state is left as it is. */
export async function syncSitemap(siteId, { signal, limits = SITEMAP_LIMITS } = {}) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  if (!site) throw Object.assign(new Error('Site not found'), { permanent: true });
  const origin = new URL(site.url).origin;
  const sameSite = (u) => {
    try {
      return bare(new URL(u).hostname) === bare(site.domain);
    } catch {
      return false;
    }
  };
  const queue = [];
  try {
    const robots = (await http(`${origin}/robots.txt`, { publicOnly: true, signal, maxBytes: 500_000, retries: 0 })).text;
    for (const m of robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)) if (sameSite(m[1])) queue.push(m[1]);
  } catch {
    // no robots.txt: fall back to the usual locations
  }
  if (!queue.length) queue.push(`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`);
  const seen = new Set();
  const urls = new Set();
  let files = 0;
  while (queue.length && files < limits.files && urls.size < limits.urls) {
    const sm = queue.shift();
    if (seen.has(sm) || /\.gz($|\?)/i.test(sm)) continue;
    seen.add(sm);
    let xml;
    try {
      xml = (await http(sm, { publicOnly: true, signal, maxBytes: 10_000_000, retries: 0 })).text;
    } catch {
      continue;
    }
    files++;
    for (const child of locs(xml, 'sitemap')) if (sameSite(child) && !seen.has(child)) queue.push(child);
    for (const u of locs(xml, 'url')) {
      if (urls.size >= limits.urls) break;
      if (sameSite(u)) urls.add(u);
    }
  }
  const ts = now();
  tx(() => {
    for (const u of urls) upsertPage(siteId, u, { in_sitemap: 1 }, 'sitemap', ts);
    q.run('UPDATE sites SET pages_synced_at = ? WHERE id = ?', ts, siteId);
  });
  logger('pages', { siteId }).info(`Sitemaps: ${files} read, ${urls.size} pages`);
  return { files, pages: urls.size, truncated: urls.size >= limits.urls };
}

// ---------------------------------------------------------------- value and matching

/** Money per visit of a page: its Amazon click-through times the site's earnings per click. */
export function valuePerVisit(page, site) {
  const epc = Number(site?.epc);
  if (!(epc > 0) || !(page?.ga_sessions > 0) || page.amazon_clicks == null) return null;
  return (epc * page.amazon_clicks) / page.ga_sessions;
}

const slugWords = (url) => {
  try {
    return decodeURIComponent(new URL(url).pathname).replace(/[-_/.]+/g, ' ');
  } catch {
    return '';
  }
};

/** Pages a promotion may point at, with their token sets, loaded once per discovery or scoring pass. */
export function loadPageIndex(siteId) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const home = keyOf(site?.url || '');
  const pages = q.all(`SELECT * FROM pages WHERE site_id = ? AND index_state != 'blocked' AND (http_status IS NULL OR http_status = 200)`, siteId)
    .filter((p) => p.url_key !== home && !isUtilityPage(p.url))
    .map((p) => ({ ...p, tokens: new Set(tokenize(`${p.title || ''} ${slugWords(p.url)}`)), value: valuePerVisit(p, site) }));
  const maxValue = Math.max(0, ...pages.map((p) => p.value || 0));
  return { site, pages, maxValue, total: q.get('SELECT COUNT(*) AS n FROM pages WHERE site_id = ?', siteId).n };
}

// Pages nobody should be sent to from a promotion: contact and legal pages, author and archive
// listings, account and cart pages.
const UTILITY_RE = /\/(contact(-us)?|about(-(us|me|the-(editor|author|team|site)))?|meet-the-[\w-]+|our-team|team|authors?|editors?|privacy(-policy)?|terms([-_](of[-_])?(service|use))?|cookie[-\w]*|disclaimer|disclosure|affiliate-disclosure|editorial[-\w]*|accessibility|sitemap[-\w.]*|author|tag|tags|category|categories|page\/\d+|search|login|log-in|register|account|my-account|cart|checkout|wp-login\.php|feed)(\/|$|\?)/i;
export const isUtilityPage = (url) => {
  try {
    return UTILITY_RE.test(new URL(url).pathname);
  } catch {
    return true;
  }
};

export const MATCH_MIN_SHARED = 2;
export const MATCH_MIN_SHARE = 0.34;

/**
 * The page an opportunity should promote: the most relevant indexable page, earning pages
 * preferred among equally relevant ones. Holdout pages are skipped (they are kept unpromoted
 * to measure lift). null when nothing matches well enough: the caller then uses the home page.
 */
export function pickTargetPage(index, text) {
  if (!index?.pages.length) return null;
  const words = new Set(tokenize(text));
  let best = null;
  for (const p of index.pages) {
    if (p.tokens.size < 2) continue;
    let shared = 0;
    for (const t of p.tokens) if (words.has(t)) shared++;
    const share = shared / Math.min(p.tokens.size, 6);
    if (shared < MATCH_MIN_SHARED || share < MATCH_MIN_SHARE) continue;
    const valueBoost = index.maxValue > 0 && p.value ? 0.5 * (p.value / index.maxValue) : 0;
    const score = share * (1 + valueBoost) * (p.index_state === 'indexed' ? 1.1 : 1);
    if (!best || score > best.score) best = { page: p, score, shared, share };
  }
  if (!best) return null;
  if (index.site && cohortOf(index.site, best.page.url) === 'holdout') return null;
  return best;
}

/** What is known about one page (by URL), for scoring and the dashboard. */
export function pageInfo(siteId, url) {
  const key = keyOf(url || '');
  if (!key) return null;
  const p = q.get('SELECT * FROM pages WHERE site_id = ? AND url_key = ?', siteId, key);
  if (!p) return null;
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  return { url: p.url, title: p.title, index_state: p.index_state, index_reason: p.index_reason, index_checked_at: p.index_checked_at, value_per_visit: valuePerVisit(p, site), amazon_clicks: p.amazon_clicks, ga_sessions: p.ga_sessions, commercial: p.commercial };
}

export function pagesSummary(siteId) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const counts = Object.fromEntries(STATES.map((s) => [s, 0]));
  for (const r of q.all('SELECT index_state AS s, COUNT(*) AS n FROM pages WHERE site_id = ? GROUP BY index_state', siteId)) counts[r.s] = r.n;
  const sources = {};
  for (const r of q.all('SELECT sources FROM pages WHERE site_id = ?', siteId)) {
    for (const [k, t] of Object.entries(parseJson(r.sources, {}))) if (!sources[k] || t > sources[k]) sources[k] = t;
  }
  return { total: Object.values(counts).reduce((a, b) => a + b, 0), counts, sources, synced_at: site?.pages_synced_at || null, epc: site?.epc ?? null, epc_currency: site?.epc_currency || null };
}

/** Pages for the dashboard, filterable by state, best earners first. */
export function listPages(siteId, { state, limit = 100, offset = 0 } = {}) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const rows = q.all(
    `SELECT * FROM pages WHERE site_id = ? ${state ? 'AND index_state = ?' : ''}
     ORDER BY COALESCE(amazon_clicks, 0) DESC, COALESCE(gsc_clicks, 0) DESC, url LIMIT ? OFFSET ?`,
    siteId, ...(state ? [state] : []), Math.min(500, limit), offset,
  );
  return rows.map((p) => ({ ...p, sources: parseJson(p.sources, {}), value_per_visit: valuePerVisit(p, site) }));
}
