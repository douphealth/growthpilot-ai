// Regression tests for the December audit: drafting with no AI key, page-level facts and
// canonicals, approvals bound to one account and policy, unknown community rules, ambiguous
// publish outcomes, atomic publish attempts and fail-closed sibling coordination.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useLegacyLimits } from './legacy-limits.js';
import crypto from 'node:crypto';
import http from 'node:http';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64'), GP_ALLOW_PRIVATE_FETCH: '1' });
delete process.env.ANTHROPIC_API_KEY;
const { openDb, q } = await import('../server/db.js');
const { loadMasterKey } = await import('../server/lib/crypto.js');
const { saveIntegration, deleteIntegration } = await import('../server/integrations.js');
const { updateSettings, invalidateSettings } = await import('../server/settings.js');
const actions = await import('../server/engine/actions.js');
const content = await import('../server/engine/content.js');
const { checkQuality, ungroundedNumbers } = await import('../server/engine/quality.js');
const { NeedsWriterError } = await import('../server/engine/drafts.js');
const { rulesHold } = await import('../server/engine/policy.js');
const { CONNECTORS } = await import('../server/connectors/index.js');
openDb(':memory:');
await (await import('./legacy-limits.js')).legacyWorkspace(q);
loadMasterKey();

const ts = () => new Date().toISOString();
let seq = 0;
let base;
let siteId;
const sent = [];
const llmCalls = [];
let llmMode = 'ok';
const llmReply = {
  title: 'Cutting widget latency with batching', tags: ['performance'], angle: 'how-to: batching', value_summary: 'Shows how to batch widget calls.',
  extras: { tagline: '', short_description: '', categories: '', pr_body: '' },
  body: `${'Batch widget calls that render on the same screen, and cache their results for a short time. '.repeat(30)}`,
};
const pages = {
  '/': '<html><head><title>Widget Lab | Tools</title><meta name="description" content="Widget Lab measures widget latency in the browser and shows the slowest calls first."></head><body><h1>Widget Lab</h1><h2>Latency timeline per widget call</h2><h2>Export results to CSV</h2><h2>Compare two releases side by side</h2><h2>Alerts when a call slows down</h2><p>Free for open-source projects.</p></body></html>',
  '/guide': '<html><head><title>Cutting widget latency | Widget Lab</title><meta name="description" content="A guide to cutting widget latency: batch calls and cache results for 30 seconds."></head><body><h1>Cutting widget latency</h1><h2>Batch calls that share a screen</h2><h2>Cache results briefly</h2><h2>Measure before and after</h2><p>Batching cut p95 latency by 42% in our benchmark of 1,200 calls.</p></body></html>',
};

before(async () => {
  const server = http.createServer(async (req, res) => {
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      for await (const ch of req) raw += ch;
      llmCalls.push(JSON.parse(raw));
      if (llmMode === 'fail') {
        res.writeHead(502);
        return res.end('bad gateway');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ model: 'local-model', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(llmReply) } }], usage: { prompt_tokens: 1200, completion_tokens: 800 } }));
    }
    const body = pages[new URL(req.url, 'http://x').pathname];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    res.end(body || 'not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  base = `http://127.0.0.1:${server.address().port}`;
  siteId = Number(q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES (?, '127.0.0.1', 'Widget Lab', 'ready', ?, ?)`, `${base}/`, ts(), ts()).lastInsertRowid);
  const page = { url: `${base}/`, title: 'Widget Lab | Tools', description: 'Widget Lab measures widget latency in the browser and shows the slowest calls first.', h1: 'Widget Lab', headings: ['Widget Lab', 'Latency timeline per widget call', 'Export results to CSV', 'Compare two releases side by side', 'Alerts when a call slows down'], text: 'Widget Lab Latency timeline per widget call Export results to CSV Compare two releases side by side Alerts when a call slows down Free for open-source projects.' };
  q.run(`INSERT INTO analyses (site_id, method, data, page, created_at) VALUES (?, 'heuristic', ?, ?, ?)`, siteId,
    JSON.stringify({ name: 'Widget Lab', summary: 'Measures widget latency.', key_features: ['Used by 50,000 teams'], keywords: ['widget latency'] }), JSON.stringify(page), ts());
  for (const k of ['devto', 'mastodon', 'bluesky']) {
    CONNECTORS[k].publish = async (cfg, payload) => {
      sent.push({ connector: k, account: cfg.handle || cfg.apiKey || cfg.accessToken, payload });
      if (cfg.fail) throw cfg.fail();
      return { externalId: `x${sent.length}`, url: `https://example.org/p/${sent.length}`, state: 'published' };
    };
  }
});

