import { q, now, parseJson, tx } from '../db.js';
import { config } from '../config.js';
import { getJson } from '../lib/http.js';
import { checkBacklink } from '../lib/page.js';
import { domainOf, truncate } from '../lib/text.js';
import { loadIntegration } from '../integrations.js';
import { CONNECTORS } from '../connectors/index.js';
import { logger } from '../lib/log.js';
import { syncSearchQueries } from './demand.js';
import { storePageClicks } from './experiment.js';

const day = (offset) => new Date(Date.now() - offset * 86400_000).toISOString().slice(0, 10);

export function putMetric(siteId, source, metric, date, value, dim = '') {
  q.run(
    `INSERT INTO metrics (site_id, source, metric, dim, date, value, collected_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(site_id, source, metric, dim, date) DO UPDATE SET value = excluded.value, collected_at = excluded.collected_at`,
    siteId, source, metric, dim, date, value, now(),
  );
}

// First sync of a source backfills the whole learning window; later syncs refresh 30 days.
export const BACKFILL_DAYS = 90;
const hasHistory = (siteId, source) => Boolean(q.get('SELECT 1 FROM metrics WHERE site_id = ? AND source = ? LIMIT 1', siteId, source));

/**
 * Runs a GA4 report page by page until every row is read (the API caps one page at 100k).
 * Throws when the report has more rows than `maxRows`: a partial import would replace
 * complete data with a truncated window, so nothing is stored instead.
 */
export async function ga4AllRows(g, integ, property, body, { pageSize = 10000, maxRows = 200000, signal } = {}) {
  const rows = [];
  let total = null;
  for (let offset = 0; ; offset += pageSize) {
    const res = await g.ga4Report(integ, property, { ...body, limit: pageSize, offset }, signal);
    total = res.rowCount ?? total;
    rows.push(...(res.rows || []));
    // Without a rowCount, only a short page proves the report is complete.
    if (!res.rows?.length || (total !== null ? rows.length >= total : res.rows.length < pageSize)) break;
    if (rows.length >= maxRows) throw new Error(`GA4 report has ${total} rows, more than the ${maxRows} one sync reads; the previous data was kept`);
  }
  return rows;
}

/**
 * Search Console: daily clicks/impressions/CTR/position for the site property (and the submitted
 * page). Only finalised days are stored: the most recent 2-3 days are still incomplete and would
 * make every week-over-week comparison look like a drop.
 */
export async function syncGsc(siteId, { signal } = {}) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const integ = loadIntegration('google');
  if (!integ?.config?.refreshToken) return { skipped: 'google not connected' };
  if (!site.gsc_property) return { skipped: 'no Search Console property selected for this site' };
  const g = CONNECTORS.google;
  const days = hasHistory(siteId, 'gsc') ? 30 : BACKFILL_DAYS;
  const body = { startDate: day(days), endDate: day(1), dimensions: ['date'], rowLimit: 1000, dataState: 'final' };
  const total = await g.gscQuery(integ, site.gsc_property, body, signal);
  const page = await g.gscQuery(integ, site.gsc_property, { ...body, dimensionFilterGroups: [{ filters: [{ dimension: 'page', operator: 'equals', expression: site.url }] }] }, signal);
  // A cancelled or timed-out job must not write after it has given up its claim.
  signal?.throwIfAborted();
  tx(() => {
    for (const r of total.rows || []) {
      putMetric(siteId, 'gsc', 'clicks', r.keys[0], r.clicks);
      putMetric(siteId, 'gsc', 'impressions', r.keys[0], r.impressions);
      putMetric(siteId, 'gsc', 'ctr', r.keys[0], r.ctr);
      putMetric(siteId, 'gsc', 'position', r.keys[0], r.position);
    }
    for (const r of page.rows || []) {
      putMetric(siteId, 'gsc', 'clicks', r.keys[0], r.clicks, 'page');
      putMetric(siteId, 'gsc', 'impressions', r.keys[0], r.impressions, 'page');
    }
  });
  const pages = await syncPageClicks(siteId, g, integ, site.gsc_property, body, { signal });
  const queries = await syncSearchQueries(siteId, integ, site.gsc_property, { signal });
  logger('monitor', { siteId }).info(`Search Console synced: ${(total.rows || []).length} days, ${queries} query/page rows`);
  return { days: (total.rows || []).length, queries, pages, backfill: days === BACKFILL_DAYS };
}

