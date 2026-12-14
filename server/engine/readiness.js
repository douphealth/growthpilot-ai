import { q, now } from '../db.js';
import { fetchPage, extractPage } from '../lib/page.js';
import { canonicalUrl, domainOf } from '../lib/text.js';
import { sha256 } from '../lib/crypto.js';
import { recordTargetEvidence } from './assets.js';

export class TargetNotReadyError extends Error {
  constructor(reason) { super(reason); this.name = 'TargetNotReadyError'; this.permanent = true; }
}
export function classifyTarget(requested, evidence, indexing = false) {
  const { status, url, contentType, canonical, robots, robotsHeader } = evidence;
  if (!(status >= 200 && status < 300)) return { allowed: false, reason: 'Target HTTP status ' + (status || 'unknown') };
  if (contentType && !/html|xhtml/i.test(contentType)) return { allowed: false, reason: 'Target is not HTML' };
  if (!canonicalUrl(url) || domainOf(requested) !== domainOf(url)) return { allowed: false, reason: 'Target redirects outside the website' };
  if (canonicalUrl(requested) !== canonicalUrl(url)) return { allowed: false, reason: 'Target redirects to a different URL; update the target first' };
  if (canonical && !canonicalUrl(canonical, url)) return { allowed: false, reason: 'Invalid canonical URL' };
  if (canonical && domainOf(new URL(canonical, url).href) !== domainOf(url)) return { allowed: false, reason: 'Canonical points to another website' };
  const noindex = /\b(noindex|none)\b/i.test([robots, robotsHeader].join(', '));
  const alternate = Boolean(canonical && canonicalUrl(canonical, url) !== canonicalUrl(url));
  if (indexing && (noindex || alternate)) return { allowed: false, reason: noindex ? 'Target has noindex' : 'Target is not self-canonical' };
  // Noindex does not by itself prohibit a legitimate referral promotion.
  return { allowed: true, indexability: noindex ? 'noindex' : alternate ? 'alternate_canonical' : 'unknown', reason: null };
}
// This is an HTTP/HTML readiness check, NOT a Google indexation result. Cache public page
// evidence briefly and recheck before unattended execution. Failures never become success.
export async function inspectTarget(url, { signal, fresh = false, indexing = false, siteId = null } = {}) {
  signal?.throwIfAborted();
  const key = sha256('target-readiness:' + url);
  const old = !fresh && q.get('SELECT body, fetched_at FROM http_cache WHERE key = ?', key);
  let e = null;
  let checkedAt=old?.fetched_at||now();
  if (old && Date.now() - Date.parse(old.fetched_at) < 3600000) {
    try { e = JSON.parse(old.body); } catch { /* re-fetch corrupt cache */ }
  }
  if (!e) {
    try {
      const p = await fetchPage(url, { signal });
      checkedAt=now();
      const ex = extractPage(p.html, p.url);
      e = { url: p.url, status: p.status, contentType: p.contentType, robotsHeader: p.robotsHeader,
        canonical: ex.canonical, robots: ex.robots,
        page: { url: p.url, title: ex.title, description: ex.description, h1: ex.h1, headings: ex.headings, text: ex.text.slice(0, 20000) } };
      signal?.throwIfAborted();
      q.run('INSERT INTO http_cache (key, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body=excluded.body, fetched_at=excluded.fetched_at', key, JSON.stringify(e), now());
    } catch (err) {
      signal?.throwIfAborted();
      const failed={allowed:false,reason:'Target fetch failed: '+String(err.message||err).slice(0,200),indexability:'unknown'};
      recordTargetEvidence(siteId,url,failed,now());
      return failed;
    }
  }
  const referral=classifyTarget(url,e,false);
  const result={...classifyTarget(url,e,indexing),indexability:referral.indexability||'unknown',referral_allowed:referral.allowed,page:e.page,checked_url:e.url};
  recordTargetEvidence(siteId,url,result,checkedAt);
  return result;
}
