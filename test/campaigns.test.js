// Campaign limits (actions and AI spend), Search Console topic grouping and AI citation gaps.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
const { openDb, q } = await import('../server/db.js');
const { loadMasterKey } = await import('../server/lib/crypto.js');
const { getSettings } = await import('../server/settings.js');
const camp = await import('../server/engine/campaigns.js');
const actions = await import('../server/engine/actions.js');
const llm = await import('../server/llm/index.js');
const { clusterQueries } = await import('../server/engine/demand.js');
const { citationGaps } = await import('../server/engine/discover.js');
openDb(':memory:');
await (await import('./legacy-limits.js')).legacyWorkspace(q);
loadMasterKey();

const ts = (ms = 0) => new Date(Date.now() + ms).toISOString();
let site;
let seq = 0;
const opp = (page) => Number(q.run(
  `INSERT INTO opportunities (site_id, channel, kind, title, target, source, dedupe_key, details, compliance, score, status, discovered_at, updated_at)
   VALUES (?, 'directory', 'listing', 't', ?, 'test', ?, ?, '{}', 80, 'new', ?, ?)`,
  site, `dir${++seq}.test`, `k${seq}`, JSON.stringify(page ? { target_page: page } : {}), ts(), ts(),
).lastInsertRowid);
const content = (oppId) => Number(q.run(
  `INSERT INTO contents (site_id, opportunity_id, channel, format, title, body, link_url, status, quality, meta, created_at, updated_at)
   VALUES (?, ?, 'directory', 'listing', 'A title', 'A useful listing description that explains what the site does, for whom, in plain words.', 'https://a.test/', 'draft', '{"passed":true,"checks":[]}', '{}', ?, ?)`,
  site, oppId, ts(), ts(),
).lastInsertRowid);

