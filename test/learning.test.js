// Holdout experiment (measured lift) and learning across the owner's sites.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
const { openDb, q } = await import('../server/db.js');
const { loadMasterKey } = await import('../server/lib/crypto.js');
const exp = await import('../server/engine/experiment.js');
const value = await import('../server/engine/value.js');
const { eligibleCandidates } = await import('../server/engine/autopilot.js');
openDb(':memory:');
loadMasterKey();

const DAY = 86400_000;
const ts = (ms = 0) => new Date(Date.now() + ms).toISOString();
const day = (ms) => new Date(Date.now() + ms).toISOString().slice(0, 10);
const addSite = (domain, gsc = true) => Number(q.run(`INSERT INTO sites (url, domain, name, status, gsc_property, created_at, updated_at) VALUES (?, ?, ?, 'ready', ?, ?, ?)`,
  `https://${domain}/`, domain, domain, gsc ? `sc-domain:${domain}` : null, ts(), ts()).lastInsertRowid);
const site = (id) => q.get('SELECT * FROM sites WHERE id = ?', id);
let seq = 0;

let A;
before(() => { A = addSite('a.test'); });

test('holdout: home page never held out; assignment is stable and near the configured share', () => {
  assert.equal(exp.cohortOf(site(A), 'https://a.test/'), null);
  const cohorts = Array.from({ length: 400 }, (_, i) => exp.cohortOf(site(A), `https://a.test/p${i}?utm=x`));
  const held = cohorts.filter((c) => c === 'holdout').length;
  assert.ok(held > 20 && held < 60, `about 10% held out (got ${held})`);
  assert.deepEqual(Array.from({ length: 400 }, (_, i) => exp.cohortOf(site(A), `https://a.test/p${i}`)), cohorts, 'same page, same group');
  const noGsc = addSite('nogsc.test', false);
  assert.equal(exp.cohortOf(site(noGsc), 'https://nogsc.test/x'), null, 'no test without Search Console to measure it');
});

test('holdout: Autopilot skips opportunities for held-out pages, not others', () => {
  const pages = Array.from({ length: 60 }, (_, i) => `https://a.test/q${i}`);
  const held = pages.filter((p) => exp.cohortOf(site(A), p) === 'holdout');
  assert.ok(held.length > 0);
  for (const p of pages) {
    q.run(`INSERT INTO opportunities (site_id, channel, kind, title, target, source, dedupe_key, details, compliance, score, status, discovered_at, updated_at)
      VALUES (?, 'mastodon', 'social', 't', NULL, 'test', ?, ?, '{}', 90, 'new', ?, ?)`, A, `o${++seq}`, JSON.stringify({ target_page: p }), ts(), ts());
  }
  const { candidates } = eligibleCandidates(A);
  const picked = new Set(candidates.map((o) => JSON.parse(o.details).target_page));
  for (const p of held) assert.ok(!picked.has(p), `${p} is held out`);
  assert.equal(picked.size, pages.length - held.length);
});

test('holdout: a held-out page promoted by hand is left out of the comparison', () => {
  const page = Array.from({ length: 200 }, (_, i) => `https://a.test/c${i}`).find((p) => exp.cohortOf(site(A), p) === 'holdout');
  exp.markTreated(A, page);
  assert.equal(q.get('SELECT contaminated FROM page_cohorts WHERE site_id = ? AND page = ?', A, page).contaminated, 1);
});

