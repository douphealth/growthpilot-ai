import { z } from 'zod';
import { q, now, parseJson, tx, meta } from '../db.js';
import { fetchPage, extractPage } from '../lib/page.js';
import { extractKeywords, domainOf, normalizeUrl } from '../lib/text.js';
import { http } from '../lib/http.js';
import { generateStructured, llmAvailable, BudgetExceededError } from '../llm/index.js';
import { logger } from '../lib/log.js';
import { sha256 } from '../lib/crypto.js';

export const SITE_TYPES = ['saas', 'tool', 'app', 'open_source', 'article', 'blog', 'ecommerce', 'docs', 'newsletter', 'community', 'service', 'other'];

const AnalysisSchema = z.object({
  name: z.string().describe('Brand or product name as shown on the page'),
  summary: z.string().describe('Two-sentence factual summary of what the page offers'),
  site_type: z.enum(SITE_TYPES),
  is_ai_product: z.boolean(),
  technical: z.boolean().describe('True when the primary audience is developers or technical practitioners'),
  niche: z.string(),
  topics: z.array(z.string()).describe('3-8 topical categories'),
  keywords: z.array(z.string()).describe('8-20 search phrases a target user would type, most important first'),
  entities: z.array(z.string()).describe('Named products, technologies, organisations or concepts central to the page'),
  audience: z.object({
    primary: z.string(),
    segments: z.array(z.string()),
    pain_points: z.array(z.string()),
  }),
  search_intent: z.enum(['informational', 'commercial', 'transactional', 'navigational']),
  value_proposition: z.string().describe('The unique value, grounded only in what the page states'),
  key_features: z.array(z.string()).describe('Concrete features or facts stated on the page; no invented claims'),
  competitors: z.array(z.object({ name: z.string(), domain: z.string(), reason: z.string() })).describe('Up to 6 real, well-known alternatives; domain must be the real homepage domain or empty if unsure'),
  monetization: z.object({ model: z.string(), opportunities: z.array(z.string()) }),
  communities: z.array(z.string()).describe('Online communities where this audience genuinely gathers (e.g. subreddit names without r/)'),
  stackexchange_sites: z.array(z.string()).describe('Stack Exchange API site parameters relevant to the audience (e.g. stackoverflow, webapps, cooking); empty if none fit'),
  promotion_angles: z.array(z.object({ angle: z.string(), why: z.string() })).describe('3-6 helpful, non-spammy angles for sharing this'),
  visibility_prompts: z.array(z.string()).describe('5-8 natural questions a user might ask an AI assistant where this page would deserve to be recommended; do not name the brand'),
  claims_to_avoid: z.array(z.string()).describe('Claims promotional copy must not make because the page does not support them'),
});

function guessType(ex) {
  const s = ex.signals;
  if (s.article) return 'article';
  if (s.checkout) return 'ecommerce';
  if (s.pricing && s.signup) return 'saas';
  if (s.appStore) return 'app';
  if (s.github && /open[- ]source|github/i.test(ex.text.slice(0, 3000))) return 'open_source';
  if (s.signup) return 'tool';
  return 'other';
}

/** Deterministic analysis used when no LLM is configured, and as the base the LLM result is merged onto. */
export function heuristicAnalysis(ex, site) {
  const keywords = extractKeywords({ title: ex.title, description: ex.description, headings: ex.headings, body: ex.textBlocks || ex.text }, 18);
  const name = (ex.siteName || ex.title.split(/\s[|–—-]\s/)[0] || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').trim() || domainOf(site.url);
  const topics = keywords.filter((k) => !k.includes(' ')).slice(0, 6);
  const type = guessType(ex);
  const technical = /\b(api|sdk|developer|code|github|npm|python|javascript|cli|open[- ]source|framework|library)\b/i.test(`${ex.title} ${ex.description} ${ex.text.slice(0, 4000)}`);
  return {
    name,
    summary: ex.description || ex.text.slice(0, 240),
    site_type: type,
    is_ai_product: /\b(ai|gpt|llm|machine learning|artificial intelligence)\b/i.test(`${ex.title} ${ex.description}`),
    technical,
    niche: topics.slice(0, 2).join(' / ') || 'general',
    topics,
    keywords,
    entities: [],
    audience: { primary: 'Unknown (heuristic analysis — connect Anthropic for audience modelling)', segments: [], pain_points: [] },
    search_intent: ['saas', 'tool', 'app', 'ecommerce'].includes(type) ? 'commercial' : 'informational',
    value_proposition: ex.description || ex.h1 || '',
    key_features: ex.headings.slice(1, 8),
    competitors: [],
    monetization: {
      model: ex.signals.checkout ? 'ecommerce' : ex.signals.pricing ? 'subscription' : ex.signals.affiliate ? 'affiliate' : ex.signals.ads ? 'advertising' : 'unknown',
      opportunities: [],
    },
    communities: [],
    stackexchange_sites: technical ? ['stackoverflow'] : [],
    promotion_angles: [],
    visibility_prompts: keywords.slice(0, 5).map((k) => `What are the most useful resources or tools for ${k}?`),
    claims_to_avoid: [],
  };
}

async function verifyCompetitorDomain(domain, signal) {
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) return false;
  try {
    await http(`https://${domain}/`, { publicOnly: true, signal, timeoutMs: 10000, retries: 0, maxBytes: 200_000 });
    return true;
  } catch (err) {
    // A reachable server that rejects bots (403/429) still proves the domain is real.
    return err.status >= 400 && err.status < 500 && err.status !== 404;
  }
}

