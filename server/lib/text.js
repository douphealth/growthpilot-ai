import * as cheerio from 'cheerio';
const STOP = new Set(`a about above after again against all also am an and any are aren't as at be because been before being below between both but by can can't cannot could did do does doing don't down during each even every few for from further get gets got had has have having he her here hers herself him himself his how however i if in into is isn't it its itself just let like make makes made many may me might more most much must my myself new no nor not now of off on once one only or other our ours ourselves out over own per really same see she should so some such than that the their theirs them themselves then there these they this those through to too under until up upon us use used uses using very via want was we well were what when where which while who whom why will with within without would yes yet you your yours yourself yourselves
www http https com org net html amp nbsp quot click read learn more home page site website menu search login sign subscribe cookie cookies privacy policy terms copyright rights reserved contact email share twitter facebook linkedin instagram youtube skip content main navigation toggle close open free best top`.split(/\s+/));

export function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('URL is required');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http(s) URLs are supported');
  if (!u.hostname.includes('.') && u.hostname !== 'localhost') throw new Error(`Invalid host: ${u.hostname}`);
  u.hash = '';
  u.hostname = u.hostname.toLowerCase();
  for (const p of [...u.searchParams.keys()]) if (/^utm_|^fbclid$|^gclid$/i.test(p)) u.searchParams.delete(p);
  return u.toString();
}

export const domainOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
};

const TRACKING_PARAM = /^(utm_[a-z]+|ref|ref_src|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|_hsenc|_hsmi)$/i;

/**
 * Canonical form used to decide whether a link points at a specific page: https and
 * http are treated alike, "www." and default ports are dropped, the fragment and
 * tracking parameters (utm_*, ref, gclid…) are removed, remaining query parameters are
 * sorted, and a trailing slash is ignored. Returns '' for anything that is not http(s).
 */
export function canonicalUrl(url, base) {
  let u;
  try {
    u = new URL(url, base);
  } catch {
    return '';
  }
  if (!/^https?:$/.test(u.protocol)) return '';
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const params = [...u.searchParams].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => a.localeCompare(b));
  const query = params.length ? `?${new URLSearchParams(params)}` : '';
  const path = u.pathname.replace(/\/+$/, '') || '';
  return `${host}${u.port && !['80', '443'].includes(u.port) ? `:${u.port}` : ''}${path}${query}`;
}

/** True when `href` is the same page as one of `targets` (see canonicalUrl). */
export function matchesTarget(href, targets, base) {
  const c = canonicalUrl(href, base);
  return Boolean(c) && targets.some((t) => canonicalUrl(t) === c);
}

export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s'-]+/gu, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^['-]+|['-]+$/g, ''))
    .filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t));
}

// Site-chrome words that are frequent on pages but never describe what the page is about.
// …and connective verbs/adverbs that only glue phrases together ("htmx gives", "events directly").
const BOILERPLATE = new Set(`sponsor sponsors sponsored donate donation support docs documentation blog news faq faqs reference community discord github download downloads install installation getting started start quick guide guides example examples about pricing feature features version versions release releases changelog previous next back footer header sidebar more latest common link links
give gives gave giving let lets allow allows allowing help helps helping provide provides providing offer offers offering include includes including enable enables directly easily quickly simply ditch need needs needed true false null min max button access small large`.split(/\s+/));
// True when the end of one phrase is the start of the other ("a b c" / "b c d").
const overlaps = (a, b) => {
  const edge = (x, y) => {
    for (let j = Math.min(x.length, y.length) - 1; j >= 1; j--) if (x.slice(-j).join(' ') === y.slice(0, j).join(' ')) return true;
    return false;
  };
  return edge(a, b) || edge(b, a);
};
const stem = (w) => (w.length > 4 ? w.replace(/(ies)$/, 'y').replace(/(?<!s)s$/, '') : w);

/**
 * Keyword extraction with title/heading boosts. Candidate phrases are runs of content words
 * between punctuation and stopwords, so a bigram only forms from words that are adjacent in the
 * text ("css transitions", never "ajax css" from "AJAX, CSS"). Bigrams must recur to count.
 */