test('lift: "collecting" until both groups have complete windows, then a measured effect with a range', () => {
  const B = addSite('b.test');
  assert.equal(exp.liftReport(B).status, 'insufficient');
  // 12 promoted pages double their clicks after promotion; 12 holdout pages stay flat.
  const t0 = -40 * DAY;
  const all = Array.from({ length: 400 }, (_, i) => `https://b.test/p${i}`);
  const treated = all.filter((p) => exp.cohortOf(site(B), p) === 'treatment').slice(0, 12);
  const holdout = all.filter((p) => exp.cohortOf(site(B), p) === 'holdout').slice(0, 12);
  q.run(`DELETE FROM page_cohorts WHERE site_id = ? AND page NOT IN (SELECT value FROM json_each(?))`, B, JSON.stringify([...treated, ...holdout]));
  for (const p of treated) q.run('UPDATE page_cohorts SET first_treated_at = ? WHERE site_id = ? AND page = ?', ts(t0), B, p);
  for (let d = -70; d <= -3; d++) {
    for (const [i, p] of treated.entries()) q.run('INSERT INTO page_clicks (site_id, page, date, clicks, impressions) VALUES (?, ?, ?, ?, 100)', B, p, day(d * DAY), d * DAY >= t0 ? 4 + (i % 3) : 2 + (i % 2));
    for (const [i, p] of holdout.entries()) q.run('INSERT INTO page_clicks (site_id, page, date, clicks, impressions) VALUES (?, ?, ?, ?, 100)', B, p, day(d * DAY), 2 + (i % 2));
  }
  const r = exp.liftReport(B);
  assert.equal(r.status, 'measured');
  assert.equal(r.n_treated, 12);
  assert.ok(r.lift_pct > 50 && r.lift_pct < 200, `lift ${r.lift_pct}%`);
  assert.ok(r.ci95_pct[0] < r.lift_pct && r.lift_pct < r.ci95_pct[1]);
  assert.equal(r.significant, true);
});

test('learning across sites: a channel new to this site starts from its record on the owner\'s other sites', () => {
  const niche = (id, n) => q.run(`INSERT INTO analyses (site_id, method, data, page, created_at) VALUES (?, 'test', ?, '{}', ?)`, id, JSON.stringify({ niche: n }), ts());
  const X = addSite('x.test'); // the site being valued: no bluesky history
  const S = addSite('same.test'); // same niche, bluesky did 3x its prior
  const O = addSite('other.test'); // other niche, bluesky did 0.2x its prior
  niche(X, 'web dev'); niche(S, 'web dev'); niche(O, 'cooking');
  for (const [id, sessions, prior] of [[S, 300, 100], [O, 20, 100]]) {
    q.run(`UPDATE sites SET ga4_property = 'properties/1' WHERE id = ?`, id);
    q.run(`INSERT INTO metrics (site_id, source, metric, dim, date, value, collected_at) VALUES (?, 'ga4', 'sessions', '', ?, 10, ?)`, id, day(-2 * DAY), ts());
    q.run(`INSERT INTO channel_stats (site_id, channel, attempts, published, sessions, prior_sessions, exposure, updated_at) VALUES (?, 'bluesky', 10, 9, ?, ?, 8, ?)`, id, sessions, prior, ts());
  }
  const o = { kind: 'social', channel: 'bluesky' };
  const ev = value.expectedValue(o, { relevance: 0.6, traffic: 0.5 }, value.loadValueModel(X), true);
  assert.equal(ev.basis, 'portfolio');
  assert.match(ev.evidence, /other sites/);
  const base = value.expectedValue(o, { relevance: 0.6, traffic: 0.5 }, { ...value.loadValueModel(X), portfolio: {} }, true);
  assert.ok(ev.sessions > base.sessions * 1.5, 'the same-niche site\'s strong result outweighs the weak one elsewhere');
  assert.ok(ev.confidence > 0 && ev.confidence < 0.7, 'other sites\' evidence counts, but less than own');
  // Its own matured posts then take over.
  q.run(`UPDATE sites SET ga4_property = 'properties/2' WHERE id = ?`, X);
  q.run(`INSERT INTO metrics (site_id, source, metric, dim, date, value, collected_at) VALUES (?, 'ga4', 'sessions', '', ?, 10, ?)`, X, day(-2 * DAY), ts());
  q.run(`INSERT INTO channel_stats (site_id, channel, attempts, published, sessions, prior_sessions, exposure, updated_at) VALUES (?, 'bluesky', 40, 40, 0, 400, 40, ?)`, X, ts());
  const own = value.expectedValue(o, { relevance: 0.6, traffic: 0.5 }, value.loadValueModel(X), true);
  assert.equal(own.basis, 'measured');
  assert.ok(own.sessions < base.sessions * 0.3, 'its own zero results dominate');
});
