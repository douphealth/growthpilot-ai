// Crash recovery, action/job consistency, fair scheduling, monitoring retries, readiness,
// backups, analytics isolation and the SSRF guard. Each test targets a confirmed defect.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
const { openDb, q, meta, SCHEMA_VERSION } = await import('../server/db.js');
const { loadMasterKey, encrypt } = await import('../server/lib/crypto.js');
const queue = await import('../server/jobs/queue.js');
const actions = await import('../server/engine/actions.js');
const worker = await import('../server/jobs/worker.js');
const health = await import('../server/engine/health.js');
const backup = await import('../server/engine/backup.js');
const monitor = await import('../server/engine/monitor.js');
const { optimizeSite } = await import('../server/engine/optimize.js');
const { isPrivateIp } = await import('../server/lib/http.js');
const { CONNECTORS } = await import('../server/connectors/index.js');
openDb(':memory:');
await (await import('./legacy-limits.js')).legacyWorkspace(q);
loadMasterKey();

const ts = () => new Date().toISOString();
const daysAgo = (n) => new Date(Date.now() - n * 86400_000).toISOString();
let seq = 0;
let siteA;
let siteB;

const addSite = (domain) => Number(q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES (?, ?, ?, 'ready', ?, ?)`, `https://${domain}/`, domain, domain, ts(), ts()).lastInsertRowid);
const addOpp = (siteId, fields = {}) => Number(q.run(
  `INSERT INTO opportunities (site_id, channel, kind, title, target, source, dedupe_key, status, discovered_at, updated_at) VALUES (?, ?, ?, 't', ?, 'test', ?, ?, ?, ?)`,
  siteId, fields.channel || 'mastodon', fields.kind || 'social', fields.target || null, `k${++seq}`, fields.status || 'new', ts(), ts(),
).lastInsertRowid);
const addContent = (siteId, oppId) => Number(q.run(
  `INSERT INTO contents (site_id, opportunity_id, channel, format, title, body, link_url, status, quality, meta, created_at, updated_at) VALUES (?, ?, 'directory', 'listing', 'A title', ?, ?, 'draft', '{"passed":true,"checks":[]}', '{}', ?, ?)`,
  siteId, oppId, 'A useful listing description that explains what the site does and who it is for, in plain words, long enough to pass the length check easily without links.', `https://${siteId}.test/`, ts(), ts(),
).lastInsertRowid);
const addAction = (siteId, fields = {}) => Number(q.run(
  `INSERT INTO actions (site_id, opportunity_id, connector, channel, type, mode, status, idempotency_key, external_id, created_at, updated_at, finished_at)
   VALUES (?, ?, ?, ?, 'publish', 'approval', ?, ?, ?, ?, ?, ?)`,
  siteId, fields.opportunity_id || null, fields.connector || 'mastodon', fields.channel || 'mastodon', fields.status || 'approved', `t${++seq}`, fields.external_id || null, fields.created_at || ts(), ts(), fields.finished_at || null,
).lastInsertRowid);
const jobFor = (key) => q.get('SELECT * FROM jobs WHERE dedupe_key = ? ORDER BY id DESC LIMIT 1', key);
const action = (id) => q.get('SELECT * FROM actions WHERE id = ?', id);

before(() => {
  siteA = addSite('a.test');
  siteB = addSite('b.test');
});

test('an action and its execution job are written in one transaction', async () => {
  (await import('../server/settings.js')).updateSettings({ approval: { mastodon: 'auto' } });
  q.run(`INSERT INTO integrations (connector, label, secret, public, status, created_at, updated_at) VALUES ('mastodon', 'm', ?, '{}', 'ok', ?, ?)`, encrypt({ instance: 'https://m.test', token: 'x' }), ts(), ts());
  const opp = addOpp(siteA, { channel: 'directory', kind: 'listing' });
  const content = addContent(siteA, opp);
  // Make the job insert fail: nothing may be left behind.
  q.run(`UPDATE opportunities SET channel = 'mastodon', kind = 'social' WHERE id = ?`, opp);
  q.run('ALTER TABLE jobs RENAME TO jobs_off');
  try {
    assert.throws(() => actions.createAction(content));
  } finally {
    q.run('ALTER TABLE jobs_off RENAME TO jobs');
  }
  assert.equal(q.get('SELECT COUNT(*) AS n FROM actions WHERE idempotency_key = ?', `content:${content}`).n, 0, 'no action without its job');
});

test('reconcile: orphaned, exhausted, cancelled and interrupted actions end in a definite state', () => {
  const orphan = addAction(siteA, { status: 'approved' });
  const exhausted = addAction(siteA, { status: 'approved' });
  q.run(`INSERT INTO jobs (type, payload, status, run_at, max_attempts, attempts, dedupe_key, last_error, created_at, finished_at) VALUES ('execute_action', '{}', 'dead', ?, 4, 4, ?, 'HTTP 503', ?, ?)`, ts(), `exec:${exhausted}`, ts(), ts());
  const oppC = addOpp(siteA, { status: 'queued' });
  const cancelled = addAction(siteA, { status: 'approved', opportunity_id: oppC });
  q.run(`INSERT INTO jobs (type, payload, status, run_at, max_attempts, dedupe_key, created_at) VALUES ('execute_action', '{}', 'cancelled', ?, 4, ?, ?)`, ts(), `exec:${cancelled}`, ts());
  const interrupted = addAction(siteA, { status: 'running' });
  const sent = addAction(siteA, { status: 'running', external_id: 'ext-1' });
  const busy = addAction(siteA, { status: 'approved' });
  queue.enqueue('execute_action', { actionId: busy }, { dedupeKey: `exec:${busy}` });

  const r = actions.reconcileActions();
  assert.deepEqual(r, { requeued: 1, failed: 1, cancelled: 1, review: 1, recovered: 1 });
  assert.equal(jobFor(`exec:${orphan}`).status, 'queued');
  assert.equal(action(exhausted).status, 'failed');
  assert.match(action(exhausted).last_error, /Gave up after its retries: HTTP 503/);
  assert.equal(action(cancelled).status, 'cancelled');
  assert.equal(q.get('SELECT status FROM opportunities WHERE id = ?', oppC).status, 'new');
  assert.equal(action(interrupted).status, 'needs_review', 'an unknown outcome is never re-sent automatically');
  assert.equal(jobFor(`exec:${interrupted}`), undefined);
  assert.equal(action(sent).status, 'submitted');
  assert.equal(jobFor(`verify:${sent}`).status, 'queued');
  assert.equal(action(busy).status, 'approved', 'an action with a live job is left alone');
  assert.deepEqual(actions.reconcileActions(), { requeued: 0, failed: 0, cancelled: 0, review: 0, recovered: 0 }, 'idempotent');
  q.run(`UPDATE jobs SET status = 'cancelled' WHERE status = 'queued'`);
});

test('crash recovery: a job interrupted on every attempt is given up instead of looping', () => {
  const ins = (attempts) => Number(q.run(`INSERT INTO jobs (type, payload, status, run_at, max_attempts, attempts, locked_at, created_at) VALUES ('optimize', '{}', 'running', ?, 3, ?, ?, ?)`, ts(), attempts, daysAgo(1), ts()).lastInsertRowid);
  const spent = ins(3);
  const fresh = ins(1);
  assert.equal(queue.recoverStale(0), 2);
  assert.equal(q.get('SELECT status FROM jobs WHERE id = ?', spent).status, 'dead');
  assert.equal(q.get('SELECT status FROM jobs WHERE id = ?', fresh).status, 'queued');
  q.run(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, fresh);
});

test('fair scheduling: a site with jobs already running does not starve another site', () => {
  for (let i = 0; i < 3; i++) q.run(`INSERT INTO jobs (type, payload, status, run_at, max_attempts, site_id, locked_at, created_at) VALUES ('optimize', '{}', 'running', ?, 3, ?, ?, ?)`, ts(), siteA, ts(), ts());
  const older = queue.enqueue('optimize', { siteId: siteA }, { runAt: Date.now() - 60_000, siteId: siteA }).id;
  const newer = queue.enqueue('optimize', { siteId: siteB }, { runAt: Date.now() - 1000, siteId: siteB }).id;
  assert.equal(queue.claim('t').id, newer);
  assert.equal(queue.claim('t').id, older);
  q.run(`UPDATE jobs SET status = 'done' WHERE status = 'running'`);
});

test('portfolio cooldown is enforced where the action is created, across sites, for people too', async () => {
  (await import('../server/settings.js')).updateSettings({ approval: { directory: 'manual' } });
  const c1 = addContent(siteA, addOpp(siteA, { channel: 'directory', kind: 'listing', target: 'producthunt' }));
  const c2 = addContent(siteB, addOpp(siteB, { channel: 'directory', kind: 'listing', target: 'producthunt' }));
  actions.createAction(c1, { createdBy: 'autopilot', cooldownDays: 30 });
  assert.throws(() => actions.createAction(c2, { createdBy: 'autopilot', cooldownDays: 30 }), actions.CooldownError);
  assert.equal(q.get(`SELECT COUNT(*) AS n FROM actions a JOIN opportunities o ON o.id = a.opportunity_id WHERE o.target = 'producthunt'`).n, 1);
  // The same pacing rules hold for actions a person prepares by hand.
  assert.throws(() => actions.createAction(c2, { createdBy: 'user' }), actions.CooldownError);
});

test('monitoring: a failing step is retried on its own; the others are not rerun', async () => {
  const orig = { ...worker.MONITOR_STEPS };
  const calls = [];
  for (const k of Object.keys(worker.MONITOR_STEPS)) worker.MONITOR_STEPS[k] = async () => (calls.push(k), { ok: k });
  worker.MONITOR_STEPS.ga4 = async () => {
    calls.push('ga4');
    throw Object.assign(new Error('HTTP 503 from GA4'), { retryable: true });
  };
  worker.MONITOR_STEPS.gsc = async () => {
    calls.push('gsc');
    throw Object.assign(new Error('Search Console property not verified'), { permanent: true });
  };
  try {
    const out = await worker.HANDLERS.monitor_site({ siteId: siteA }, { signal: new AbortController().signal });
    assert.equal(out.partial, true);
    assert.deepEqual(out.failed.sort(), ['ga4', 'gsc']);
    assert.equal(jobFor(`monitor:${siteA}:ga4`)?.status, 'queued', 'transient failure gets its own retry job');
    assert.equal(jobFor(`monitor:${siteA}:gsc`), undefined, 'permanent failure is not retried');
    worker.MONITOR_STEPS.ga4 = async () => (calls.push('ga4-retry'), { days: 30 });
    calls.length = 0;
    await worker.HANDLERS.monitor_step({ siteId: siteA, step: 'ga4' }, { signal: new AbortController().signal });
    assert.deepEqual(calls, ['ga4-retry']);
  } finally {
    Object.assign(worker.MONITOR_STEPS, orig);
    q.run(`UPDATE jobs SET status = 'cancelled' WHERE status = 'queued'`);
  }
});

test('readiness: a stalled scheduler with due work is not ready; version and schema are reported', async () => {
  meta.set('scheduler_heartbeat', daysAgo(1));
  assert.equal(health.readiness().ready, true, 'nothing due: a quiet scheduler is fine');
  const j = queue.enqueue('optimize', {}, { runAt: Date.now() - 30 * 60_000 }).id;
  const r = health.readiness();
  assert.equal(r.ready, false);
  assert.equal(r.checks.scheduler, false);
  assert.equal(r.version.schema, SCHEMA_VERSION);
  assert.ok(r.version.app);
  const ops = await health.operationalStatus();
  const codes = ops.alerts.map((a) => a.code);
  assert.ok(codes.includes('scheduler_stalled'));
  assert.ok(codes.includes('queue_backlog'));
  assert.ok(ops.queue.oldest_due_age_ms >= 29 * 60_000);
  meta.set('scheduler_heartbeat', ts());
  assert.equal(health.readiness().ready, true);
  q.run(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`, j);
});

test('operational alerts: exhausted jobs, unknown outcomes and stale analytics are reported with actions', async () => {
  q.run(`UPDATE sites SET ga4_property = 'properties/1' WHERE id = ?`, siteB);
  const ops = await health.operationalStatus();
  const byCode = Object.fromEntries(ops.alerts.map((a) => [a.code, a]));
  assert.match(byCode.dead_jobs.message, /gave up in the last 24 h/);
  assert.match(byCode.needs_review.message, /unknown outcome/);
  assert.match(byCode.stale_ga4.message, /b\.test is missing/);
  assert.ok(Object.values(byCode).every((a) => a.action), 'every alert says what to do');
});

test('backup: export and restore round-trip into an empty workspace, never over live data', () => {
  q.run(`INSERT INTO admin (id, password_hash, created_at) VALUES (1, 'x', ?) ON CONFLICT DO NOTHING`, ts());
  meta.set('master_key', 'must-not-leave');
  const snap = backup.exportSnapshot();
  assert.equal(snap.format, backup.BACKUP_FORMAT);
  assert.ok(!JSON.stringify(snap).includes('must-not-leave'), 'the stored master key is never exported');
  assert.throws(() => backup.importSnapshot(snap), /empty workspace/);
  const counts = { sites: snap.counts.sites, actions: snap.counts.actions, opportunities: snap.counts.opportunities };
  openDb(':memory:');
  const restored = backup.importSnapshot(JSON.parse(JSON.stringify(snap)));
  assert.equal(restored.sites, counts.sites);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM actions').n, counts.actions);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM opportunities').n, counts.opportunities);
  assert.equal(q.get(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'`).n, 0, 'interrupted jobs come back queued');
  assert.equal(meta.get('master_key'), undefined);
});