export async function analyzeSite(siteId, { signal } = {}) {
  const log = logger('analyze', { siteId });
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  if (!site) throw Object.assign(new Error('Site not found'), { permanent: true });
  q.run(`UPDATE sites SET status = 'analyzing', updated_at = ? WHERE id = ?`, now(), siteId);
  try {
    const page = await fetchPage(site.url, { signal });
    if (!/html|xml/i.test(page.contentType) && page.contentType) throw Object.assign(new Error(`URL did not return HTML (${page.contentType})`), { permanent: true });
    const ex = extractPage(page.html, page.url);
    // Unchanged page: reuse the previous analysis instead of paying for the same AI call (and
    // competitor checks) again. A heuristic analysis is redone once an AI provider is available.
    const contentHash = sha256(JSON.stringify([ex.title, ex.description, ex.headings, ex.text])).slice(0, 32);
    const prev = latestAnalysis(siteId);
    if (prev && prev.page?.content_hash === contentHash && (prev.method !== 'heuristic' || !llmAvailable())) {
      tx(() => {
        const ts = now();
        q.run('INSERT INTO analyses (site_id, method, data, page, created_at) VALUES (?, ?, ?, ?, ?)', siteId, prev.method, prev.data, { ...prev.page, reused_from: prev.id }, ts);
        q.run(`UPDATE sites SET status = 'ready', last_error = NULL, updated_at = ? WHERE id = ?`, ts, siteId);
      });
      log.info('Page unchanged since the last analysis; reused it (no AI call)');
      return { method: prev.method, keywords: (prev.data.keywords || []).length, reused: true };
    }
    if (ex.wordCount < 40) log.warn('Very little text extracted — the page may render client-side; analysis quality will be limited', { words: ex.wordCount });

    let data = heuristicAnalysis(ex, site);
    let method = 'heuristic';
    let model = null;
    if (llmAvailable()) {
      try {
        const r = await generateStructured({
          purpose: 'analysis',
          siteId,
          effort: 'medium',
          system: 'You are a meticulous growth strategist. You analyse a web page and return structured facts for planning legitimate, non-spammy promotion. Ground every product fact in the supplied page content. Never invent features, numbers, testimonials or awards. When you are unsure about a competitor domain, leave the domain empty.',
          prompt: `Analyse this page.\n\nURL: ${page.url}\nTitle: ${ex.title}\nMeta description: ${ex.description}\nOG type: ${ex.ogType}\nStructured data types: ${ex.jsonLd.map((j) => j.type).join(', ') || 'none'}\nDetected signals: ${JSON.stringify(ex.signals)}\nHeadings:\n${ex.headings.slice(0, 30).map((h) => `- ${h}`).join('\n')}\n\nPage text (truncated):\n"""\n${(ex.textBlocks || ex.text).slice(0, 14000)}\n"""\n\nHeuristic keyword candidates: ${data.keywords.join(', ')}`,
          schema: AnalysisSchema,
        });
        data = { ...data, ...r.data };
        method = 'llm';
        model = r.model;
      } catch (err) {
        if (err instanceof BudgetExceededError) log.warn(`LLM analysis skipped: ${err.message}`);
        else log.warn(`LLM analysis failed, using heuristic analysis: ${err.message}`);
      }
    }

    // Keep only competitor domains that actually resolve — the model must not be trusted blindly.
    const competitors = [];
    for (const c of (data.competitors || []).slice(0, 6)) {
      const domain = domainOf(`https://${String(c.domain || '').replace(/^https?:\/\//, '')}`);
      if (domain && domain !== site.domain && (await verifyCompetitorDomain(domain, signal))) competitors.push({ ...c, domain });
      else if (c.domain) log.info(`Dropped unverifiable competitor domain "${c.domain}"`);
    }
    data.competitors = competitors;
    data.model = model;

    const pageSnapshot = {
      url: page.url, title: ex.title, description: ex.description, headings: ex.headings, h1: ex.h1, signals: ex.signals,
      wordCount: ex.wordCount, content_hash: contentHash, jsonLd: ex.jsonLd, ogImage: ex.ogImage, canonical: ex.canonical, robots: ex.robots, links: ex.links, text: ex.text.slice(0, 20000),
    };

    tx(() => {
      const ts = now();
      q.run('INSERT INTO analyses (site_id, method, data, page, created_at) VALUES (?, ?, ?, ?, ?)', siteId, method, data, pageSnapshot, ts);
      for (const c of competitors) {
        q.run('INSERT INTO competitors (site_id, domain, name, source, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(site_id, domain) DO NOTHING', siteId, c.domain, c.name, 'analysis', ts);
      }
      for (const p of (data.visibility_prompts || []).slice(0, 8)) {
        q.run('INSERT INTO visibility_prompts (site_id, prompt, created_at) VALUES (?, ?, ?) ON CONFLICT(site_id, prompt) DO NOTHING', siteId, p, ts);
      }
      const brand = parseJson(site.brand_terms, []);
      if (!brand.length) q.run('UPDATE sites SET brand_terms = ? WHERE id = ?', [data.name, site.domain].filter(Boolean), siteId);
      q.run(`UPDATE sites SET status = 'ready', name = COALESCE(name, ?), last_error = NULL, updated_at = ? WHERE id = ?`, data.name, ts, siteId);
    });
    log.info(`Analysis complete (${method}): ${data.site_type}, ${data.keywords.length} keywords, ${competitors.length} verified competitors`);
    return { method, keywords: data.keywords.length };
  } catch (err) {
    q.run(`UPDATE sites SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?`, err.message, now(), siteId);
    throw err;
  }
}