export function extractKeywords({ title = '', description = '', headings = [], body = '' }, limit = 15) {
  const score = new Map();
  const count = new Map();
  const bump = (k, w) => {
    score.set(k, (score.get(k) || 0) + w);
    count.set(k, (count.get(k) || 0) + 1);
  };
  const add = (text, weight) => {
    for (const chunk of String(text || '').toLowerCase().split(/[^\p{L}\p{N}\s'’]+|\s[-–—]\s|['’]\s|\n/u)) {
      let run = [];
      const flush = () => {
        run.forEach((t, i) => {
          bump(t, weight);
          if (i > 0) bump(`${run[i - 1]} ${t}`, weight * 1.6);
          if (i > 1) bump(`${run[i - 2]} ${run[i - 1]} ${t}`, weight * 2);
        });
        run = [];
      };
      for (const raw of chunk.split(/\s+/)) {
        const t = raw.replace(/^['’]+|['’]+$/g, '');
        if (t.length < 3 || /['’]/.test(t) || STOP.has(t) || BOILERPLATE.has(t) || /^\d+$/.test(t)) flush();
        else run.push(t);
      }
      flush();
    }
  };
  add(title, 6);
  add(description, 4);
  headings.forEach((h) => add(h, 3));
  add(body, 1);
  const ranked = [...score.entries()]
    .filter(([k, v]) => (k.includes(' ') ? count.get(k) >= 2 && v >= 3 : v >= 2))
    .map(([k, v]) => [k, count.get(k) >= 2 ? v : v / 2])
    .sort((a, b) => b[1] - a[1]);
  const out = [];
  const seen = new Set();
  for (const [k] of ranked) {
    const key = k.split(' ').map(stem).join(' ');
    if (seen.has(key)) continue;
    // A word or phrase already covered by a longer chosen phrase adds nothing on its own.
    if ([...seen].some((s) => s.length > key.length && ` ${s} `.includes(` ${key} `))) continue;
    // Overlapping fragments of one longer phrase ("reduced code base" + "code base sizes") — keep the first.
    if (key.includes(' ') && [...seen].some((s) => s.includes(' ') && overlaps(s.split(' '), key.split(' ')))) continue;
    seen.add(key);
    out.push(k);
    if (out.length >= limit) break;
  }
  return out;
}

export function shingles(text, k = 3) {
  const toks = String(text || '').toLowerCase().replace(/https?:\/\/\S+/g, '').split(/\W+/).filter(Boolean);
  const set = new Set();
  for (let i = 0; i + k <= toks.length; i++) set.add(toks.slice(i, i + k).join(' '));
  return set;
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Share of the site's key terms that occur in the given text (0..1), weighted toward top terms. */
export function termCoverage(text, terms) {
  if (!terms?.length) return 0;
  const hay = ` ${tokenize(text).join(' ')} `;
  let total = 0;
  let hit = 0;
  terms.forEach((t, i) => {
    const w = 1 / (1 + i * 0.15);
    total += w;
    const norm = tokenize(t).join(' ');
    if (norm && hay.includes(` ${norm} `)) hit += w;
    else if (norm.includes(' ') && norm.split(' ').every((p) => hay.includes(` ${p} `))) hit += w * 0.5;
  });
  return total ? hit / total : 0;
}

/**
 * Topical relevance of `text` to a site. Coverage alone lets one generic word ("build") through,
 * so a result counts as on-topic only if it matches a strong term (the brand, a Search Console
 * query), a full multi-word phrase, or at least two distinct terms. A single word, even a top
 * keyword ("story", "workflow"), is not enough on its own. `core` terms only raise the score of
 * a result that is already on topic. Returns the matched terms as evidence.
 */
export function topicalRelevance(text, { core = [], terms = [], strong = [] }) {
  const hay = ` ${tokenize(text).join(' ')} `;
  const has = (t) => {
    const norm = tokenize(t).join(' ');
    return norm && hay.includes(` ${norm} `) ? norm : null;
  };
  const all = [...new Set([...strong, ...core, ...terms].map((t) => String(t || '').trim()).filter(Boolean))];
  const matched = all.map(has).filter(Boolean);
  const strongHit = strong.some((t) => has(t));
  const coreHit = strongHit || core.some((t) => has(t));
  const phraseHit = matched.some((m) => m.includes(' '));
  const coverage = termCoverage(text, all);
  const onTopic = strongHit || phraseHit || new Set(matched).size >= 2;
  return { relevance: onTopic ? clamp01(Math.max(coverage * 2.5, coreHit ? 0.4 : 0.25)) : Math.min(coverage, 0.05), matched: [...new Set(matched)], onTopic, strong: strongHit || phraseHit };
}

const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
export const graphemeLength = (s) => [...seg.segment(String(s || ''))].length;

export function utmUrl(url, { source, medium, campaign, content }) {
  const u = new URL(url);
  if (source) u.searchParams.set('utm_source', source);
  if (medium) u.searchParams.set('utm_medium', medium);
  if (campaign) u.searchParams.set('utm_campaign', campaign);
  if (content) u.searchParams.set('utm_content', content);
  return u.toString();
}

export function extractUrls(text) {
  return [...String(text || '').matchAll(/https?:\/\/[^\s)<>\]"']+/g)].map((m) => m[0].replace(/[.,;:!?]+$/, ''));
}

export const truncate = (s, n) => {
  const str = String(s || '');
  return str.length > n ? `${str.slice(0, n - 1).trimEnd()}…` : str;
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function clamp01(x) {
  return Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
}

/** log-scaled size signal in 0..1, where `ref` maps to ~0.75. */
export function logScale(n, ref) {
  if (!n || n <= 0) return 0;
  return clamp01(Math.log10(1 + n) / (Math.log10(1 + ref) / 0.75));
}

export function daysSince(iso) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  return Number.isNaN(t) ? Infinity : (Date.now() - t) / 86400000;
}

/**
 * Plain text from a search snippet that may contain HTML (Brave marks matches with <strong>).
 * An HTML parser reads the text (decoding entities), then every angle bracket is removed, so
 * nothing in the result can be read as markup.
 */
export const plainText = (s) => cheerio.load(String(s || ''), null, false).text().replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