test('GA4: all pages are read, shared properties are filtered to this site, first sync backfills', async () => {
  openDb(':memory:');
  siteA = addSite('a.test');
  siteB = addSite('b.test');
  q.run(`UPDATE sites SET ga4_property = 'properties/9' WHERE id IN (?, ?)`, siteA, siteB);
  q.run(`INSERT INTO integrations (connector, label, secret, public, status, created_at, updated_at) VALUES ('google', 'g', ?, '{}', 'ok', ?, ?)`, encrypt({ refreshToken: 'r' }), ts(), ts());
  const mine = addOpp(siteA);
  const theirs = addOpp(siteB);
  const d = new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10).replaceAll('-', '');
  const bodies = [];
  const orig = CONNECTORS.google.ga4Report;
  CONNECTORS.google.ga4Report = async (_i, _p, body) => {
    bodies.push(body);
    const names = body.dimensions.map((x) => x.name).join(',');
    const mk = (dims, vals) => ({ dimensionValues: dims.map((value) => ({ value })), metricValues: vals.map((value) => ({ value: String(value) })) });
    let all = [];
    if (names === 'date') all = Array.from({ length: 25 }, (_, i) => mk([String(Number(d) - i)], [10, 1, 0]));
    if (names === 'date,sessionSource,sessionManualAdContent') all = [mk([d, 'mastodon', `opp${mine}`], [7, 1, 0]), mk([d, 'mastodon', `opp${theirs}`], [99, 9, 0])];
    if (names === 'date,sessionSource') all = [];
    return { rows: all.slice(body.offset, body.offset + body.limit), rowCount: all.length };
  };
  try {
    const r = await monitor.syncGa4(siteA);
    assert.equal(r.backfill, true);
    assert.equal(r.attributed, 1);
    assert.equal(r.ignored_foreign, 1, "the other site's post is not counted here");
    assert.equal(bodies[0].dateRanges[0].startDate, '90daysAgo');
    assert.ok(JSON.stringify(bodies[0].dimensionFilter).includes('hostName'), 'totals limited to this hostname');
    assert.equal(q.get(`SELECT SUM(value) AS v FROM metrics WHERE site_id = ? AND source = 'ga4_utm' AND metric = 'sessions'`, siteA).v, 7);
    // Pagination: 25 daily rows read in pages of 10.
    bodies.length = 0;
    await monitor.ga4AllRows(CONNECTORS.google, {}, 'properties/9', { dimensions: [{ name: 'date' }], dateRanges: [] }, { pageSize: 10 });
    assert.deepEqual(bodies.map((b) => b.offset), [0, 10, 20]);
    bodies.length = 0;
    await monitor.syncGa4(siteA);
    assert.equal(bodies[0].dateRanges[0].startDate, '30daysAgo', 'later syncs refresh 30 days');
  } finally {
    CONNECTORS.google.ga4Report = orig;
  }
});

