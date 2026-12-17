/**
 * Drafts that need no AI model: built only from the exact facts of the page being promoted
 * (its title, meta description and headings). They cover the formats where those facts are
 * the content itself — a short post sharing the page, a directory or list entry, a link
 * submission under the page's own title. Formats that need original writing (articles,
 * replies to a thread, Show HN, outreach) are never templated: they wait for a writer.
 */
import crypto from 'node:crypto';
import { fetchPage, extractPage } from '../lib/page.js';
import { canonicalUrl, extractKeywords, truncate } from '../lib/text.js';

export class NeedsWriterError extends Error {
  constructor(label, why = 'needs original writing') {
    super(`A ${label} ${why}. Connect an AI provider in Integrations, or use "Write" to draft it yourself.`);
    this.name = 'NeedsWriterError';
    this.permanent = true;
  }
}

/** Formats a template can fill honestly from page facts. */
export const TEMPLATE_FORMATS = new Set(['post', 'listing', 'list_entry', 'hn_submission', 'pin']);

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** Trims to at most n characters at a word boundary, ending with a full stop when cut. */
function fit(s, n) {
  s = clean(s);
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  const at = cut.lastIndexOf(' ');
  return `${(at > n * 0.6 ? cut.slice(0, at) : cut).replace(/[,;:–—-]+$/, '')}…`;
}

/**
 * The page's own headline. The <title> (without its "| Site name" suffix) is used when the H1 is
 * not the article's headline: a widget's or search box's heading ("Search the site", "Frenchy Fab
 * Concierge"), a one- or two-word label ("MozJPEG"), or a heading about something else.
 */
export function pageHeadline(facts) {
  const fromTitle = clean(facts.title).split(/\s[|–—]\s/)[0].trim();
  const h1 = clean(facts.h1);
  if (!fromTitle) return h1;
  if (!h1) return fromTitle;
  const words = (x) => new Set(x.toLowerCase().match(/\p{L}{3,}/gu) || []);
  const tw = words(fromTitle);
  const hw = words(h1);
  const shared = [...hw].filter((w) => tw.has(w)).length;
  const generic = h1.split(/\s+/).length < 3 || /^(search|menu|home|skip|navigation|log ?in|sign ?in|subscribe|related|share)\b/i.test(h1);
  if (generic || shared / Math.max(1, Math.min(tw.size, hw.size)) < 0.3) return fromTitle;
  return h1;
}

/**
 * Facts of the exact page a draft promotes. Uses the stored analysis when that is the page;
 * otherwise fetches the page itself, so claims are checked against the page they link to.
 */
export async function pageFacts(url, analysisPage, { signal } = {}) {
  const same = analysisPage?.url && canonicalUrl(analysisPage.url) === canonicalUrl(url);
  let p = analysisPage || {};
  if (!same) {
    const page = await fetchPage(url, { signal });
    const ex = extractPage(page.html, page.url);
    p = { url: page.url, title: ex.title, description: ex.description, headings: ex.headings, h1: ex.h1, text: ex.text, signals: ex.signals, ogImage: ex.ogImage };
  }
  const text = String(p.text || '').slice(0, 20000);
  return {
    url: same ? analysisPage.url : p.url || url,
    title: clean(p.title),
    description: clean(p.description),
    h1: clean(p.h1),
    headings: (p.headings || []).map(clean).filter(Boolean).slice(0, 40),
    text,
    // Affiliate links on this exact page: drafts must then say so.
    affiliate: Boolean(p.signals?.affiliate),
    image: p.ogImage || p.signals?.ogImage || null,
    fetched_at: new Date().toISOString(),
    hash: crypto.createHash('sha256').update(`${p.title}\n${p.description}\n${text}`).digest('hex').slice(0, 16),
  };
}

/** Text a draft's claims may come from: the page itself, never AI-derived summaries. */
export const factsText = (f) => `${f.title} ${f.description} ${f.h1 || ''} ${(f.headings || []).join(' ')} ${f.text}`;

const camel = (k) => k.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join('');

/**
 * A draft for `spec` from page facts, or null when the format needs original writing or the
 * page states too little to say anything useful (no description to share).
 * @returns {{title, body, tags, angle, extras}|null}
 */
