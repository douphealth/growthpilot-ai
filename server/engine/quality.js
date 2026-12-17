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
  const ex = content.extras || {};
  const withExtras = `${full}\n${ex.pr_body || ''}\n${ex.caption || ''}\n${ex.first_comment || ''}`;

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
  // Communities that restrict self-promotion: help without your link (it can go in your profile).
  if (ctx.noLinks) add('destination_rules', foreignOwn.length === 0 && !String(content.extras?.first_comment || '').includes(ctx.domain), 'block', foreignOwn.length ? 'This community restricts self-promotion: answer without linking your site' : 'No link to your site, as the community\'s rules require');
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

  // Units: "20 lbs" is only backed by a page that says 20 lbs, not one that says 20 minutes.
  const unitMismatch = mismatchedUnits(full, ctx.sourceText || '');
  if (unitMismatch.length) add('grounded_units', false, strict ? 'block' : 'warn', `Figures used with a different unit than on the page: ${unitMismatch.slice(0, 4).join(', ')}`);

  // Claim ledger: endorsements, testing, health/safety and "best" wording must be stated on the
  // promoted page itself. A machine draft may not add one; a person gets a warning.
  const claims = unsupportedClaims(full, ctx.sourceText || '');
  add('supported_claims', claims.length === 0, strict ? 'block' : 'warn', claims.length
    ? `Claims the promoted page does not make: ${claims.slice(0, 4).map((c) => `"${c}"`).join(', ')}`
    : 'No endorsement, testing or safety claims beyond the page');
  const avoided = avoidedClaims(full, ctx.avoid || []);
  if ((ctx.avoid || []).length) add('claims_to_avoid', avoided.length === 0, 'block', avoided.length ? `Makes a claim the analysis said to avoid: "${avoided[0]}"` : 'Avoids the claims the page does not support');
  // A template placeholder the source page never filled in ("[Year]", "{year}", "%%currentyear%%")
  // reads as broken: it is a bug on the page to fix there, not something to repeat elsewhere.
  const placeholder = /\[(?:year|current[ _]?year|month|date)\]|\{\{?\s*(?:year|current_?year|date)\s*\}?\}|%%[a-z_]+%%/i.exec(full);
  add('no_placeholders', !placeholder, 'block', placeholder ? `Contains an unfilled placeholder "${placeholder[0]}" (fix it on the page first)` : 'No unfilled placeholders');
  // Health, safety, money or legal topics: a person should check the wording before it goes out.
  if (ctx.ymyl) add('expert_review', false, 'warn', `Sensitive topic (${ctx.ymyl}): check every claim against the page before approving`);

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

  // Native formats: the hook decides whether anyone watches or reads on.
  if (spec.format === 'short_script') {
    const hook = body.split(/\n/).map((l) => l.trim()).find(Boolean) || '';
    const words = hook.split(/\s+/).filter(Boolean).length;
    add('hook', words > 0 && words <= 12, 'block', `Hook (first line) is ${words} words (at most 12: it must land in under 2 seconds)`);
    add('dilemma', /\?/.test(body), 'warn', /\?/.test(body) ? 'Asks viewers a question' : 'End with a question viewers can answer');
  }
  if (spec.format === 'fb_post') add('asks_members', /\?\s*$/.test(body.trim()) || /\?[^?]{0,80}$/.test(body.trim()), 'warn', 'Ends by asking members what they think');
  if (spec.format === 'pin') {
    const overlayWords = String(ex.overlay || '').split(/\s+/).filter(Boolean).length;
    add('overlay', overlayWords <= 6, 'block', `Image text is ${overlayWords} words (at most 6)`);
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

const ENDORSE = /\b(?:vet(?:erinarian)?|doctor|physician|dermatologist|dentist|nutritionist|trainer|expert|clinically|scientifically|lab|laboratory|fda|usda|epa)[- ](?:approved|recommended|tested|proven|backed|certified|verified)\b/gi;
const SAFETY = /\b(?:cures?|heals?|treats?|prevents?|reverses?|non[- ]toxic|chemical[- ]free|pet[- ]safe|child[- ]safe|kid[- ]safe|safe (?:for|around) (?:pets|dogs|cats|kids|children|babies)|side[- ]effect[- ]free|no side effects|risk[- ]free|guaranteed results?|certified organic|100% natural|all[- ]natural|eco[- ]friendly)\b/gi;
const SUPERLATIVE = /\b(?:best[- ]selling|top[- ]rated|most (?:popular|effective|trusted|recommended)|award[- ]winning|the best|#1)\b/gi;
const TESTED = /\b(?:i|we)(?:'ve| have)? (?:personally )?(?:tested|tried|used|reviewed|grew|trained|owned|raised)\b|\bin (?:my|our) (?:own )?(?:experience|testing|tests|trials)\b|\bhands[- ]on (?:test|testing|review)\b/gi;
const norm = (s) => String(s).toLowerCase().replace(/[-\s]+/g, ' ').trim();

/** Endorsement, testing, safety and superlative phrases in `text` that `source` does not state. */
export function unsupportedClaims(text, source) {
  const t = noUrls(text);
  const src = norm(noUrls(source));
  const out = new Set();
  for (const re of [ENDORSE, SAFETY, SUPERLATIVE]) for (const m of t.match(re) || []) if (!src.includes(norm(m))) out.add(m.trim());
  // First-person testing: the page itself must describe the owner's own use.
  const tested = t.match(TESTED);
  if (tested && !TESTED.test(source)) out.add(tested[0].trim());
  TESTED.lastIndex = 0;
  return [...out];
}

/** Claims from the analysis's "avoid" list that a sentence of `text` makes (most of its words, together). */
export function avoidedClaims(text, avoid) {
  const sentences = String(text).split(/(?<=[.!?\n])\s+/).map((s) => contentWords(s));
  return avoid.filter((claim) => {
    const words = [...contentWords(claim)];
    if (words.length < 2) return false;
    const need = Math.max(2, Math.ceil(words.length * 0.75));
    return sentences.some((s) => words.filter((w) => s.has(w)).length >= need);
  });
}

const UNIT = { '%': '%', percent: '%', lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb', kg: 'kg', kilo: 'kg', kilos: 'kg', kilograms: 'kg', g: 'g', grams: 'g', mg: 'mg', oz: 'oz', ounce: 'oz', ounces: 'oz', ml: 'ml', l: 'l', liter: 'l', liters: 'l', litres: 'l', in: 'in', inch: 'in', inches: 'in', cm: 'cm', mm: 'mm', ft: 'ft', feet: 'ft', foot: 'ft', m: 'm', meters: 'm', metres: 'm', min: 'min', mins: 'min', minute: 'min', minutes: 'min', h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h', day: 'day', days: 'day', week: 'week', weeks: 'week', month: 'month', months: 'month', year: 'year', years: 'year', mph: 'mph', w: 'w', watts: 'w', calories: 'kcal', kcal: 'kcal', reps: 'rep', rep: 'rep', sets: 'set' };
const UNIT_RE = /(?<![\p{L}\p{N}.])(\d[\d,.]*)\s?(%|[a-z]+)\b/giu;
const unitPairs = (s) => {
  const out = [];
  for (const m of noUrls(s).matchAll(UNIT_RE)) {
    const u = UNIT[m[2].toLowerCase()];
    if (u) out.push({ n: core(m[1]), u, raw: m[0] });
  }
  return out;
};
/** Figures whose unit in `text` differs from every unit the same figure has on the page. */
export function mismatchedUnits(text, source) {
  const src = new Map();
  for (const p of unitPairs(source)) src.set(p.n, (src.get(p.n) || new Set()).add(p.u));
  return [...new Set(unitPairs(text).filter((p) => src.has(p.n) && !src.get(p.n).has(p.u)).map((p) => p.raw))];
}

// Health, safety, money and legal topics (Google's "your money or your life").
const YMYL = [
  // Human health only: "symptoms" and "disease" are everyday words on plant and pet pages.
  ['health', /\b(?:diagnos\w*|medication|medicines?|dosage|prescri\w+|supplements?|vitamins?|injur\w+|pain relief|physiotherap\w+|blood pressure|pregnan\w+)\b/i],
  ['pet health', /\b(?:vet|veterinar\w+|toxic to (?:dogs|cats|pets)|poison\w*|brachycephalic)\b/i],
  ['pest control chemicals', /\b(?:rodenticide|bait station|poison bait|pesticide|insecticide)\b/i],
  ['money', /\b(?:invest\w*|loan|mortgage|credit card|tax(?:es)?|retirement|crypto\w*)\b/i],
];
export function ymylTopic(text) {
  const t = String(text || '');
  const hits = YMYL.filter(([, re]) => (t.match(new RegExp(re.source, 'gi')) || []).length >= 3);
  return hits.length ? hits.map(([name]) => name).join(', ') : null;
}

/**
 * @param source facts of the exact page the content promotes ({title, description, headings,
 *   text}); without it, the site's last analysed page. AI-derived summaries never count.
 * @param strict machine-written content: no unsupported figure is allowed at all.
 */
export function qualityContext(siteId, excludeId = null, { source = null, strict = false, aiWritten = false, destination = null, canonical = false, noLinks = false } = {}) {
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
    noLinks,
    affiliate,
    canonical,
    allowedDomains: [site?.domain, destDomain].filter(Boolean),
    // Across all your sites: the same text pointed at two sites is duplication too.
    previous: q.all(`SELECT id, body FROM contents WHERE id != ? AND status != 'rejected' ORDER BY id DESC LIMIT 500`, excludeId ?? -1),
    topicText: `${page.title || ''} ${page.description || ''} ${page.h1 || ''} ${(page.headings || []).join(' ')}`.trim() || null,
    sourceText: `${page.title || ''} ${page.description || ''} ${page.h1 || ''} ${(page.headings || []).join(' ')} ${page.text || ''}`,
    avoid: parseJson(q.get('SELECT data FROM analyses WHERE site_id = ? ORDER BY id DESC LIMIT 1', siteId)?.data, {})?.claims_to_avoid || [],
    ymyl: ymylTopic(`${page.title || ''} ${(page.headings || []).join(' ')} ${page.text || ''}`),
  };
}
