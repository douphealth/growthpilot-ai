import * as cheerio from 'cheerio';
import { http } from './http.js';
import { domainOf, matchesTarget } from './text.js';

export async function fetchPage(url, { signal } = {}) {
  const res = await http(url, {
    publicOnly: true,
    signal,
    timeoutMs: 25000,
    maxBytes: 4_000_000,
    headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
  });
  return { url: res.url, status: res.status, html: res.text, contentType: res.headers.get('content-type') || '' };
}

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** Extracts the facts an analysis needs from an HTML document. */
export function extractPage(html, url) {
  const $ = cheerio.load(html);
  const meta = (sel) => clean($(sel).attr('content'));
  const jsonLd = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const v = JSON.parse($(el).text());
      const items = Array.isArray(v) ? v : v['@graph'] ? v['@graph'] : [v];
      for (const it of items) if (it && it['@type']) jsonLd.push({ type: [].concat(it['@type']).join(','), name: it.name || it.headline || null });
    } catch {
      /* ignore invalid JSON-LD */
    }
  });
  const title = clean($('title').first().text()) || meta('meta[property="og:title"]');
  const description = meta('meta[name="description"]') || meta('meta[property="og:description"]');
  const headings = [];
  $('h1, h2, h3').each((_, el) => {
    const t = clean($(el).text());
    if (t && t.length < 200 && headings.length < 40) headings.push(t);
  });
  const host = domainOf(url);
  let internal = 0;
  let external = 0;
  const outbound = new Set();
  $('a[href]').each((_, el) => {
    try {
      const u = new URL($(el).attr('href'), url);
      if (!/^https?:$/.test(u.protocol)) return;
      if (domainOf(u.href) === host) internal++;
      else {
        external++;
        if (outbound.size < 60) outbound.add(domainOf(u.href));
      }
    } catch {
      /* ignore bad hrefs */
    }
  });
  $('script, style, noscript, svg, nav, footer, header, form, iframe, [aria-hidden="true"]').remove();
  const main = $('main').length ? $('main') : $('article').length ? $('article') : $('body');
  // Mark block boundaries so adjacent blocks neither glue words together ("<p>a</p><p>b</p>" → "ab")
  // nor read as one phrase to keyword extraction.
  main.find('br').replaceWith('\n');
  main.find('p, li, h1, h2, h3, h4, h5, h6, td, th, dt, dd, div, section, article, blockquote, pre, figcaption, label, button, summary').append('\n');
  const blockText = main.text().replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\s]*/g, '\n').trim().slice(0, 60000);
  const text = blockText.replace(/\n/g, ' ');
  const lower = html.toLowerCase();
  // Product signals come from the words a visitor reads, not from markup: a newsletter form's
  // class="signup" or a "Subscribe" button does not make a blog a paid product.
  const visible = text.toLowerCase();
  return {
    url,
    title,
    description,
    siteName: meta('meta[property="og:site_name"]'),
    ogType: meta('meta[property="og:type"]'),
    ogImage: meta('meta[property="og:image"]'),
    canonical: clean($('link[rel="canonical"]').attr('href')),
    // Empty string when the page sets no robots meta (so "unknown" stays distinguishable from "none").
    robots: (meta('meta[name="robots"]') || '').toLowerCase(),
    lang: clean($('html').attr('lang')),
    h1: headings[0] || '',
    headings,
    jsonLd,
    text,
    textBlocks: blockText,
    wordCount: text ? text.split(' ').length : 0,
    links: { internal, external, outboundDomains: [...outbound] },
    signals: {
      // A recurring price (per month or year) or a free trial; the word "pricing" in prose is not one.
      pricing: /per (month|year)|[$€£]\s?\d[\d.,]*\s?\/\s?(mo|month|yr|year)\b|free trial/.test(visible),
      signup: /\bsign ?up\b|create (an |your )?account|start (for )?free|log ?in\b/.test(visible),
      checkout: /add to cart|\bcheckout\b|buy now/.test(visible) || /"@type"\s*:\s*"product"[\s\S]{0,400}"offers"/.test(lower),
      affiliate: /amzn\.to|amazon\.[a-z.]+\/[^"]*[?&]tag=|affiliate (link|disclosure|commission)|as an amazon associate|rel="[^"]*\bsponsored\b/.test(lower),
      ads: /adsbygoogle|googlesyndication|mediavine|ezoic/.test(lower),
      newsletter: /newsletter|subscribe/.test(lower),
      appStore: /apps\.apple\.com|play\.google\.com/.test(lower),
      github: /github\.com\//.test(lower),
      article: /"@type"\s*:\s*"(blogposting|article|newsarticle)"/i.test(html) || meta('meta[property="og:type"]') === 'article',
    },
  };
}

/** Finds links on a page that point at `domain`; returns the strongest match with its rel attributes. */
/**
 * Links on a page that point at `domain`. With `targets`, each link also reports
 * `exact`: whether it is one of those exact pages (see canonicalUrl); exact links sort first.
 */
export function findLinksTo(html, pageUrl, domain, targets = []) {
  const $ = cheerio.load(html);
  const found = [];
  $('a[href]').each((_, el) => {
    try {
      const u = new URL($(el).attr('href'), pageUrl);
      const d = domainOf(u.href);
      if (d === domain || d.endsWith(`.${domain}`)) {
        found.push({ href: u.href, anchor: clean($(el).text()).slice(0, 200), rel: clean($(el).attr('rel')).toLowerCase(), exact: targets.length ? matchesTarget(u.href, targets) : undefined });
      }
    } catch {
      /* ignore */
    }
  });
  found.sort((a, b) => Number(Boolean(b.exact)) - Number(Boolean(a.exact)) || Number(/nofollow|ugc|sponsored/.test(a.rel)) - Number(/nofollow|ugc|sponsored/.test(b.rel)));
  return found;
}

/**
 * Fetches a page and checks whether it links to the site. With `targets`, `found` means a
 * link to one of those exact pages; `domainOnly` reports links to the domain that are not.
 * Never throws for HTTP errors.
 */
export async function checkBacklink(pageUrl, domain, { signal, targets = [] } = {}) {
  try {
    const page = await fetchPage(pageUrl, { signal });
    const links = findLinksTo(page.html, page.url, domain, targets);
    const hits = targets.length ? links.filter((l) => l.exact) : links;
    return { reachable: true, httpStatus: page.status, found: hits.length > 0, domainOnly: !hits.length && links.length > 0, link: hits[0] || links[0] || null, count: hits.length };
  } catch (err) {
    return { reachable: false, httpStatus: err.status || 0, found: false, link: null, error: err.message };
  }
}
