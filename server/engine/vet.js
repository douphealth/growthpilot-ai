import { fetchPage, extractPage } from '../lib/page.js';
import { domainOf } from '../lib/text.js';

/**
 * A web-search hit enters the queue only after its page is read: it must load, be indexable,
 * have a way to reach a person (an email address or a contact / submission page), and a
 * resource list must actually link out to several sites. Results that fail say why.
 */
const CONTACT_PATH = /\/(contact|contact-us|about|write-for-us|contribute|submit|submissions?|guest-post|advertise|pitch|suggest)(\/|$|\?|#)/i;
const EMAIL_RE = /mailto:([^"'?\s>]+@[^"'?\s>]+)/i;
export const MIN_RESOURCE_LINKS = 5;

export function vetHtml(html, url, kind) {
  const ex = extractPage(html, url);
  if (/noindex/.test(ex.robots)) return { ok: false, reason: 'The page is set to noindex' };
  const domain = domainOf(url);
  const email = (html.match(EMAIL_RE)?.[1] || '').replace(/&#64;|%40/g, '@').trim();
  let contactUrl = null;
  for (const m of html.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)) {
    let u;
    try { u = new URL(m[1], url); } catch { continue; }
    if (/^https?:$/.test(u.protocol) && domainOf(u.href) === domain && CONTACT_PATH.test(u.pathname)) { contactUrl = u.toString(); break; }
  }
  const outbound = (ex.links?.outboundDomains || []).filter((d) => d !== domain).length;
  if (kind === 'resource_page' && outbound < MIN_RESOURCE_LINKS) return { ok: false, reason: `Links out to only ${outbound} sites: not a resource list` };
  if (!email && !contactUrl) return { ok: false, reason: 'No email address or contact page found' };
  if ((ex.wordCount || 0) < 150) return { ok: false, reason: 'Too little on the page to judge it' };
  return { ok: true, contact: email ? { email } : { url: contactUrl }, outbound, words: ex.wordCount };
}

export async function vetWebPage(url, kind, { signal } = {}) {
  try {
    const page = await fetchPage(url, { signal });
    if (page.status !== 200) return { ok: false, reason: `HTTP ${page.status}` };
    if (!/html/i.test(page.contentType)) return { ok: false, reason: 'Not a web page' };
    return vetHtml(page.html, page.url, kind);
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, reason: `Could not load it (${err.message})` };
  }
}