/**
 * Daily clicks per page (for the holdout test), read page by page. A report larger than
 * maxRows is not stored at all: a partial import would bias the comparison.
 */
export async function syncPageClicks(siteId, g, integ, property, body, { signal, pageSize = 25000, maxRows = 200000 } = {}) {
  const rows = [];
  for (let startRow = 0; ; startRow += pageSize) {
    const res = await g.gscQuery(integ, property, { ...body, dimensions: ['date', 'page'], rowLimit: pageSize, startRow }, signal);
    rows.push(...(res.rows || []));
    if (!res.rows || res.rows.length < pageSize) break;
    if (rows.length >= maxRows) {
      logger('monitor', { siteId }).warn(`Search Console page report has more than ${maxRows} rows; page-level clicks not updated`);
      return { skipped: 'too many rows' };
    }
  }
  signal?.throwIfAborted();
  tx(() => storePageClicks(siteId, rows));
  return { rows: rows.length };
}

/** GA4: site totals, referral sources, and sessions/key events/revenue attributed to GrowthPilot UTM links. */
export async function syncGa4(siteId, { signal } = {}) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const integ = loadIntegration('google');
  if (!integ?.config?.refreshToken) return { skipped: 'google not connected' };
  if (!site.ga4_property) return { skipped: 'no GA4 property selected for this site' };
  const g = CONNECTORS.google;
  const days = hasHistory(siteId, 'ga4') ? 30 : BACKFILL_DAYS;
  const dateRanges = [{ startDate: `${days}daysAgo`, endDate: 'yesterday' }];
  const metrics = [{ name: 'sessions' }, { name: 'keyEvents' }, { name: 'totalRevenue' }];
  // A GA4 property can be shared by several sites: count only this site's hostname.
  const host = { filter: { fieldName: 'hostName', inListFilter: { values: [site.domain, `www.${site.domain}`] } } };
  const filter = (...f) => ({ andGroup: { expressions: [host, ...f] } });
  const totals = await ga4AllRows(g, integ, site.ga4_property, { dateRanges, dimensions: [{ name: 'date' }], metrics, dimensionFilter: host }, { signal });
  const campaignAll = await ga4AllRows(g, integ, site.ga4_property, {
    dateRanges, metrics,
    dimensions: [{ name: 'date' }, { name: 'sessionSource' }, { name: 'sessionManualAdContent' }],
    dimensionFilter: filter({ filter: { fieldName: 'sessionCampaignName', stringFilter: { matchType: 'EXACT', value: 'growthpilot' } } }),
  }, { signal });
  // utm_content is opp<ID>; IDs are global, so only this site's opportunities are its results.
  const ownOpps = new Set(q.all('SELECT id FROM opportunities WHERE site_id = ?', siteId).map((r) => `opp${r.id}`));
  const campaign = { rows: campaignAll.filter((r) => ownOpps.has(r.dimensionValues[2]?.value)) };
  // Plain referrals, excluding sessions that came through GrowthPilot's own tagged links.
  const referral = { rows: await ga4AllRows(g, integ, site.ga4_property, {
    dateRanges, metrics: [{ name: 'sessions' }],
    dimensions: [{ name: 'date' }, { name: 'sessionSource' }],
    dimensionFilter: filter(
      { filter: { fieldName: 'sessionMedium', stringFilter: { matchType: 'EXACT', value: 'referral' } } },
      { notExpression: { filter: { fieldName: 'sessionCampaignName', stringFilter: { matchType: 'EXACT', value: 'growthpilot' } } } },
    ),
  }, { signal }) };
  signal?.throwIfAborted();
  const ymd = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  const val = (r, i) => Number(r.metricValues[i]?.value || 0);
  tx(() => {
    for (const r of totals) {
      const d = ymd(r.dimensionValues[0].value);
      putMetric(siteId, 'ga4', 'sessions', d, val(r, 0));
      putMetric(siteId, 'ga4', 'key_events', d, val(r, 1));
      putMetric(siteId, 'ga4', 'revenue', d, val(r, 2));
    }
    // Clear the attributed window first so re-syncs replace rather than double-count.
    q.run(`DELETE FROM metrics WHERE site_id = ? AND source = 'ga4_utm' AND date >= ?`, siteId, day(days + 1));
    for (const r of campaign.rows || []) {
      const d = ymd(r.dimensionValues[0].value);
      const dim = `${r.dimensionValues[1].value}|${r.dimensionValues[2].value}`;
      putMetric(siteId, 'ga4_utm', 'sessions', d, val(r, 0), dim);
      putMetric(siteId, 'ga4_utm', 'key_events', d, val(r, 1), dim);
      putMetric(siteId, 'ga4_utm', 'revenue', d, val(r, 2), dim);
    }
    q.run(`DELETE FROM metrics WHERE site_id = ? AND source = 'ga4_referral' AND date >= ?`, siteId, day(days + 1));
    for (const r of referral.rows || []) {
      putMetric(siteId, 'ga4_referral', 'sessions', ymd(r.dimensionValues[0].value), val(r, 0), r.dimensionValues[1].value);
    }
  });
  const foreign = campaignAll.length - campaign.rows.length;
  logger('monitor', { siteId }).info(`GA4 synced: ${totals.length} days, ${campaign.rows.length} attributed rows${foreign ? `, ${foreign} rows of other sites' posts ignored` : ''}`);
  return { days: totals.length, attributed: campaign.rows.length, ignored_foreign: foreign, backfill: days === BACKFILL_DAYS };
}