test('Search Console: only finalised days are stored, and the first sync backfills', async () => {
  q.run(`UPDATE sites SET gsc_property = 'sc-domain:a.test' WHERE id = ?`, siteA);
  const bodies = [];
  const orig = CONNECTORS.google.gscQuery;
  CONNECTORS.google.gscQuery = async (_i, _p, body) => (bodies.push(body), { rows: [] });
  try {
    await monitor.syncGsc(siteA);
    assert.ok(bodies.every((b) => b.dataState === 'final'));
    const days = (Date.parse(bodies[0].endDate) - Date.parse(bodies[0].startDate)) / 86400_000;
    assert.equal(days, monitor.BACKFILL_DAYS - 1);
  } finally {
    CONNECTORS.google.gscQuery = orig;
  }
});

test('untagged referral traffic is context only: never credited, and counted only from the first publication on', () => {
  const opp = addOpp(siteA, { channel: 'reddit', kind: 'discussion', status: 'done' });
  addAction(siteA, { channel: 'reddit', connector: 'manual', status: 'published', opportunity_id: opp, finished_at: daysAgo(10) });
  const put = (date, v) => q.run(`INSERT INTO metrics (site_id, source, metric, dim, date, value, collected_at) VALUES (?, 'ga4_referral', 'sessions', 'reddit.com', ?, ?, ?)`, siteA, date, v, ts());
  put(daysAgo(20).slice(0, 10), 500); // an unrelated thread, before anything was posted
  put(daysAgo(5).slice(0, 10), 12);
  optimizeSite(siteA);
  const st = q.get(`SELECT sessions, key_events, referral_sessions FROM channel_stats WHERE site_id = ? AND channel = 'reddit'`, siteA);
  assert.equal(st.referral_sessions, 12);
  assert.equal(st.sessions, 0, 'a reddit.com visit after our post may come from any thread: it is not attributed');
});

