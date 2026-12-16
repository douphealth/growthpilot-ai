// GrowthPilot's public coordination file (portfolio-coord/1) and the AEO gaps export.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
const { openDb, q } = await import('../server/db.js');
const { loadMasterKey } = await import('../server/lib/crypto.js');
const { updateSettings } = await import('../server/settings.js');
const { ownCoordDoc } = await import('../server/engine/siblings.js');
const { aeoGaps } = await import('../server/engine/visibility.js');
const { createApp } = await import('../server/index.js');
openDb(':memory:');
loadMasterKey();

const ts = (ms = 0) => new Date(Date.now() + ms).toISOString();
let site;
let server;
let base;
before(async () => {
  site = Number(q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES ('https://www.a.test/', 'www.a.test', 'a', 'ready', ?, ?)`, ts(), ts()).lastInsertRowid);
  const act = (url, status, ago) => q.run(
    `INSERT INTO actions (site_id, connector, channel, type, mode, status, idempotency_key, target_url, created_at, updated_at, finished_at) VALUES (?, 'indexnow', 'indexnow', 'ping', 'auto', ?, ?, ?, ?, ?, ?)`,
    site, status, crypto.randomUUID(), url, ts(-ago), ts(-ago), ts(-ago),
  );
  act('https://www.a.test/page', 'submitted', 3 * 86400_000);
  act('https://www.a.test/page', 'submitted', 86400_000); // newer send of the same URL
  act('https://www.a.test/other', 'failed', 86400_000); // never sent: not a claim
  act('https://www.a.test/old', 'submitted', 40 * 86400_000); // outside the claim window
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test('coord file follows portfolio-coord/1: one claim per URL at its newest day, sent actions only', () => {
  const doc = ownCoordDoc(q, 'a.test');
  assert.equal(doc.schema, 'portfolio-coord/1');
  assert.equal(doc.domain, 'a.test', 'lower case, without www.');
  assert.match(doc.repo, /^[^/]+\/growthpilot-ai$/);
  assert.deepEqual(doc.acts, ['indexnow']);
  assert.deepEqual(doc.covers, ['indexnow']);
  assert.equal(doc.claims.length, 1);
  assert.deepEqual(Object.keys(doc.claims[0]).sort(), ['day', 'detail', 'exact', 'kind', 'url']);
  assert.equal(doc.claims[0].url, 'https://www.a.test/page');
  assert.equal(doc.claims[0].day, ts(-86400_000).slice(0, 10));
  assert.match(doc.updated, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(ownCoordDoc(q, 'unknown.test'), null);
});

test('coord endpoint is off by default, public when enabled, and never lists other domains', async () => {
  assert.equal((await fetch(`${base}/coord/a.test.json`)).status, 404);
  updateSettings({ siblings: { publish: true } });
  const r = await fetch(`${base}/coord/a.test.json`);
  assert.equal(r.status, 200, 'no sign-in needed');
  assert.equal((await r.json()).claims.length, 1);
  assert.equal((await fetch(`${base}/coord/unknown.test.json`)).status, 404);
  assert.equal((await fetch(`${base}/coord/..%2Fsecret.json`)).status, 404);
  updateSettings({ siblings: { publish: false } });
});

test('settings refuse an out-of-range holdout share', () => {
  assert.throws(() => updateSettings({ experiments: { holdout_share: 0.9, window_days: 28, min_pages_per_arm: 8 } }), /holdout_share/);
});

test('AEO gaps: worst-cited questions first, with what AI cited instead', () => {
  const run = (prompt, samples, cited, responses, comp = {}) => q.run(
    `INSERT INTO visibility_runs (site_id, provider, model, prompt, prompt_hash, params, samples, mentioned, cited, competitor_hits, responses, created_at) VALUES (?, 'p', 'm', ?, 'h', '{}', ?, ?, ?, ?, ?, ?)`,
    site, prompt, samples, cited, cited, JSON.stringify(comp), JSON.stringify(responses), ts(),
  );
  run('good question', 2, 2, [{ cited: true, citations: ['https://www.a.test/'] }, { cited: true, citations: [] }]);
  run('gap question', 2, 0, [{ cited: false, citations: ['https://blog.test/x'] }, { cited: false, citations: ['https://blog.test/x', 'https://r.test/y'] }], { 'r.test': { cited: true, mentioned: true } });
  const g = aeoGaps(site);
  assert.equal(g.schema, 'growthpilot-aeo-gaps/1');
  assert.equal(g.prompts[0].prompt, 'gap question');
  assert.equal(g.prompts[0].cited_rate, 0);
  assert.deepEqual(g.prompts[0].sources_cited_instead[0], { url: 'https://blog.test/x', answers: 2 });
  assert.deepEqual(g.prompts[0].competitors_cited, [{ domain: 'r.test', answers: 1 }]);
  assert.equal(g.prompts[1].cited_rate, 1);
});

test('the dashboard loads when the app lives under a dot-folder (e.g. ~/.apps/growthpilot)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { config } = await import('../server/config.js');
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gp-')), '.apps', 'growthpilot');
  fs.mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html><title>GrowthPilot</title>');
  const prev = config.root;
  config.root = root;
  const s = createApp().listen(0, '127.0.0.1');
  try {
    await new Promise((r) => s.once('listening', r));
    for (const p of ['/', '/sites/1']) {
      const r = await fetch(`http://127.0.0.1:${s.address().port}${p}`);
      assert.equal(r.status, 200, p);
      assert.match(await r.text(), /GrowthPilot/);
    }
  } finally {
    s.close();
    config.root = prev;
  }
});