beforeEach(async () => {
  sent.length = 0;
  q.run('DELETE FROM jobs');
  q.run('DELETE FROM action_attempts');
  q.run('DELETE FROM integrations');
  q.run('DELETE FROM settings');
  // Originality is checked across all earlier drafts (35% limit); each test starts from its own.
  q.run(`UPDATE contents SET status = 'rejected'`);
  invalidateSettings();
  await useLegacyLimits();
});

const addOpp = (fields = {}) => Number(q.run(
  `INSERT INTO opportunities (site_id, channel, kind, title, target, source, dedupe_key, status, details, compliance, discovered_at, updated_at) VALUES (?, ?, ?, 't', ?, 'test', ?, 'new', ?, ?, ?, ?)`,
  siteId, fields.channel || 'mastodon', fields.kind || 'social', fields.target || null, `k${++seq}`, JSON.stringify(fields.details || {}), JSON.stringify(fields.compliance || {}), ts(), ts(),
).lastInsertRowid);
const row = (t, id) => q.get(`SELECT * FROM ${t} WHERE id = ?`, id);
const connect = (connector, values, label = connector) => saveIntegration({ connector, label, values });

test('no AI key: a social post and a listing are drafted from page facts with zero model calls', async () => {
  const before = q.get('SELECT COUNT(*) AS n FROM llm_usage').n;
  const post = row('contents', await content.generateContent(addOpp({ channel: 'mastodon', kind: 'social' })));
  assert.equal(post.model, 'template');
  assert.equal(post.status, 'draft', post.quality);
  assert.match(post.body, /measures widget latency in the browser/);
  assert.ok(!/https?:/.test(post.body), 'the link is attached by the platform, not written into the text');
  const listing = row('contents', await content.generateContent(addOpp({ channel: 'directory', kind: 'listing' })));
  assert.equal(listing.model, 'template');
  assert.match(listing.body, /Latency timeline/);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM llm_usage').n, before, 'no AI spend was reserved or recorded');
});

test('no AI key: formats that need original writing wait for a writer instead of failing the cycle', async () => {
  await assert.rejects(content.generateContent(addOpp({ channel: 'devto', kind: 'publish' })), NeedsWriterError);
  await assert.rejects(content.generateContent(addOpp({ channel: 'reddit', kind: 'discussion' })), NeedsWriterError);
});

test('figures: machine-written text may not contain one unsupported figure; years and AI summaries do not count as evidence', () => {
  const spec = content.specFor('directory', 'listing');
  const ctx = (strict) => ({ domain: 'x.test', strict, previous: [], sourceText: 'Batching cut p95 latency by 42% across 1,200 calls in 2025.' });
  const body = 'Widget Lab lists your slowest widget calls so you can fix them first. It is used by 50,000 teams since 2019 and makes them 3x faster overall in practice.';
  // One unsupported year is enough to block machine-written text.
  const oneYear = 'Widget Lab lists your slowest widget calls so you can fix them first; it has been maintained since 2019 by a small team.';
  const strict = checkQuality({ title: 'Widget Lab', body: oneYear }, spec, ctx(true)).checks.find((c) => c.id === 'grounded_numbers');
  assert.equal(strict.ok, false);
  assert.equal(strict.severity, 'block');
  assert.deepEqual(ungroundedNumbers(body, ctx(true).sourceText), ['50,000', '2019', '3x']);
  // A person writing their own text gets a warning for one or two figures, not a block.
  const human = checkQuality({ title: 'Widget Lab', body: 'Widget Lab lists your slowest widget calls so you can fix them first, as of 2019, in a single view for any team.' }, spec, ctx(false));
  assert.equal(human.checks.find((c) => c.id === 'grounded_numbers').severity, 'warn');
  // "10" is not supported by "100": figures match whole.
  assert.deepEqual(ungroundedNumbers('about 10 calls', 'over 100 calls'), ['10']);
  assert.deepEqual(ungroundedNumbers('42% faster, 1200 calls', 'cut by 42 % over 1,200 calls'), []);
});

