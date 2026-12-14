// Regression tests for the final hardening pass: Autopilot state merge and lane backfill,
// attribution to published actions only, one GA4 gate, no traffic prior for IndexNow,
// incremental scoring, one live action per opportunity, send-time destination checks,
// page-change fingerprints, fair visibility prompts, calibrated CTR, the search cache and
// the on-topic quality check.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

const hits = [];
const mock = http.createServer((req, res) => {
  hits.push(req.url);
  if (req.url.startsWith('/page')) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<html><head><title>Widget Lab latency profiler</title><meta name="description" content="Widget Lab profiles widget latency in the browser and shows the slowest widget calls first."></head><body><h1>Widget Lab</h1><h2>Latency timeline for every widget call</h2><h2>Compare releases side by side</h2><h2>Export profiles to CSV</h2><p>Widget Lab records each widget call with its latency, shows the slowest first and compares two releases so regressions stand out before users notice them.</p></body></html>');
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ hits: [], items: [], data: { children: [] } }));
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
mock.unref();
const base = `http://127.0.0.1:${mock.address().port}`;
Object.assign(process.env, {
  NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64'), GP_ALLOW_PRIVATE_FETCH: '1',
  GP_HN_API: `${base}/hn`, GP_GITHUB_API: `${base}/gh`, GP_SE_API: `${base}/se`, GP_REDDIT_PUBLIC: `${base}/rd`, GP_REDDIT_API: `${base}/rda`,
  GP_BRAVE_API: `${base}/brave`, GP_GITHUB_RAW: `${base}/raw`, GP_DEVTO_API: `${base}/devto`,
});
delete process.env.ANTHROPIC_API_KEY;
const { openDb, q } = await import('../server/db.js');
const { loadMasterKey } = await import('../server/lib/crypto.js');
const { saveIntegration } = await import('../server/integrations.js');
const { updateSettings } = await import('../server/settings.js');
const { fillLanes, runCycle, setAutopilot } = await import('../server/engine/autopilot.js');
const { optimizeSite } = await import('../server/engine/optimize.js');
const { attributedOutcomes, recordGa4Coverage, predictionCalibration } = await import('../server/engine/attribution.js');
const { ga4Status, loadValueModel, expectedValue, priorityOf } = await import('../server/engine/value.js');
const { scoreSite } = await import('../server/engine/score.js');
const { createAction, executeAction } = await import('../server/engine/actions.js');
const { analyzeSite, pageChangedAt } = await import('../server/engine/analyze.js');
const { promptsToSample } = await import('../server/engine/visibility.js');
const { siteTopCtr, DEFAULT_TOP3_CTR } = await import('../server/engine/demand.js');
const { cachedJson } = await import('../server/lib/cache.js');
const { checkQuality } = await import('../server/engine/quality.js');
openDb(':memory:');
loadMasterKey();