test('SSRF guard: every IPv6 spelling of a private IPv4 address is refused', () => {
  for (const h of ['::ffff:7f00:1', '::ffff:127.0.0.1', '::7f00:1', '64:ff9b::a00:1', '::ffff:a9fe:a9fe', 'fd00::1', 'fe80::1', '::1', '::', '198.18.0.1', '169.254.169.254']) {
    assert.equal(isPrivateIp(h), true, h);
  }
  for (const h of ['8.8.8.8', '::ffff:808:808', '2606:4700::6810:84e5']) assert.equal(isPrivateIp(h), false, h);
  const fromUrl = new URL('http://[::ffff:127.0.0.1]/').hostname.replace(/^\[|\]$/g, '');
  assert.equal(isPrivateIp(fromUrl), true, 'the form URL parsing produces');
});

test('a deleted site never hands its ID or its jobs to the next new site', async () => {
  const { addSites } = await import('../server/engine/analyze.js');
  const [{ id: first }] = addSites(['https://reuse-a.test/']);
  q.run('DELETE FROM sites WHERE id = ?', first);
  // A retry of the deleted site's job is still queued (e.g. it was running during the delete).
  const stale = queue.enqueue('score', { siteId: first }, { dedupeKey: `stale:${first}`, siteId: first });
  const [{ id: second }] = addSites(['https://reuse-b.test/']);
  assert.notEqual(second, first, 'a new site gets a fresh ID');
  const calls = [];
  const orig = worker.HANDLERS.score;
  worker.HANDLERS.score = async (p) => (calls.push(p.siteId), { ok: true });
  try {
    await worker.drain({ maxMs: 5000, types: ['score'] });
  } finally {
    worker.HANDLERS.score = orig;
  }
  assert.deepEqual(calls, [], 'the deleted site’s job does not run');
  assert.equal(q.get('SELECT status FROM jobs WHERE id = ?', stale.id).status, 'cancelled');
});