/**
 * When the page's current content was first observed: the oldest analysis in the latest run
 * of analyses that share its content hash. Null when no fingerprint is recorded (analyses made
 * before content hashes existed), so callers can fall back explicitly.
 */
export function pageChangedAt(siteId) {
  let hash = null;
  let at = null;
  for (const r of q.all('SELECT page, created_at FROM analyses WHERE site_id = ? ORDER BY id DESC LIMIT 200', siteId)) {
    const h = parseJson(r.page, {}).content_hash;
    if (!h) break;
    if (hash && h !== hash) break;
    hash = h;
    at = r.created_at;
  }
  return at;
}

export function latestAnalysis(siteId) {
  const row = q.get('SELECT * FROM analyses WHERE site_id = ? ORDER BY id DESC LIMIT 1', siteId);
  if (!row) return null;
  return { id: row.id, method: row.method, created_at: row.created_at, data: parseJson(row.data, {}), page: parseJson(row.page, {}) };
}

export function addSites(urls) {
  const results = [];
  for (const raw of urls) {
    try {
      const url = normalizeUrl(raw);
      const ts = now();
      let site = q.get('SELECT id FROM sites WHERE url = ?', url);
      const created = !site;
      if (created) {
        // IDs are never reused: SQLite would hand a deleted site's ID to the next new site, and
        // that deleted site's job history (and any retry still in flight) would attach to it.
        const id = Math.max(Number(meta.get('site_seq') || 0), q.get('SELECT COALESCE(MAX(id), 0) AS m FROM sites').m) + 1;
        q.run('INSERT INTO sites (id, url, domain, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', id, url, domainOf(url), ts, ts);
        meta.set('site_seq', String(id));
        site = { id };
      }
      results.push({ input: raw, url, id: site.id, created });
    } catch (err) {
      results.push({ input: raw, error: err.message });
    }
  }
  return results;
}
