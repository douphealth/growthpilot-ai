// Expected-value ranking and Search Console demand discovery.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

const hnRequests = [];
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (o) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o));
  if (u.pathname === '/hn/search') {
    hnRequests.push(u.searchParams.get('query'));
    return json({ hits: [{ objectID: '777', title: 'Ask HN: best way to compress png images in CI?', url: null, author: 'a', points: 40, num_comments: 12, created_at: new Date(Date.now() - 86400_000).toISOString(), story_text: '' }] });
  }
  if (u.pathname === '/se/search/advanced') return json({ items: [{ question_id: 9, title: 'How to compress png images losslessly?', link: 'https://stackoverflow.com/q/9', tags: ['png'], answer_count: 0, view_count: 500, creation_date: Math.floor(Date.now() / 1000) - 86400, is_answered: false }] });
  res.writeHead(404).end();
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${mock.address().port}`;

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64'), GP_ALLOW_PRIVATE_FETCH: '1', GP_HN_API: `${base}/hn`, GP_SE_API: `${base}/se` });
const { openDb, q } = await import('../server/db.js');
const value = await import('../server/engine/value.js');
const { optimizeSite } = await import('../server/engine/optimize.js');
const { recordGa4Coverage } = await import('../server/engine/attribution.js');
const { scoreSite, scoreOpportunity, loadScoringContext } = await import('../server/engine/score.js');
const demand = await import('../server/engine/demand.js');
const { targetPageFor } = await import('../server/engine/content.js');
const { CONNECTORS } = await import('../server/connectors/index.js');
openDb(':memory:');

const ts = () => new Date().toISOString();
const daysAgo = (n) => new Date(Date.now() - n * 86400_000).toISOString();
let seq = 0;
let siteId;

before(() => {
  siteId = Number(q.run(`INSERT INTO sites (url, domain, name, created_at, updated_at) VALUES ('https://pixel.test/', 'pixel.test', 'PixelPress', ?, ?)`, ts(), ts()).lastInsertRowid);
});
after(() => mock.close());

const addOpp = (o) => Number(q.run(
  `INSERT INTO opportunities (site_id, channel, kind, title, source, dedupe_key, status, details, signals, compliance, discovered_at, updated_at) VALUES (?, ?, ?, ?, 'test', ?, ?, ?, ?, ?, ?, ?)`,
  siteId, o.channel, o.kind || 'discussion', o.title || 'thread', `k${++seq}`, o.status || 'new', JSON.stringify(o.details || {}), JSON.stringify(o.signals || { relevancePrior: 0.8, audiencePrior: 0.5 }), JSON.stringify({ risk: 0.3 }), ts(), ts(),
).lastInsertRowid);
const addAction = (channel, oppId, finishedDaysAgo, predicted) => Number(q.run(
  `INSERT INTO actions (site_id, opportunity_id, connector, channel, type, mode, status, idempotency_key, created_by, created_at, updated_at, finished_at, predicted)
   VALUES (?, ?, 'manual', ?, 'manual', 'manual', 'published', ?, 'test', ?, ?, ?, ?)`,
  siteId, oppId, channel, `a${++seq}`, daysAgo(finishedDaysAgo), daysAgo(finishedDaysAgo), daysAgo(finishedDaysAgo), predicted ? JSON.stringify(predicted) : null,
).lastInsertRowid);
const metric = (source, m, dim, date, v) => q.run(`INSERT OR REPLACE INTO metrics (site_id, source, metric, dim, date, value, collected_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, siteId, source, m, dim, date, v, ts());

test('value model: estimates without GA4 are labelled as such, and automated posts cost only a review', () => {
  const model = value.loadValueModel(siteId);
  assert.equal(model.ga4, false);
  assert.equal(model.unit, 'sessions');
  const o = { channel: 'hackernews', kind: 'discussion' };
  const manual = value.expectedValue(o, { relevance: 0.6, traffic: 0.5 }, model, false);
  const auto = value.expectedValue({ channel: 'devto', kind: 'discussion' }, { relevance: 0.6, traffic: 0.5 }, model, true);
  assert.equal(manual.basis, 'prior');
  assert.equal(manual.confidence, 0);
  assert.match(manual.evidence, /GA4 not connected/);
  assert.equal(manual.cost_minutes, value.COST_MINUTES.discussion);
  assert.equal(auto.cost_minutes, value.REVIEW_MINUTES);
  assert.ok(auto.per_hour > manual.per_hour);
  const relevant = value.expectedValue(o, { relevance: 0.9, traffic: 0.5 }, model, false);
  assert.ok(relevant.value > manual.value, 'more relevant threads are worth more');
  // No evidence: the heuristic score still leads (65%).
  assert.equal(value.priorityOf(80, { ...manual, per_hour: 1 }, 1, 0, 0.6), Math.round(10 * (0.65 * 80 + 0.35 * 50)) / 10);
});

