// Regression tests for the production-readiness pass: opportunity freshness, filtering before
// the limit, keyset pagination, cancellation of analytics syncs, DNS-pinned fetches, channel
// probation, unchanged-page analysis reuse and stratified AI-visibility intervals.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64'), GP_ALLOW_PRIVATE_FETCH: '1' });
delete process.env.ANTHROPIC_API_KEY;
const { openDb, q } = await import('../server/db.js');
const { loadMasterKey } = await import('../server/lib/crypto.js');
const { saveIntegration } = await import('../server/integrations.js');
const { CONNECTORS } = await import('../server/connectors/index.js');
const { expireOpportunities, UNCONFIRMED_MAX_DAYS } = await import('../server/engine/discover.js');
const { scoreSite } = await import('../server/engine/score.js');
const { eligibleCandidates } = await import('../server/engine/autopilot.js');
const { optimizeSite } = await import('../server/engine/optimize.js');
const { syncGa4 } = await import('../server/engine/monitor.js');
const { analyzeSite } = await import('../server/engine/analyze.js');
const { wilson, visibilitySummary } = await import('../server/engine/visibility.js');
const { fetchPinned } = await import('../server/lib/http.js');
const { createApp } = await import('../server/index.js');
openDb(':memory:');
await (await import('./legacy-limits.js')).legacyWorkspace(q);
loadMasterKey();

const iso = (daysAgo = 0) => new Date(Date.now() - daysAgo * 86400_000).toISOString();
let seq = 0;
let base;
let api;
let server;
let cookie = '';
let pageBody = '<html><head><title>Widget Lab</title><meta name="description" content="Widget Lab measures widget latency in the browser."></head><body><h1>Widget Lab</h1><h2>Latency timeline</h2><p>Widget Lab shows the slowest widget calls first so you can fix them. It records every call and compares releases side by side for performance regressions.</p></body></html>';

function site() {
  const id = ++seq;
  q.run('INSERT INTO sites (id, url, domain, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', id, `${base}/s${id}`, `s${id}.example`, 'ready', iso(), iso());
  q.run('INSERT INTO analyses (site_id, method, data, page, created_at) VALUES (?, ?, ?, ?, ?)', id, 'heuristic', { name: 'Widget Lab', keywords: ['widget latency'], niche: 'widgets' }, { url: `${base}/s${id}`, title: 'Widget Lab' }, iso());
  return id;
}
function opp(siteId, o = {}) {
  const r = q.run(
    `INSERT INTO opportunities (site_id, channel, kind, title, url, target, source, dedupe_key, compliance, score, priority, status, discovered_at, updated_at, confirmed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    siteId, o.channel || 'directory', o.kind || 'listing', o.title || 'Widget latency tools list', o.url || null, o.target ?? null, 'test', `k${++seq}`,
    o.compliance || {}, o.score ?? 60, o.priority ?? 50, o.status || 'new', o.at || iso(), o.at || iso(), o.confirmed ?? o.at ?? iso(),
  );
  return Number(r.lastInsertRowid);
}
async function call(method, url, body) {
  const res = await fetch(`${api}${url}`, { method, headers: { 'content-type': 'application/json', 'x-gp-csrf': '1', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const hits = [];
before(async () => {
  const page = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(pageBody);
  });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  page.unref();
  base = `http://127.0.0.1:${page.address().port}`;
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  api = `http://127.0.0.1:${server.address().port}/api`;
  assert.equal((await call('POST', '/auth/setup', { password: 'correct horse battery' })).status, 200);
});
after(() => server?.close());

test('scoring never counts as a discovery confirmation, so stale opportunities still expire', () => {
  const s = site();
  const old = iso(UNCONFIRMED_MAX_DAYS + 5);
  const id = opp(s, { at: old });
  scoreSite(s);
  const row = q.get('SELECT * FROM opportunities WHERE id = ?', id);
  assert.equal(row.confirmed_at, old, 'scoring left the confirmation time alone');
  assert.ok(row.scored_at > old, 'scoring is recorded separately');
  if (row.status === 'new') {
    assert.equal(row.updated_at, old, 'an unchanged status is not a modification');
    assert.equal(expireOpportunities(s), 1);
    assert.equal(q.get('SELECT status FROM opportunities WHERE id = ?', id).status, 'expired');
  }
});

test('the opportunities API filters before its limit and pages with a cursor', async () => {
  const s = site();
  for (let i = 0; i < 520; i++) opp(s, { status: 'dismissed', priority: 90 });
  const keep = [opp(s, { priority: 30 }), opp(s, { priority: 20 }), opp(s, { priority: 10 })];
  const all = await call('GET', `/sites/${s}/opportunities?status=new`);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.map((o) => o.id), keep, 'the 520 dismissed rows ranked above did not crowd them out');
  const p1 = await call('GET', `/sites/${s}/opportunities?status=new&limit=2`);
  assert.deepEqual(p1.body.items.map((o) => o.id), keep.slice(0, 2));
  assert.equal(p1.body.total, 3);
  const p2 = await call('GET', `/sites/${s}/opportunities?status=new&limit=2&cursor=${p1.body.next_cursor}`);
  assert.deepEqual(p2.body.items.map((o) => o.id), keep.slice(2));
  assert.equal(p2.body.next_cursor, null);
  assert.equal((await call('GET', `/sites/${s}/opportunities?limit=2&cursor=bogus`)).status, 400);
});

test('Autopilot finds eligible work below more than 200 held destinations', () => {
  const s = site();
  for (let i = 0; i < 230; i++) opp(s, { channel: 'reddit', kind: 'community', priority: 90, compliance: { rules_status: 'unknown' } });
  const ok = opp(s, { priority: 10 });
  const { candidates } = eligibleCandidates(s);
  assert.ok(candidates.some((o) => o.id === ok), 'the eligible opportunity is still a candidate');
  assert.ok(candidates.every((o) => o.channel !== 'reddit'));
});