test('mention scan: Reddit without the integration is reported unavailable, not as a failing source', async () => {
  const { config } = await import('../server/config.js');
  const origGet = CONNECTORS.reddit.get;
  const origHn = config.apiBase.hn;
  CONNECTORS.reddit.get = async () => { throw Object.assign(new Error('HTTP 403 from www.reddit.com'), { status: 403 }); };
  config.apiBase.hn = 'http://127.0.0.1:9';
  try {
    const out = await monitor.scanMentions(siteA);
    assert.match(out.report.reddit, /^unavailable/);
  } finally {
    CONNECTORS.reddit.get = origGet;
    config.apiBase.hn = origHn;
  }
});

test('turning Autopilot on queues the first cycle at once (this is what wakes the Cloudflare alarm)', async () => {
  const { setAutopilot } = await import('../server/engine/autopilot.js');
  setAutopilot(siteA, true);
  try {
    const job = q.get(`SELECT * FROM jobs WHERE dedupe_key = ? AND status = 'queued'`, `cycle:${siteA}`);
    assert.ok(job, 'a cycle job is queued');
    assert.ok(Date.parse(job.run_at) <= Date.now());
    assert.ok(Date.parse(q.get('SELECT next_cycle_at FROM sites WHERE id = ?', siteA).next_cycle_at) > Date.now() + 30 * 60_000, 'the scheduler does not queue it a second time');
  } finally {
    setAutopilot(siteA, false);
  }
  assert.equal(q.get(`SELECT status FROM jobs WHERE dedupe_key = ? ORDER BY id DESC`, `cycle:${siteA}`).status, 'cancelled', 'turning it off cancels the queued cycle');
});
