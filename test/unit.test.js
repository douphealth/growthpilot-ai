import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-unit-'));
Object.assign(process.env, { NODE_ENV: 'test', GP_DATA_DIR: dataDir, GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });

const text = await import('../server/lib/text.js');
const { encrypt, decrypt, hashPassword, verifyPassword } = await import('../server/lib/crypto.js');
const { checkQuality } = await import('../server/engine/quality.js');
const { SPECS } = await import('../server/engine/content.js');
const { openDb, q } = await import('../server/db.js');
const queue = await import('../server/jobs/queue.js');
const { analyseAnswer } = await import('../server/engine/visibility.js');
const { assertPublicUrl } = await import('../server/lib/http.js');
const { findLinksTo } = await import('../server/lib/page.js');

openDb(path.join(dataDir, 'unit.db'));

test('normalizeUrl strips tracking params and fragments', () => {
  assert.equal(text.normalizeUrl('Example.com/a?utm_source=x&id=2#top'), 'https://example.com/a?id=2');
  assert.throws(() => text.normalizeUrl('ftp://x.com'));
  assert.throws(() => text.normalizeUrl('nodots'));
});

test('utm links and keyword extraction', () => {
  const u = new URL(text.utmUrl('https://a.com/p?x=1', { source: 'devto', medium: 'syndication', campaign: 'growthpilot', content: 'opp3' }));
  assert.equal(u.searchParams.get('x'), '1');
  assert.equal(u.searchParams.get('utm_content'), 'opp3');
  const kws = text.extractKeywords({ title: 'Lossless image compression CLI', body: 'image compression image compression for png files and jpeg files' });
  assert.ok(kws.some((k) => k.includes('image compression')));
  // Phrases only form from adjacent words: no bigram across punctuation, blocks or dropped stopwords.
  const kw2 = text.extractKeywords({
    title: 'Widgetly - server sent events for HTML',
    description: 'Widgetly gives you AJAX, CSS transitions and server sent events.',
    body: 'Server sent events\nAJAX\nCSS transitions\nWidgetly gives you server sent events. Widgetly gives you AJAX.',
  });
  assert.ok(kw2.includes('server sent events'), kw2.join('|'));
  assert.ok(kw2.includes('css transitions'), kw2.join('|'));
  for (const bad of ['ajax css', 'widgetly gives', 'sent events', 'server sent']) assert.ok(!kw2.includes(bad), `${bad} in ${kw2.join('|')}`);
  // Relevance: one generic word is not on-topic; the brand, a full phrase or two terms are.
  const site = { core: ['widgetly', 'server sent events'], terms: ['build', 'attributes', 'css transitions', 'ajax'] };
  assert.equal(text.topicalRelevance('How I build furniture', site).onTopic, false);
  assert.ok(text.topicalRelevance('How I build furniture', site).relevance < 0.08);
  assert.ok(text.topicalRelevance('Widgetly 2.0 released', site).relevance >= 0.4);
  assert.equal(text.topicalRelevance('Animating with CSS transitions', site).onTopic, true);
  assert.equal(text.topicalRelevance('Build AJAX forms', site).onTopic, true);
  assert.ok(text.termCoverage('Best way to do image compression?', ['image compression', 'unrelated thing']) > 0.4);
});

test('credentials: AES-GCM round trip, tamper detection, scrypt passwords', () => {
  const blob = encrypt({ token: 'secret' });
  assert.deepEqual(decrypt(blob), { token: 'secret' });
  const tampered = `v1:${Buffer.from(Buffer.from(blob.slice(3), 'base64').map((b, i) => (i === 40 ? b ^ 1 : b))).toString('base64')}`;
  assert.throws(() => decrypt(tampered));
  const h = hashPassword('a long password');
  assert.ok(verifyPassword('a long password', h));
  assert.ok(!verifyPassword('wrong password!', h));
});

