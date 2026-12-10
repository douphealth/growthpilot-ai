import { q, parseJson } from '../db.js';
import { shingles, jaccard, extractUrls, domainOf, graphemeLength } from '../lib/text.js';

const HYPE = /\b(game[- ]?changer|revolutionary|best ever|#1|number one|guaranteed|100% (free|guaranteed|safe)|act now|limited time|don'?t miss|must[- ]have|mind[- ]blowing|insane|crushing it|10x your|skyrocket|unbelievable)\b/i;
const ENGAGEMENT_BAIT = /\b(upvote|like and share|smash (that|the) like|follow for more|retweet|boost this|vote for us|please vote|support us on product hunt)\b/i;
const DISCLOSURE = /\b(i built|i made|i created|i'?m the (creator|author|founder|developer|maker)|i work on|i run|my (own )?(project|tool|app|site|article|blog|product|startup)|our (team|product|tool)|we built|we made|disclosure|full disclosure|(i am|i'm) affiliated)\b/i;

/** Hard (block) and soft (warn) checks that keep generated content useful and honest. */
export function checkQuality(content, spec, ctx) {
  const checks = [];
  const add = (id, ok, severity, message) => checks.push({ id, ok, severity, message });
  const body = content.body || '';
  const full = `${content.title || ''}\n${body}`;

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

  const hashtags = (body.match(/(^|\s)#[\p{L}\p{N}_]+/gu) || []).length;
  add('hashtags', hashtags <= (spec.maxHashtags ?? 3), 'block', `${hashtags} hashtags (maximum ${spec.maxHashtags ?? 3})`);

  add('hype', !HYPE.test(full), 'block', HYPE.test(full) ? `Hype phrase: "${full.match(HYPE)[0]}"` : 'No hype phrases');
  add('engagement_bait', !ENGAGEMENT_BAIT.test(full), 'block', ENGAGEMENT_BAIT.test(full) ? `Engagement bait: "${full.match(ENGAGEMENT_BAIT)[0]}"` : 'No engagement bait');

  const letters = full.replace(/[^A-Za-z]/g, '');
  const capsRatio = letters.length > 40 ? full.replace(/[^A-Z]/g, '').length / letters.length : 0;
  add('caps', capsRatio < 0.3, 'block', `Uppercase ratio ${(capsRatio * 100).toFixed(0)}%`);
  const excl = (full.match(/!/g) || []).length;
  add('exclamations', excl <= 3 && !/!!/.test(full), 'warn', excl <= 3 && !/!!/.test(full) ? 'No excessive exclamation marks' : `Too many exclamation marks (${excl})`);

  if (spec.disclosure) add('disclosure', DISCLOSURE.test(full), 'block', 'Must disclose that you made/own the site');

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
  add('originality', maxSim < 0.5, 'block', `Max similarity to earlier content ${(maxSim * 100).toFixed(0)}%${simTo ? ` (content #${simTo})` : ''}`);

  // Numbers that appear nowhere in the source page are possible fabricated claims.
  const sourceText = ctx.sourceText || '';
  const nums = [...new Set((full.match(/\b\d[\d,.]*\s?(%|x\b|k\b|m\b|\+)?/gi) || []).map((n) => n.trim()))]
    .filter((n) => !/^(19|20)\d\d$/.test(n) && !/^[1-9]$/.test(n));
  const ungrounded = nums.filter((n) => !sourceText.includes(n.replace(/\s/g, '')) && !sourceText.includes(n));
  add('grounded_numbers', ungrounded.length === 0, ungrounded.length > 2 ? 'block' : 'warn', ungrounded.length ? `Numbers not found on your page: ${ungrounded.slice(0, 5).join(', ')}` : 'All figures traceable to the page');

  const blocked = checks.filter((c) => !c.ok && c.severity === 'block');
  const warnings = checks.filter((c) => !c.ok && c.severity === 'warn');
  const score = Math.max(0, 100 - blocked.length * 30 - warnings.length * 10);
  return { passed: blocked.length === 0, score, checks, similarity: Math.round(maxSim * 100) / 100 };
}

export function qualityContext(siteId, excludeId = null) {
  const site = q.get('SELECT domain FROM sites WHERE id = ?', siteId);
  const analysis = q.get('SELECT data, page FROM analyses WHERE site_id = ? ORDER BY id DESC LIMIT 1', siteId);
  const page = parseJson(analysis?.page, {});
  const data = parseJson(analysis?.data, {});
  return {
    domain: site?.domain,
    previous: q.all(`SELECT id, body FROM contents WHERE site_id = ? AND id != ? AND status != 'rejected' ORDER BY id DESC LIMIT 200`, siteId, excludeId ?? -1),
    sourceText: `${page.title || ''} ${page.description || ''} ${(page.headings || []).join(' ')} ${page.text || ''} ${(data.key_features || []).join(' ')}`,
  };
}
