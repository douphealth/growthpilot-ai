// Governance regression tests for the December audit: safe defaults, the pacing governor,
// per-site channel lists, disclosure on every format, relevance as a gate, the absolute value
// bar, password confirmation for risky settings, session storage and credentialed requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-gov-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  GP_DATA_DIR: dataDir,
  GP_MASTER_KEY: crypto.randomBytes(32).toString('base64'),
  HOST: '127.0.0.1',
});
delete process.env.GP_ALLOW_PRIVATE_FETCH;
delete process.env.ANTHROPIC_API_KEY;

const { openDb, closeDb, q } = await import('../server/db.js');
const { createApp } = await import('../server/index.js');
const { DEFAULT_SETTINGS, updateSettings, getSettings, invalidateSettings, riskyChanges } = await import('../server/settings.js');
const actions = await import('../server/engine/actions.js');
const { channelFit, defaultFit, setChannelFit } = await import('../server/engine/fit.js');
const { checkQuality } = await import('../server/engine/quality.js');
const { specFor } = await import('../server/engine/content.js');
const { scoreOpportunity, loadScoringContext, rankOpportunities, scoreSite } = await import('../server/engine/score.js');
const { runCycle } = await import('../server/engine/autopilot.js');
const { http } = await import('../server/lib/http.js');

const ts = () => new Date().toISOString();
const ago = (h) => new Date(Date.now() - h * 3600_000).toISOString();
let seq = 0;
let server;
let api;
let cookie = '';

async function call(method, url, body) {
  const res = await fetch(`${api}${url}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-gp-csrf': '1', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const addSite = (domain, analysis = { keywords: ['houseplant care'], niche: 'houseplants', site_type: 'blog' }) => {
  const id = Number(q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES (?, ?, ?, 'ready', ?, ?)`, `https://${domain}/`, domain, domain, ts(), ts()).lastInsertRowid);
  q.run(`INSERT INTO analyses (site_id, method, data, page, created_at) VALUES (?, 'heuristic', ?, '{}', ?)`, id, JSON.stringify(analysis), ts());
  return id;
};
const addOpp = (siteId, f = {}) => Number(q.run(
  `INSERT INTO opportunities (site_id, channel, kind, title, target, source, dedupe_key, status, details, signals, compliance, discovered_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, '{}', ?, ?)`,
  siteId, f.channel || 'reddit', f.kind || 'discussion', f.title || 'houseplant care question', f.target || null, f.source || 'test', `g${++seq}`,
  JSON.stringify(f.details || {}), JSON.stringify(f.signals || {}), ts(), ts(),
).lastInsertRowid);
const addContent = (siteId, oppId, channel = 'reddit', format = 'discussion') => Number(q.run(
  `INSERT INTO contents (site_id, opportunity_id, channel, format, title, body, link_url, status, quality, meta, created_at, updated_at) VALUES (?, ?, ?, ?, 'A title', ?, ?, 'draft', '{"passed":true,"checks":[]}', '{}', ?, ?)`,
  siteId, oppId, channel, format, 'I run this site. A plain explanation of how often to water a pothos, with the reasons, written for the thread.', `https://x${siteId}.test/`, ts(), ts(),
).lastInsertRowid);
/** A completed manual task: one touch of the outside world, finished `hoursAgo` ago. */
const addTouch = (siteId, hoursAgo) => q.run(
  `INSERT INTO actions (site_id, connector, channel, type, mode, status, idempotency_key, created_by, created_at, updated_at, finished_at)
   VALUES (?, 'manual', 'reddit', 'manual', 'manual', 'published', ?, 'user', ?, ?, ?)`,
  siteId, `touch${++seq}`, ago(hoursAgo), ago(hoursAgo), ago(hoursAgo),
);