test('a draft linking a specific page is checked against that page, and only a republication gets a canonical', async () => {
  const target = `${base}/guide`;
  const reply = addOpp({ channel: 'directory', kind: 'listing', details: { target_page: target } });
  const c = row('contents', await content.generateContent(reply));
  const meta = JSON.parse(c.meta);
  assert.equal(meta.source.url, target, 'facts came from the page being linked');
  assert.match(c.body, /cutting widget latency/i);
  assert.equal(new URL(c.link_url).pathname, '/guide');
  assert.equal(meta.canonical, null, 'a listing is not a republication');
  // A figure on the guide but not the home page passes for a draft about the guide.
  const q1 = content.qualityOf(c, { title: c.title, body: `${c.body} It cut p95 latency by 42% over 1,200 calls.` });
  assert.ok(q1.checks.find((x) => x.id === 'grounded_numbers').ok);
  // Payload canonical: none for a new article, the original page for a republication.
  const site = row('sites', siteId);
  const article = { channel: 'devto', link_url: `${base}/guide`, body: 'x', meta: JSON.stringify({ canonical: null }) };
  assert.equal(actions.buildPayload(article, site).canonical, null);
  assert.equal(actions.buildPayload({ ...article, meta: JSON.stringify({ canonical: target }) }, site).canonical, target);
  assert.equal(content.canonicalFor({ format: 'article' }, { details: '{"mode":"original"}' }, { url: target }), null);
  assert.equal(content.canonicalFor({ format: 'article' }, { details: '{"mode":"syndicate"}' }, { url: target }), target);
});

const WORDS = 'amber basil cedar delta ember fable garnet harbor indigo juniper kestrel lumen meadow nectar opal pepper quartz raven saffron tundra umber violet willow xenon yarrow zephyr'.split(' ');
/** Distinct text per call, so drafts never trip the near-duplicate check on each other. */
const unique = () => Array.from({ length: 6 }, (_, i) => WORDS[(seq * 7 + i * 5) % WORDS.length]).join(' ');

/** A human-written draft for a channel, ready for an action. */
async function draftFor(channel, kind, body) {
  const o = addOpp({ channel, kind });
  // Every format now has to disclose ownership.
  body = channel === 'devto' ? `${unique()}. ${body} I run Widget Lab.` : `${body.slice(0, 200)} (${unique()}) I run Widget Lab.`;
  return content.createManualContent(o, { title: channel === 'devto' ? 'Cutting widget latency with batching' : null, body });
}
const LONG = `${'Batching widget calls and caching their results is the simplest way to cut latency. '.repeat(40)}`;

test('approval is bound to one account: a removed or replaced account sends the action back, never posts elsewhere', async () => {
  updateSettings({ approval: { mastodon: 'approval' } });
  const first = connect('mastodon', { instanceUrl: 'https://m.test', accessToken: 'token-A', handle: 'a' }, 'Account A');
  const cid = await draftFor('mastodon', 'social', 'Widget Lab measures widget latency in the browser and shows the slowest calls first, so you know what to fix.');
  const id = actions.createAction(cid);
  actions.approveAction(id);
  const binding = JSON.parse(row('actions', id).approved_binding);
  assert.equal(binding.account_label, 'Account A');
  assert.equal(binding.approved_by, 'user');
  // Account A is removed and account B connected before the send.
  deleteIntegration(first.id ?? first);
  connect('mastodon', { instanceUrl: 'https://m.test', accessToken: 'token-B', handle: 'b' }, 'Account B');
  const res = await actions.executeAction(id);
  assert.equal(res.needsApproval, true);
  assert.equal(sent.length, 0, 'nothing was posted from account B');
  assert.equal(row('actions', id).status, 'pending_approval');
  // (SQLite may even reuse the removed row's ID for account B; the account fingerprint still differs.)
  assert.match(row('actions', id).last_error, /no longer connected|different account|connection details changed/);
});

