import { q, now, parseJson, tx } from '../db.js';
import { config } from '../config.js';
import { getJson } from '../lib/http.js';
import { domainOf, truncate, daysSince } from '../lib/text.js';
import { loadIntegration } from '../integrations.js';
import { CONNECTORS } from '../connectors/index.js';
import { logger } from '../lib/log.js';
import { cachedJson, dayStart } from '../lib/cache.js';

/**
 * Search demand from Search Console. Queries where the site already ranks on page one or two
 * ("striking distance", average position 4–20) are what people demonstrably search for and
 * what Google already associates with the site. Discovery searches communities for threads
 * asking exactly those questions, and the reply links to the page that ranks for the query.
 */

export const STRIKING_MIN = 4;
export const STRIKING_MAX = 20;
export const MIN_IMPRESSIONS = 10;
// Fallback CTR of a top-3 result, used only when the site has too little top-3 data of its own
// to measure it. Used to rank queries by headroom, never reported as a forecast.
export const DEFAULT_TOP3_CTR = 0.1;
const CTR_MIN_IMPRESSIONS = 1000;

/**
 * Top-3 click-through rate measured on this site's own Search Console rows (impression-weighted,
 * non-branded and branded alike), with its basis. Falls back to the default when the site has
 * fewer than 1,000 top-3 impressions, and says so.
 */
export function siteTopCtr(siteId) {
  const r = q.get('SELECT SUM(clicks) AS c, SUM(impressions) AS i FROM search_queries WHERE site_id = ? AND position <= 3', siteId) || {};
  if ((r.i || 0) >= CTR_MIN_IMPRESSIONS) return { ctr: r.c / r.i, basis: 'measured', impressions: r.i };
  return { ctr: DEFAULT_TOP3_CTR, basis: 'default', impressions: r.i || 0 };
}
export const MAX_DEMAND_QUERIES = 5;

const day = (offset) => new Date(Date.now() - offset * 86400_000).toISOString().slice(0, 10);

/** Replaces the site's query × page rows with the last 28 days from Search Console. */
export async function syncSearchQueries(siteId, integ, gscProperty, { signal } = {}) {
  const startDate = day(28);
  const endDate = day(1);
  const rows = [];
  // Page through up to 25,000 rows (Search Console returns at most 25,000 per request).
  for (let startRow = 0; startRow < 25000; startRow += 5000) {
    const res = await CONNECTORS.google.gscQuery(integ, gscProperty, { startDate, endDate, dimensions: ['query', 'page'], rowLimit: 5000, startRow, dataState: 'final' }, signal);
    rows.push(...(res.rows || []));
    if ((res.rows || []).length < 5000) break;
  }
  signal?.throwIfAborted();
  // Search Console sorts by clicks, so a capped read keeps the most-clicked rows; it is logged.
  if (rows.length >= 25000) logger('demand', { siteId }).warn('Search Console has more than 25,000 query/page rows; the 25,000 with most clicks were kept');
  const ts = now();
  tx(() => {
    q.run('DELETE FROM search_queries WHERE site_id = ?', siteId);
    for (const r of rows) {
      q.run(
        'INSERT INTO search_queries (site_id, query, page, clicks, impressions, ctr, position, start_date, end_date, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(site_id, query, page) DO NOTHING',
        siteId, String(r.keys[0]).slice(0, 300), String(r.keys[1]).slice(0, 1000), r.clicks || 0, r.impressions || 0, r.ctr || 0, r.position || 0, startDate, endDate, ts,
      );
    }
  });
  return rows.length;
}

