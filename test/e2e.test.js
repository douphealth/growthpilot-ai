// End-to-end: real server, real database, real worker code paths; third-party APIs are local mocks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startMockServer } from './mock-server.js';

const mock = await startMockServer();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-e2e-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  GP_DATA_DIR: dataDir,
  GP_MASTER_KEY: crypto.randomBytes(32).toString('base64'),
  GP_ALLOW_PRIVATE_FETCH: '1',
  GP_HN_API: `${mock.base}/hn`,
  GP_GITHUB_API: `${mock.base}/gh`,
  GP_SE_API: `${mock.base}/se`,
  GP_REDDIT_PUBLIC: `${mock.base}/reddit`,
  GP_DEVTO_API: `${mock.base}/devto`,
  GP_INDEXNOW_API: `${mock.base}/indexnow`,
  ANTHROPIC_BASE_URL: `${mock.base}/anthropic`,
  ANTHROPIC_API_KEY: 'test-key',
});

const { openDb, closeDb, q } = await import('../server/db.js');
const { createApp } = await import('../server/index.js');
const { drain } = await import('../server/jobs/worker.js');

let server;
let api;
let cookie = '';

async function call(method, url, body, { csrf = true, auth = true } = {}) {
  const res = await fetch(`${api}${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...(csrf ? { 'x-gp-csrf': '1' } : {}), ...(auth && cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// Runs everything due within the next few minutes (follow-up verify jobs included); long deferrals stay deferred.
const runDueJobs = async () => {
  for (let i = 0; i < 6; i++) {
    const r = q.run(`UPDATE jobs SET run_at = ? WHERE status = 'queued' AND run_at <= ?`, new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 5 * 60_000).toISOString());
    if (!r.changes) break;
    await drain({ maxMs: 60000 });
  }
};

before(async () => {
  openDb(path.join(dataDir, 'test.db'));
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  api = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  server?.close();
  closeDb();
  await mock.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

let siteId;
const opp = (channel, kind) => q.get('SELECT * FROM opportunities WHERE site_id = ? AND channel = ? AND kind = ?', siteId, channel, kind);

test('auth: setup, CSRF and session enforcement', async () => {
  assert.equal((await call('GET', '/auth/status')).body.setup_required, true);
  assert.equal((await call('POST', '/auth/setup', { password: 'correct horse battery' }, { csrf: false })).status, 403);
  assert.equal((await call('POST', '/auth/setup', { password: 'short' })).status, 400);
  assert.equal((await call('POST', '/auth/setup', { password: 'correct horse battery' })).status, 200);
  assert.ok(cookie.startsWith('gp_session='));
  assert.equal((await call('GET', '/sites', null, { auth: false })).status, 401);
  assert.equal((await call('POST', '/sites', { urls: ['x.com'] }, { csrf: false })).status, 403);
  assert.equal((await call('POST', '/auth/setup', { password: 'another password!' })).status, 409);
});

test('integrations: secrets encrypted at rest, connection tests', async () => {
  const m = await call('POST', '/integrations', { connector: 'mastodon', values: { instanceUrl: `${mock.base}/masto`, accessToken: 'masto-secret-token' } });
  assert.equal(m.status, 200);
  const d = await call('POST', '/integrations', { connector: 'devto', values: { apiKey: 'dev-key' } });
  await call('POST', '/integrations', { connector: 'indexnow', values: { key: mock.state.indexnowKey } });
  const row = q.get('SELECT secret, public FROM integrations WHERE id = ?', m.body.id);
  assert.ok(row.secret.startsWith('v1:'));
  assert.ok(!row.secret.includes('masto-secret-token'));
  const list = await call('GET', '/integrations');
  assert.ok(!JSON.stringify(list.body).includes('masto-secret-token'), 'secrets never leave the server');
  assert.equal((await call('POST', `/integrations/${m.body.id}/test`)).body.ok, true);
  assert.equal((await call('POST', `/integrations/${d.body.id}/test`)).body.ok, true);
  const bad = await call('POST', '/integrations', { connector: 'devto', values: { apiKey: 'wrong' } });
  const t = await call('POST', `/integrations/${bad.body.id}/test`);
  assert.equal(t.body.ok, false);
  await call('DELETE', `/integrations/${bad.body.id}`);
});

test('bulk add + analysis (LLM structured output, unverifiable competitor dropped)', async () => {
  const r = await call('POST', '/sites', { urls: [`${mock.base}/site`, 'ftp://bad', `${mock.base}/site`] });
  assert.equal(r.status, 200);
  assert.equal(r.body.filter((x) => x.created).length, 1, 'duplicates are de-duplicated');
  assert.ok(r.body.find((x) => x.error), 'invalid URLs are reported, not fatal');
  siteId = r.body[0].id;
  await runDueJobs();
  const s = await call('GET', `/sites/${siteId}`);
  assert.equal(s.body.site.status, 'ready');
  assert.equal(s.body.analysis.method, 'llm');
  assert.equal(s.body.analysis.data.name, 'PixelPress');
  assert.equal(s.body.competitors.length, 0, 'competitor whose domain does not resolve is dropped');
  assert.ok(q.get('SELECT COUNT(*) AS n FROM visibility_prompts WHERE site_id = ?', siteId).n >= 2);
  assert.ok(q.get(`SELECT SUM(cost_usd) AS c FROM llm_usage`).c > 0, 'LLM spend is metered');
});

test('discovery + scoring across sources', async () => {
  await call('POST', `/sites/${siteId}/discover`);
  await runDueJobs();
  const opps = (await call('GET', `/sites/${siteId}/opportunities`)).body;
  const channels = new Set(opps.map((o) => o.channel));
  for (const c of ['hackernews', 'github', 'directory', 'devto', 'mastodon', 'indexnow']) assert.ok(channels.has(c), `has ${c}`);
  assert.ok(opp('hackernews', 'launch'), 'Show HN suggested for an open-source tool never submitted');
  for (const o of opps) {
    assert.ok(o.score >= 0 && o.score <= 100);
    assert.ok(o.score_breakdown.factors, 'every score has a breakdown');
  }
  const hn = opp('hackernews', 'discussion');
  assert.equal(JSON.parse(hn.signals).intent, 'recommendation');
  // Re-running discovery must not duplicate opportunities.
  const before = q.get('SELECT COUNT(*) AS n FROM opportunities WHERE site_id = ?', siteId).n;
  await call('POST', `/sites/${siteId}/discover`);
  await runDueJobs();
  assert.equal(q.get('SELECT COUNT(*) AS n FROM opportunities WHERE site_id = ?', siteId).n, before);
});

test('mastodon: generate → approval → publish → verify (idempotent)', async () => {
  const o = opp('mastodon', 'social');
  await call('POST', `/opportunities/${o.id}/generate`);
  await runDueJobs();
  const content = (await call('GET', `/sites/${siteId}/contents`)).body.find((c) => c.opportunity_id === o.id);
  assert.equal(content.status, 'draft');
  assert.equal(content.quality.passed, true);
  assert.match(content.link_url, /utm_source=mastodon/);
  assert.match(content.link_url, /utm_campaign=growthpilot/);
  const action = (await call('POST', `/contents/${content.id}/action`)).body;
  assert.equal(action.status, 'pending_approval', 'default policy requires approval');
  const again = (await call('POST', `/contents/${content.id}/action`)).body;
  assert.equal(again.id, action.id, 'one action per content (idempotency key)');
  await runDueJobs();
  assert.equal(mock.state.posts.length, 0, 'nothing is posted before approval');
  await call('POST', `/actions/${action.id}/approve`);
  await runDueJobs();
  let a = q.get('SELECT * FROM actions WHERE id = ?', action.id);
  assert.equal(a.status, 'verified', `status was ${a.status}: ${a.last_error}`);
  assert.equal(mock.state.posts.length, 1);
  assert.ok(q.get('SELECT * FROM backlinks WHERE action_id = ?', action.id));
  // Re-running the execute job must not double-post.
  q.run(`INSERT INTO jobs (type, payload, status, run_at, created_at) VALUES ('execute_action', ?, 'queued', ?, ?)`, JSON.stringify({ actionId: action.id }), new Date().toISOString(), new Date().toISOString());
  await runDueJobs();
  assert.equal(mock.state.posts.length, 1);
  a = q.get('SELECT * FROM actions WHERE id = ?', action.id);
  assert.equal(a.status, 'verified');
});

test('dev.to: publish with canonical URL, verify link on live page', async () => {
  const o = opp('devto', 'publish');
  await call('POST', `/opportunities/${o.id}/generate`);
  await runDueJobs();
  const content = q.get('SELECT * FROM contents WHERE opportunity_id = ?', o.id);
  assert.equal(content.status, 'draft', content.quality);
  const action = (await call('POST', `/contents/${content.id}/action`)).body;
  await call('POST', `/actions/${action.id}/approve`);
  await runDueJobs();
  const a = q.get('SELECT * FROM actions WHERE id = ?', action.id);
  assert.equal(a.status, 'verified', `${a.last_error} ${a.result}`);
  assert.equal(mock.state.devto[0].canonical, `${mock.base}/site`);
  assert.equal(q.get('SELECT rel FROM backlinks WHERE action_id = ?', action.id).rel, 'noopener noreferrer');
});

test('indexnow: auto mode executes without approval; acceptance is not "published"', async () => {
  const o = opp('indexnow', 'indexing');
  await call('POST', `/opportunities/${o.id}/generate`);
  await runDueJobs();
  const content = q.get('SELECT * FROM contents WHERE opportunity_id = ?', o.id);
  const action = (await call('POST', `/contents/${content.id}/action`)).body;
  assert.equal(action.mode, 'auto');
  await runDueJobs();
  const a = q.get('SELECT * FROM actions WHERE id = ?', action.id);
  assert.equal(a.status, 'submitted');
  assert.equal(mock.state.indexnow[0].urlList[0], `${mock.base}/site`);
  assert.match(JSON.parse(a.result).note, /does not guarantee/);
});

test('manual task: human-written listing, completion URL verified for link + rel', async () => {
  const o = opp('github', 'listing');
  const c = (await call('POST', `/opportunities/${o.id}/content`, { title: 'Add PixelPress', body: `- [PixelPress](${mock.base}/site) - Open-source CLI for lossless PNG and JPEG compression.` })).body;
  assert.equal(c.status, 'draft');
  assert.ok(!c.link_url.includes('utm_'), 'curated lists get clean links');
  const action = (await call('POST', `/contents/${c.id}/action`)).body;
  assert.equal(action.status, 'manual_todo');
  assert.equal((await call('POST', `/actions/${action.id}/complete`, { url: 'not a url' })).status, 400);
  await call('POST', `/actions/${action.id}/complete`, { url: `${mock.base}/gh-html/someone/awesome-images/pull/1` });
  await runDueJobs();
  const a = q.get('SELECT * FROM actions WHERE id = ?', action.id);
  assert.equal(a.status, 'verified');
  assert.equal(q.get('SELECT rel FROM backlinks WHERE action_id = ?', action.id).rel, 'nofollow');
});

test('quality gates block spammy content and it cannot be executed', async () => {
  const o = opp('hackernews', 'discussion');
  const c = (await call('POST', `/opportunities/${o.id}/content`, { body: 'This GAME-CHANGER tool is the best ever!!! Upvote now and check it out' })).body;
  assert.equal(c.status, 'blocked');
  const failed = c.quality.checks.filter((x) => !x.ok).map((x) => x.id);
  for (const id of ['hype', 'engagement_bait', 'disclosure']) assert.ok(failed.includes(id), `flags ${id}`);
  assert.equal((await call('POST', `/contents/${c.id}/action`)).status, 400);
  // A human fix re-runs the checks and unblocks it.
  const fixed = (await call('PATCH', `/contents/${c.id}`, { body: 'I built PixelPress for exactly this: it compresses PNG and JPEG files losslessly as part of a CI pipeline, with a watch mode for local development. Happy to answer questions about how it works.' })).body;
  assert.equal(fixed.status, 'draft', JSON.stringify(fixed.quality.checks.filter((x) => !x.ok)));
});

test('emergency stop halts execution; rate limits defer instead of failing', async () => {
  const o = opp('mastodon', 'social');
  await call('POST', `/opportunities/${o.id}/generate`);
  await runDueJobs();
  const content = q.get(`SELECT * FROM contents WHERE opportunity_id = ? AND status = 'draft'`, o.id);
  assert.ok(content, 'second distinct draft generated');
  await call('PUT', '/settings', { approval: { mastodon: 'auto' } });
  await call('POST', '/kill-switch', { on: true });
  const action = (await call('POST', `/contents/${content.id}/action`)).body;
  assert.equal(action.status, 'approved');
  await runDueJobs();
  assert.equal(mock.state.posts.length, 1, 'nothing posted while stopped');
  assert.equal(q.get('SELECT status FROM actions WHERE id = ?', action.id).status, 'approved');
  assert.equal((await call('GET', '/overview')).body.kill_switch, true);

  await call('POST', '/kill-switch', { on: false });
  await call('PUT', '/settings', { rate_limits: { mastodon: { per_hour: 1, per_day: 8 } } });
  await runDueJobs();
  const job = q.get(`SELECT * FROM jobs WHERE type = 'execute_action' AND payload = ? ORDER BY id DESC`, JSON.stringify({ actionId: action.id }));
  assert.equal(job.status, 'queued');
  assert.match(job.last_error, /Rate limit/);
  assert.ok(Date.parse(job.run_at) > Date.now() + 30 * 60_000, 'deferred until the window frees up');
  assert.equal(mock.state.posts.length, 1);
});

test('visibility measurement records mentions, citations and cited domains', async () => {
  await call('POST', `/sites/${siteId}/visibility`);
  await runDueJobs();
  const v = (await call('GET', `/sites/${siteId}/visibility`)).body;
  assert.ok(v.latest.length >= 2);
  const run = v.latest[0];
  assert.equal(run.provider, 'anthropic');
  assert.equal(run.mentioned, run.samples);
  const detail = (await call('GET', `/visibility/runs/${run.id}`)).body;
  assert.ok(detail.cited_domains['reddit.com'] >= 1);
  assert.equal(detail.params.tool, 'web_search_20260318');
  assert.ok(detail.prompt_hash.length === 16);
});

test('learning engine, autopilot cycle and observability', async () => {
  await call('POST', `/sites/${siteId}/optimize`);
  await runDueJobs();
  const perf = (await call('GET', `/sites/${siteId}/performance`)).body;
  const m = perf.channel_stats.find((c) => c.channel === 'mastodon');
  assert.equal(m.published, 1);
  assert.equal(m.verified, 1);

  await call('PUT', '/settings', { autopilot: { min_score: 0 } });
  assert.equal((await call('PATCH', `/sites/${siteId}`, { autopilot: true })).body.autopilot, true);
  await call('POST', `/sites/${siteId}/cycle`);
  await runDueJobs();
  const site = (await call('GET', `/sites/${siteId}`)).body.site;
  assert.ok(site.autopilot_state.cycles >= 1, JSON.stringify(site.autopilot_state));
  assert.ok(site.autopilot_state.last_summary.sources.hackernews);
  assert.ok(site.next_cycle_at);
  const autopilotActions = q.all(`SELECT * FROM actions WHERE created_by = 'autopilot'`);
  assert.ok(autopilotActions.every((a) => a.status !== 'verified' || a.mode === 'auto'), 'autopilot never bypasses approval policy');

  const logs = (await call('GET', '/logs?level=warn,error')).body;
  assert.ok(Array.isArray(logs));
  const overview = (await call('GET', '/overview')).body;
  assert.ok(overview.backlinks_live >= 3);
  assert.ok(overview.llm.spent_today > 0);
  const jobs = (await call('GET', '/jobs?status=dead')).body;
  assert.deepEqual(jobs.jobs.filter((j) => j.type !== 'execute_action'), [], `no unexpected dead jobs: ${JSON.stringify(jobs.jobs.map((j) => [j.type, j.last_error]))}`);
});