test('quality gates: length, links, URL-in-body, hashtags, duplicates', () => {
  const ctx = { domain: 'a.com', previous: [{ id: 1, body: 'one two three four five six seven eight nine ten eleven twelve' }], sourceText: 'version 2 supports 40 formats' };
  const spec = SPECS['bluesky:social'];
  const ok = checkQuality({ body: 'A small open-source tool that keeps image-heavy pages light. Built it for my own blog and it now runs in CI. #webperf' }, spec, ctx);
  assert.ok(ok.passed, JSON.stringify(ok.checks.filter((c) => !c.ok)));
  const bad = checkQuality({ body: 'see https://a.com now #a #b #c' }, spec, ctx);
  assert.ok(!bad.passed);
  assert.ok(bad.checks.find((c) => c.id === 'no_url_in_body' && !c.ok));
  assert.ok(bad.checks.find((c) => c.id === 'hashtags' && !c.ok));
  const dup = checkQuality({ body: 'one two three four five six seven eight nine ten eleven twelve plus' }, SPECS['reddit:discussion'], ctx);
  assert.ok(dup.checks.find((c) => c.id === 'originality' && !c.ok));
  const nums = checkQuality({ body: 'I built this. It supports 40 formats and is used by 50,000 teams with 99% uptime and 3x speed and 12 regions.' }, SPECS['reddit:discussion'], ctx);
  const g = nums.checks.find((c) => c.id === 'grounded_numbers');
  assert.ok(!g.ok && g.severity === 'block' && !g.message.includes('40'));
});

test('queue: dedupe, claim, exponential backoff, dead-lettering, defer', () => {
  const a = queue.enqueue('noop', { x: 1 }, { dedupeKey: 'k1', maxAttempts: 2 });
  const b = queue.enqueue('noop', { x: 2 }, { dedupeKey: 'k1' });
  assert.equal(a.id, b.id);
  assert.ok(b.deduped);
  let job = queue.claim('w');
  assert.equal(job.id, a.id);
  assert.equal(queue.claim('w'), null, 'running job is not claimed twice');
  assert.equal(queue.fail(job, new Error('boom')), false);
  const row = q.get('SELECT * FROM jobs WHERE id = ?', a.id);
  assert.equal(row.status, 'queued');
  assert.ok(Date.parse(row.run_at) > Date.now() + 20_000, 'backoff applied');
  q.run('UPDATE jobs SET run_at = ? WHERE id = ?', new Date(0).toISOString(), a.id);
  job = queue.claim('w');
  queue.defer(job, Date.now() + 1000, 'later');
  assert.equal(q.get('SELECT attempts FROM jobs WHERE id = ?', a.id).attempts, 1, 'defer does not spend an attempt');
  q.run('UPDATE jobs SET run_at = ? WHERE id = ?', new Date(0).toISOString(), a.id);
  job = queue.claim('w');
  assert.equal(queue.fail(job, new Error('boom again')), true);
  assert.equal(q.get('SELECT status FROM jobs WHERE id = ?', a.id).status, 'dead');
});

test('visibility answer analysis: brand mention vs domain citation vs competitors', () => {
  const r = analyseAnswer(
    { text: 'Try PixelPress or Squoosh.', citations: ['https://www.pixelpress.dev/docs', 'https://reddit.com/r/x'] },
    { domain: 'pixelpress.dev', brandTerms: ['PixelPress'], competitors: [{ domain: 'squoosh.app', name: 'Squoosh' }] },
  );
  assert.equal(r.mentioned, true);
  assert.equal(r.cited, true);
  assert.deepEqual(r.competitorHits['squoosh.app'], { mentioned: true, cited: false });
  assert.equal(r.citedDomains['reddit.com'], 1);
  const none = analyseAnswer({ text: 'Use ImageOptim.', citations: [] }, { domain: 'pixelpress.dev', brandTerms: ['PixelPress'], competitors: [] });
  assert.equal(none.mentioned, false);
});

test('SSRF guard rejects private addresses', async () => {
  await assert.rejects(assertPublicUrl('http://127.0.0.1/admin'));
  await assert.rejects(assertPublicUrl('http://10.0.0.5/'));
  await assert.rejects(assertPublicUrl('http://[::1]/'));
  await assert.rejects(assertPublicUrl('file:///etc/passwd'));
});

test('backlink detection reads rel attributes and prefers followed links', () => {
  const links = findLinksTo('<a href="https://x.com/a" rel="nofollow">a</a><a href="https://www.x.com/b">b</a><a href="https://y.com">c</a>', 'https://host.com', 'x.com');
  assert.equal(links.length, 2);
  assert.equal(links[0].rel, '');
});