test('changed credentials on the approved account, or a channel switched to approval, require approval again', async () => {
  updateSettings({ approval: { bluesky: 'auto' } });
  const integ = connect('bluesky', { handle: 'me.bsky.social', appPassword: 'one' });
  const cid = await draftFor('bluesky', 'social', 'Which of your widget calls is slowest? A timeline per call answers that before you start optimising anything.');
  const id = actions.createAction(cid);
  assert.equal(row('actions', id).status, 'approved');
  // The channel is switched to approval after the auto-approval: no unattended send.
  updateSettings({ approval: { bluesky: 'approval' } });
  assert.equal((await actions.executeAction(id)).needsApproval, true);
  assert.equal(sent.length, 0);
  // Approved by a person, then the account's password is changed: approve again.
  actions.approveAction(id);
  saveIntegration({ id: integ.id ?? integ, connector: 'bluesky', label: 'bluesky', values: { handle: 'me.bsky.social', appPassword: 'two' } });
  assert.equal((await actions.executeAction(id)).needsApproval, true);
  assert.equal(sent.length, 0);
});

test('template drafts are never published unattended, even when the channel is on auto', async () => {
  // Earlier tests drafted the same page-fact post; a repeat would rightly be blocked as a duplicate.
  // Earlier human drafts describe the same page too, and originality is checked across all of them.
  q.run(`UPDATE contents SET status = 'rejected'`);
  updateSettings({ approval: { mastodon: 'auto' } });
  connect('mastodon', { instanceUrl: 'https://m.test', accessToken: 't', handle: 'h' });
  const cid = await content.generateContent(addOpp({ channel: 'mastodon', kind: 'social' }));
  assert.equal(row('contents', cid).model, 'template');
  const id = actions.createAction(cid, { createdBy: 'autopilot' });
  assert.equal(row('actions', id).status, 'pending_approval');
});

test('unknown community rules hold a destination; rules that prohibit self-promotion refuse it', async () => {
  assert.match(rulesHold({ channel: 'reddit', kind: 'community', compliance: '{"rules":[]}' }), /could not be read/);
  assert.match(rulesHold({ channel: 'reddit', kind: 'community', compliance: '{"rules_status":"unknown"}' }), /could not be read/);
  assert.equal(rulesHold({ channel: 'reddit', kind: 'community', compliance: '{"rules_status":"known","rules":["Be nice"]}' }), null);
  const banned = addOpp({ channel: 'reddit', kind: 'community', compliance: { rules_status: 'prohibits', risk: 0.92 } });
  const cid = await content.createManualContent(banned, { title: 'I made a widget latency tool', body: `I built Widget Lab to see slow widget calls. ${LONG.slice(0, 400)}` });
  assert.throws(() => actions.createAction(cid), /prohibit/);
});

test('a server error from a non-idempotent platform is an unknown outcome: reviewed, not retried', async () => {
  updateSettings({ approval: { devto: 'auto' } });
  connect('devto', { apiKey: 'k', fail: 'x' });
  CONNECTORS.devto.publish = async (cfg, payload) => {
    sent.push({ connector: 'devto', payload });
    throw Object.assign(new Error('HTTP 502 from dev.to'), { status: 502, retryable: true });
  };
  const cid = await draftFor('devto', 'publish', LONG);
  const id = actions.createAction(cid);
  const res = await actions.executeAction(id);
  assert.equal(res.needsReview, true);
  assert.equal(row('actions', id).status, 'needs_review');
  assert.equal(q.get('SELECT outcome FROM action_attempts WHERE action_id = ?', id).outcome, 'unknown');
  // Running it again does not send a second request.
  await actions.executeAction(id);
  assert.equal(sent.length, 1);
});

test('publish attempts are reserved atomically: concurrent sends cannot both fit under a 1-per-hour limit', async () => {
  updateSettings({ approval: { bluesky: 'auto' }, rate_limits: { bluesky: { per_hour: 1, per_day: 10 } } });
  connect('bluesky', { handle: 'me.bsky.social', appPassword: 'p' });
  CONNECTORS.bluesky.publish = async (cfg, payload) => {
    sent.push({ connector: 'bluesky', payload });
    await new Promise((r) => setTimeout(r, 30));
    return { externalId: 'x', url: 'https://example.org/b', state: 'published' };
  };
  const a1 = actions.createAction(await draftFor('bluesky', 'social', 'Widget Lab shows the slowest widget calls first, so you know exactly what to fix next.'));
  const a2 = actions.createAction(await draftFor('bluesky', 'social', 'Measuring widget latency in the browser: Widget Lab puts the slowest calls at the top of a timeline.'));
  const results = await Promise.allSettled([actions.executeAction(a1), actions.executeAction(a2)]);
  assert.equal(sent.length, 1, 'only one request was sent');
  assert.equal(results.filter((r) => r.status === 'rejected' && r.reason instanceof actions.DeferError).length, 1);
  // Retries count against the limit too: the ledger has one attempt, not a rewritten timestamp.
  assert.equal(q.get(`SELECT COUNT(*) AS n FROM action_attempts WHERE connector = 'bluesky'`).n, 1);
});

