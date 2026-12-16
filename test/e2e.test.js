// End-to-end: real server, real database, real worker code paths; third-party APIs are local mocks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startMockServer } from './mock-server.js';
import { useLegacyLimits, allChannels } from './legacy-limits.js';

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
  GP_GITHUB_RAW: `${mock.base}/raw`,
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
  await useLegacyLimits();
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
  // A service URL that receives credentials must be HTTPS unless marked as a private, self-hosted server.
  const plain = await call('POST', '/integrations', { connector: 'mastodon', values: { instanceUrl: `${mock.base}/masto`, accessToken: 'masto-secret-token' } });
  assert.equal(plain.status, 400);
  assert.match(plain.body.error, /https/);
  const m = await call('POST', '/integrations', { connector: 'mastodon', values: { instanceUrl: `${mock.base}/masto`, accessToken: 'masto-secret-token', allowPrivate: true } });
  assert.equal(m.status, 200);
  // DEV posts are drafts unless the owner opts in to live publishing; this suite opts in to test verification.
  const { CONNECTORS } = await import('../server/connectors/index.js');
  assert.equal(CONNECTORS.devto.fields.find((f) => f.key === 'publishAsDraft').default, true);
  const d = await call('POST', '/integrations', { connector: 'devto', values: { apiKey: 'dev-key', publishAsDraft: false } });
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
  await allChannels(q, siteId);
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

test('dev.to: a republication carries the original page as canonical; verify link on live page', async () => {
  const o = opp('devto', 'publish');
  q.run(`UPDATE opportunities SET details = json_set(details, '$.mode', 'syndicate') WHERE id = ?`, o.id);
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
  // Nothing is unattended by default; the owner switches IndexNow to auto explicitly.
  const { getSettings, updateSettings } = await import('../server/settings.js');
  assert.equal(getSettings().approval.indexnow, 'approval');
  updateSettings({ approval: { indexnow: 'auto' } });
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

test('no AI key: pings and page-fact formats are prepared with no model; original writing is refused', async () => {
  const key = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const ping = opp('indexnow', 'indexing');
    assert.equal((await call('POST', `/opportunities/${ping.id}/generate`)).status, 200);
    const social = opp('mastodon', 'social');
    assert.equal((await call('POST', `/opportunities/${social.id}/generate`)).status, 200);
    const article = opp('devto', 'publish');
    const r = await call('POST', `/opportunities/${article.id}/generate`);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Write/);
  } finally {
    process.env.ANTHROPIC_API_KEY = key;
    q.run(`UPDATE jobs SET status = 'cancelled' WHERE type = 'generate_content' AND status = 'queued'`);
  }
});