before(async () => {
  openDb(path.join(dataDir, 'test.db'));
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  api = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => {
  server?.close();
  closeDb();
});

test('defaults: nothing is sent unattended, and volume is a few touches a week', () => {
  assert.ok(!('indexnow' in DEFAULT_SETTINGS.approval), 'GrowthPilot no longer sends IndexNow (index-engine does)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS.approval)) assert.notEqual(v, 'auto', `${k} must not publish unattended by default`);
  assert.deepEqual(DEFAULT_SETTINGS.pacing, { per_site_per_week: 2, min_hours_between: 48, portfolio_per_day: 3 });
  assert.equal(DEFAULT_SETTINGS.budgets.max_actions_per_day, 3);
  assert.equal(DEFAULT_SETTINGS.rate_limits.devto.per_day, 1);
  assert.equal(DEFAULT_SETTINGS.rate_limits.mastodon.per_day, 1);
  const ap = DEFAULT_SETTINGS.autopilot;
  assert.equal(ap.base_interval_hours, 72);
  assert.equal(ap.max_actions_per_cycle, 1);
  assert.equal(ap.max_pending_approvals, 3);
  assert.equal(ap.max_pending_manual, 5);
  assert.ok(!('visibility_every_days' in ap), 'AI-visibility sampling belongs to aeo-optimization');
});

test('settings have bounds: negative, unbounded or nonsensical limits are refused', () => {
  assert.throws(() => updateSettings({ budgets: { llm_daily_usd: -1 } }));
  assert.throws(() => updateSettings({ pacing: { per_site_per_week: 1000 } }));
  assert.throws(() => updateSettings({ autopilot: { max_actions_per_cycle: 50 } }));
  assert.throws(() => updateSettings({ approval: { mastodon: 'yolo' } }));
  assert.equal(getSettings().pacing.per_site_per_week, 2, 'a refused change leaves the settings as they were');
});

test('risky settings changes need the admin password again; tightening a limit does not', async () => {
  assert.equal((await call('POST', '/auth/setup', { password: 'correct horse battery' })).status, 200);
  assert.ok(cookie.startsWith('gp_session='));
  assert.deepEqual(riskyChanges({ approval: { mastodon: 'auto' } }), ['mastodon set to publish without approval']);
  const noPw = await call('PUT', '/settings', { approval: { mastodon: 'auto' } });
  assert.equal(noPw.status, 403);
  assert.equal(noPw.body.needs_password, true);
  const wrong = await call('PUT', '/settings', { approval: { mastodon: 'auto' }, confirm_password: 'nope' });
  assert.ok([401, 403].includes(wrong.status), `wrong password refused (${wrong.status})`);
  assert.notEqual(getSettings().approval.mastodon, 'auto');
  const ok = await call('PUT', '/settings', { approval: { mastodon: 'auto' }, confirm_password: 'correct horse battery' });
  assert.equal(ok.status, 200);
  assert.equal(getSettings().approval.mastodon, 'auto');
  for (const loosen of [{ pacing: { per_site_per_week: 4 } }, { budgets: { llm_daily_usd: 50 } }]) {
    assert.equal((await call('PUT', '/settings', loosen)).status, 403, JSON.stringify(loosen));
  }
  assert.equal((await call('PUT', '/settings', { pacing: { per_site_per_week: 1 } })).status, 200, 'tightening needs no password');
  updateSettings({ approval: { mastodon: 'approval' }, pacing: { per_site_per_week: 2 } });
});

test('sessions are stored hashed and expire within a day; failed logins are counted in the database', async () => {
  const raw = decodeURIComponent(cookie.split('=')[1]);
  const rows = q.all('SELECT * FROM sessions');
  assert.ok(rows.length >= 1);
  for (const r of rows) {
    assert.ok(!Object.values(r).some((v) => String(v).includes(raw)), 'the session cookie value is never stored');
    assert.ok(Date.parse(r.expires_at) - Date.now() <= 24 * 3600_000 + 60_000);
  }
  const before = q.get('SELECT COUNT(*) AS n FROM login_failures').n;
  const saved = cookie;
  cookie = '';
  assert.equal((await call('POST', '/auth/login', { password: 'wrong guess' })).status, 401);
  cookie = saved;
  assert.equal(q.get('SELECT COUNT(*) AS n FROM login_failures').n, before + 1);
});

test('the Docker image requires a setup token before anyone can claim the workspace', () => {
  const docker = fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(docker, /GP_REQUIRE_SETUP_TOKEN=1/);
});

test('channel fit: a non-technical site gets communities and its own accounts, never developer launch channels or IndexNow', async () => {
  const plants = addSite('plants.test');
  const tool = addSite('tool.test', { keywords: ['api monitoring'], site_type: 'saas' });
  const p = channelFit(plants).channels;
  for (const c of ['hackernews', 'github', 'devto', 'hashnode', 'stackexchange', 'directory', 'indexnow']) assert.ok(!p.has(c), `${c} is not for a plant blog`);
  assert.ok(p.has('reddit'));
  assert.ok(channelFit(tool).channels.has('hackernews'));
  assert.ok(!channelFit(tool).channels.has('devto'), 'syndication is an explicit per-site choice even for technical sites');
  assert.ok(!defaultFit({ site_type: 'saas' }).includes('indexnow'));
  // Preparing work for a channel outside the site's list is refused, by hand too.
  const opp = addOpp(plants, { channel: 'hackernews', kind: 'discussion' });
  assert.throws(() => actions.createAction(addContent(plants, opp, 'hackernews')), /not one of this site's channels/);
  // The owner can add it.
  setChannelFit(plants, ['reddit', 'hackernews']);
  assert.ok(channelFit(plants).channels.has('hackernews'));
  assert.throws(() => setChannelFit(plants, ['myspace']), /channels must be a list/);
});

test('pacing governor: a site may not be prepared past its weekly pace, by Autopilot or by hand', async () => {
  const site = addSite('pace.test');
  addTouch(site, 100);
  addTouch(site, 60);
  const opp = addOpp(site);
  assert.throws(() => actions.createAction(addContent(site, opp), { createdBy: 'user' }), actions.PacingError);
  assert.equal(actions.paceRoom(site), 0);
});

test('pacing governor: at least 48 hours between touches, and a portfolio-wide daily cap, at send time', () => {
  const a = addSite('spacing.test');
  addTouch(a, 10);
  const d = actions.paceDelay(a);
  assert.ok(d.ms > 37 * 3600_000 && d.ms < 39 * 3600_000, `waits until 48 h after the last touch (${d.ms})`);
  assert.match(d.reason, /48 h/);
  // Three other sites each touched once today: the workspace's daily cap is reached.
  for (const dom of ['b1.test', 'b2.test']) addTouch(addSite(dom), 2);
  const fresh = addSite('fresh.test');
  const f = actions.paceDelay(fresh);
  assert.ok(f.ms > 0, 'a site with no touches still waits for the workspace cap');
  assert.match(f.reason, /workspace/);
});

test('Autopilot does not run discovery (or spend) when the site has no room this week', async () => {
  const site = addSite('full.test');
  addTouch(site, 30);
  addTouch(site, 80);
  q.run('UPDATE sites SET autopilot = 1 WHERE id = ?', site);
  const summary = await runCycle(site);
  assert.equal(summary.discovery_skipped, true);
  assert.equal(summary.room_this_week, 0);
  assert.equal(summary.new_opportunities, 0);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM opportunities WHERE site_id = ?', site).n, 0);
});

test('disclosure is required on every format, plus affiliate and AI-assistance lines where they apply', () => {
  const body = 'How often to water a pothos depends on light: let the top two centimetres of soil dry, then water deeply until it drains, and less in winter.';
  for (const [channel, kind] of [['mastodon', 'social'], ['bluesky', 'social'], ['devto', 'publish'], ['directory', 'listing'], ['reddit', 'discussion']]) {
    const spec = specFor(channel, kind);
    const r = checkQuality({ title: 'Watering a pothos', body }, spec, { domain: 'plants.test', previous: [], strict: true, sourceText: body });
    const d = r.checks.find((c) => c.id === 'disclosure');
    assert.ok(d && !d.ok && d.severity === 'block', `${channel}: undisclosed text is blocked`);
  }
  const spec = specFor('mastodon', 'social');
  const owned = `${body} I run this site.`;
  const aff = checkQuality({ body: owned }, spec, { domain: 'plants.test', previous: [], affiliate: true, sourceText: body });
  assert.equal(aff.checks.find((c) => c.id === 'affiliate_disclosure').ok, false);
  const ai = checkQuality({ body: owned }, spec, { domain: 'plants.test', previous: [], aiWritten: true, sourceText: body });
  assert.equal(ai.checks.find((c) => c.id === 'ai_disclosure').ok, false);
  const all = checkQuality({ body: `${owned} It has affiliate links. AI-assisted.` }, spec, { domain: 'plants.test', previous: [], affiliate: true, aiWritten: true, sourceText: body });
  for (const id of ['disclosure', 'affiliate_disclosure', 'ai_disclosure']) assert.ok(all.checks.find((c) => c.id === id).ok, id);
});

test('machine-written text may not link to other sites', () => {
  const spec = specFor('reddit', 'discussion');
  const body = 'I run this site. Water a pothos when the top two centimetres are dry; see https://evil.example/buy for more on how often to water.';
  const r = checkQuality({ body }, spec, { domain: 'plants.test', previous: [], strict: true, sourceText: body, allowedDomains: ['plants.test', 'reddit.com'] });
  const f = r.checks.find((c) => c.id === 'foreign_links');
  assert.equal(f.ok, false);
  assert.equal(f.severity, 'block');
});

test('scoring: relevance is a gate no prior can bypass; an own account with no followers reaches no one', () => {
  const site = addSite('gate.test');
  const ctx = loadScoringContext(site);
  const offTopic = { id: 0, channel: 'reddit', kind: 'discussion', title: 'best mechanical keyboards 2026', details: '{}', signals: JSON.stringify({ relevancePrior: 0.95, audiencePrior: 0.9 }), compliance: '{}' };
  const r = scoreOpportunity(offTopic, ctx);
  assert.equal(r.breakdown.factors.relevance, 0);
  assert.equal(r.irrelevant, true, 'off-topic is dismissed whatever prior it carries');
  const own = (followers) => scoreOpportunity({ id: 0, channel: 'bluesky', kind: 'social', source: 'own-channel', title: 'houseplant care share', details: '{}', signals: JSON.stringify({ audience: followers, audienceRef: 2000, audienceKind: 'followers', relevancePrior: 0.9 }), compliance: '{}' }, ctx);
  assert.equal(own(0).breakdown.factors.traffic, 0, 'zero followers: no traffic');
  assert.ok(own(1500).breakdown.factors.traffic > 0.2, 'real followers do');
  for (const k of ['ease', 'ai_citation']) assert.ok(!(k in r.breakdown.weights), `${k} no longer counts toward the score`);
});

test('value bar: priority is measured against the owner\'s absolute bar, not the median of a weak queue', () => {
  const site = addSite('bar.test');
  updateSettings({ value_bar: { sessions: 1000 } });
  const ctx = loadScoringContext(site);
  const weak = [1, 2, 3].map(() => ({ id: 0, status: 'new', channel: 'reddit', kind: 'discussion', title: 'houseplant care question', details: '{}', signals: JSON.stringify({ relevancePrior: 0.8, audiencePrior: 0.5 }), compliance: '{}' }));
  const high = rankOpportunities(weak, ctx).map((x) => x.priority);
  updateSettings({ value_bar: { sessions: 0.01 } });
  const low = rankOpportunities(weak, loadScoringContext(site)).map((x) => x.priority);
  assert.ok(high.every((p, i) => p < low[i]), 'a high bar pulls every weak item down; the median would have kept half "above average"');
  updateSettings({ value_bar: { sessions: DEFAULT_SETTINGS.value_bar.sessions } });
});

test('credentials only travel over HTTPS to public hosts, whatever header carries them', async () => {
  await assert.rejects(http('http://api.example.test/x', { headers: { 'api-key': 'secret' }, retries: 0 }), /HTTPS required/);
  await assert.rejects(http('http://api.example.test/x', { headers: { 'x-subscription-token': 'secret' }, retries: 0 }), /HTTPS required/);
  await assert.rejects(http('http://api.example.test/x', { credentialed: true, method: 'POST', json: { password: 'p' }, retries: 0 }), /HTTPS required/);
  await assert.rejects(http('https://127.0.0.1:9/x', { headers: { authorization: 'Bearer t' }, retries: 0 }), /private|not allowed|local|refus/i);
  invalidateSettings();
});

test('link prospecting belongs to backlink-command-center: not prepared, and existing items are dismissed', () => {
  // backlink-command-center emails resource pages and "write for us" editors with a 90-day
  // one-contact-per-publisher rule and an opt-out list GrowthPilot cannot see. A second, manual
  // pitch from GrowthPilot could reach a publisher who had opted out.
  const siteId = addSite('links.test');
  const res = addOpp(siteId, { channel: 'web', kind: 'resource_page', title: 'houseplant care useful resources', source: 'brave-search' });
  const ed = addOpp(siteId, { channel: 'web', kind: 'editorial', title: 'houseplant care write for us', source: 'brave-search' });
  const pod = addOpp(siteId, { channel: 'web', kind: 'podcast', title: 'houseplant care podcast guests', source: 'brave-search' });
  scoreSite(siteId);
  const st = (id) => q.get('SELECT status, status_reason FROM opportunities WHERE id = ?', id);
  for (const id of [res, ed]) {
    assert.equal(st(id).status, 'dismissed');
    assert.match(st(id).status_reason, /backlink-command-center/);
  }
  assert.doesNotMatch(String(st(pod).status_reason || ''), /backlink-command-center/);
  q.run("UPDATE opportunities SET status = 'new' WHERE id = ?", res);
  const c = addContent(siteId, res, 'web', 'outreach');
  assert.throws(() => actions.createAction(c), /backlink-command-center/);
});