before(() => {
  site = Number(q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES ('https://a.test/', 'a.test', 'a', 'ready', ?, ?)`, ts(), ts()).lastInsertRowid);
});

test('campaign: the most specific active campaign applies; paused or ended ones do not', () => {
  const whole = camp.saveCampaign(site, { name: 'Whole site' });
  const pricing = camp.saveCampaign(site, { name: 'Pricing push', pages: ['https://a.test/pricing'] });
  camp.saveCampaign(site, { name: 'Old', pages: ['https://a.test/old'], ends_at: '2020-01-01' });
  camp.saveCampaign(site, { name: 'Paused', pages: ['https://a.test/p'], status: 'paused' });
  const row = (id) => q.get('SELECT * FROM opportunities WHERE id = ?', id);
  assert.equal(camp.campaignFor(row(opp('https://a.test/pricing/'))).id, pricing);
  assert.equal(camp.campaignFor(row(opp('https://a.test/old'))).id, whole, 'an ended campaign falls back to the site-wide one');
  assert.equal(camp.campaignFor(row(opp('https://a.test/p'))).id, whole);
  assert.equal(camp.campaignFor(row(opp(null))).id, whole);
  // A bare end date includes its whole last day.
  const today = new Date().toISOString().slice(0, 10);
  const id = camp.saveCampaign(site, { name: 'Today', ends_at: today });
  assert.match(q.get('SELECT ends_at FROM campaigns WHERE id = ?', id).ends_at, /T23:59:59/);
  for (const c of q.all('SELECT id FROM campaigns')) q.run(`UPDATE campaigns SET status = 'done' WHERE id = ?`, c.id);
});

test('campaign: actions beyond the limit are refused; cancelled ones free a slot', () => {
  const cid = camp.saveCampaign(site, { name: 'Two only', pages: ['https://a.test/two'], max_actions: 2 });
  const a1 = actions.createAction(content(opp('https://a.test/two')));
  actions.createAction(content(opp('https://a.test/two')));
  assert.equal(q.get('SELECT campaign_id FROM actions WHERE id = ?', a1).campaign_id, cid);
  assert.throws(() => actions.createAction(content(opp('https://a.test/two'))), camp.CampaignLimitError);
  // Re-preparing an existing action does not count twice.
  const c1 = q.get('SELECT content_id FROM actions WHERE id = ?', a1).content_id;
  assert.equal(actions.createAction(c1), a1);
  q.run(`UPDATE actions SET status = 'cancelled' WHERE id = ?`, a1);
  assert.doesNotThrow(() => actions.createAction(content(opp('https://a.test/two'))));
  // Pages outside the campaign are not limited by it.
  assert.doesNotThrow(() => actions.createAction(content(opp('https://a.test/other'))));
});

test('campaign: AI spend is reserved against the campaign budget atomically', () => {
  const model = getSettings().llm.model;
  assert.ok(llm.priceFor(model), 'the default model has a price');
  const est = (n) => ({ model, inputTokens: n, maxOutputTokens: 1000, purpose: 'content', siteId: site });
  const one = llm.reserveBudget(est(1000)).estimate;
  q.run('DELETE FROM llm_usage');
  const cid = camp.saveCampaign(site, { name: 'Budget', pages: ['https://a.test/b'], ai_budget_usd: one * 2.5 });
  const r1 = llm.reserveBudget({ ...est(1000), campaignId: cid });
  llm.reserveBudget({ ...est(1000), campaignId: cid });
  assert.equal(q.get('SELECT campaign_id FROM llm_usage WHERE id = ?', r1.id).campaign_id, cid);
  assert.throws(() => llm.reserveBudget({ ...est(1000), campaignId: cid }), camp.CampaignLimitError);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM llm_usage WHERE campaign_id = ?', cid).n, 2, 'the refused call reserved nothing');
  // Released reservations give the budget back; calls outside the campaign are unaffected.
  llm.releaseBudget(r1);
  assert.doesNotThrow(() => llm.reserveBudget({ ...est(1000), campaignId: cid }));
  assert.doesNotThrow(() => llm.reserveBudget(est(1000)));
});

test('search demand: near-identical wordings become one topic with summed demand', () => {
  const row = (query, page, impressions) => ({ query, page, impressions, clicks: 1, headroom: impressions / 10, position: 8 });
  const out = clusterQueries([
    row('htmx tutorial', 'https://a.test/docs', 900),
    row('htmx tutorials for beginners', 'https://a.test/docs', 400),
    row('htmx tutorial beginner', 'https://a.test/docs', 300),
    row('htmx vs react', 'https://a.test/compare', 500),
    row('react vs htmx', 'https://a.test/other', 200),
    row('server sent events htmx', 'https://a.test/docs', 100),
  ]);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0].members, ['htmx tutorial', 'htmx tutorials for beginners', 'htmx tutorial beginner']);
  assert.equal(out[0].impressions, 1600);
  assert.equal(out.find((c) => c.query === 'htmx vs react').members.length, 2, 'same words in another order join across pages');
});

test('AI citation gaps: pages AI cites when it does not cite the site become manual opportunities', () => {
  const ctx = { site: q.get('SELECT * FROM sites WHERE id = ?', site), competitors: [{ domain: 'rival.test' }] };
  assert.ok(citationGaps(ctx).unavailable, 'no samples, no source');
  const run = (prompt, responses) => q.run(
    `INSERT INTO visibility_runs (site_id, provider, model, prompt, prompt_hash, params, samples, mentioned, cited, responses, created_at) VALUES (?, 'p', 'm', ?, 'h', '{}', ?, 0, 0, ?, ?)`,
    site, prompt, responses.length, JSON.stringify(responses), ts(),
  );
  run('best htmx tutorial', [
    { cited: false, citations: ['https://blog.test/htmx-guide', 'https://rival.test/x', 'https://en.wikipedia.org/wiki/Htmx'] },
    { cited: true, citations: ['https://a.test/docs', 'https://other.test/only-with-us'] },
  ]);
  run('htmx for beginners', [{ cited: false, citations: ['https://blog.test/htmx-guide'] }]);
  const out = citationGaps(ctx);
  const urls = out.map((o) => o.url);
  assert.deepEqual(urls, ['https://blog.test/htmx-guide'], 'no own site, competitor, Wikipedia, or pages from answers that already cite the site');
  assert.equal(out[0].details.prompts.length, 2);
  assert.equal(out[0].kind, 'resource_page');
  assert.equal(out[0].source, 'ai-citations');
});