/** Striking-distance queries for the site, best headroom first. One row per query (its strongest page). */
export function strikingDistance(siteId, { limit = MAX_DEMAND_QUERIES } = {}) {
  const site = q.get('SELECT domain, name, brand_terms FROM sites WHERE id = ?', siteId);
  if (!site) return [];
  const brand = [site.domain.split('.')[0], site.name, ...parseJson(site.brand_terms, [])]
    .map((b) => String(b || '').toLowerCase().trim()).filter((b) => b.length >= 3);
  const top = siteTopCtr(siteId);
  const byQuery = new Map();
  for (const r of q.all(
    'SELECT * FROM search_queries WHERE site_id = ? AND position >= ? AND position <= ? AND impressions >= ? ORDER BY impressions DESC LIMIT 2000',
    siteId, STRIKING_MIN, STRIKING_MAX, MIN_IMPRESSIONS,
  )) {
    const query = r.query.toLowerCase();
    if (query.split(/\s+/).length < 2) continue; // single words are too ambiguous to find matching threads
    if (brand.some((b) => query.includes(b))) continue; // navigational: promotion adds nothing
    if (domainOf(r.page) !== site.domain) continue;
    const prev = byQuery.get(query);
    if (!prev || r.impressions > prev.impressions) byQuery.set(query, r);
  }
  const rows = [...byQuery.values()]
    .map((r) => ({
      query: r.query, page: r.page, position: Math.round(r.position * 10) / 10, impressions: r.impressions, clicks: r.clicks,
      ctr: Math.round(r.ctr * 1000) / 1000, headroom: Math.round(r.impressions * Math.max(0, top.ctr - r.ctr)), ctr_basis: top.basis, period: `${r.start_date}–${r.end_date}`,
    }))
    .sort((a, b) => b.headroom - a.headroom || b.impressions - a.impressions);
  return clusterQueries(rows).slice(0, limit);
}

const STOP = new Set('a an the to for of in on and or with without how what why which is are can do does should vs versus best my your i you it'.split(' '));
const tokens = (s) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)).map((w) => w.replace(/(ies)$/, 'y').replace(/(?<=[^s])s$/, '')));
const jaccard = (a, b) => {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n || 1);
};

/**
 * Groups near-identical queries ("htmx tutorial", "htmx tutorials for beginners") into one
 * topic, so discovery searches once per topic instead of once per wording. Queries join a
 * topic that ranks with the same page and shares half its words, or any topic sharing three
 * quarters. The topic keeps its strongest query as the search phrase and sums the demand.
 * Input must be sorted by headroom (strongest first).
 */
export function clusterQueries(rows) {
  const clusters = [];
  for (const r of rows) {
    const t = tokens(r.query);
    const c = clusters.find((k) => { const j = jaccard(k.tokens, t); return (k.page === r.page && j >= 0.5) || j >= 0.75; });
    if (c) {
      c.members.push(r.query);
      c.impressions += r.impressions;
      c.clicks += r.clicks;
      c.headroom += r.headroom;
      for (const x of t) c.tokens.add(x);
    } else clusters.push({ ...r, members: [r.query], tokens: t });
  }
  return clusters
    .map(({ tokens: _t, ...c }) => c)
    .sort((a, b) => b.headroom - a.headroom || b.impressions - a.impressions);
}

const intentOf = (text) => (/\?\s*$/.test(String(text).trim()) || /^(how|what|why|which|is|can|should|does)\b/i.test(String(text).trim()) ? 'question' : 'discussion');