test('value model: measured GA4 outcomes re-rank channels, and predictions are checked against results', () => {
  q.run(`UPDATE sites SET ga4_property = 'properties/1' WHERE id = ?`, siteId);
  for (let i = 0; i < 30; i++) {
    const d = daysAgo(i + 2).slice(0, 10);
    metric('ga4', 'sessions', '', d, 100);
    metric('ga4', 'key_events', '', d, 2);
    metric('ga4', 'revenue', '', d, 0);
  }
  recordGa4Coverage(siteId, 'properties/1', daysAgo(31).slice(0,10), daysAgo(2).slice(0,10), 'USD');
  // Six matured Hacker News replies that brought nothing; four Stack Exchange answers that brought plenty.
  for (let i = 0; i < 6; i++) addAction('hackernews', addOpp({ channel: 'hackernews', status: 'done' }), 30, { sessions: 6 });
  for (let i = 0; i < 4; i++) {
    const opp = addOpp({ channel: 'stackexchange', status: 'done' });
    addAction('stackexchange', opp, 30, { sessions: 6 });
    metric('ga4_utm', 'sessions', `stackexchange|opp${opp}`, daysAgo(20).slice(0, 10), 60);
    metric('ga4_utm', 'key_events', `stackexchange|opp${opp}`, daysAgo(20).slice(0, 10), 3);
  }
  const hn = addOpp({ channel: 'hackernews' });
  const se = addOpp({ channel: 'stackexchange' });
  optimizeSite(siteId);

  const stat = (c) => q.get('SELECT * FROM channel_stats WHERE site_id = ? AND channel = ?', siteId, c);
  assert.ok(Math.abs(stat('hackernews').exposure - 6) < 1e-6, 'six fully matured posts');
  assert.ok(Math.abs(stat('hackernews').prior_sessions - 6 * value.PRIOR_SESSIONS.discussion) < 1e-6);
  const opp = (id) => ({ ...q.get('SELECT * FROM opportunities WHERE id = ?', id), ev: JSON.parse(q.get('SELECT expected_value FROM opportunities WHERE id = ?', id).expected_value) });
  const h = opp(hn);
  const s = opp(se);
  assert.equal(h.ev.unit, 'key_events', 'GA4 measures key events but no revenue');
  assert.equal(h.ev.basis, 'measured');
  assert.ok(h.ev.confidence > 0.5);
  assert.match(h.ev.evidence, /0 sessions measured vs 36 predicted/);
  assert.ok(s.ev.value > h.ev.value * 3, 'the channel that converts is worth far more');
  assert.ok(s.priority > h.priority, 'and is ranked first');

  const insight = JSON.parse(q.get('SELECT insights FROM sites WHERE id = ?', siteId).insights).find((i) => i.type === 'prediction');
  assert.ok(insight, 'prediction accuracy is reported');
  assert.equal(insight.evidence.posts, 10);
  assert.equal(insight.evidence.measured, 240);
});

test('value model: a value per key event switches the unit to money', () => {
  q.run('UPDATE sites SET value_per_key_event = 25 WHERE id = ?', siteId);
  scoreSite(siteId);
  const ev = JSON.parse(q.get(`SELECT expected_value FROM opportunities WHERE site_id = ? AND status = 'new' AND channel = 'stackexchange'`, siteId).expected_value);
  assert.equal(ev.unit, 'money');
  assert.ok(Math.abs(ev.value - ev.key_events * 25) < 0.01);
  q.run('UPDATE sites SET value_per_key_event = NULL WHERE id = ?', siteId);
});

test('value model: off-topic results set aside in the same pass do not shift the others\' priority', () => {
  const ids = [0, 1, 2].map(() => addOpp({ channel: 'directory', kind: 'listing', signals: { relevancePrior: 0.8, audiencePrior: 0.5 } }));
  const pri = () => ids.map((id) => q.get('SELECT priority FROM opportunities WHERE id = ?', id).priority);
  scoreSite(siteId);
  const before = pri();
  // Five off-topic threads arrive; scoring dismisses them.
  for (let i = 0; i < 5; i++) addOpp({ channel: 'hackernews', title: 'coconut water prices', signals: { audience: 1, audienceRef: 300 } });
  scoreSite(siteId);
  assert.equal(q.get(`SELECT COUNT(*) AS n FROM opportunities WHERE site_id = ? AND title = 'coconut water prices' AND status = 'dismissed'`, siteId).n, 5);
  assert.deepEqual(pri(), before);
  for (const id of ids) q.run(`UPDATE opportunities SET status = 'done' WHERE id = ?`, id);
});

const SQ = (query, page, position, impressions, ctr = 0.01) => q.run(
  `INSERT INTO search_queries (site_id, query, page, clicks, impressions, ctr, position, start_date, end_date, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-11-12', '2026-12-09', ?)`,
  siteId, query, page, Math.round(impressions * ctr), impressions, ctr, position, ts(),
);