test('siblings: IndexNow is held when a sibling already sent the exact URL after it changed', async () => {
  const { indexnowDecision, clearSiblingCache } = await import('../server/engine/siblings.js');
  const domain = new URL(mock.base).hostname;
  const today = new Date().toISOString().slice(0, 10);
  const coord = (claims) => JSON.stringify({ schema: 'portfolio-coord/1', repo: 'douphealth/aeo-optimization', domain, updated: today, acts: ['indexnow'], claims });
  const key = `douphealth/aeo-optimization/main/data/coord/${domain}.json`;
  const url = `${mock.base}/site`;

  // No sibling files at all: go.
  clearSiblingCache();
  assert.equal((await indexnowDecision(domain, url)).go, true);
  // Undated (exact: false) claims and sends from before the last change hold nothing.
  mock.state.raw[key] = coord([{ kind: 'indexnow', url, day: today, exact: false }, { kind: 'indexnow', url, day: '2026-01-01' }]);
  clearSiblingCache();
  assert.equal((await indexnowDecision(domain, url, { changedAt: `${today}T00:00:00Z` })).go, true);
  // A dated send of the same page (trailing slash, tracking parameter) after the change holds.
  mock.state.raw[key] = coord([{ kind: 'indexnow', url: `${url}/?utm_source=x`, day: today }]);
  clearSiblingCache();
  const held = await indexnowDecision(domain, url, { changedAt: `${today}T00:00:00Z` });
  assert.equal(held.go, false);
  assert.match(held.reason, /aeo-optimization sent this URL to IndexNow/);

  // End to end: the queued action is cancelled and nothing is sent.
  const src = opp('indexnow', 'indexing');
  const cols = q.all('PRAGMA table_info(opportunities)').map((c) => c.name).filter((c) => c !== 'id');
  const vals = cols.map((c) => (c === 'dedupe_key' ? `${src.dedupe_key}:again` : c === 'status' ? 'new' : src[c]));
  const oid = q.run(`INSERT INTO opportunities (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...vals).lastInsertRowid;
  const sent = mock.state.indexnow.length;
  await call('POST', `/opportunities/${oid}/generate`);
  await runDueJobs();
  const content = q.get('SELECT * FROM contents WHERE opportunity_id = ?', oid);
  const action = (await call('POST', `/contents/${content.id}/action`)).body;
  await runDueJobs();
  const a = q.get('SELECT * FROM actions WHERE id = ?', action.id);
  assert.equal(a.status, 'cancelled');
  assert.match(a.last_error, /Held to avoid a duplicate send/);
  assert.equal(mock.state.indexnow.length, sent, 'no IndexNow request was made');

  const report = (await call('GET', `/sites/${siteId}/siblings`)).body;
  const aeo = report.siblings.find((x) => x.repo === 'douphealth/aeo-optimization');
  assert.equal(aeo.state, 'ok');
  assert.equal(aeo.claims30d.indexnow, 1);
  assert.equal(report.siblings.find((x) => x.repo === 'douphealth/index-engine').state, 'none');
  delete mock.state.raw[key];
  clearSiblingCache();
});

test('siblings: a domain amazon-optimization lists is left to it for IndexNow', async () => {
  const { indexnowDecision, indexnowOwner, clearSiblingCache } = await import('../server/engine/siblings.js');
  const domain = new URL(mock.base).hostname;
  mock.state.raw['douphealth/amazon-optimization/main/sites.yaml'] = `sites:\n  - domain: other.example\n  - domain: "${domain}"\n`;
  clearSiblingCache();
  assert.equal((await indexnowOwner(domain)).repo, 'douphealth/amazon-optimization');
  const d = await indexnowDecision(domain, `${mock.base}/site`);
  assert.equal(d.go, false);
  assert.match(d.reason, /handled by douphealth\/amazon-optimization/);
  delete mock.state.raw['douphealth/amazon-optimization/main/sites.yaml'];
  clearSiblingCache();
});

test('siblings: IndexNow follows the ownership matrix (index-engine active holds, stale or absent does not, unreadable defers)', async () => {
  const { indexnowDecision, clearSiblingCache } = await import('../server/engine/siblings.js');
  const domain = new URL(mock.base).hostname;
  const url = `${mock.base}/site`;
  const today = new Date();
  const day = (n) => new Date(today.getTime() - n * 86400000).toISOString().slice(0, 10);
  const matrix = 'douphealth/aeo-optimization/main/contracts/ownership.yaml';
  const ie = `douphealth/index-engine/main/data/coord/${domain}.json`;
  const coord = (updated, claims) => JSON.stringify({ schema: 'portfolio-coord/1', repo: 'douphealth/index-engine', domain, updated, acts: ['indexnow'], claims });
  mock.state.raw[matrix] = 'version: 2\ndefer:\n  inspect: {owner: index-engine, fresh_days: 2, active_days: 7}\n  indexnow: {owner: index-engine, fresh_days: 2, active_days: 7}\n';
  try {
    // Owner publishes no file: not active, the send may go.
    clearSiblingCache();
    assert.equal((await indexnowDecision(domain, url, { today })).go, true);
    // Fresh file with its own IndexNow work on the domain (another URL): owner active, held.
    mock.state.raw[ie] = coord(day(0), [{ kind: 'indexnow', url: `${mock.base}/other`, day: day(3) }]);
    clearSiblingCache();
    const held = await indexnowDecision(domain, url, { today });
    assert.equal(held.go, false);
    assert.match(held.reason, /index-engine \(owner in the portfolio's ownership matrix/);
    // Stale file (updated 5 days ago > fresh_days 2): not active.
    mock.state.raw[ie] = coord(day(5), [{ kind: 'indexnow', url: `${mock.base}/other`, day: day(5) }]);
    clearSiblingCache();
    assert.equal((await indexnowDecision(domain, url, { today })).go, true);
    // Fresh file but its IndexNow claims are older than active_days: not active ("covers" alone is no evidence).
    mock.state.raw[ie] = coord(day(0), [{ kind: 'indexnow', url: `${mock.base}/other`, day: day(10) }]);
    clearSiblingCache();
    assert.equal((await indexnowDecision(domain, url, { today })).go, true);
    // Owner file unreadable: fail closed, the send is deferred.
    mock.state.raw[ie] = '{not json';
    clearSiblingCache();
    const d = await indexnowDecision(domain, url, { today });
    assert.equal(d.go, false);
    assert.equal(d.defer, true);
  } finally {
    delete mock.state.raw[matrix];
    delete mock.state.raw[ie];
    clearSiblingCache();
  }
});

test('results: outcomes are null (unavailable) without current GA4 data, counts are real', async () => {
  const r = (await call('GET', '/results?days=30')).body;
  const site = r.sites.find((x) => x.id === siteId);
  assert.ok(site, 'site listed');
  const ga4 = q.get('SELECT ga4_property FROM sites WHERE id = ?', siteId).ga4_property;
  const hasGa4 = q.get("SELECT COUNT(*) AS n FROM metrics WHERE site_id = ? AND source = 'ga4'", siteId).n > 0;
  if (!ga4 || !hasGa4) assert.equal(site.outcomes, null, 'no false zero');
  const published = q.get("SELECT COUNT(*) AS n FROM actions WHERE site_id = ? AND status IN ('published', 'verified') AND created_at >= ?", siteId, new Date(Date.now() - 30 * 86400_000).toISOString()).n;
  assert.equal(site.actions.published, published);
  assert.equal(r.days, 30);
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
  // Switching a channel to unattended publishing needs the password again.
  const noPw = await call('PUT', '/settings', { approval: { mastodon: 'auto' } });
  assert.equal(noPw.status, 403);
  assert.equal(noPw.body.needs_password, true);
  assert.equal((await call('PUT', '/settings', { approval: { mastodon: 'auto' }, confirm_password: 'wrong password!' })).status, 403);
  assert.equal((await call('PUT', '/settings', { approval: { mastodon: 'auto' }, confirm_password: 'correct horse battery' })).status, 200);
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

// ---------------------------------------------------------------------------
// Regression tests for defects confirmed in the P0 reliability review.
// ---------------------------------------------------------------------------
const ts = () => new Date().toISOString();
let seq = 0;
function insertAction(fields) {
  const r = q.run(
    `INSERT INTO actions (site_id, connector, channel, type, mode, status, idempotency_key, external_url, target_url, finished_at, created_at, updated_at, result)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    siteId, fields.connector || 'manual', fields.channel || 'directory', 'manual', 'manual', fields.status || 'submitted', `test:${++seq}`,
    fields.external_url || null, fields.target_url || null, fields.finished_at || ts(), ts(), fields.updated_at || ts(), JSON.stringify(fields.result || {}),
  );
  return Number(r.lastInsertRowid);
}

test('P0: a verification re-check is rescheduled instead of being swallowed by its own dedupe key', async () => {
  const id = insertAction({ external_url: `${mock.base}/does-not-exist` });
  await call('POST', `/actions/${id}/verify`);
  await runDueJobs();
  const job = q.get(`SELECT * FROM jobs WHERE dedupe_key = ? ORDER BY id DESC`, `verify:${id}`);
  assert.equal(job.status, 'queued', 'a follow-up check is pending');
  assert.ok(Date.parse(job.run_at) > Date.now() + 5 * 3600_000, 'about six hours later');
  assert.equal(JSON.parse(q.get('SELECT result FROM actions WHERE id = ?', id).result).verify_attempts, 1);
});

test('P0: verification requires a link to the exact target page, not just the domain', async () => {
  const page = `${mock.base}/gh-html/someone/awesome-images/pull/1`; // links to ${mock.base}/site
  const wrong = insertAction({ external_url: page, target_url: `${mock.base}/site/pricing` });
  const right = insertAction({ external_url: page, target_url: `${mock.base}/site/?utm_source=directory&utm_campaign=growthpilot` });
  await call('POST', `/actions/${wrong}/verify`);
  await call('POST', `/actions/${right}/verify`);
  await runDueJobs();
  const w = q.get('SELECT * FROM actions WHERE id = ?', wrong);
  assert.equal(w.status, 'published');
  assert.match(JSON.parse(w.result).note, /not to the page this action promoted/);
  assert.equal(q.get('SELECT status FROM actions WHERE id = ?', right).status, 'verified', 'tracking parameters and a trailing slash do not matter');
});

// Hand-written drafts (the mock model only has two Mastodon texts, and a third would be a near-duplicate).
// Each gets its own own-channel opportunity: one opportunity never has two actions in flight.
let draftSeq = 0;
async function mastodonDraft(body) {
  const base = opp('mastodon', 'social');
  const r = q.run(
    `INSERT INTO opportunities (site_id, channel, kind, title, url, target, source, dedupe_key, details, signals, compliance, score, status, discovered_at, updated_at, confirmed_at)
     SELECT site_id, channel, kind, title, url, target, source, ?, details, signals, compliance, score, 'new', discovered_at, updated_at, confirmed_at FROM opportunities WHERE id = ?`,
    `${base.dedupe_key}:t${++draftSeq}`, base.id,
  );
  const c = (await call('POST', `/opportunities/${Number(r.lastInsertRowid)}/content`, { body })).body;
  assert.equal(c.status, 'draft', JSON.stringify(c.quality?.checks?.filter((x) => !x.ok)));
  return q.get('SELECT * FROM contents WHERE id = ?', c.id);
}

test('P0: approval validates and freezes the final payload; publishing sends only that', async () => {
  const set = await call('PUT', '/settings', { approval: { mastodon: 'approval' }, rate_limits: { mastodon: { per_hour: 60, per_day: 100 } }, confirm_password: 'correct horse battery' });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const content = await mastodonDraft('I built PixelPress because hero images kept blowing our page weight budget. It recompresses PNG and JPEG files without visible loss and runs as a GitHub Action. What do you use for this? #WebPerf');
  const action = (await call('POST', `/contents/${content.id}/action`)).body;
  assert.equal(action.status, 'pending_approval');

  // Edits made while approving are quality-checked; failing text is not approved or saved.
  const spam = await call('POST', `/actions/${action.id}/approve`, { body: 'GAME-CHANGER!!! Upvote now' });
  assert.equal(spam.status, 400);
  assert.match(spam.body.error, /fails quality checks/);
  assert.equal(q.get('SELECT status FROM actions WHERE id = ?', action.id).status, 'pending_approval');
  assert.equal(q.get('SELECT body FROM contents WHERE id = ?', content.id).body, content.body);

  // Hold execution (emergency stop) so the approved action can be inspected before it runs.
  await call('POST', '/kill-switch', { on: true });
  assert.equal((await call('POST', `/actions/${action.id}/approve`)).status, 200);
  const sealed = q.get('SELECT * FROM actions WHERE id = ?', action.id);
  assert.equal(sealed.status, 'approved');
  assert.match(sealed.approved_hash, /^[0-9a-f]{64}$/);
  // The approved text can no longer be edited through the API…
  assert.equal((await call('PATCH', `/contents/${content.id}`, { body: `${content.body} edited` })).status, 409);
  // …and a change made behind its back is not what gets published.
  q.run('UPDATE contents SET body = ? WHERE id = ?', 'Text nobody approved', content.id);
  await call('POST', '/kill-switch', { on: false });
  const before = mock.state.posts.length;
  await runDueJobs();
  assert.equal(mock.state.posts.length, before + 1);
  assert.ok(mock.state.posts.at(-1).status.startsWith(JSON.parse(sealed.approved_payload).body.slice(0, 40)), 'the sealed body was published');
  assert.ok(!mock.state.posts.at(-1).status.includes('nobody approved'));
});

test('P0: an altered approval snapshot sends the action back for approval and publishes nothing', async () => {
  const content = await mastodonDraft('Question for frontend teams: do you gate merges on image size? My side project PixelPress can fail a CI run when an asset grows past a threshold you set. Curious how others handle it. #FrontEnd');
  const action = (await call('POST', `/contents/${content.id}/action`)).body;
  await call('POST', '/kill-switch', { on: true });
  await call('POST', `/actions/${action.id}/approve`);
  const payload = JSON.parse(q.get('SELECT approved_payload FROM actions WHERE id = ?', action.id).approved_payload);
  q.run('UPDATE actions SET approved_payload = ? WHERE id = ?', JSON.stringify({ ...payload, body: `${payload.body} plus a sneaky edit` }), action.id);
  await call('POST', '/kill-switch', { on: false });
  const before = mock.state.posts.length;
  await runDueJobs();
  assert.equal(mock.state.posts.length, before);
  const a = q.get('SELECT * FROM actions WHERE id = ?', action.id);
  assert.equal(a.status, 'pending_approval');
  assert.match(a.last_error, /approval hash/);
});

test('P0: switching Autopilot off during a cycle is not undone when the cycle finishes', async () => {
  const { runCycle } = await import('../server/engine/autopilot.js');
  await call('PATCH', `/sites/${siteId}`, { autopilot: true });
  const cycle = runCycle(siteId);
  await call('PATCH', `/sites/${siteId}`, { autopilot: false }); // while discovery is in flight
  await cycle;
  const s = q.get('SELECT autopilot, next_cycle_at FROM sites WHERE id = ?', siteId);
  assert.equal(s.autopilot, 0);
  assert.equal(s.next_cycle_at, null);
  assert.equal(q.get(`SELECT COUNT(*) AS n FROM jobs WHERE dedupe_key = ? AND status = 'queued'`, `cycle:${siteId}`).n, 0);
});

test('P0: AI spend is reserved atomically, reconciled to actual cost, and unpriced models are refused', async () => {
  const llm = await import('../server/llm/index.js');
  const { updateSettings } = await import('../server/settings.js');
  const opts = { model: 'claude-haiku-5-5', inputTokens: 1_000_000, maxOutputTokens: 1_000_000, purpose: 'test' }; // $0.60 worst case
  updateSettings({ budgets: { llm_daily_usd: llm.spentTodayUsd() + 1 } });
  const first = llm.reserveBudget(opts);
  assert.ok(Math.abs(first.estimate - 0.6) < 1e-9);
  assert.throws(() => llm.reserveBudget(opts), llm.BudgetExceededError, 'a concurrent second call cannot overspend');
  llm.settleBudget(first, { model: 'claude-haiku-5-5', inputTokens: 1000, outputTokens: 1000 });
  const third = llm.reserveBudget(opts);
  llm.releaseBudget(third);
  assert.equal(q.get('SELECT status FROM llm_usage WHERE id = ?', third.id).status, 'released');

  assert.throws(() => llm.reserveBudget({ ...opts, model: 'mystery-model' }), llm.PricingUnknownError);
  // A response from an unpriced fallback model keeps the worst-case estimate and is flagged.
  const r = llm.reserveBudget({ ...opts, inputTokens: 1000, maxOutputTokens: 1000 });
  llm.settleBudget(r, { model: 'unpriced-fallback', inputTokens: 10, outputTokens: 10 });
  const row = q.get('SELECT * FROM llm_usage WHERE id = ?', r.id);
  assert.equal(row.pricing, 'unknown');
  assert.equal(row.cost_usd, r.estimate);
  // A reservation never settled (crash) still counts at its estimate.
  q.run(`UPDATE llm_usage SET status = 'reserved', ts = ? WHERE id = ?`, new Date(Date.now() - 3600_000).toISOString(), third.id);
  const spentBefore = llm.spentTodayUsd();
  llm.releaseBudget(llm.reserveBudget({ ...opts, inputTokens: 10, maxOutputTokens: 10 }));
  assert.equal(q.get('SELECT status FROM llm_usage WHERE id = ?', third.id).status, 'expired');
  assert.ok(llm.spentTodayUsd() >= spentBefore - 1e-9);
  updateSettings({ budgets: { llm_daily_usd: 5 } });
});

test('P0: channels are judged on one window, and only on publications old enough to show traffic', async () => {
  const { optimizeSite, compareWeeks, MATURITY_DAYS } = await import('../server/engine/optimize.js');
  q.run('UPDATE sites SET ga4_property = ? WHERE id = ?', 'properties/1', siteId);
  const day = (n) => new Date(Date.now() - n * 86400_000).toISOString();
  q.run(`INSERT OR REPLACE INTO metrics (site_id, source, metric, dim, date, value, collected_at) VALUES (?, 'ga4', 'sessions', '', ?, 50, ?)`, siteId, day(40).slice(0, 10), ts());
  const ids = Array.from({ length: 6 }, () => insertAction({ channel: 'testchan', status: 'published', finished_at: day(2), updated_at: day(2) }));
  // In-flight submissions are neither successes nor failures.
  for (let i = 0; i < 5; i++) insertAction({ channel: 'pendingchan', status: 'submitted', finished_at: day(1) });
  optimizeSite(siteId);
  const stat = (c) => q.get('SELECT * FROM channel_stats WHERE site_id = ? AND channel = ?', siteId, c);
  assert.equal(stat('testchan').paused, 0, 'two-day-old posts are too new to judge');
  assert.equal(stat('pendingchan')?.paused ?? 0, 0, 'unverified submissions do not pause a channel');

  for (const id of ids) q.run('UPDATE actions SET finished_at = ?, updated_at = ? WHERE id = ?', day(MATURITY_DAYS + 6), day(MATURITY_DAYS + 6), id);
  // GA4's latest day is 40 days old: its data is stale, so "no traffic" proves nothing.
  optimizeSite(siteId);
  assert.equal(stat('testchan').paused, 0, 'stale GA4 data never pauses a channel');
  q.run(`INSERT OR REPLACE INTO metrics (site_id, source, metric, dim, date, value, collected_at) VALUES (?, 'ga4', 'sessions', '', ?, 50, ?)`, siteId, day(2).slice(0, 10), ts());
  optimizeSite(siteId);
  assert.equal(stat('testchan').paused, 1);
  assert.match(stat('testchan').pause_reason, /live for at least 14 days/);

  // Week-over-week comparisons need 14 contiguous days.
  const rows = Array.from({ length: 14 }, (_, i) => ({ date: day(i + 3).slice(0, 10), value: i < 7 ? 2 : 1 }));
  assert.deepEqual([compareWeeks(rows).recent, compareWeeks(rows).prior], [14, 7]);
  assert.equal(compareWeeks(rows.filter((_, i) => i !== 9)), null, 'a missing day means no comparison');
});

test('opportunities expire when their thread is old or discovery stops confirming them', async () => {
  const { expireOpportunities } = await import('../server/engine/discover.js');
  const add = (channel, signals, updatedDaysAgo) => Number(q.run(
    `INSERT INTO opportunities (site_id, channel, kind, title, source, dedupe_key, signals, discovered_at, updated_at) VALUES (?, ?, 'discussion', 't', 'test', ?, ?, ?, ?)`,
    siteId, channel, `exp:${++seq}`, JSON.stringify(signals), ts(), new Date(Date.now() - updatedDaysAgo * 86400_000).toISOString(),
  ).lastInsertRowid);
  const oldThread = add('hackernews', { ageDays: 13 }, 3); // 16 days old now
  const freshThread = add('hackernews', { ageDays: 2 }, 1);
  const stale = add('directory', {}, 70);
  expireOpportunities(siteId);
  const st = (id) => q.get('SELECT status, status_reason FROM opportunities WHERE id = ?', id);
  assert.equal(st(oldThread).status, 'expired');
  assert.match(st(oldThread).status_reason, /16 days old/);
  assert.equal(st(freshThread).status, 'new');
  assert.equal(st(stale).status, 'expired');
});

test('Autopilot never pushes waiting work past its caps, even when it starts just below them', async () => {
  const { getSettings } = await import('../server/settings.js');
  const MAX_PENDING_MANUAL = getSettings().autopilot.max_pending_manual;
  const manualNow = () => q.get(`SELECT COUNT(*) AS n FROM actions WHERE site_id = ? AND status = 'manual_todo'`, siteId).n;
  const filler = [];
  while (manualNow() < MAX_PENDING_MANUAL - 1) filler.push(insertAction({ status: 'manual_todo' }));
  // Plenty of fresh manual candidates, and room for several per cycle.
  for (let i = 0; i < 6; i++) {
    q.run(`INSERT INTO opportunities (site_id, channel, kind, title, target, source, dedupe_key, status, score, priority, signals, compliance, details, discovered_at, updated_at)
           VALUES (?, 'directory', 'listing', ?, ?, 'test', ?, 'new', 90, 90, '{"relevancePrior":0.9}', '{"risk":0.1}', '{}', ?, ?)`, siteId, `Cap test ${i}`, `cap-target-${i}`, `cap:${i}`, ts(), ts());
  }
  await call('PUT', '/settings', { autopilot: { min_score: 0, max_manual_tasks_per_cycle: 5 } });
  q.run(`UPDATE sites SET autopilot = 1, next_cycle_at = NULL WHERE id = ?`, siteId);
  await call('POST', `/sites/${siteId}/cycle`);
  await runDueJobs();
  assert.ok(manualNow() <= MAX_PENDING_MANUAL, `manual tasks ${manualNow()} > cap ${MAX_PENDING_MANUAL}`);
  assert.ok(manualNow() >= MAX_PENDING_MANUAL - 1);
  for (const id of filler) q.run(`UPDATE actions SET status = 'cancelled' WHERE id = ?`, id);
  q.run(`UPDATE opportunities SET status = 'dismissed' WHERE dedupe_key LIKE 'cap:%'`);
});

test('invalid settings are rejected as bad input (400), not a server error', async () => {
  const res = await call('PUT', '/settings', { experiments: { holdout_share: 0.9, window_days: 28, min_pages_per_arm: 8 } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /holdout_share/);
});