function saveMention(siteId, m) {
  const r = q.run(
    `INSERT INTO mentions (site_id, source, kind, competitor_domain, url, title, snippet, author, published_at, engagement, found_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(site_id, url, kind, competitor_domain) DO UPDATE SET engagement = excluded.engagement`,
    siteId, m.source, m.kind, m.competitor || '', m.url, truncate(m.title || '', 300), truncate(m.snippet || '', 500), m.author || null, m.published_at || null, m.engagement || {}, now(),
  );
  return r.changes;
}

/** Brand/domain mentions (and competitor mentions) across HN, Reddit, Bluesky and Mastodon. */
export async function scanMentions(siteId, { signal } = {}) {
  const log = logger('monitor', { siteId });
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const competitors = q.all('SELECT domain FROM competitors WHERE site_id = ?', siteId);
  const brand = parseJson(site.brand_terms, []).filter((b) => b && b.length >= 4 && b !== site.domain);
  const before = q.get('SELECT COUNT(*) AS n FROM mentions WHERE site_id = ?', siteId).n;
  const targets = [{ term: site.domain, kind: 'domain' }, ...brand.slice(0, 2).map((t) => ({ term: t, kind: 'brand' })), ...competitors.slice(0, 5).map((c) => ({ term: c.domain, kind: 'competitor', competitor: c.domain }))];
  const report = {};

  const hn = async () => {
    for (const t of targets) {
      const isDomain = t.kind !== 'brand';
      const res = await getJson(`${config.apiBase.hn}/search_by_date?query=${encodeURIComponent(t.term)}${isDomain ? '&restrictSearchableAttributes=url' : ''}&tags=(story,comment)&hitsPerPage=20`, { signal });
      for (const h of res.hits || []) {
        if (isDomain && !domainOf(h.url || '').endsWith(t.term)) continue;
        if (!isDomain && !new RegExp(`\\b${t.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(`${h.title || ''} ${h.comment_text || ''} ${h.story_text || ''}`)) continue;
        saveMention(siteId, { source: 'hackernews', kind: t.kind, competitor: t.competitor, url: `https://news.ycombinator.com/item?id=${h.objectID}`, title: h.title || h.story_title, snippet: (h.comment_text || h.story_text || '').replace(/<[^>]+>/g, ' '), author: h.author, published_at: h.created_at, engagement: { points: h.points, comments: h.num_comments } });
      }
    }
  };
  const reddit = async () => {
    const cfg = loadIntegration('reddit')?.config;
    for (const t of targets.filter((x) => x.kind !== 'brand')) {
      let res;
      try {
        res = await CONNECTORS.reddit.get(cfg, `/search?q=${encodeURIComponent(`site:${t.term}`)}&sort=new&limit=25`, signal);
      } catch (err) {
        // Same rule as discovery: without the integration Reddit refuses servers; that is a
        // missing integration, not a failing source.
        if (!cfg && [401, 403, 429].includes(err.status)) return 'unavailable: add the Reddit integration to scan Reddit mentions';
        throw err;
      }
      for (const c of res.data?.children || []) {
        const p = c.data;
        saveMention(siteId, { source: 'reddit', kind: t.kind, competitor: t.competitor, url: `https://www.reddit.com${p.permalink}`, title: p.title, snippet: p.selftext, author: p.author, published_at: new Date(p.created_utc * 1000).toISOString(), engagement: { score: p.score, comments: p.num_comments, subreddit: p.subreddit } });
      }
    }
  };
  const bluesky = async () => {
    const integ = loadIntegration('bluesky');
    if (!integ) return 'unavailable';
    for (const t of targets.slice(0, 4)) {
      for (const p of await CONNECTORS.bluesky.searchPosts(integ.config, t.term, signal)) {
        const rkey = p.uri.split('/').pop();
        saveMention(siteId, { source: 'bluesky', kind: t.kind, competitor: t.competitor, url: `https://bsky.app/profile/${p.author.handle}/post/${rkey}`, title: null, snippet: p.record?.text, author: p.author.handle, published_at: p.indexedAt, engagement: { likes: p.likeCount, reposts: p.repostCount, replies: p.replyCount } });
      }
    }
  };
  const mastodon = async () => {
    const integ = loadIntegration('mastodon');
    if (!integ) return 'unavailable';
    for (const t of targets.slice(0, 3)) {
      for (const s of await CONNECTORS.mastodon.searchStatuses(integ.config, t.term, signal)) {
        saveMention(siteId, { source: 'mastodon', kind: t.kind, competitor: t.competitor, url: s.url, snippet: s.content.replace(/<[^>]+>/g, ' '), author: s.account?.acct, published_at: s.created_at, engagement: { favourites: s.favourites_count, reblogs: s.reblogs_count } });
      }
    }
  };
  for (const [id, fn] of Object.entries({ hackernews: hn, reddit, bluesky, mastodon })) {
    try {
      report[id] = (await fn()) || 'ok';
    } catch (err) {
      if (signal?.aborted) throw err;
      report[id] = `error: ${err.message}`;
      log.warn(`Mention source ${id} failed: ${err.message}`);
    }
  }
  const after = q.get('SELECT COUNT(*) AS n FROM mentions WHERE site_id = ?', siteId).n;
  const own = q.get(`SELECT COUNT(*) AS n FROM mentions WHERE site_id = ? AND kind != 'competitor'`, siteId).n;
  putMetric(siteId, 'internal', 'mentions_total', day(0), own);
  log.info(`Mention scan: ${after - before} new`, { report });
  return { new: after - before, report };
}

/** Re-checks every known backlink; records live/missing and daily totals. */
export async function recheckBacklinks(siteId, { signal } = {}) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const rows = q.all('SELECT * FROM backlinks WHERE site_id = ? ORDER BY last_checked ASC LIMIT 200', siteId);
  let live = 0;
  for (const b of rows) {
    if (b.rel === 'social') {
      live++;
      continue;
    }
    // A backlink recorded for a specific page must still point at that page, not just the domain.
    const chk = await checkBacklink(b.source_url, site.domain, { signal, targets: b.target_url ? [b.target_url] : [] });
    const status = chk.found ? 'live' : chk.domainOnly ? 'wrong_target' : chk.reachable ? 'missing' : 'error';
    if (status === 'live') live++;
    q.run('UPDATE backlinks SET status = ?, http_status = ?, rel = COALESCE(?, rel), anchor = COALESCE(?, anchor), last_checked = ? WHERE id = ?', status, chk.httpStatus, chk.link?.rel ?? null, chk.link?.anchor ?? null, now(), b.id);
  }
  putMetric(siteId, 'internal', 'backlinks_live', day(0), q.get(`SELECT COUNT(*) AS n FROM backlinks WHERE site_id = ? AND status = 'live'`, siteId).n);
  logger('monitor', { siteId }).info(`Backlinks re-checked: ${live}/${rows.length} live`);
  return { checked: rows.length, live };
}