test('search demand: striking-distance queries exclude branded, single-word, top-3, deep and foreign-page rows', () => {
  q.run('DELETE FROM search_queries WHERE site_id = ?', siteId);
  SQ('compress png images', 'https://pixel.test/guide', 8.2, 400);
  SQ('compress png images', 'https://pixel.test/', 11, 50); // weaker page for the same query
  SQ('lossless webp converter', 'https://pixel.test/webp', 15, 120);
  SQ('pixelpress pricing', 'https://pixel.test/pricing', 6, 900); // branded
  SQ('compression', 'https://pixel.test/', 9, 900); // one word
  SQ('image optimizer cli', 'https://pixel.test/cli', 2.5, 900); // already top 3
  SQ('jpeg quality settings', 'https://pixel.test/jpeg', 34, 900); // too deep
  SQ('png crush tool', 'https://pixel.test/crush', 7, 5); // too few impressions
  SQ('resize images bash', 'https://other.test/x', 7, 900); // not this site
  const rows = demand.strikingDistance(siteId, { limit: 10 });
  assert.deepEqual(rows.map((r) => r.query), ['compress png images', 'lossless webp converter']);
  assert.equal(rows[0].page, 'https://pixel.test/guide', 'the strongest page for the query');
  assert.equal(rows[0].headroom, Math.round(400 * (0.1 - 0.01)));
});

test('search demand: sync replaces the stored rows', async () => {
  const orig = CONNECTORS.google.gscQuery;
  let body;
  CONNECTORS.google.gscQuery = async (_integ, _prop, b) => {
    body = b;
    return { rows: [{ keys: ['only query', 'https://pixel.test/a'], clicks: 1, impressions: 50, ctr: 0.02, position: 9 }] };
  };
  try {
    q.run('UPDATE sites SET gsc_property=? WHERE id=?','sc-domain:pixel.test',siteId);
    assert.equal(await demand.syncSearchQueries(siteId, {}, 'sc-domain:pixel.test'), 1);
    assert.deepEqual(body.dimensions, ['query', 'page']);
    assert.deepEqual(q.all('SELECT query FROM search_queries WHERE site_id = ?', siteId).map((r) => r.query), ['only query']);
    CONNECTORS.google.gscQuery = async () => {
      q.run('UPDATE sites SET gsc_property=? WHERE id=?','sc-domain:other.test',siteId);
      return { rows: [{ keys:['wrong property','https://pixel.test/wrong'], clicks:1, impressions:9 }] };
    };
    await assert.rejects(demand.syncSearchQueries(siteId, {}, 'sc-domain:pixel.test'),/property changed/);
    assert.deepEqual(q.all('SELECT query FROM search_queries WHERE site_id=?',siteId).map(r=>r.query),['only query']);
  } finally {
    CONNECTORS.google.gscQuery = orig;
  }
});

test('search demand: discovery finds threads for the query and links them to the ranking page', async () => {
  q.run('DELETE FROM search_queries WHERE site_id = ?', siteId);
  SQ('compress png images', 'https://pixel.test/guide', 8.2, 400);
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const log = { info() {}, warn() {}, debug() {} };
  const items = await demand.searchDemand({ site, a: { stackexchange_sites: ['stackoverflow'] }, log });
  assert.deepEqual(hnRequests, ['compress png images']);
  assert.deepEqual(items.map((i) => i.channel).sort(), ['hackernews', 'stackexchange']);
  for (const i of items) {
    assert.equal(i.details.target_page, 'https://pixel.test/guide');
    assert.equal(i.details.search_query.query, 'compress png images');
    assert.equal(i.source, 'search-demand');
  }
  // Same dedupe keys as the keyword sources, so a thread found both ways is one opportunity.
  assert.ok(items.some((i) => i.dedupe_key === 'hn:item:777'));

  // The reply links to the ranking page; a page on another domain is never used.
  assert.equal(targetPageFor(site, { details: JSON.stringify(items[0].details) }), 'https://pixel.test/guide');
  assert.equal(targetPageFor(site, { details: JSON.stringify({ target_page: 'https://evil.test/x' }) }), 'https://pixel.test/');
  assert.equal(targetPageFor(site, { details: JSON.stringify({ target_page: 'javascript:alert(1)' }) }), 'https://pixel.test/');

  // Relevance: a thread whose title matches the query is on-topic even with no site keywords.
  const ctx = loadScoringContext(siteId);
  const o = { channel: 'hackernews', kind: 'discussion', title: items[0].title, details: JSON.stringify(items[0].details), signals: JSON.stringify(items[0].signals), compliance: '{}' };
  const r = scoreOpportunity(o, ctx);
  assert.equal(r.irrelevant, false);
  assert.match(r.breakdown.evidence.relevance, /search query "compress png images"/);
});

test('search demand: without Search Console data the source reports why it is unavailable', async () => {
  q.run('DELETE FROM search_queries WHERE site_id = ?', siteId);
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const r = await demand.searchDemand({ site, a: {}, log: { info() {}, warn() {} } });
  assert.match(r.unavailable, /Search Console/);
});