test('an automatically paused channel comes back on probation: one probe at a time', () => {
  const s = site();
  q.run(`INSERT INTO channel_stats (site_id, channel, paused, pause_reason, updated_at) VALUES (?, 'directory', 1, 'No successful publication in 5 attempts', ?)`, s, iso(40));
  optimizeSite(s);
  const st = q.get(`SELECT paused, probation FROM channel_stats WHERE site_id = ? AND channel = 'directory'`, s);
  assert.deepEqual({ ...st }, { paused: 0, probation: 1 }, 'its evidence aged out, so it resumes on probation instead of staying paused forever');
  const o = opp(s);
  assert.ok(eligibleCandidates(s).candidates.some((c) => c.id === o), 'one probe may go out');
  q.run(`INSERT INTO actions (site_id, opportunity_id, connector, channel, type, mode, status, idempotency_key, created_by, created_at, updated_at) VALUES (?, ?, 'manual', 'directory', 'listing', 'manual', 'manual_todo', ?, 'autopilot', ?, ?)`, s, o, `probe${o}`, iso(), iso());
  opp(s);
  assert.equal(eligibleCandidates(s).candidates.filter((c) => c.channel === 'directory').length, 0, 'no second post while the probe matures');
  q.run(`INSERT INTO channel_stats (site_id, channel, paused, manual_override, updated_at) VALUES (?, 'blog', 1, 1, ?)`, s, iso());
  optimizeSite(s);
  assert.equal(q.get(`SELECT paused FROM channel_stats WHERE site_id = ? AND channel = 'blog'`, s).paused, 1, 'an owner pause is never lifted');
});

test('a cancelled GA4 sync writes nothing', async () => {
  const s = site();
  q.run('UPDATE sites SET ga4_property = ? WHERE id = ?', 'properties/1', s);
  saveIntegration({ connector: 'google', label: 'g', values: { clientId: 'id', clientSecret: 'secret' }, extraSecret: { refreshToken: 'r' } });
  const ac = new AbortController();
  const orig = CONNECTORS.google.ga4Report;
  let calls = 0;
  CONNECTORS.google.ga4Report = async (integ, prop, body, signal) => {
    calls++;
    assert.equal(signal, ac.signal, 'the job signal reaches the API call');
    ac.abort(new Error('deadline'));
    return { rowCount: 1, rows: [{ dimensionValues: [{ value: '20261201' }, { value: 'x' }, { value: 'opp1' }], metricValues: [{ value: '5' }, { value: '1' }, { value: '9' }] }] };
  };
  try {
    await assert.rejects(syncGa4(s, { signal: ac.signal }));
  } finally {
    CONNECTORS.google.ga4Report = orig;
  }
  assert.ok(calls >= 1);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM metrics WHERE site_id = ?', s).n, 0);
});

test('GA4 paging continues when a full page arrives without a row count', async () => {
  const { ga4AllRows } = await import('../server/engine/monitor.js');
  const pages = [[1, 2], [3, 4], [5]];
  const g = { ga4Report: async (i, p, body) => ({ rows: pages[body.offset / 2] || [] }) };
  assert.deepEqual(await ga4AllRows(g, {}, 'p', {}, { pageSize: 2 }), [1, 2, 3, 4, 5]);
});

test('fetchPinned refuses to connect to a host that resolves to a private address', async () => {
  const port = new URL(base).port;
  const before = hits.length;
  await assert.rejects(fetchPinned(`http://localhost:${port}/`), (e) => e.code === 'EPRIVATE');
  assert.equal(hits.length, before, 'no request reached the private server');
});

test('an unchanged page reuses its analysis; a changed one is analysed again', async () => {
  const id = ++seq;
  q.run('INSERT INTO sites (id, url, domain, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', id, `${base}/p${id}`, '127.0.0.1', iso(), iso());
  assert.ok(!(await analyzeSite(id)).reused);
  const second = await analyzeSite(id);
  assert.equal(second.reused, true);
  pageBody = pageBody.replace('Latency timeline', 'Latency heatmap');
  assert.ok(!(await analyzeSite(id)).reused);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM analyses WHERE site_id = ?', id).n, 3);
});

test('AI visibility: no samples is "not measured", rates carry intervals and are stratified', () => {
  assert.equal(wilson(0, 0), null);
  const [lo, hi] = wilson(1, 3);
  assert.ok(lo < 1 / 3 && hi > 1 / 3 && lo >= 0 && hi <= 1);
  const s = site();
  q.run('INSERT INTO visibility_prompts (id, site_id, prompt, created_at) VALUES (?, ?, ?, ?)', 900 + s, s, 'best widget tools', iso());
  const run = (prov, model, n, m, at) => q.run(
    `INSERT INTO visibility_runs (site_id, prompt_id, provider, model, prompt, prompt_hash, params, samples, mentioned, cited, responses, created_at) VALUES (?, ?, ?, ?, 'p', 'h', '{}', ?, ?, 0, '[]', ?)`,
    s, 900 + s, prov, model, n, m, at,
  );
  run('anthropic', 'a', 3, 1, iso(1));
  run('openai', 'o', 3, 3, iso(1));
  run('anthropic', 'a', 0, 0, iso(0));
  const sum = visibilitySummary(s);
  assert.equal(sum.method, 'api_samples');
  assert.equal(sum.trend.at(-1).mention_rate, null, 'a day with no answers is not 0%');
  assert.equal(sum.by_provider.length, 2);
  assert.ok(Array.isArray(sum.trend[0].mention_ci));
});