const iso = (daysAgo = 0) => new Date(Date.now() - daysAgo * 86400_000).toISOString();
const ymd = (daysAgo = 0) => iso(daysAgo).slice(0, 10);
let seq = 0;
function site(extra = {}) {
  const id = ++seq;
  q.run('INSERT INTO sites (id, url, domain, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', id, `${base}/page${id}`, '127.0.0.1', 'ready', iso(), iso());
  for (const [k, v] of Object.entries(extra)) q.run(`UPDATE sites SET ${k} = ? WHERE id = ?`, v, id);
  return id;
}
function opp(siteId, o = {}) {
  return Number(q.run(
    `INSERT INTO opportunities (site_id, channel, kind, title, target, source, dedupe_key, compliance, score, priority, status, discovered_at, updated_at, confirmed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    siteId, o.channel || 'directory', o.kind || 'listing', o.title || 'Widget latency tools', o.target ?? `t${++seq}`, o.source || 'test', `k${++seq}`, o.compliance || {},
    o.score ?? 60, o.priority ?? 50, o.status || 'new', iso(), iso(), iso(),
  ).lastInsertRowid);
}
function content(siteId, oppId, o = {}) {
  return Number(q.run(
    `INSERT INTO contents (site_id, opportunity_id, channel, format, title, body, angle, status, model, quality, meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?)`,
    siteId, oppId, o.channel || 'directory', o.kind || 'listing', o.title || 'Widget Lab', o.body || `Widget Lab profiles widget latency ${++seq}.`, o.angle || null, o.status || 'draft', o.model || 'human', iso(), iso(),
  ).lastInsertRowid);
}
function action(siteId, oppId, contentId, o = {}) {
  return Number(q.run(
    `INSERT INTO actions (site_id, opportunity_id, content_id, connector, channel, type, mode, status, idempotency_key, created_by, created_at, updated_at, finished_at, predicted)
     VALUES (?, ?, ?, ?, ?, 'publish', 'auto', ?, ?, 'autopilot', ?, ?, ?, ?)`,
    siteId, oppId, contentId, o.connector || 'devto', o.channel || 'devto', o.status || 'published', `t:${++seq}`, o.at || iso(20), o.at || iso(20), o.at || iso(20), o.predicted ? JSON.stringify(o.predicted) : null,
  ).lastInsertRowid);
}
const utm = (siteId, channel, oppId, daysAgo, sessions) =>
  q.run(`INSERT INTO metrics (site_id, source, metric, date, value, dim, collected_at) VALUES (?, 'ga4_utm', 'sessions', ?, ?, ?, ?)`, siteId, ymd(daysAgo), sessions, `${channel}|opp${oppId}`, iso());

before(() => updateSettings({ siblings: { enabled: false } }));

test('fillLanes backfills skipped and writer-needed candidates up to the quota, trying each target once', async () => {
  const lanes = { exec: [], manual: [{ id: 1, target: 'a' }, { id: 2, target: 'b' }, { id: 3, target: 'b' }, { id: 4, target: 'c' }, { id: 5, target: 'd' }] };
  const outcome = { 1: 'free', 2: 'skipped', 4: 'created', 5: 'created' };
  const tried = [];
  const t = await fillLanes(lanes, { exec: 0, manual: 1 }, { maxTries: 10, stop: () => false, tryOne: async (o) => (tried.push(o.id), outcome[o.id]) });
  assert.deepEqual(tried, [1, 2, 4], 'a writer-needed and a skipped candidate were backfilled; target b was not tried twice');
  assert.equal(t.created, 1);
  assert.equal(t.duplicate_target, 1);
  const bounded = await fillLanes({ exec: [], manual: lanes.manual.map((o, i) => ({ ...o, target: `x${i}` })) }, { exec: 0, manual: 5 }, { maxTries: 2, stop: () => false, tryOne: async () => 'skipped' });
  assert.equal(bounded.tries, 2, 'attempts are bounded');
  const stopped = await fillLanes({ exec: [{ id: 9 }], manual: [] }, { exec: 3, manual: 0 }, { maxTries: 9, stop: () => true, tryOne: async () => 'created' });
  assert.equal(stopped.created, 0, 'nothing is prepared after a stop');
});

test('an Autopilot cycle keeps the monitor date scheduleMonitors wrote during the cycle', async () => {
  const s = site();
  await analyzeSite(s);
  setAutopilot(s, true);
  await runCycle(s);
  const state = JSON.parse(q.get('SELECT autopilot_state FROM sites WHERE id = ?', s).autopilot_state);
  assert.equal(state.last_monitor_date, ymd(0), 'the stale copy read at the start no longer erases it');
  const monitors = q.get(`SELECT COUNT(*) AS n FROM jobs WHERE dedupe_key = ?`, `monitor:${s}`).n;
  await runCycle(s);
  assert.equal(q.get(`SELECT COUNT(*) AS n FROM jobs WHERE dedupe_key = ?`, `monitor:${s}`).n, monitors, 'no second monitor run the same day');
});

test('learning credits outcomes once, to the published action, over the forecast horizon', () => {
  const s = site({ ga4_property: 'properties/1' });
  for (let d = 1; d <= 40; d++) q.run(`INSERT INTO metrics (site_id, source, metric, date, value, dim, collected_at) VALUES (?, 'ga4', 'sessions', ?, 100, '', ?)`, s, ymd(d), iso());
  recordGa4Coverage(s, 'properties/1', ymd(40), ymd(1), 'USD');
  const pubs = [];
  for (let i = 0; i < 3; i++) {
    const o = opp(s, { channel: 'devto', kind: 'publish' });
    content(s, o, { angle: 'never-published draft' });
    const c = content(s, o, { angle: `angle ${i}` });
    action(s, o, c, { at: iso(30), predicted: { sessions: 5 } });
    utm(s, 'devto', o, 28, 4); // inside the 14-day horizon
    utm(s, 'devto', o, 5, 100); // after it
    pubs.push(o);
  }
  const stray = opp(s, { channel: 'mastodon', kind: 'social' });
  utm(s, 'mastodon', stray, 3, 50); // tagged visits with no publication behind them
  optimizeSite(s);
  const insights = JSON.parse(q.get('SELECT insights FROM sites WHERE id = ?', s).insights);
  assert.ok(!JSON.stringify(insights).includes('never-published'), 'an unpublished draft gets no credit');
  const pred = insights.find((x) => x.type === 'prediction');
  assert.deepEqual(pred.evidence, { predicted: 15, measured: 12, posts: 3 }, 'measured over the same 14 days the forecast covers');
  assert.equal(q.get(`SELECT sessions FROM channel_stats WHERE site_id = ? AND channel = 'devto'`, s).sessions, 12, 'only the 14-day horizon trains the value model');
  assert.equal(attributedOutcomes(s, { since: ymd(40) }).totals.sessions, 312, 'reporting still includes later attributed traffic');
  assert.equal(q.get(`SELECT COUNT(*) AS n FROM channel_stats WHERE site_id = ? AND channel = 'mastodon'`, s).n, 0, 'unmatched tagged visits are not channel credit');
});

test('one GA4 gate: stale data is unusable for ranking too; IndexNow carries no traffic estimate', () => {
  const s = site({ ga4_property: 'properties/2' });
  q.run(`INSERT INTO metrics (site_id, source, metric, date, value, dim, collected_at) VALUES (?, 'ga4', 'sessions', ?, 500, '', ?)`, s, ymd(20), iso());
  assert.equal(ga4Status(s).status, 'stale');
  assert.equal(loadValueModel(s).ga4, false, 'ranking no longer treats 20-day-old data as connected');
  const ev = expectedValue({ channel: 'indexnow', kind: 'indexing' }, {}, loadValueModel(s), true);
  assert.equal(ev.sessions, 0);
  assert.equal(ev.objective, 'indexing');
  assert.equal(priorityOf(42, ev, 10, 0, 0.5), 42, 'ranked by its score alone');
});

test('scoring skips dismissed opportunities and writes nothing when nothing changed', () => {
  const s = site();
  q.run('INSERT INTO analyses (site_id, method, data, page, created_at) VALUES (?, ?, ?, ?, ?)', s, 'heuristic', { keywords: ['widget latency'] }, {}, iso());
  const dismissed = opp(s, { status: 'dismissed', title: 'Widget latency tools' });
  q.run(`UPDATE opportunities SET score = 1, scored_at = NULL WHERE id = ?`, dismissed);
  opp(s, { title: 'Widget latency profilers compared' });
  const first = scoreSite(s);
  assert.equal(q.get('SELECT scored_at FROM opportunities WHERE id = ?', dismissed).scored_at, null, 'dismissed rows are not rescored');
  const second = scoreSite(s);
  assert.ok(first.scored >= 1);
  assert.equal(second.scored, 0, 'an identical rescore costs no write');
});

test('a regenerated draft never becomes a second action for the same destination; own channels may repeat', () => {
  const s = site();
  const o = opp(s, { channel: 'reddit', kind: 'community', target: 'r/widgets' });
  createAction(content(s, o, { channel: 'reddit', kind: 'community' }));
  assert.throws(() => createAction(content(s, o, { channel: 'reddit', kind: 'community' })), /already has action/);
  q.run(`UPDATE actions SET status = 'verified' WHERE opportunity_id = ?`, o);
  assert.throws(() => createAction(content(s, o, { channel: 'reddit', kind: 'community' })), /already has action/, 'still not after it went live');
  const own = opp(s, { channel: 'mastodon', kind: 'social', source: 'own-channel', target: null });
  createAction(content(s, own, { channel: 'mastodon', kind: 'social' }));
  assert.throws(() => createAction(content(s, own, { channel: 'mastodon', kind: 'social' })), /already has action/, 'not while the first is in flight');
  q.run(`UPDATE actions SET status = 'published' WHERE opportunity_id = ?`, own);
  assert.ok(createAction(content(s, own, { channel: 'mastodon', kind: 'social' })), 'your own account may be posted to again once the first post is live');
});

test('destination rules are checked again at send time', async () => {
  const s = site();
  saveIntegration({ connector: 'devto', label: 'dev', values: { apiKey: 'k' } });
  updateSettings({ approval: { devto: 'auto' } });
  const o = opp(s, { channel: 'devto', kind: 'publish', target: 'dev.to' });
  const body = `${'Widget Lab profiles widget latency in the browser and shows the slowest widget calls first, so regressions stand out. '.repeat(25)}I built Widget Lab.`;
  const c = content(s, o, { channel: 'devto', kind: 'publish', title: 'Profiling widget latency in the browser', body });
  q.run(`UPDATE contents SET meta = ? WHERE id = ?`, JSON.stringify({ source: { title: 'Widget Lab latency profiler', text: body } }), c);
  const id = createAction(c);
  assert.equal(q.get('SELECT status FROM actions WHERE id = ?', id).status, 'approved');
  q.run(`UPDATE opportunities SET compliance = ? WHERE id = ?`, JSON.stringify({ rules_status: 'prohibits' }), o);
  const before = hits.filter((h) => h.startsWith('/devto')).length;
  const r = await executeAction(id);
  assert.match(r.held, /prohibit/);
  assert.equal(q.get('SELECT status FROM actions WHERE id = ?', id).status, 'cancelled');
  assert.equal(hits.filter((h) => h.startsWith('/devto')).length, before, 'nothing was sent');
});

test('pageChangedAt is when the current page version was first seen', () => {
  const s = site();
  const add = (hash, daysAgo) => q.run('INSERT INTO analyses (site_id, method, data, page, created_at) VALUES (?, ?, ?, ?, ?)', s, 'heuristic', {}, { content_hash: hash }, iso(daysAgo));
  add('old', 30);
  add('new', 10);
  add('new', 2);
  assert.equal(pageChangedAt(s), iso(10).slice(0, 13) === pageChangedAt(s).slice(0, 13) ? pageChangedAt(s) : iso(10));
  assert.ok(Math.abs(Date.parse(pageChangedAt(s)) - Date.parse(iso(10))) < 5000);
});

test('visibility samples every prompt in turn; explicit IDs beyond the first ten work', () => {
  const s = site();
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(Number(q.run('INSERT INTO visibility_prompts (site_id, prompt, created_at) VALUES (?, ?, ?)', s, `prompt ${i}`, iso()).lastInsertRowid));
  for (const p of ids.slice(0, 10)) q.run(`INSERT INTO visibility_runs (site_id, prompt_id, provider, model, prompt, prompt_hash, params, samples, mentioned, cited, responses, created_at) VALUES (?, ?, 'openai', 'm', 'p', 'h', '{}', 1, 0, 0, '[]', ?)`, s, p, iso(1));
  const next = promptsToSample(s).map((p) => p.id);
  assert.deepEqual(next.slice(0, 2), ids.slice(10), 'never-sampled prompts go first');
  assert.deepEqual(promptsToSample(s, [ids[11]]).map((p) => p.id), [ids[11]]);
});

test('striking-distance headroom uses the site\'s own top-3 CTR once it has enough data', () => {
  const s = site();
  assert.deepEqual(siteTopCtr(s), { ctr: DEFAULT_TOP3_CTR, basis: 'default', impressions: 0 });
  q.run(`INSERT INTO search_queries (site_id, query, page, clicks, impressions, ctr, position, start_date, end_date, synced_at) VALUES (?, 'widget latency', 'p', 300, 1200, 0.25, 2, ?, ?, ?)`, s, ymd(28), ymd(1), iso());
  assert.deepEqual(siteTopCtr(s), { ctr: 0.25, basis: 'measured', impressions: 1200 });
});

test('public searches are cached: a repeat within the TTL makes no request', async () => {
  const before = hits.length;
  await cachedJson(`${base}/hn/search?query=cache-test`);
  await cachedJson(`${base}/hn/search?query=cache-test`);
  assert.equal(hits.length - before, 1);
});

test('public README text is cached too, and a refused source is remembered for the TTL', async () => {
  const { cachedText, markRefused, recentlyRefused } = await import('../server/lib/cache.js');
  const before = hits.length;
  await cachedText(`${base}/gh/repos/a/b/readme`);
  await cachedText(`${base}/gh/repos/a/b/readme`);
  assert.equal(hits.length - before, 1);
  assert.equal(recentlyRefused('test-source'), false);
  markRefused('test-source');
  assert.equal(recentlyRefused('test-source'), true);
  assert.equal(recentlyRefused('test-source', 0), false, 'expires after the TTL');
});

test('a machine-written draft that ignores the promoted page\'s topic is blocked', () => {
  const ctx = { domain: 'x.example', strict: true, previous: [], sourceText: 'Widget Lab', topicText: 'Widget Lab latency profiler. Profiles widget latency in the browser.' };
  const spec = { maxLinks: 1 };
  const off = checkQuality({ title: 'Ten productivity habits', body: 'Morning routines and journaling help teams focus during busy quarters.' }, spec, ctx);
  assert.equal(off.checks.find((c) => c.id === 'on_topic').ok, false);
  assert.equal(off.passed, false);
  const on = checkQuality({ title: 'Profiling widget latency', body: 'How we profile widget latency in the browser and find slow calls.' }, spec, ctx);
  assert.equal(on.checks.find((c) => c.id === 'on_topic').ok, true);
});


test('shared attribution rejects wrong-source and ambiguous legacy tags, and excludes incomplete cohorts', () => {
  const s = site({ ga4_property: 'properties/77' });
  recordGa4Coverage(s, 'properties/77', ymd(35), ymd(2), 'EUR');
  const o = opp(s, { channel: 'mastodon', kind: 'social' });
  const a = action(s, o, content(s,o), { channel: 'mastodon', at: iso(30), predicted: { sessions: 10 } });
  const b = action(s, o, content(s,o), { channel: 'mastodon', at: iso(20), predicted: { sessions: 6 } });
  const tokenA = 'gp' + 'a'.repeat(32), tokenB = 'gp' + 'b'.repeat(32);
  q.run('UPDATE actions SET target_url = ? WHERE id = ?', 'https://widget.test/?utm_campaign=growthpilot&utm_source=mastodon&utm_content=' + tokenA, a);
  q.run('UPDATE actions SET target_url = ? WHERE id = ?', 'https://widget.test/?utm_campaign=growthpilot&utm_source=mastodon&utm_content=' + tokenB, b);
  const tagged = (source, token, age, v) => q.run("INSERT INTO metrics (site_id,source,metric,date,value,dim,collected_at) VALUES (?, 'ga4_utm', 'sessions', ?, ?, ?, ?)", s, ymd(age), v, source+'|'+token, iso());
  tagged('mastodon',tokenA,29,8);
  tagged('mastodon',tokenB,19,4);
  tagged('bluesky',tokenA,28,90);
  tagged('mastodon',tokenB,25,90);
  const legacy = opp(s, { channel: 'devto', kind: 'publish' });
  action(s,legacy,content(s,legacy),{channel:'devto',at:iso(30)});
  action(s,legacy,content(s,legacy),{channel:'devto',at:iso(29)});
  utm(s,'devto',legacy,25,100);
  const m = attributedOutcomes(s,{since:ymd(35)});
  assert.equal(m.totals.sessions,12);
  assert.equal(m.unmatched_sessions,280);
  assert.equal(m.totals.currency,'EUR');
  assert.deepEqual(predictionCalibration(m),{predicted_sessions:16,measured_sessions:12,posts:2});
  q.run("UPDATE sites SET ga4_property = 'properties/78' WHERE id = ?",s);
  assert.equal(ga4Status(s).usable,false,'another property cannot inherit coverage');
  assert.equal(attributedOutcomes(s,{since:ymd(35)}).dates.length,0);
});

test('Autopilot transactional creation refuses paused cycles, full quotas and concurrent probation probes', () => {
  const s = site();
  const o = opp(s,{channel:'directory',kind:'listing'});
  const c = content(s,o,{channel:'directory'});
  const opts = {createdBy:'autopilot',autopilotLimits:{approvals:10,manual:1}};
  assert.throws(()=>createAction(c,opts),/Emergency stop/);
  setAutopilot(s,true);
  q.run("INSERT INTO channel_stats (site_id,channel,probation,updated_at) VALUES (?, 'directory',1,?)",s,iso());
  createAction(c,opts);
  const second = content(s,opp(s,{channel:'directory'}),{channel:'directory'});
  assert.throws(()=>createAction(second,opts),/probation probe/);
  q.run("UPDATE channel_stats SET probation=0 WHERE site_id=?",s);
  assert.throws(()=>createAction(second,opts),/cap reached/);
});