test('the same approved action run by two workers at once is sent once', async () => {
  updateSettings({ approval: { mastodon: 'auto' } });
  connect('mastodon', { instanceUrl: 'https://m.test', accessToken: 't', handle: 'h' });
  CONNECTORS.mastodon.publish = async (cfg, payload) => {
    sent.push({ connector: 'mastodon', payload });
    await new Promise((r) => setTimeout(r, 30));
    return { externalId: 'x', url: 'https://example.org/m', state: 'published' };
  };
  const id = actions.createAction(await draftFor('mastodon', 'social', 'Widget Lab shows the slowest widget calls first so you can fix the ones that matter most.'));
  const results = await Promise.all([actions.executeAction(id), actions.executeAction(id)]);
  assert.equal(sent.length, 1);
  assert.ok(results.some((r) => r.skipped));
});

test('IndexNow is held (and retried later) when a sibling engine\'s ownership cannot be read', async () => {
  const siblings = await import('../server/engine/siblings.js');
  updateSettings({ siblings: { enabled: true, owner: 'nobody', repos: ['missing'], indexnow_owner: 'missing' } });
  siblings.clearSiblingCache();
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  try {
    const d = await siblings.indexnowDecision('127.0.0.1', `${base}/`);
    assert.equal(d.go, false);
    assert.equal(d.defer, true);
  } finally {
    globalThis.fetch = orig;
    siblings.clearSiblingCache();
  }
});

test('bring your own key: an OpenAI-compatible endpoint writes drafts, metered against the budget', async () => {
  const { PricingUnknownError } = await import('../server/llm/index.js');
  connect('openai_compatible', { baseUrl: `${base}/v1`, model: 'local-model' });
  // No price configured for the model: refused, not treated as free.
  await assert.rejects(content.generateContent(addOpp({ channel: 'devto', kind: 'publish' })), PricingUnknownError);
  assert.equal(llmCalls.length, 0);
  updateSettings({ llm: { pricing: { 'local-model': { input: 1, output: 2 } } } });
  const c = row('contents', await content.generateContent(addOpp({ channel: 'devto', kind: 'publish' })));
  assert.equal(c.model, 'local-model');
  assert.match(c.body, /Batch widget calls/);
  assert.equal(llmCalls.at(-1).response_format.type, 'json_schema');
  const u = q.get(`SELECT * FROM llm_usage WHERE provider = 'openai_compatible' ORDER BY id DESC LIMIT 1`);
  assert.equal(u.status, 'settled');
  assert.equal(u.input_tokens, 1200);
  assert.equal(Math.round(u.cost_usd * 1e6), 1200 * 1 + 800 * 2);
});

test('an AI call with an uncertain outcome (server error) keeps its estimated cost counted', async () => {
  const { spentTodayUsd } = await import('../server/llm/index.js');
  connect('openai_compatible', { baseUrl: `${base}/v1`, model: 'local-model' });
  updateSettings({ llm: { pricing: { 'local-model': { input: 1, output: 2 } } } });
  const before = spentTodayUsd();
  llmMode = 'fail';
  try {
    await assert.rejects(content.generateContent(addOpp({ channel: 'devto', kind: 'publish' })));
  } finally {
    llmMode = 'ok';
  }
  const u = q.get(`SELECT * FROM llm_usage ORDER BY id DESC LIMIT 1`);
  assert.equal(u.status, 'unreconciled');
  assert.ok(spentTodayUsd() - before >= u.estimate_usd - 1e-9, 'the worst-case estimate still counts');
});

