// Regression tests for the second December audit: GrowthPilot hands indexing, AI visibility and
// backlink tracking to the sibling engines, promotes the right page valued by its earnings,
// prepares native formats for content sites, checks claims against the page, and only queues
// web results that a person can actually be reached through.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-focus-'));
Object.assign(process.env, { NODE_ENV: 'test', GP_DATA_DIR: dataDir, GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
delete process.env.ANTHROPIC_API_KEY;

const { openDb, closeDb, q } = await import('../server/db.js');
const { CONNECTORS } = await import('../server/connectors/index.js');
const { importPagesCsv, loadPageIndex, pickTargetPage, valuePerVisit } = await import('../server/engine/pages.js');
const { saveChannelSettings, getChannelSettings } = await import('../server/engine/channels.js');
const { pinsCsv, csvCell } = await import('../server/engine/pins.js');
const { rulesHold } = await import('../server/engine/policy.js');
const { checkQuality, unsupportedClaims, avoidedClaims, mismatchedUnits, ymylTopic } = await import('../server/engine/quality.js');
const { specFor, linksBanned } = await import('../server/engine/content.js');
const { templateDraft } = await import('../server/engine/drafts.js');
const { vetHtml } = await import('../server/engine/vet.js');
const { nextWakeAt, IDLE_WAKE_MS } = await import('../server/jobs/worker.js');
const { ALL_CHANNELS, defaultFit } = await import('../server/engine/fit.js');
const { plainText } = await import('../server/lib/text.js');

const ts = () => new Date().toISOString();
let siteId;

before(() => {
  openDb();
  siteId = Number(q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES ('https://plants.example/', 'plants.example', 'Plants', 'ready', ?, ?)`, ts(), ts()).lastInsertRowid);
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('IndexNow sending is gone: no connector, no channel, the sibling engines own it', () => {
  assert.equal(CONNECTORS.indexnow, undefined);
  assert.ok(!ALL_CHANNELS.includes('indexnow'));
});

test('page inventory: index-engine CSV sets index state; blocked pages are never promotion targets', () => {
  const csv = [
    'url,bucket,reason,title,words,in_sitemap',
    'https://plants.example/monstera-care/,INDEXED,checked 2026-12-01,Monstera care guide,1800,1',
    'https://plants.example/old-fern/,NOINDEX,,Old fern care guide,900,0',
    'https://other.example/x/,INDEXED,,Not ours,100,1',
  ].join('\n');
  const r = importPagesCsv(csv);
  assert.equal(r.format, 'index-engine');
  assert.equal(r.updated, 2);
  assert.equal(r.skipped.other_domain, 1);
  const idx = loadPageIndex(siteId);
  assert.ok(idx.pages.some((p) => p.url.includes('monstera')));
  assert.ok(!idx.pages.some((p) => p.url.includes('old-fern')), 'a noindex page is not in the target index');
  assert.equal(pickTargetPage(idx, 'old fern question'), null, 'no blocked page is picked even when it matches');
  assert.match(pickTargetPage(idx, 'how do I care for a monstera')?.page.url || '', /monstera-care/);
});

test('page value: earnings per visit come from Amazon clicks × EPC, unknown stays null (not zero)', () => {
  assert.equal(valuePerVisit({ ga_sessions: 100, amazon_clicks: 10 }, { epc: 0.5 }), 0.05);
  assert.equal(valuePerVisit({ ga_sessions: 100, amazon_clicks: 10 }, { epc: null }), null);
  assert.equal(valuePerVisit({ ga_sessions: 0, amazon_clicks: 10 }, { epc: 0.5 }), null);
});

test('content sites get native channels by default; developer platforms do not', () => {
  const fit = defaultFit({ site_type: 'blog', niche: 'houseplants', audience: 'plant owners' });
  for (const c of ['pinterest', 'shorts', 'facebook', 'quora']) assert.ok(fit.includes(c), `${c} suggested`);
  for (const c of ['devto', 'hashnode', 'hackernews']) assert.ok(!fit.includes(c), `${c} not suggested`);
});

test('Facebook groups: address must be a group, unknown rules hold, prohibited refuses, no-link groups block links', () => {
  assert.throws(() => saveChannelSettings(siteId, 'facebook', { groups: [{ name: 'X', url: 'https://evil.example/groups/1' }] }), /facebook\.com\/groups/);
  saveChannelSettings(siteId, 'facebook', { groups: [{ name: 'Plant people', url: 'https://www.facebook.com/groups/plants', members: 5000, self_promo: 'unknown' }] });
  assert.equal(getChannelSettings(siteId, 'facebook').groups[0].every_days, 14);
  assert.match(rulesHold({ channel: 'facebook', compliance: JSON.stringify({ rules_status: 'unknown' }) }), /could not be read/);
  assert.match(rulesHold({ channel: 'facebook', compliance: JSON.stringify({ rules_status: 'prohibits' }) }), /prohibit/);
  assert.equal(linksBanned({ compliance: JSON.stringify({ no_links: true }) }), true);
  assert.equal(linksBanned({ compliance: JSON.stringify({ self_promo: 'limited' }) }), true);
  const spec = specFor('reddit', 'discussion');
  const body = 'Monstera leaves yellow mostly from overwatering; let the top soil dry first. I wrote a guide on my own site: https://plants.example/monstera-care/ (disclosure: it is mine).';
  const res = checkQuality({ body }, spec, { domain: 'plants.example', allowedDomains: ['plants.example'], noLinks: true, sourceText: 'monstera overwatering soil', previous: [] });
  assert.equal(res.checks.find((c) => c.id === 'destination_rules')?.ok, false);
  assert.equal(res.passed, false);
});

test('pins: page-fact template has an ownership line, ≤6-word overlay; CSV escapes formulas and spaces dates', () => {
  const spec = specFor('pinterest', 'pin');
  const t = templateDraft(spec, { title: 'How to care for a monstera plant indoors', description: 'Light, water and soil for a healthy monstera, season by season, with the mistakes that yellow its leaves.', headings: [], text: '', affiliate: true }, { name: 'Plants', link: 'https://plants.example/monstera-care/', board: 'Monstera' });
  assert.ok(t);
  assert.match(t.body, /From my own site \(it has affiliate links\)/);
  assert.ok(t.extras.overlay.split(/\s+/).length <= 6);
  assert.equal(t.extras.overlay, 'How to care for a monstera', 'main phrase, no dangling word');
  const t2 = templateDraft(spec, { title: 'Best Environment for Philodendrons: Light, Temperature, Humidity & Soil', description: 'The best environment for philodendrons: light by window direction, temperature and draft limits.', headings: [], text: '' }, { name: 'Plants', link: 'x' });
  assert.equal(t2.extras.overlay, 'Best Environment for Philodendrons');
  assert.ok(!t2.body.startsWith('Best Environment for Philodendrons: Light'), 'a description that restates the title is not prefixed with it');
  assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  const ins = (title) => {
    const c = Number(q.run(`INSERT INTO contents (site_id, channel, format, title, body, link_url, meta, quality, status, model, created_at, updated_at) VALUES (?, 'pinterest', 'pin', ?, 'Body text', 'https://plants.example/a?utm_source=pinterest', ?, '{}', 'draft', 'template', ?, ?)`, siteId, title, JSON.stringify({ extras: { board: 'Monstera' }, source: { image: 'https://plants.example/a.jpg' } }), ts(), ts()).lastInsertRowid);
    q.run(`INSERT INTO actions (site_id, content_id, channel, connector, type, mode, status, idempotency_key, created_at, updated_at) VALUES (?, ?, 'pinterest', 'manual', 'manual', 'manual', 'manual_todo', ?, ?, ?)`, siteId, c, `pin:${c}`, ts(), ts());
  };
  ins('Pin one');
  ins('Pin two');
  const lines = pinsCsv(siteId, { from: new Date('2026-12-16T12:00:00Z') }).trim().split('\n');
  assert.equal(lines[0], 'Title,Media URL,Pinterest board,Thumbnail,Description,Link,Publish date,Keywords');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^Pin one,https:\/\/plants\.example\/a\.jpg,Monstera,,Body text,.*,2026-12-17 09:00,/);
  assert.match(lines[2], /2026-12-19 09:00/, 'two days apart');
});

test('claim checks: endorsements, testing and safety wording must be on the page; units must match', () => {
  const page = 'Monstera care. Water every 7 days. The plant grows 20 cm a year. Keep away from cats: it is toxic to pets.';
  assert.deepEqual(unsupportedClaims('This vet-approved routine is pet-safe.', page).sort(), ['pet-safe', 'vet-approved'].sort());
  assert.deepEqual(unsupportedClaims('I tested this for a month.', page), ['I tested']);
  assert.deepEqual(unsupportedClaims('I tested this for a month.', `${page} I tested three soils.`), []);
  assert.deepEqual(mismatchedUnits('It grows 20 inches a year.', page), ['20 inches']);
  assert.deepEqual(mismatchedUnits('It grows 20 cm a year.', page), []);
  assert.deepEqual(avoidedClaims('Monstera cures indoor air pollution completely.', ['Monstera cures indoor air pollution']), ['Monstera cures indoor air pollution']);
  assert.equal(ymylTopic('dosage of supplements, vitamins and medication for symptoms'), 'health');
  const res = checkQuality({ body: 'A vet-approved monstera routine: water every 7 days and give it bright light. My own site, AI-assisted.' }, specFor('bluesky', 'social'), { domain: 'plants.example', strict: true, sourceText: page, topicText: 'monstera care water light', previous: [] });
  assert.equal(res.checks.find((c) => c.id === 'supported_claims')?.ok, false);
  assert.equal(res.passed, false, 'a machine draft cannot add an endorsement the page does not make');
});

test('web results are queued only when the page is indexable and has a contact; lists must link out', () => {
  const words = 'useful plant resource text '.repeat(60);
  const ok = vetHtml(`<html><body><main><p>${words}</p><a href="/contact/">Contact</a></main></body></html>`, 'https://blog.example/plants/', 'newsletter');
  assert.equal(ok.ok, true);
  assert.equal(ok.contact.url, 'https://blog.example/contact/');
  assert.match(vetHtml(`<html><head><meta name="robots" content="noindex"></head><body>${words}<a href="mailto:a@b.example">m</a></body></html>`, 'https://blog.example/', 'newsletter').reason, /noindex/);
  assert.match(vetHtml(`<html><body><p>${words}</p></body></html>`, 'https://blog.example/', 'newsletter').reason, /contact/);
  assert.match(vetHtml(`<html><body><p>${words}</p><a href="mailto:a@b.example">m</a><a href="https://one.example/">1</a></body></html>`, 'https://blog.example/', 'resource_page').reason, /not a resource list/);
});

test('an idle Durable Object wakes every 30 minutes, not every 5', () => {
  assert.equal(IDLE_WAKE_MS, 30 * 60_000);
  q.run('DELETE FROM jobs');
  const t = nextWakeAt();
  assert.ok(t >= Date.now() + 29 * 60_000 && t <= Date.now() + 31 * 60_000);
});

test('search snippets become plain text: no tag can survive or reassemble', () => {
  assert.equal(plainText('Best <strong>monstera</strong> tips'), 'Best monstera tips');
  assert.ok(!/[<>]/.test(plainText('<scr<b>ipt>alert(1)</scr</b>ipt>')));
  assert.ok(!/[<>]/.test(plainText('&lt;script&gt;alert(1)&lt;/script&gt;')), 'encoded tags are not decoded into markup');
  assert.ok(!/[<>]/.test(plainText('a <<script>> b < c > d')));
});