export function templateDraft(spec, facts, opts = {}) {
  const { name, link } = opts;
  if (!TEMPLATE_FORMATS.has(spec.format)) return null;
  const headline = pageHeadline(facts);
  const desc = facts.description;
  const keywords = extractKeywords({ title: facts.title, description: desc, headings: facts.headings }, 6)
    .filter((k) => !/\s/.test(k) && k.length > 2);
  const base = { tags: keywords.slice(0, 4), angle: `page facts: ${spec.format}`, extras: { tagline: '', short_description: '', categories: '', pr_body: '' } };

  const aff = facts.affiliate;
  if (spec.format === 'hn_submission') {
    if (!headline) return null;
    return { ...base, title: fit(headline, spec.titleMax || 80), body: `I wrote this.${aff ? ' The page has affiliate links.' : ''}` };
  }
  // Headings that read like features (three words or more), not navigation ("Docs", "Sponsors").
  const features = (facts.headings || []).filter((h) => h.split(/\s+/).length >= 3 && h.length < 90 && h !== headline).slice(0, 6);
  // A listing can stand on a short tagline when the page lists its features; a post cannot.
  const enough = desc.length >= 40 || (spec.format === 'listing' && desc.length >= 15 && features.length >= 3);
  if (!desc || !enough) return null;

  if (spec.format === 'post') {
    const tags = spec.maxHashtags ? keywords.slice(0, Math.min(2, spec.maxHashtags)).map((k) => `#${camel(k)}`) : [];
    const own = `\n\nMy own site${aff ? ' (it has affiliate links)' : ''}.`;
    const suffix = `${own}${tags.length ? `\n${tags.join(' ')}` : ''}`;
    const lead = headline && !desc.toLowerCase().startsWith(headline.toLowerCase().slice(0, 20)) ? `${headline}: ` : '';
    const body = `${fit(`${lead}${desc}`, spec.maxChars - suffix.length - 10)}${suffix}`;
    return { ...base, title: '', body };
  }
  if (spec.format === 'pin') {
    if (!headline) return null;
    const own = ` From my own site${aff ? ' (it has affiliate links)' : ''}.`;
    // A pin has its own title field, so the description does not repeat the headline.
    const lead = desc;
    // Image text: the headline's main phrase (before a colon, dash or bracket), at most 6 words.
    const main = headline.split(/\s*(?::|\s[-–—|]\s|\(|\[)\s*/)[0] || headline;
    const words = main.split(/\s+/).slice(0, 6);
    while (words.length > 1 && /^(and|or|of|for|the|a|an|to|in|on|at|by|from|into|with|your|my|&)$/i.test(words[words.length - 1].replace(/[,;:.]+$/, ''))) words.pop();
    return {
      ...base,
      title: fit(headline, spec.titleMax || 100),
      body: `${fit(lead, spec.maxChars - own.length - 2)}${own}`,
      extras: { ...base.extras, overlay: words.join(' ').replace(/[,;:.&\s]+$/, ''), image_brief: `Vertical 2:3 image about "${fit(headline, 80)}"${facts.image ? `; the page's own image: ${facts.image}` : ''}`, board: opts.board || '' },
    };
  }
  if (spec.format === 'list_entry') {
    const title = `Add ${name}`;
    return {
      ...base,
      title: fit(title, spec.titleMax || 100),
      body: `- [${name}](${link}) - ${fit(desc.replace(/\.$/, ''), 200)}.`,
      extras: { ...base.extras, pr_body: `Adds ${name}: ${fit(desc, 300)} I run this site, so please judge it against the list's criteria like any other submission.${aff ? ' It has affiliate links.' : ''}` },
    };
  }
  if (spec.format === 'listing') {
    const lead = /[.!?…]$/.test(desc) ? desc : `${desc}.`;
    const list = features.length >= 2 ? `\n\nOn the page:\n${features.map((h) => `- ${h}`).join('\n')}` : '';
    const own = `\n\nSubmitted by the site's owner.${aff ? ' The site earns affiliate commissions on some links.' : ''}`;
    const body = `${fit(lead, spec.maxChars - list.length - own.length)}${list}${own}`;
    return {
      ...base,
      title: fit(name, spec.titleMax || 60),
      body,
      extras: { tagline: fit(headline || desc, 60), short_description: fit(desc, 260), categories: keywords.slice(0, 3).join(', '), pr_body: '' },
    };
  }
  return null;
}

/** True when a draft for this format can be prepared with no AI provider. */
export const draftableWithoutAi = (spec) => Boolean(spec?.noGeneration || TEMPLATE_FORMATS.has(spec?.format));