test('job fencing: a worker that lost its claim cannot overwrite the newer attempt', async () => {
  const queue = await import('../server/jobs/queue.js');
  queue.enqueue('noop', {}, { dedupeKey: 'fence-test' });
  const late = queue.claim('worker:old');
  // The old worker stalls; its claim is recovered and another worker takes the job.
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(queue.recoverStale(0) >= 1, true);
  const current = queue.claim('worker:new');
  assert.equal(current.id, late.id);
  assert.notEqual(current.locked_by, late.locked_by);
  // The late worker finishing (or failing, or deferring) changes nothing.
  assert.equal(queue.complete(late, 'stale result'), false);
  queue.fail(late, new Error('stale failure'));
  queue.defer(late, Date.now() + 1e6, 'stale defer');
  const j = q.get('SELECT * FROM jobs WHERE id = ?', late.id);
  assert.equal(j.status, 'running');
  assert.equal(j.locked_by, current.locked_by);
  assert.equal(queue.complete(current, 'ok'), true);
  assert.equal(q.get('SELECT status FROM jobs WHERE id = ?', late.id).status, 'done');
});

test('GA4: a report larger than one sync can read fails instead of replacing data with a partial window', async () => {
  const { ga4AllRows } = await import('../server/engine/monitor.js');
  const g = { ga4Report: async (i, p, body) => ({ rowCount: 50, rows: Array.from({ length: Math.min(10, 50 - body.offset) }, () => ({})) }) };
  assert.equal((await ga4AllRows(g, null, 'p', {}, { pageSize: 10, maxRows: 100 })).length, 50);
  await assert.rejects(ga4AllRows(g, null, 'p', {}, { pageSize: 10, maxRows: 20 }), /previous data was kept/);
});

test('value: with GA4 revenue recorded, a value per key event is not added on top (no double count)', async () => {
  const { expectedValue } = await import('../server/engine/value.js');
  const o = { channel: 'x', kind: 'discussion' };
  const withRevenue = expectedValue(o, {}, { ga4: true, conv: 0.05, revPerSession: 2, vpk: 100, unit: 'money', channels: {} }, false);
  const noVpk = expectedValue(o, {}, { ga4: true, conv: 0.05, revPerSession: 2, vpk: 0, unit: 'money', channels: {} }, false);
  assert.equal(withRevenue.value, noVpk.value);
  const leadsOnly = expectedValue(o, {}, { ga4: true, conv: 0.05, revPerSession: 0, vpk: 100, unit: 'money', channels: {} }, false);
  assert.ok(leadsOnly.value > 0, 'without revenue the set value per key event is used');
});

test('page-fact listings keep their line breaks, skip navigation headings, and a repeat waits for a writer', async () => {
  // Earlier human drafts describe the same page too, and originality is checked across all of them.
  q.run(`UPDATE contents SET status = 'rejected'`);
  const first = row('contents', await content.generateContent(addOpp({ channel: 'directory', kind: 'listing' })));
  assert.match(first.body, /\n\nOn the page:\n- Latency timeline per widget call\n/);
  assert.ok(!/^- Widget Lab$/m.test(first.body));
  // A second directory would get the same text: it is not saved as a blocked draft.
  const second = addOpp({ channel: 'directory', kind: 'listing' });
  await assert.rejects(content.generateContent(second), (e) => e instanceof NeedsWriterError && /originality/.test(e.message));
  assert.equal(q.get('SELECT COUNT(*) AS n FROM contents WHERE opportunity_id = ?', second).n, 0);
});

test('a listing can use a short tagline when the page lists at least three features; a post cannot', async () => {
  const { templateDraft } = await import('../server/engine/drafts.js');
  const facts = { title: 'Lit', description: 'Simple. Fast. Web Components.', headings: ['Lit', 'Skip the boilerplate', 'Tiny footprint, instant updates', 'Interoperable and future-ready', 'Docs'], text: '' };
  const listing = templateDraft(content.specFor('directory', 'listing'), facts, { name: 'Lit', link: 'https://lit.dev/' });
  assert.match(listing.body, /^Simple\. Fast\. Web Components\.\n\nOn the page:\n- Skip the boilerplate\n- Tiny footprint, instant updates\n- Interoperable and future-ready\n\nSubmitted by the site's owner\.$/);
  assert.equal(templateDraft(content.specFor('mastodon', 'social'), facts, { name: 'Lit', link: 'https://lit.dev/' }), null);
  assert.equal(templateDraft(content.specFor('directory', 'listing'), { ...facts, headings: ['Lit', 'Docs'] }, { name: 'Lit', link: 'https://lit.dev/' }), null);
});
