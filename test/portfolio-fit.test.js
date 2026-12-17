// Regressions found by running every portfolio site through the full flow (2026-12-17).
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPage } from '../server/lib/page.js';
import { heuristicAnalysis } from '../server/engine/analyze.js';
import { defaultFit } from '../server/engine/fit.js';
import { isUtilityPage } from '../server/engine/pages.js';
import { annotateTarget } from '../server/engine/discover.js';

const page = (body, head = '') => `<!doctype html><html><head><title>Site</title>${head}</head><body><main>${body}</main></body></html>`;
const typeOf = (html) => heuristicAnalysis(extractPage(html, 'https://example.org/'), { url: 'https://example.org/' }).site_type;

test('a blog with a newsletter form is not classed as SaaS', () => {
  // class="signup" and a Subscribe button used to read as pricing + sign-up = SaaS, which gave
  // French bulldog and habit blogs Show HN, Product Hunt and G2.
  const html = page('<h1>French Bulldog Care</h1><p>Breathing, diet and puppy guides.</p><form class="signup"><input name="email"><button>Subscribe</button></form>');
  assert.notEqual(typeOf(html), 'saas');
  assert.deepEqual(defaultFit({ site_type: typeOf(html), technical: false }).includes('hackernews'), false);
});

test('an affiliate site is a content site', () => {
  const html = page('<h1>Houseplant care</h1><p>As an Amazon Associate we earn from qualifying purchases.</p><a href="https://amzn.to/abc">pot</a><p>Sign up for tips.</p>');
  assert.equal(typeOf(html), 'blog');
});

test('the word "pricing" in prose and a sign-up link do not make a shop a SaaS or a tool', () => {
  const html = page('<nav>Sign in Sign up</nav><h1>Outdoor misting kits</h1><p>We offer competitive pricing on misting kits and nozzles.</p>');
  assert.equal(typeOf(html), 'other');
});

test('a recurring price with a sign-up still reads as SaaS', () => {
  const html = page('<h1>Widgetly</h1><p>Plans from $9/mo. Start free, no card needed.</p><a href="/signup">Sign up</a>');
  assert.equal(typeOf(html), 'saas');
});

test('contact, legal and archive pages are never promotion targets', () => {
  for (const u of ['https://a.com/contact-us/', 'https://a.com/editorial-policy/', 'https://a.com/privacy-policy', 'https://a.com/author/jane/', 'https://a.com/category/dogs/', 'https://a.com/tag/x', 'https://a.com/about/', 'https://a.com/about-the-editor/']) {
    assert.equal(isUtilityPage(u), true, u);
  }
  for (const u of ['https://a.com/how-to-clean-mouse-droppings/', 'https://a.com/review/best-dumbbells/', 'https://a.com/contact-lenses-guide/', 'https://a.com/about-french-bulldog-breathing/']) {
    assert.equal(isUtilityPage(u), false, u);
  }
});

test('a launch post or directory listing links the home page, not a matched article', () => {
  const ctx = { site: { id: 1 }, pageIndex: { pages: [{ url: 'https://a.com/contact-us/', tokens: new Set(['frenchy', 'fab', 'contact']) }], maxValue: 0 } };
  for (const o of [{ channel: 'hackernews', kind: 'launch', title: 'Show HN: Frenchy Fab' }, { channel: 'directory', kind: 'listing', title: 'List on Product Hunt' }]) {
    assert.equal(annotateTarget(o, ctx), true);
    assert.equal(o.details.target_page, undefined);
    assert.equal(o.details.target_match.how, 'home');
  }
});

test('a pin uses the article headline, not a widget heading, and does not repeat it in the description', async () => {
  const { pageHeadline, templateDraft } = await import('../server/engine/drafts.js');
  const { specFor } = await import('../server/engine/content.js');
  const title = 'Instagram Affiliate Marketing: Reels, Links & Sales | Affiliate Marketing for Success';
  assert.equal(pageHeadline({ title, h1: 'Search the site' }), 'Instagram Affiliate Marketing: Reels, Links & Sales');
  assert.equal(pageHeadline({ title: 'Best French Bulldog Supplements: What May Help | Frenchy Fab', h1: 'Frenchy Fab Concierge' }), 'Best French Bulldog Supplements: What May Help');
  assert.equal(pageHeadline({ title: 'What Is MozJPEG? Better JPEG Compression Explained', h1: 'MozJPEG' }), 'What Is MozJPEG? Better JPEG Compression Explained');
  assert.equal(pageHeadline({ title: 'Top Dumbbell Sets for Home Fitness | Site', h1: 'Best Adjustable Dumbbells: Top 4 Home Gym Sets' }), 'Best Adjustable Dumbbells: Top 4 Home Gym Sets');
  const d = templateDraft(specFor('pinterest', 'pin'), { title, h1: 'Search the site', description: 'Learn how to start Instagram affiliate marketing, use eligible links and track real commissions.', headings: [] }, {});
  assert.equal(d.title, 'Instagram Affiliate Marketing: Reels, Links & Sales');
  assert.ok(d.body.startsWith('Learn how to start'), d.body);
});

test('an unfilled placeholder such as [Year] blocks a draft', async () => {
  const { checkQuality } = await import('../server/engine/quality.js');
  const { specFor } = await import('../server/engine/content.js');
  const r = checkQuality({ title: 'Outdoor Cooling: 9 Proven Brands to Beat Heat [Year]', body: 'Brands that keep a patio cool. From my own site.' }, specFor('pinterest', 'pin'), { sourceText: 'Outdoor Cooling brands patio cool' });
  const c = r.checks.find((x) => x.id === 'no_placeholders');
  assert.equal(c.ok, false);
  assert.equal(r.passed, false);
});