/** Discovery source: community threads that ask what the site already ranks for. */
export async function searchDemand(ctx) {
  const { site, a, signal, log } = ctx;
  const queries = strikingDistance(site.id);
  if (!queries.length) {
    const any = q.get('SELECT COUNT(*) AS n FROM search_queries WHERE site_id = ?', site.id).n;
    return { unavailable: any ? 'No striking-distance queries (position 4–20, 10+ impressions, non-branded) in the last 28 days' : 'Connect Google and choose a Search Console property for this site, then sync' };
  }
  const out = [];
  const meta = (sq) => ({ query: sq.query, related: sq.members.length > 1 ? sq.members.slice(1, 8) : undefined, page: sq.page, position: sq.position, impressions: sq.impressions, clicks: sq.clicks, period: sq.period });
  const hnSince = dayStart() - 21 * 86400;
  const seFrom = dayStart() - 365 * 86400;
  const seKey = loadIntegration('stackexchange')?.config?.key;
  const reddit = loadIntegration('reddit')?.config;
  for (const sq of queries) {
    const base = { source: 'search-demand' };
    const res = await cachedJson(`${config.apiBase.hn}/search?query=${encodeURIComponent(sq.query)}&tags=story&typoTolerance=false&numericFilters=created_at_i>${hnSince},points>3&hitsPerPage=5`, { signal });
    for (const h of res.hits || []) {
      if (domainOf(h.url || '') === site.domain) continue;
      out.push({
        ...base, channel: 'hackernews', kind: 'discussion',
        title: h.title, url: `https://news.ycombinator.com/item?id=${h.objectID}`, target: 'news.ycombinator.com',
        dedupe_key: `hn:item:${h.objectID}`,
        details: { story_url: h.url, author: h.author, created_at: h.created_at, text: truncate(h.story_text || '', 1500), search_query: meta(sq), target_page: sq.page },
        signals: { audience: h.points, audienceRef: 300, comments: h.num_comments, ageDays: daysSince(h.created_at), intent: intentOf(h.title), searchDemand: sq.impressions },
        compliance: { risk: 0.45, notes: ['HN guidelines: comment only with substantive, on-topic contributions; disclose affiliation; no marketing language.'] },
      });
    }
    for (const s of (a.stackexchange_sites || []).slice(0, 2)) {
      const se = await cachedJson(`${config.apiBase.stackexchange}/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(sq.query)}&closed=False&fromdate=${seFrom}&pagesize=4&site=${encodeURIComponent(s)}${seKey ? `&key=${encodeURIComponent(seKey)}` : ''}`, { signal });
      for (const it of se.items || []) {
        if (it.is_answered && it.accepted_answer_id) continue;
        out.push({
          ...base, channel: 'stackexchange', kind: 'discussion',
          title: it.title.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
          url: it.link, target: s, dedupe_key: `se:${s}:${it.question_id}`,
          details: { tags: it.tags, answer_count: it.answer_count, search_query: meta(sq), target_page: sq.page },
          signals: { audience: it.view_count, audienceRef: 3000, comments: it.answer_count, ageDays: daysSince(it.creation_date * 1000), intent: 'question', searchDemand: sq.impressions },
          compliance: { risk: 0.5, notes: ['Answers must fully solve the question on their own.', 'Disclose affiliation whenever you link your own site (required by Stack Exchange).'] },
        });
      }
    }
    if (reddit) {
      try {
        const rr = await CONNECTORS.reddit.get(reddit, `/search?q=${encodeURIComponent(sq.query)}&sort=relevance&t=month&limit=5&type=link`, signal);
        for (const c of rr.data?.children || []) {
          const p = c.data;
          if (p.over_18 || p.locked || p.archived) continue;
          out.push({
            ...base, channel: 'reddit', kind: 'discussion',
            title: p.title, url: `https://www.reddit.com${p.permalink}`, target: `r/${p.subreddit}`, dedupe_key: `reddit:post:${p.id}`,
            details: { subreddit: p.subreddit, text: truncate(p.selftext || '', 1500), created_utc: p.created_utc, search_query: meta(sq), target_page: sq.page },
            signals: { audience: p.score + p.num_comments * 2, audienceRef: 400, comments: p.num_comments, ageDays: daysSince(p.created_utc * 1000), intent: intentOf(p.title), searchDemand: sq.impressions },
            compliance: { risk: 0.5, notes: ['Reply only if you can genuinely answer the question; disclose that you made the site.'] },
          });
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        log.warn(`Reddit search for "${sq.query}" failed: ${err.message}`);
      }
    }
  }
  log.info(`Search demand: ${queries.length} striking-distance queries → ${out.length} threads`);
  return out;
}
