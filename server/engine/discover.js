import { q, now, parseJson, tx } from '../db.js';
import { config } from '../config.js';
import { http, getJson } from '../lib/http.js';
import { domainOf, truncate, daysSince } from '../lib/text.js';
import { sha256 } from '../lib/crypto.js';
import { loadIntegration } from '../integrations.js';
import { CONNECTORS } from '../connectors/index.js';
import { PLATFORMS } from './catalog.js';
import { latestAnalysis } from './analyze.js';
import { logger } from '../lib/log.js';
import { indexnowOwner } from './siblings.js';
import { channelFit } from './fit.js';
import { searchDemand } from './demand.js';
import { cachedJson, cachedText, dayStart, pruneCache, recentlyRefused, markRefused } from '../lib/cache.js';

const RECOMMEND_RE = /\b(recommend|recommendation|alternative|alternatives|looking for|best (tool|way|app|resource)|any (good|tools?)|suggest|which (tool|app|service)|what do you use|how do (i|you))\b/i;
const SELF_PROMO_BAN_RE = /(no|don't|do not|zero)[^.]{0,40}(self[- ]?promo|promotion|advertis|spam|marketing|links to your own)/i;
const SELF_PROMO_LIMIT_RE = /(self[- ]?promo|promotion|advertis)[^.]{0,80}(only|limit|ratio|10%|9:1|once|weekly|thread|megathread|saturday|sunday)/i;
const BIG_PLATFORMS = /(^|\.)(youtube|facebook|twitter|x|instagram|tiktok|linkedin|pinterest|amazon|wikipedia|reddit|quora|google|apple|microsoft)\.[a-z.]+$/i;

const bucket = (days) => Math.floor(Date.now() / (days * 86400_000));

function intentOf(text) {
  return RECOMMEND_RE.test(text) ? 'recommendation' : /\?\s*$/.test(String(text).trim()) ? 'question' : 'discussion';
}

// ---------------------------------------------------------------- sources

async function hackerNews(ctx) {
  const { a, site, signal } = ctx;
  const out = [];
  const since = dayStart() - 21 * 86400;
  const seen = new Set();
  for (const kw of a.keywords.slice(0, 3)) {
    const res = await cachedJson(`${config.apiBase.hn}/search?query=${encodeURIComponent(kw)}&tags=story&typoTolerance=false&numericFilters=created_at_i>${since},points>5&hitsPerPage=8`, { signal });
    for (const h of res.hits || []) {
      if (seen.has(h.objectID) || domainOf(h.url || '') === site.domain) continue;
      seen.add(h.objectID);
      out.push({
        channel: 'hackernews', kind: 'discussion', source: 'hn-algolia',
        title: h.title, url: `https://news.ycombinator.com/item?id=${h.objectID}`, target: 'news.ycombinator.com',
        dedupe_key: `hn:item:${h.objectID}`,
        details: { story_url: h.url, author: h.author, created_at: h.created_at, matched_keyword: kw, text: truncate(h.story_text || '', 1500) },
        signals: { audience: h.points, audienceRef: 300, comments: h.num_comments, ageDays: daysSince(h.created_at), intent: intentOf(h.title) },
        compliance: { risk: 0.45, notes: ['HN guidelines: comment only with substantive, on-topic contributions; disclose affiliation; no marketing language.'] },
      });
    }
  }
  if (['saas', 'tool', 'app', 'open_source', 'article', 'blog'].includes(a.site_type)) {
    const prior = await cachedJson(`${config.apiBase.hn}/search?query=${encodeURIComponent(site.domain)}&restrictSearchableAttributes=url&tags=story&hitsPerPage=5`, { signal });
    const recent = (prior.hits || []).filter((h) => domainOf(h.url || '') === site.domain && daysSince(h.created_at) < 365);
    if (!recent.length) {
      const isShow = ['saas', 'tool', 'app', 'open_source'].includes(a.site_type);
      out.push({
        channel: 'hackernews', kind: isShow ? 'launch' : 'link_submission', source: 'hn-algolia',
        title: isShow ? `Show HN: ${a.name}` : `Submit "${truncate(ctx.page.title, 70)}" to Hacker News`,
        url: 'https://news.ycombinator.com/submit', target: 'news.ycombinator.com',
        dedupe_key: `hn:${isShow ? 'show' : 'submit'}:${site.domain}`,
        details: { guidelines: isShow ? 'https://news.ycombinator.com/showhn.html' : 'https://news.ycombinator.com/newsguidelines.html' },
        signals: { audiencePrior: 0.8, intent: 'launch' },
        compliance: {
          risk: isShow ? 0.2 : 0.35,
          notes: isShow
            ? ['Show HN must be something people can try now; no signup-walled landing pages.', 'Never solicit upvotes or comments.']
            : ['Self-submission is allowed sparingly; use the original title; do not ask for votes.'],
        },
      });
    } else {
      ctx.log.info(`Domain already submitted to HN ${recent.length}x in the last year — skipping launch suggestion`);
    }
  }
  return out;
}

async function reddit(ctx) {
  const { a, signal, log } = ctx;
  const integ = loadIntegration('reddit');
  const cfg = integ?.config;
  const api = CONNECTORS.reddit;
  const out = [];
  const subs = new Map();
  const queries = [...new Set([...(a.communities || []).slice(0, 4), ...a.topics.slice(0, 2)])];
  const refusedMsg = 'Reddit refuses unauthenticated requests from servers — add the Reddit integration (a free "script" app) to enable this source';
  // A refusal of unauthenticated access is remembered for the cache TTL, so every cycle
  // does not spend a request learning the same thing again.
  if (!cfg && recentlyRefused('reddit-public')) return { unavailable: refusedMsg };
  for (const term of queries) {
    let res;
    try {
      res = await api.get(cfg, `/subreddits/search?q=${encodeURIComponent(term)}&limit=6`, signal);
    } catch (err) {
      if (!cfg && [401, 403, 429].includes(err.status)) {
        log.info(`Reddit refused unauthenticated access (HTTP ${err.status})`);
        markRefused('reddit-public');
        return { unavailable: refusedMsg };
      }
      throw err;
    }
    for (const c of res.data?.children || []) {
      const s = c.data;
      if (s.over18 || s.subreddit_type !== 'public' || subs.has(s.display_name.toLowerCase())) continue;
      subs.set(s.display_name.toLowerCase(), s);
    }
  }
  const ranked = [...subs.values()].sort((x, y) => (y.subscribers || 0) - (x.subscribers || 0)).slice(0, 8);
  for (const s of ranked) {
    let rulesText = '';
    let rules = [];
    try {
      const r = await api.get(cfg, `/r/${s.display_name}/about/rules`, signal);
      rules = (r.rules || []).map((x) => `${x.short_name}: ${truncate(x.description || '', 300)}`);
      rulesText = rules.join('\n');
    } catch (err) {
      log.debug(`Could not read rules for r/${s.display_name}: ${err.message}`);
    }
    const banned = SELF_PROMO_BAN_RE.test(rulesText);
    const limited = SELF_PROMO_LIMIT_RE.test(rulesText);
    out.push({
      channel: 'reddit', kind: 'community', source: 'reddit-api',
      title: `r/${s.display_name} — ${truncate(s.public_description || s.title || '', 120)}`,
      url: `https://www.reddit.com/r/${s.display_name}/`, target: `r/${s.display_name}`,
      dedupe_key: `reddit:sub:${s.display_name.toLowerCase()}`,
      details: { description: truncate(s.public_description || '', 600), rules, subscribers: s.subscribers },
      signals: { audience: s.subscribers, audienceRef: 300000, intent: 'community' },
      compliance: {
        risk: banned ? 0.92 : limited ? 0.6 : rules.length ? 0.4 : 0.55,
        // Unknown rules are a hold, not a lower score: nothing is prepared until they are read.
        rules_status: banned ? 'prohibits' : rules.length ? 'known' : 'unknown',
        rules,
        notes: [
          banned ? 'Rules prohibit self-promotion here — do not post your link.' : limited ? 'Self-promotion is restricted (ratio, dedicated threads or specific days). Follow the rule exactly.' : 'No explicit self-promotion rule found; Reddit-wide guidance still applies (participate genuinely, disclose affiliation).',
          rules.length ? null : 'Rules could not be read — check the sidebar before posting.',
        ].filter(Boolean),
      },
    });
  }
  // Recent threads where people ask for recommendations.
  for (const kw of a.keywords.slice(0, 2)) {
    const res = await api.get(cfg, `/search?q=${encodeURIComponent(`${kw} (recommend OR alternative OR "looking for")`)}&sort=relevance&t=month&limit=8&type=link`, signal);
    for (const c of res.data?.children || []) {
      const p = c.data;
      if (p.over_18 || p.locked || p.archived) continue;
      const sub = subs.get(String(p.subreddit).toLowerCase());
      out.push({
        channel: 'reddit', kind: 'discussion', source: 'reddit-api',
        title: p.title, url: `https://www.reddit.com${p.permalink}`, target: `r/${p.subreddit}`,
        dedupe_key: `reddit:post:${p.id}`,
        details: { subreddit: p.subreddit, text: truncate(p.selftext || '', 1500), created_utc: p.created_utc, matched_keyword: kw },
        signals: { audience: p.score + p.num_comments * 2, audienceRef: 400, comments: p.num_comments, ageDays: daysSince(p.created_utc * 1000), intent: intentOf(`${p.title} ${p.selftext || ''}`) },
        compliance: { risk: sub && SELF_PROMO_BAN_RE.test(JSON.stringify(sub)) ? 0.9 : 0.5, notes: ['Reply only if you can genuinely answer the question; disclose that you made the site.'] },
      });
    }
  }
  if (!cfg) log.info('Reddit discovery ran unauthenticated — add the Reddit integration for reliable access');
  return out;
}

async function github(ctx) {
  const { a, site, signal, competitors } = ctx;
  const cfg = loadIntegration('github')?.config;
  const headers = CONNECTORS.github.headers(cfg);
  const out = [];
  const seen = new Set();
  for (const topic of [...new Set([...a.topics.slice(0, 2), a.keywords[0]].filter(Boolean))].slice(0, 3)) {
    // Unauthenticated lookups are public, so they go through the shared cache; with a token
    // they are made fresh (the token's own rate limit applies and results may differ).
    const searchUrl = `${config.apiBase.github}/search/repositories?q=${encodeURIComponent(`awesome ${topic} in:name,description`)}&sort=stars&order=desc&per_page=5`;
    const res = cfg ? await getJson(searchUrl, { headers, signal }) : await cachedJson(searchUrl, { headers, signal });
    for (const r of res.items || []) {
      if (seen.has(r.full_name) || r.archived || r.stargazers_count < 40 || daysSince(r.pushed_at) > 365) continue;
      seen.add(r.full_name);
      let readme = '';
      try {
        const readmeUrl = `${config.apiBase.github}/repos/${r.full_name}/readme`;
        const ropts = { headers: { ...headers, accept: 'application/vnd.github.raw+json' }, signal, maxBytes: 1_500_000 };
        readme = cfg ? (await http(readmeUrl, ropts)).text : await cachedText(readmeUrl, ropts);
      } catch {
        continue;
      }
      const lower = readme.toLowerCase();
      if (lower.includes(site.domain)) {
        ctx.existingListings.push({ url: r.html_url, name: r.full_name });
        continue;
      }
      const listed = competitors.filter((c) => lower.includes(c.domain));
      const sample = readme.split('\n').find((l) => /^\s*[-*]\s+\[[^\]]+\]\(https?:/.test(l)) || '';
      out.push({
        channel: 'github', kind: 'listing', source: 'github-api',
        title: `${r.full_name} — ${truncate(r.description || '', 140)}`,
        url: r.html_url, target: r.full_name,
        dedupe_key: `github:repo:${r.full_name.toLowerCase()}`,
        details: { description: r.description, stars: r.stargazers_count, pushed_at: r.pushed_at, entry_format_example: sample.trim().slice(0, 300), competitors_listed: listed.map((c) => c.domain), contributing: `${r.html_url}/blob/HEAD/CONTRIBUTING.md` },
        signals: { audience: r.stargazers_count, audienceRef: 8000, ageDays: daysSince(r.pushed_at), intent: 'listing', competitorsListed: listed.length },
        compliance: { risk: 0.15, notes: ['Read CONTRIBUTING.md and match the list\'s format and inclusion criteria exactly.', 'One entry per PR; explain why it belongs.'] },
      });
    }
  }
  return out;
}

async function stackExchange(ctx) {
  const { a, signal } = ctx;
  const sites = (a.stackexchange_sites || []).slice(0, 2);
  if (!sites.length) return [];
  const key = loadIntegration('stackexchange')?.config?.key;
  const out = [];
  const from = dayStart() - 120 * 86400;
  for (const s of sites) {
    for (const kw of a.keywords.slice(0, 2)) {
      const res = await cachedJson(`${config.apiBase.stackexchange}/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(kw)}&accepted=False&closed=False&fromdate=${from}&pagesize=6&site=${encodeURIComponent(s)}${key ? `&key=${encodeURIComponent(key)}` : ''}`, { signal });
      for (const it of res.items || []) {
        out.push({
          channel: 'stackexchange', kind: 'discussion', source: 'stackexchange-api',
          title: it.title.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
          url: it.link, target: s,
          dedupe_key: `se:${s}:${it.question_id}`,
          details: { tags: it.tags, answer_count: it.answer_count, matched_keyword: kw },
          signals: { audience: it.view_count, audienceRef: 3000, comments: it.answer_count, ageDays: daysSince(it.creation_date * 1000), intent: 'question' },
          compliance: { risk: 0.5, notes: ['Answers must fully solve the question on their own.', 'Disclose affiliation whenever you link your own site (required by Stack Exchange).'] },
        });
      }
    }
  }
  return out;
}

const WEB_QUERIES = [
  { kind: 'resource_page', q: (a) => `${a.keywords[0]} "useful resources" OR "resources list"`, risk: 0.2 },
  { kind: 'newsletter', q: (a) => `${a.niche} newsletter`, risk: 0.25 },
  { kind: 'directory', q: (a) => `${a.niche} directory "submit"`, risk: 0.2 },
  { kind: 'editorial', q: (a) => `${a.niche} "write for us" OR "contribute"`, risk: 0.3 },
  { kind: 'podcast', q: (a) => `${a.niche} podcast "be a guest"`, risk: 0.25 },
];

async function webSearch(ctx) {
  const integ = loadIntegration('brave');
  if (!integ) return null;
  const { a, site, signal, competitors } = ctx;
  const out = [];
  const seenDomains = new Set([site.domain, ...competitors.map((c) => c.domain)]);
  for (const wq of WEB_QUERIES) {
    const results = await CONNECTORS.brave.search(integ.config, wq.q(a), { count: 10, signal });
    for (const r of results.slice(0, 6)) {
      const d = domainOf(r.url);
      if (!d || seenDomains.has(d) || BIG_PLATFORMS.test(d)) continue;
      seenDomains.add(d);
      out.push({
        channel: 'web', kind: wq.kind, source: 'brave-search',
        title: r.title, url: r.url, target: d,
        dedupe_key: `web:${wq.kind}:${d}`,
        details: { description: truncate(r.description?.replace(/<[^>]+>/g, '') || '', 400), query: wq.q(a), age: r.age },
        signals: { audiencePrior: 0.4, intent: wq.kind },
        compliance: { risk: wq.risk, notes: ['Personal, relevant outreach only; one follow-up at most; honour opt-outs.'] },
      });
    }
  }
  return out;
}

/**
 * AI citation gaps: pages that AI answers cite for the site's tracked questions in samples
 * where the site itself was not cited. Each becomes a manual opportunity to earn a mention
 * on that page (a correction, a genuinely better resource), never automated outreach.
 * Reads only stored visibility samples: no new AI or web requests.
 */
export function citationGaps(ctx) {
  const { site, competitors } = ctx;
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const runs = q.all(`SELECT prompt, responses FROM visibility_runs WHERE site_id = ? AND created_at >= ? AND error IS NULL`, site.id, since);
  if (!runs.length) return { unavailable: 'No AI visibility samples in the last 30 days (connect an AI provider and run Visibility)' };
  const skip = new Set([site.domain, ...competitors.map((c) => c.domain)]);
  const byUrl = new Map();
  for (const r of runs) {
    for (const ans of parseJson(r.responses, [])) {
      if (ans.cited) continue; // the site was cited in this answer: no gap here
      for (const url of ans.citations || []) {
        const d = domainOf(url);
        if (!d || [...skip].some((s) => d === s || d.endsWith(`.${s}`)) || /(^|\.)(wikipedia|wikidata)\.org$/.test(d)) continue;
        const e = byUrl.get(url) || { url, domain: d, prompts: new Set(), hits: 0 };
        e.prompts.add(r.prompt);
        e.hits++;
        byUrl.set(url, e);
      }
    }
  }
  return [...byUrl.values()].sort((a, b) => b.prompts.size - a.prompts.size || b.hits - a.hits).slice(0, 15).map((e) => ({
    channel: 'web', kind: 'resource_page', source: 'ai-citations',
    title: `Cited by AI answers for "${truncate([...e.prompts][0], 90)}"${e.prompts.size > 1 ? ` (+${e.prompts.size - 1} more questions)` : ''}`,
    url: e.url, target: e.domain, dedupe_key: `cite:${e.url}`,
    details: { prompts: [...e.prompts].slice(0, 10), citations: e.hits, target_page: site.url },
    signals: { audience: e.hits, audienceRef: 6, relevancePrior: Math.min(1, 0.5 + 0.1 * e.prompts.size), intent: 'resource_page', aiCitation: 1 },
    compliance: { risk: 0.3, notes: ['AI answers use this page as a source. Contact its owner only if your page genuinely improves or corrects it: one personal message, no bulk outreach, honour any reply.'] },
  }));
}

function catalog(ctx) {
  const { a } = ctx;
  return PLATFORMS.filter((p) => p.types.includes(a.site_type) && (!p.aiOnly || a.is_ai_product) && (!p.technicalOnly || a.technical)).map((p) => ({
    channel: 'directory', kind: 'listing', source: 'catalog',
    title: `List on ${p.name}`, url: p.url, target: p.id,
    dedupe_key: `directory:${p.id}`,
    details: { platform: p.name, rules: p.rules },
    signals: { audiencePrior: p.prior.audience, credibilityPrior: p.prior.credibility, aiPrior: p.prior.ai, intent: 'listing', relevancePrior: 0.7 },
    compliance: { risk: p.risk, notes: p.rules },
  }));
}

function normalizeCanon(u, base) {
  try {
    const x = new URL(u, base);
    return `${x.host.replace(/^www\./, '')}${x.pathname.replace(/\/$/, '')}`;
  } catch {
    return null;
  }
}

function ownChannels(ctx) {
  const { a, site, page } = ctx;
  const out = [];
  const articleish = ['article', 'blog', 'docs'].includes(a.site_type);
  // DEV and Hashnode reach developers: only for sites whose channel list includes them (chosen
  // per site, off by default), and one platform per page (createAction enforces the other half).
  for (const ch of ['devto', 'hashnode']) {
    if (!ctx.fit.has(ch) || !loadIntegration(ch) || !(a.technical || articleish)) continue;
    out.push({
      channel: ch, kind: 'publish', source: 'own-channel',
      title: articleish ? `Republish "${truncate(page.title, 80)}" on ${CONNECTORS[ch].name} with canonical link` : `Publish an original how-to article on ${CONNECTORS[ch].name}`,
      url: null, target: ch,
      // Shared by both platforms, so one page is offered to one of them per 90 days.
      dedupe_key: `syndicate:article:${site.id}:${bucket(90)}`,
      details: { mode: articleish ? 'syndicate' : 'original', canonical: site.url },
      signals: { audiencePrior: 0.5, relevancePrior: 0.85, intent: 'publish' },
      compliance: { risk: 0.1, notes: ['Must be useful on its own; canonical URL points to your page.'] },
    });
  }
  for (const ch of ['bluesky', 'mastodon']) {
    const integ = ctx.fit.has(ch) ? loadIntegration(ch) : null;
    if (!integ) continue;
    // Reach is the account's real follower count (recorded when the connection is tested); an
    // unknown count is treated as no audience, so a share to nobody never outranks real work.
    const followers = Number.isFinite(Number(integ.config.followers)) ? Number(integ.config.followers) : 0;
    out.push({
      channel: ch, kind: 'social', source: 'own-channel',
      title: `Share on your ${CONNECTORS[ch].name} account`,
      url: null, target: ch,
      dedupe_key: `${ch}:share:${site.id}:${bucket(30)}`,
      details: {},
      signals: { audience: followers, audienceRef: 2000, audienceKind: 'followers', relevancePrior: 0.9, intent: 'social' },
      compliance: { risk: 0.05, notes: ['Your own account; at most one share per page per 30 days.'] },
    });
  }
  // IndexNow belongs to index-engine for the portfolio; here only when the owner adds it to the
  // site's channels. A ping is offered only for an indexable page whose words changed: dates,
  // prices and counters (digits) are ignored, so a rotating date does not count as a change.
  const robots = page.robots;
  const canonical = page.canonical ? normalizeCanon(page.canonical, site.url) : null;
  const indexable = robots !== undefined && !/noindex/.test(robots) && (!canonical || canonical === normalizeCanon(site.url, site.url));
  if (ctx.fit.has('indexnow') && indexable && loadIntegration('indexnow') && !ctx.indexnowOwner) {
    out.push({
      channel: 'indexnow', kind: 'indexing', source: 'own-channel',
      title: 'Notify search engines via IndexNow', url: null, target: site.domain,
      dedupe_key: `indexnow:${site.id}:${sha256((page.text || '').replace(/[0-9]+/g, '').replace(/\s+/g, ' ')).slice(0, 16)}`,
      details: { note: 'Submitted when page content changes.' },
      signals: { audiencePrior: 0.2, relevancePrior: 1, intent: 'indexing' },
      compliance: { risk: 0, notes: ['Requires the key file hosted on your domain.'] },
    });
  }
  return out;
}

// Channels each source can produce: a source none of whose channels fit the site is not run.
const SOURCE_CHANNELS = {
  hackernews: ['hackernews'], reddit: ['reddit'], github: ['github'], stackexchange: ['stackexchange'], web: ['web'],
  catalog: ['directory'], 'own-channels': ['devto', 'hashnode', 'bluesky', 'mastodon', 'indexnow'], 'ai-citations': ['web'],
  search: ['hackernews', 'stackexchange', 'reddit'],
};

export const SOURCES = [
  { id: 'hackernews', fn: hackerNews },
  { id: 'reddit', fn: reddit },
  { id: 'github', fn: github },
  { id: 'stackexchange', fn: stackExchange },
  { id: 'web', fn: webSearch },
  { id: 'catalog', fn: catalog },
  { id: 'own-channels', fn: ownChannels },
  { id: 'ai-citations', fn: citationGaps },
  // Last, so its Search Console context is what is kept when a thread was also found by keyword.
  { id: 'search', fn: searchDemand },
];

/** Runs every source, upserts opportunities (dedupe per site), and returns a per-source report. */
// A reply in an old thread is rarely seen, so threads expire by their own age.
export const THREAD_MAX_AGE_DAYS = { hackernews: 14, reddit: 30, stackexchange: 365 };
// Anything discovery has not re-confirmed for this long is treated as no longer eligible.
export const UNCONFIRMED_MAX_DAYS = 60;

/**
 * Retires opportunities that are no longer worth acting on. Expired ones come back as new
 * if a later discovery finds them again (their eligibility is then re-confirmed).
 */
export function expireOpportunities(siteId) {
  let n = 0;
  const ts = now();
  for (const o of q.all(`SELECT id, channel, signals, COALESCE(confirmed_at, updated_at) AS confirmed_at FROM opportunities WHERE site_id = ? AND status = 'new'`, siteId)) {
    const s = parseJson(o.signals, {});
    // Measured from the last time discovery actually saw it, not from scoring or edits.
    const sinceSeen = daysSince(o.confirmed_at);
    const limit = THREAD_MAX_AGE_DAYS[o.channel];
    let reason = null;
    if (limit && Number.isFinite(s.ageDays) && s.ageDays + sinceSeen > limit) reason = `Thread is ${Math.round(s.ageDays + sinceSeen)} days old (limit ${limit} for ${o.channel}); a reply there is rarely seen`;
    else if (sinceSeen > UNCONFIRMED_MAX_DAYS) reason = `Not re-confirmed by discovery for ${Math.round(sinceSeen)} days`;
    if (reason) {
      q.run(`UPDATE opportunities SET status = 'expired', status_reason = ?, updated_at = ? WHERE id = ? AND status = 'new'`, reason, ts, o.id);
      n++;
    }
  }
  return n;
}

export const DISCOVERY_CONCURRENCY = 4;

export async function discover(siteId, { signal, only, concurrency = DISCOVERY_CONCURRENCY } = {}) {
  const log = logger('discover', { siteId });
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const analysis = latestAnalysis(siteId);
  if (!site || !analysis) throw Object.assign(new Error('Analyze the site before discovery'), { permanent: true });
  const ctx = {
    site, a: analysis.data, page: analysis.page, signal, log, existingListings: [],
    competitors: q.all('SELECT domain, name FROM competitors WHERE site_id = ?', siteId),
    fit: channelFit(site).channels,
  };
  ctx.indexnowOwner = ctx.fit.has('indexnow') && loadIntegration('indexnow') ? (await indexnowOwner(site.domain))?.repo || null : null;
  if (ctx.indexnowOwner) log.info(`IndexNow skipped: handled by ${ctx.indexnowOwner}`);
  const report = {};
  let inserted = 0;
  const store = (src, items) => {
      if (items === null || items?.unavailable) {
        report[src.id] = { status: 'unavailable', found: 0, ...(items?.unavailable ? { error: items.unavailable } : {}) };
        return;
      }
      // A thread already past its channel's age limit would be revived only to be expired again.
      const fitting = items.filter((o) => ctx.fit.has(o.channel));
      const fresh = fitting.filter((o) => {
        const lim = THREAD_MAX_AGE_DAYS[o.channel];
        const age = (typeof o.signals === 'string' ? parseJson(o.signals, {}) : o.signals || {}).ageDays;
        return !(lim && Number.isFinite(age) && age > lim);
      });
      let added = 0;
      tx(() => {
        const ts = now();
        for (const o of fresh) {
          const exists = q.get('SELECT id FROM opportunities WHERE site_id = ? AND dedupe_key = ?', siteId, o.dedupe_key);
          q.run(
            `INSERT INTO opportunities (site_id, channel, kind, title, url, target, source, dedupe_key, details, signals, compliance, discovered_at, updated_at, confirmed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(site_id, dedupe_key) DO UPDATE SET signals = excluded.signals, details = excluded.details, compliance = excluded.compliance, updated_at = excluded.updated_at, confirmed_at = excluded.confirmed_at,
               status = CASE WHEN opportunities.status = 'expired' THEN 'new' ELSE opportunities.status END,
               status_reason = CASE WHEN opportunities.status = 'expired' THEN NULL ELSE opportunities.status_reason END`,
            siteId, o.channel, o.kind, truncate(o.title, 300), o.url, o.target, o.source, o.dedupe_key, o.details, o.signals, o.compliance, ts, ts, ts,
          );
          if (!exists) added++;
        }
      });
      inserted += added;
      report[src.id] = {
        status: 'ok', found: items.length, new: added,
        ...(fitting.length > fresh.length ? { too_old: fitting.length - fresh.length } : {}),
        ...(items.length > fitting.length ? { off_channel: items.length - fitting.length } : {}),
      };
  };
  // Sources are independent network calls, so up to DISCOVERY_CONCURRENCY run at once. Results
  // are written afterwards in SOURCES order (one transaction each), so a later source still wins
  // when two find the same thread. One failing source never stops the rest.
  const chosen = SOURCES.filter((src) => !only || only.includes(src.id));
  const queue = chosen.filter((src) => (SOURCE_CHANNELS[src.id] || []).some((c) => ctx.fit.has(c)));
  const results = new Map();
  for (const src of chosen) report[src.id] = queue.includes(src) ? { status: 'pending' } : { status: 'off', note: "None of this source's channels are in the site's channel list" };
  const timings = {};
  const runOne = async () => {
    for (let src = queue.shift(); src; src = queue.shift()) {
      if (signal?.aborted) return;
      const t0 = Date.now();
      try {
        results.set(src.id, await src.fn(ctx));
      } catch (err) {
        if (signal?.aborted) return;
        report[src.id] = { status: 'error', error: err.message };
        log.warn(`Source ${src.id} failed: ${err.message}`);
      }
      timings[src.id] = Date.now() - t0;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, runOne));
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Discovery cancelled');
  for (const src of chosen) {
    if (results.has(src.id)) store(src, results.get(src.id));
    if (timings[src.id] != null) report[src.id].ms = timings[src.id];
  }
  for (const l of ctx.existingListings) {
    q.run(`INSERT INTO backlinks (site_id, source_url, status, origin, first_seen, last_checked) VALUES (?, ?, 'live', 'discovered', ?, ?) ON CONFLICT(site_id, source_url) DO NOTHING`, siteId, l.url, now(), now());
  }
  pruneCache();
  const expired = expireOpportunities(siteId);
  log.info(`Discovery finished: ${inserted} new opportunities${expired ? `, ${expired} expired` : ''}`, { report });
  return { inserted, expired, report };
}

export const opportunityText = (o) => {
  const d = typeof o.details === 'string' ? parseJson(o.details, {}) : o.details || {};
  // Never include the search query that produced the result: it would make every hit "match".
  return [o.title, d.description, d.text, (d.tags || []).join(' ')].filter(Boolean).join(' ');
};
