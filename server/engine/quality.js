import { q, parseJson } from '../db.js';
import { shingles, jaccard, extractUrls, domainOf, graphemeLength } from '../lib/text.js';

const HYPE = /\b(game[- ]?changer|revolutionary|best ever|#1|number one|guaranteed|100% (free|guaranteed|safe)|act now|limited time|don'?t miss|must[- ]have|mind[- ]blowing|insane|crushing it|10x your|skyrocket|unbelievable)\b/i;
const ENGAGEMENT_BAIT = /\b(upvote|like and share|smash (that|the) like|follow for more|retweet|boost this|vote for us|please vote|support us on product hunt)\b/i;
const DISCLOSURE = /\b(i built|i made|i created|i wrote|i'?m the (creator|author|founder|developer|maker|owner)|i work on|i run|i maintain|my (own |side )?(project|tool|app|site|website|article|blog|guide|post|product|startup)|our (team|product|tool|site)|we built|we made|disclosure|full disclosure|(i am|i'm) affiliated|submitted by (the |its )?(site'?s )?(owner|maker|creator|author))\b|^show hn:/im;
// When the promoted page carries affiliate links, readers must be told the owner may earn from them.
const AFFILIATE_DISCLOSURE = /\b(affiliate|commissions?|earn (a |from )|paid links?|sponsored|#ad)\b/i;
// Machine-written text says so.
const AI_DISCLOSURE = /\b(ai[- ]assisted|drafted with ai|written with (the help of )?ai|with ai assistance|ai helped (me )?(write|draft))\b/i;

/** Hard (block) and soft (warn) checks that keep generated content useful and honest. */
export const ORIGINALITY_MAX = 0.35;
export const CANONICAL_MIN = 0.3;

export function checkQuality(content, spec, ctx) {
  const checks = [];
  const add = (id, ok, severity, message) => checks.push({ id, ok, severity, message });
  const body = content.body || '';
  const full = `${content.title || ''}\n${body}`;
  // Disclosures may sit in a field published alongside the body (a pull-request description).
  const withExtras = `${full}\n${content.extras?.pr_body || ''}`;

  const len = spec.countGraphemes ? graphemeLength(body) : body.length;
  if (spec.minChars) add('min_length', len >= spec.minChars, 'block', `Length ${len} (minimum ${spec.minChars})`);
  if (spec.maxChars) add('max_length', len <= spec.maxChars, 'block', `Length ${len} (maximum ${spec.maxChars})`);
  if (spec.titleMax && content.title) add('title_length', content.title.length <= spec.titleMax, 'block', `Title ${content.title.length} chars (maximum ${spec.titleMax})`);
  if (spec.titlePrefix) add('title_prefix', String(content.title || '').startsWith(spec.titlePrefix), 'block', `Title must start with "${spec.titlePrefix}"`);

  const urls = extractUrls(body);
  const foreignOwn = urls.filter((u) => domainOf(u) === ctx.domain);
  add('link_count', foreignOwn.length <= spec.maxLinks, 'block', spec.maxLinks === 0
    ? (foreignOwn.length ? `Remove the link to your site from the text — this format carries the URL in its own field` : 'No link to your site in the text (the URL goes in its own field)')
    : `${foreignOwn.length} link${foreignOwn.length === 1 ? '' : 's'} to your site (maximum ${spec.maxLinks})`);
  if (spec.noUrlInBody) add('no_url_in_body', urls.length === 0, 'block', 'The link is attached automatically — the text must not contain URLs');
  // Links may point only at your site or the destination itself. A thread or page the model
  // read could carry instructions to add other links; machine-written text is blocked on any.
  if (ctx.allowedDomains?.length) {
    const ok = (u) => ctx.allowedDomains.some((d) => domainOf(u) === d || domainOf(u).endsWith(`.${d}`));
    const other = [...new Set(urls.filter((u) => !ok(u)).map(domainOf))];
    add('foreign_links', other.length === 0, ctx.strict ? 'block' : 'warn', other.length ? `Links to other sites: ${other.slice(0, 3).join(', ')}` : 'Links only to your site or the destination');
  }

  const hashtags = (body.match(/(^|\s)#[\p{L}\p{N}_]+/gu) || []).length;
  add('hashtags', hashtags <= (spec.maxHashtags ?? 3), 'block', `${hashtags} hashtags (maximum ${spec.maxHashtags ?? 3})`);

  add('hype', !HYPE.test(full), 'block', HYPE.test(full) ? `Hype phrase: "${full.match(HYPE)[0]}"` : 'No hype phrases');
  add('engagement_bait', !ENGAGEMENT_BAIT.test(full), 'block', ENGAGEMENT_BAIT.test(full) ? `Engagement bait: "${full.match(ENGAGEMENT_BAIT)[0]}"` : 'No engagement bait');

  const letters = full.replace(/[^A-Za-z]/g, '');
  const capsRatio = letters.length > 40 ? full.replace(/[^A-Z]/g, '').length / letters.length : 0;
  add('caps', capsRatio < 0.3, 'block', `Uppercase ratio ${(capsRatio * 100).toFixed(0)}%`);
  const excl = (full.match(/!/g) || []).length;
  add('exclamations', excl <= 3 && !/!!/.test(full), 'warn', excl <= 3 && !/!!/.test(full) ? 'No excessive exclamation marks' : `Too many exclamation marks (${excl})`);

  // Every format discloses ownership, not only the communities that ask for it.
  // A list entry is one line in someone else's format: its disclosure goes in the pull-request
  // description. A person filing the PR by hand writes that description there, so for their
  // text a missing one is a reminder, not a block.
  const disclosureSeverity = spec.format === 'list_entry' && !ctx.strict ? 'warn' : 'block';
  add('disclosure', DISCLOSURE.test(withExtras), disclosureSeverity, DISCLOSURE.test(withExtras) ? 'Discloses that you own the site' : spec.format === 'list_entry' ? 'Say in the pull-request description that you run the site' : 'Must disclose that you made/own the site (e.g. "I run this site")');
  if (ctx.affiliate) add('affiliate_disclosure', AFFILIATE_DISCLOSURE.test(withExtras), 'block', AFFILIATE_DISCLOSURE.test(withExtras) ? 'Discloses affiliate links' : 'The page has affiliate links: say so (e.g. "it has affiliate links")');
  if (ctx.aiWritten) add('ai_disclosure', AI_DISCLOSURE.test(withExtras), 'block', AI_DISCLOSURE.test(withExtras) ? 'Says it was written with AI assistance' : 'Machine-written text must say so (e.g. "AI-assisted")');

  // Near-duplicate detection across everything previously generated for this site.
  const mine = shingles(body);
  let maxSim = 0;
  let simTo = null;
  for (const prev of ctx.previous || []) {
    const sim = jaccard(mine, shingles(prev.body));
    if (sim > maxSim) {
      maxSim = sim;
      simTo = prev.id;
    }
  }
  add('originality', maxSim < ORIGINALITY_MAX, 'block', `Max similarity to earlier content across your sites ${(maxSim * 100).toFixed(0)}%${simTo ? ` (content #${simTo})` : ''}`);
  // A canonical link says "this is a copy of that page". Only true for a republication: most of
  // the article's wording must come from the original page.
  if (ctx.canonical) {
    const src = shingles(ctx.sourceText || '');
    const inSource = mine.size ? [...mine].filter((x) => src.has(x)).length / mine.size : 0;
    add('canonical_match', inSource >= CANONICAL_MIN, 'block', inSource >= CANONICAL_MIN
      ? `${Math.round(inSource * 100)}% of the wording comes from the original page`
      : `Only ${Math.round(inSource * 100)}% of the wording comes from the original page: a canonical link would misrepresent it as a copy`);
  }

  // Figures must appear on the page being promoted. Machine-written drafts (strict) may not
  // contain a single unsupported figure, years included; a person's own text gets a warning
  // for one or two, since they are the author and answerable for it.
  const ungrounded = ungroundedNumbers(full, ctx.sourceText || '');
  const strict = Boolean(ctx.strict);
  add('grounded_numbers', ungrounded.length === 0, strict || ungrounded.length > 2 ? 'block' : 'warn', ungrounded.length ? `Figures not found on the promoted page: ${ungrounded.slice(0, 5).join(', ')}` : 'All figures traceable to the promoted page');

  // On topic: the text must be about what the promoted page is about, measured as shared
  // content words with the page's title, description and headings. Blocking for
  // machine-written drafts (a model can drift to a generic pitch); a warning for a person's.
  if (ctx.topicText) {
    const topic = contentWords(ctx.topicText);
    const shared = [...contentWords(full)].filter((w) => topic.has(w));
    add('on_topic', shared.length >= 2 || topic.size < 3, strict ? 'block' : 'warn', shared.length >= 2
      ? `Shares ${shared.length} topic words with the promoted page (${shared.slice(0, 4).join(', ')})`
      : 'Hardly mentions what the promoted page is about (its title, description and headings)');
  }

  const blocked = checks.filter((c) => !c.ok && c.severity === 'block');
  const warnings = checks.filter((c) => !c.ok && c.severity === 'warn');
  const score = Math.max(0, 100 - blocked.length * 30 - warnings.length * 10);
  return { passed: blocked.length === 0, score, checks, similarity: Math.round(maxSim * 100) / 100 };
}

const STOP = new Set('about above after again against their there these those which while would could should other every where being having which with without your yours from into over under this that than then them they what when will just more most some such only also very much many make made using used here have been were does done'.split(' '));
/** Lower-case content words of 4+ letters (no stop words), lightly stemmed. */
export function contentWords(text) {
  const out = new Set();
  for (const w of String(text).toLowerCase().match(/\p{L}{4,}/gu) || []) {
    if (STOP.has(w)) continue;
    out.add(w.replace(/(ies|es|s|ing|ed)$/, ''));
  }
  return out;
}

// A figure: digits with optional separators/decimals and a unit suffix (%, x, k, m, +).
const NUM_RE = /(?<![\p{L}\p{N}.])\d[\d,.]*(?:\s?(?:%|x\b|k\b|m\b|\+))?/giu;
const core = (n) => n.toLowerCase().replace(/[,\s]/g, '').replace(/\.$/, '');

/** Figures in `text` that do not appear as whole figures in `source` (bare 1–9 are ignored). */
const noUrls = (t) => String(t).replace(/\bhttps?:\/\/[^\s)\]>"']+/gi, ' ');

export function ungroundedNumbers(text, source) {
  // Figures inside links (ports, IDs, dates in paths) are not claims; links are checked separately.
  text = noUrls(text);
  const known = new Set((noUrls(source).match(NUM_RE) || []).flatMap((n) => {
    const c = core(n);
    return [c, c.replace(/[%xkm+]$/, '')];
  }));
  const found = [...new Set((String(text).match(NUM_RE) || []).map((n) => n.trim().replace(/[,.]+$/, '')))].filter((n) => !/^[1-9]$/.test(n));
  return found.filter((n) => !known.has(core(n)));
}

/**
 * @param source facts of the exact page the content promotes ({title, description, headings,
 *   text}); without it, the site's last analysed page. AI-derived summaries never count.
 * @param strict machine-written content: no unsupported figure is allowed at all.
 */
export function qualityContext(siteId, excludeId = null, { source = null, strict = false, aiWritten = false, destination = null, canonical = false } = {}) {
  const site = q.get('SELECT domain FROM sites WHERE id = ?', siteId);
  let page = source;
  if (!page) {
    const analysis = q.get('SELECT page FROM analyses WHERE site_id = ? ORDER BY id DESC LIMIT 1', siteId);
    page = parseJson(analysis?.page, {});
  }
  const analysisPage = source ? null : page;
  const affiliate = Boolean(source?.affiliate ?? analysisPage?.signals?.affiliate ?? parseJson(q.get('SELECT page FROM analyses WHERE site_id = ? ORDER BY id DESC LIMIT 1', siteId)?.page, {})?.signals?.affiliate);
  const destDomain = destination ? domainOf(destination) : null;
  return {
    domain: site?.domain,
    strict,
    aiWritten,
    affiliate,
    canonical,
    allowedDomains: [site?.domain, destDomain].filter(Boolean),
    // Across all your sites: the same text pointed at two sites is duplication too.
    previous: q.all(`SELECT id, body FROM contents WHERE id != ? AND status != 'rejected' ORDER BY id DESC LIMIT 500`, excludeId ?? -1),
    topicText: `${page.title || ''} ${page.description || ''} ${page.h1 || ''} ${(page.headings || []).join(' ')}`.trim() || null,
    sourceText: `${page.title || ''} ${page.description || ''} ${page.h1 || ''} ${(page.headings || []).join(' ')} ${page.text || ''}`,
  };
}
