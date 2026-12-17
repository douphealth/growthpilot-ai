import { q, now, parseJson, tx } from '../db.js';
import { config } from '../config.js';
import { http, getJson } from '../lib/http.js';
import { domainOf, truncate, daysSince, plainText } from '../lib/text.js';
import { loadIntegration } from '../integrations.js';
import { CONNECTORS } from '../connectors/index.js';
import { PLATFORMS } from './catalog.js';
import { latestAnalysis } from './analyze.js';
import { logger } from '../lib/log.js';
import { channelFit } from './fit.js';
import { searchDemand, strikingDistance } from './demand.js';
import { getChannelSettings } from './channels.js';
import { tokenize } from '../lib/text.js';
import crypto from 'node:crypto';
import { vetWebPage } from './vet.js';
import { loadPageIndex, pickTargetPage, pageInfo } from './pages.js';
import { cachedJson, cachedText, dayStart, pruneCache, recentlyRefused, markRefused } from '../lib/cache.js';

const RECOMMEND_RE = /\b(recommend|recommendation|alternative|alternatives|looking for|best (tool|way|app|resource)|any (good|tools?)|suggest|which (tool|app|service)|what do you use|how do (i|you))\b/i;
const SELF_PROMO_BAN_RE = /(no|don't|do not|zero)[^.]{0,40}(self[- ]?promo|promotion|advertis|spam|marketing|links to your own)/i;
const SELF_PROMO_LIMIT_RE = /(self[- ]?promo|promotion|advertis)[^.]{0,80}(only|limit|ratio|10%|9:1|once|weekly|thread|megathread|saturday|sunday)/i;
const BIG_PLATFORMS = /(^|\.)(youtube|facebook|twitter|x|instagram|tiktok|linkedin|pinterest|amazon|wikipedia|reddit|quora|google|apple|microsoft)\.[a-z.]+$/i;

const bucket = (days) => Math.floor(Date.now() / (days * 86400_000));

/**
 * Own channels share one specific page at a time: the best earner (then the most-clicked)
 * this channel has not been offered yet. Without an inventory it is the home page, once per
 * `days`.
 */
function ownPage(ctx, prefix, days) {
  const taken = new Set(q.all('SELECT dedupe_key FROM opportunities WHERE site_id = ? AND dedupe_key LIKE ?', ctx.site.id, `${prefix}:%`).map((r) => r.dedupe_key));
  const ranked = [...(ctx.pageIndex?.pages || [])].sort((x, y) => (y.value || 0) - (x.value || 0) || (y.gsc_clicks || 0) - (x.gsc_clicks || 0) || (y.amazon_clicks || 0) - (x.amazon_clicks || 0));
  for (const p of ranked) {
    const key = `${prefix}:${p.url_key}:${bucket(days)}`;
    if (!taken.has(key) && !taken.has(`${prefix}:${p.url_key}`)) return { url: p.url, title: p.title, key, page: p };
  }
  if (ranked.length) return null; // every page has had its turn in this window
  return { url: ctx.site.url, title: ctx.page.title, key: `${prefix}:home:${bucket(days)}`, page: null };
}

/**
 * Points each opportunity at the page it should promote and records what is known about that
 * page. Returns false for an opportunity whose page must not be promoted (noindex, redirect,
 * error, canonical elsewhere).
 */
const WHOLE_SITE = (o) => (o.channel === 'directory' && o.kind === 'listing') || (o.channel === 'hackernews' && o.kind === 'launch');

export function annotateTarget(o, ctx) {
  const details = typeof o.details === 'string' ? parseJson(o.details, {}) : { ...(o.details || {}) };
  const signals = typeof o.signals === 'string' ? parseJson(o.signals, {}) : { ...(o.signals || {}) };
  if (WHOLE_SITE(o) && !details.target_page) {
    // A launch post or a directory listing presents the whole site, so it links the home page.
    details.target_match = { how: 'home', note: 'A launch or listing presents the whole site' };
  } else if (details.target_page) {
    const info = pageInfo(ctx.site.id, details.target_page);
    if (info?.index_state === 'blocked') return false;
    details.target_match = details.target_match || { how: details.search_query ? 'search' : 'chosen' };
    if (info) signals.page = { index_state: info.index_state, value_per_visit: info.value_per_visit };
  } else {
    const pick = pickTargetPage(ctx.pageIndex, [o.title, details.description, details.text, (details.tags || []).join(' ')].filter(Boolean).join(' '));
    if (pick) {
      details.target_page = pick.page.url;
      details.target_match = { how: 'matched', shared: pick.shared, share: Math.round(pick.share * 100) / 100, title: pick.page.title };
      signals.page = { index_state: pick.page.index_state, value_per_visit: pick.page.value };
    } else {
      details.target_match = { how: 'home', note: ctx.pageIndex?.pages.length ? 'No page matched this topic closely enough' : 'No page inventory yet' };
    }
  }
  o.details = details;
  o.signals = signals;
  return true;
}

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
  // Rules are read from each community's rules text, for communities and for threads alike.
  const rulesBySub = new Map();
  const readRules = async (name) => {
    const key = name.toLowerCase();
    if (rulesBySub.has(key)) return rulesBySub.get(key);
    let rules = [];
    try {
      const r = await api.get(cfg, `/r/${name}/about/rules`, signal);
      rules = (r.rules || []).map((x) => `${x.short_name}: ${truncate(x.description || '', 300)}`);
    } catch (err) {
      log.debug(`Could not read rules for r/${name}: ${err.message}`);
    }
    const text = rules.join('\n');
    const v = { rules, banned: SELF_PROMO_BAN_RE.test(text), limited: SELF_PROMO_LIMIT_RE.test(text) };
    rulesBySub.set(key, v);
    return v;
  };
  // Active members say more about whether anyone will read a reply than total subscribers.
  const reach = (s) => (s.active_user_count || s.accounts_active || 0) * 50 || s.subscribers || 0;
  const ranked = [...subs.values()].sort((x, y) => reach(y) - reach(x)).slice(0, 8);
  for (const s of ranked) {
    const { rules, banned, limited } = await readRules(s.display_name);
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
        ...(limited && !banned ? { self_promo: 'limited' } : {}),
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
      const rr = await readRules(p.subreddit);
      out.push({
        channel: 'reddit', kind: 'discussion', source: 'reddit-api',
        title: p.title, url: `https://www.reddit.com${p.permalink}`, target: `r/${p.subreddit}`,
        dedupe_key: `reddit:post:${p.id}`,
        details: { subreddit: p.subreddit, text: truncate(p.selftext || '', 1500), created_utc: p.created_utc, matched_keyword: kw },
        signals: { audience: p.score + p.num_comments * 2, audienceRef: 400, comments: p.num_comments, ageDays: daysSince(p.created_utc * 1000), intent: intentOf(`${p.title} ${p.selftext || ''}`) },
        compliance: {
          risk: rr.banned ? 0.92 : rr.limited ? 0.6 : 0.5,
          rules_status: rr.banned ? 'prohibits' : rr.rules.length ? 'known' : 'unknown',
          ...(rr.limited && !rr.banned ? { self_promo: 'limited' } : {}),
          rules: rr.rules,
          notes: [rr.limited ? 'r/' + p.subreddit + ' restricts self-promotion: answer without your link.' : 'Reply only if you can genuinely answer the question; disclose that you made the site.'],
        },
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
      if (lower.includes(site.domain)) continue; // already listed there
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

// Resource pages and "write for us" editorial pitches are link prospecting, which
// backlink-command-center owns for the portfolio: it keeps the one-contact-per-publisher
// cooldown and the opt-out list that GrowthPilot cannot see, so GrowthPilot does not look for them.
export const BACKLINK_ENGINE_KINDS = new Set(['resource_page', 'editorial']);
const WEB_QUERIES = [
  { kind: 'newsletter', q: (a) => `${a.niche} newsletter`, risk: 0.25 },
  { kind: 'directory', q: (a) => `${a.niche} directory "submit"`, risk: 0.2 },
  { kind: 'podcast', q: (a) => `${a.niche} podcast "be a guest"`, risk: 0.25 },
];

async function webSearch(ctx) {
  const integ = loadIntegration('brave');
  if (!integ) return null;
  const { a, site, signal, competitors, log } = ctx;
  const out = [];
  const seenDomains = new Set([site.domain, ...competitors.map((c) => c.domain)]);
  // Several keywords, not only the first, so resource pages match the site's real topics.
  const kws = (a.keywords || []).slice(0, 3);
  const queries = WEB_QUERIES.flatMap((wq) => (wq.kind === 'resource_page' ? kws.map((k) => ({ ...wq, q: () => wq.q({ ...a, keywords: [k] }) })) : [wq]));
  const hits = [];
  for (const wq of queries) {
    const results = await CONNECTORS.brave.search(integ.config, wq.q(a), { count: 10, signal });
    for (const r of results.slice(0, 4)) {
      const d = domainOf(r.url);
      if (!d || seenDomains.has(d) || BIG_PLATFORMS.test(d)) continue;
      seenDomains.add(d);
      hits.push({ wq, r, d });
    }
  }
  // Each page is read before it is queued: it must load, be indexable and have a contact.
  const vetted = [];
  for (let i = 0; i < hits.length; i += 4) vetted.push(...await Promise.all(hits.slice(i, i + 4).map(async (h) => ({ ...h, vet: await vetWebPage(h.r.url, h.wq.kind, { signal }) }))));
  const rejected = vetted.filter((h) => !h.vet.ok).length;
  if (rejected) log.info(`Web search: ${rejected} of ${vetted.length} results dropped after reading the page (no contact, noindex, unreachable or not a real list)`);
  for (const { wq, r, d, vet } of vetted) {
    if (!vet.ok) continue;
    {
      out.push({
        channel: 'web', kind: wq.kind, source: 'brave-search',
        title: r.title, url: r.url, target: d,
        dedupe_key: `web:${wq.kind}:${d}`,
        details: { description: truncate(plainText(r.description), 400), query: wq.q(a), age: r.age, contact: vet.contact, outbound_sites: vet.outbound },
        signals: { audiencePrior: 0.4, intent: wq.kind },
        compliance: { risk: wq.risk, notes: ['Personal, relevant outreach only; one follow-up at most; honour opt-outs.'] },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- native formats
// Pinterest, short video, Facebook groups and Quora reach the audiences of content sites.
// GrowthPilot never posts there: it prepares the work (manual tasks, a pin export).

const overlap = (a, b) => {
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n;
};
const shortHash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 12);

/** Pages worth sharing natively, best earners first, then the most clicked. */
const rankedPages = (ctx) => [...(ctx.pageIndex?.pages || [])].sort((x, y) => (y.value || 0) - (x.value || 0) || (y.gsc_clicks || 0) - (x.gsc_clicks || 0) || (y.amazon_clicks || 0) - (x.amazon_clicks || 0));

export const NATIVE_PER_RUN = { pinterest: 3, shorts: 2, quora: 4 };

async function native(ctx) {
  const { site, a, signal, fit } = ctx;
  const out = [];
  const pages = rankedPages(ctx);
  if (fit.has('pinterest')) {
    const cfg = getChannelSettings(site.id, 'pinterest');
    const stem = (w) => w.replace(/(ies)$/, 'y').replace(/(?<=[^s])s$/, '');
    const boards = cfg.boards.map((b) => ({ ...b, tokens: new Set(tokenize(`${b.name} ${b.keywords}`).map(stem)) }));
    // A pin goes on the board that shares the most words with it; none matching, you choose.
    const boardFor = (text) => {
      const t = new Set(tokenize(text).map(stem));
      let best = null;
      for (const b of boards) {
        const n = overlap(b.tokens, t);
        if (n && (!best || n > best.n)) best = { name: b.name, n };
      }
      return best?.name || '';
    };
    const pin = (url, title, phrase, why) => ({
      channel: 'pinterest', kind: 'pin', source: 'own-channel',
      title: `Pin "${truncate(phrase || title || url, 90)}"`, url: null, target: 'pinterest',
      dedupe_key: `pin:${site.id}:${shortHash(`${url}|${phrase || ''}`)}:${bucket(90)}`,
      details: { target_page: url, board: boardFor(`${title} ${phrase || ''}`), search_phrase: phrase || null, why },
      signals: { audience: cfg.followers, audienceRef: 10000, audienceKind: 'followers', relevancePrior: 0.85, intent: 'pin' },
      compliance: { risk: 0.05, notes: ['Your own Pinterest account. One pin per page per board; describe the page honestly and say when it has affiliate links.'] },
    });
    // Search Console queries the page almost ranks for are the words people search on
    // Pinterest too: pin the ranking page with that wording.
    let n = 0;
    for (const sq of site.gsc_property ? strikingDistance(site.id, { limit: 10 }) : []) {
      if (n >= NATIVE_PER_RUN.pinterest) break;
      out.push(pin(sq.page, sq.query, sq.query, `Ranks #${sq.position} for "${sq.query}" (${sq.impressions} impressions)`));
      n++;
    }
    for (const p of pages) {
      if (n >= NATIVE_PER_RUN.pinterest) break;
      out.push(pin(p.url, p.title, null, p.value ? 'One of your best-earning pages' : 'One of your most-visited pages'));
      n++;
    }
  }
  if (fit.has('shorts')) {
    const cfg = getChannelSettings(site.id, 'shorts');
    for (const p of pages.slice(0, NATIVE_PER_RUN.shorts)) {
      out.push({
        channel: 'shorts', kind: 'short', source: 'own-channel',
        title: `Short video: "${truncate(p.title || p.url, 80)}"`, url: null, target: 'shorts',
        dedupe_key: `short:${site.id}:${shortHash(p.url_key)}:${bucket(30)}`,
        details: { target_page: p.url, platforms: cfg.platforms },
        signals: { audience: cfg.followers, audienceRef: 5000, audienceKind: 'followers', relevancePrior: 0.8, intent: 'short' },
        compliance: { risk: 0.05, notes: ['Your own accounts. A dilemma hook from the page\'s topic, facts from the page only; the link goes in your profile.'] },
      });
    }
  }
  if (fit.has('facebook')) {
    for (const g of getChannelSettings(site.id, 'facebook').groups) {
      const pick = pickTargetPage(ctx.pageIndex, `${g.name} ${g.rules}`) || (pages[0] ? { page: pages[0] } : null);
      const rulesStatus = g.self_promo === 'prohibited' ? 'prohibits' : g.self_promo === 'unknown' ? 'unknown' : null;
      out.push({
        channel: 'facebook', kind: 'group_post', source: 'own-channel',
        title: `Post in "${truncate(g.name, 80)}"`, url: g.url, target: `facebook:${g.url}`,
        dedupe_key: `fb:${site.id}:${shortHash(g.url)}:${bucket(g.every_days)}`,
        details: { group: g.name, target_page: pick?.page.url || site.url, links_allowed: g.links_allowed, rules_text: g.rules },
        signals: { audience: g.members, audienceRef: 50000, relevancePrior: 0.75, intent: 'group_post' },
        compliance: {
          risk: g.self_promo === 'limited' ? 0.4 : 0.25,
          rules: g.rules ? g.rules.split(/\n+/).map((r) => r.trim()).filter(Boolean).slice(0, 15) : [],
          ...(rulesStatus ? { rules_status: rulesStatus } : {}),
          ...(g.links_allowed ? {} : { no_links: true }),
          ...(g.self_promo === 'limited' ? { self_promo: 'limited' } : {}),
          notes: [`Engagement first: a question members care about. ${g.links_allowed ? 'Link in the first comment, with an ownership line.' : 'This group does not allow links: no link.'} At most once every ${g.every_days} days.`],
        },
      });
    }
  }
  if (fit.has('quora')) {
    const integ = loadIntegration('brave');
    if (integ) {
      const cfg = getChannelSettings(site.id, 'quora');
      const phrases = [...(site.gsc_property ? strikingDistance(site.id, { limit: 3 }).map((s) => s.query) : []), ...(a.keywords || []).slice(0, 2)].slice(0, 3);
      let n = 0;
      for (const ph of phrases) {
        const results = await CONNECTORS.brave.search(integ.config, `site:quora.com ${ph}`, { count: 10, signal });
        for (const r of results) {
          if (n >= NATIVE_PER_RUN.quora) break;
          if (domainOf(r.url) !== 'quora.com' || !/quora\.com\/[^/?#]+$/i.test(r.url.replace(/\/$/, '')) || /\/(profile|topic|spaces?)\//i.test(r.url)) continue;
          out.push({
            channel: 'quora', kind: 'answer', source: 'quora-search',
            title: r.title.replace(/\s*-\s*Quora$/i, ''), url: r.url, target: 'quora.com',
            dedupe_key: `quora:${r.url.toLowerCase()}`,
            details: { description: truncate(plainText(r.description), 400), query: ph },
            signals: { audience: cfg.followers || null, audienceRef: 2000, audienceKind: cfg.followers ? 'followers' : undefined, intent: 'question' },
            compliance: { risk: 0.35, notes: ['Answer the question fully on its own; link your page at most once and say it is yours.'] },
          });
          n++;
        }
      }
    } else if (!fit.has('pinterest') && !fit.has('shorts') && !fit.has('facebook')) {
      return { unavailable: 'Quora questions are found through web search: connect Brave Search' };
    }
  }
  return out;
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

function ownChannels(ctx) {
  const { a, site, page } = ctx;
  const out = [];
  const articleish = ['article', 'blog', 'docs'].includes(a.site_type);
  // DEV and Hashnode reach developers: only for sites whose channel list includes them (chosen
  // per site, off by default), and one platform per page (createAction enforces the other half).
  const synd = ['devto', 'hashnode'].some((ch) => ctx.fit.has(ch) && loadIntegration(ch)) && (a.technical || articleish) ? ownPage(ctx, `syndicate:${site.id}`, 90) : null;
  for (const ch of ['devto', 'hashnode']) {
    if (!synd || !ctx.fit.has(ch) || !loadIntegration(ch) || !(a.technical || articleish)) continue;
    out.push({
      channel: ch, kind: 'publish', source: 'own-channel',
      title: articleish ? `Republish "${truncate(synd.title || page.title, 80)}" on ${CONNECTORS[ch].name} with canonical link` : `Publish an original how-to article on ${CONNECTORS[ch].name}`,
      url: null, target: ch,
      // Shared by both platforms, so one page is offered to one of them per 90 days.
      dedupe_key: synd.key,
      details: { mode: articleish ? 'syndicate' : 'original', canonical: articleish ? synd.url : null, target_page: synd.url },
      signals: { audiencePrior: 0.5, relevancePrior: 0.85, intent: 'publish' },
      compliance: { risk: 0.1, notes: ['Must be useful on its own; canonical URL points to your page.'] },
    });
  }
  for (const ch of ['bluesky', 'mastodon']) {
    const integ = ctx.fit.has(ch) ? loadIntegration(ch) : null;
    if (!integ) continue;
    const share = ownPage(ctx, `${ch}:share:${site.id}`, 30);
    if (!share) continue;
    // Reach is the account's real follower count (recorded when the connection is tested); an
    // unknown count is treated as no audience, so a share to nobody never outranks real work.
    const followers = Number.isFinite(Number(integ.config.followers)) ? Number(integ.config.followers) : 0;
    out.push({
      channel: ch, kind: 'social', source: 'own-channel',
      title: `Share "${truncate(share.title || site.domain, 80)}" on your ${CONNECTORS[ch].name} account`,
      url: null, target: ch,
      dedupe_key: share.key,
      details: { target_page: share.url },
      signals: { audience: followers, audienceRef: 2000, audienceKind: 'followers', relevancePrior: 0.9, intent: 'social' },
      compliance: { risk: 0.05, notes: ['Your own account; at most one share per page per 30 days.'] },
    });
  }
  return out;
}

// Channels each source can produce: a source none of whose channels fit the site is not run.
const SOURCE_CHANNELS = {
  hackernews: ['hackernews'], reddit: ['reddit'], github: ['github'], stackexchange: ['stackexchange'], web: ['web'],
  catalog: ['directory'], 'own-channels': ['devto', 'hashnode', 'bluesky', 'mastodon'],
  search: ['hackernews', 'stackexchange', 'reddit'],
  native: ['pinterest', 'shorts', 'facebook', 'quora'],
};

export const SOURCES = [
  { id: 'hackernews', fn: hackerNews },
  { id: 'reddit', fn: reddit },
  { id: 'github', fn: github },
  { id: 'stackexchange', fn: stackExchange },
  { id: 'web', fn: webSearch },
  { id: 'catalog', fn: catalog },
  { id: 'own-channels', fn: ownChannels },
  { id: 'native', fn: native },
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
    site, a: analysis.data, page: analysis.page, signal, log,
    competitors: q.all('SELECT domain, name FROM competitors WHERE site_id = ?', siteId),
    fit: channelFit(site).channels,
    pageIndex: loadPageIndex(siteId),
  };
  const report = {};
  let inserted = 0;
  const store = (src, items) => {
      if (items === null || items?.unavailable) {
        report[src.id] = { status: 'unavailable', found: 0, ...(items?.unavailable ? { error: items.unavailable } : {}) };
        return;
      }
      // A thread already past its channel's age limit would be revived only to be expired again.
      const onChannel = items.filter((o) => ctx.fit.has(o.channel));
      // Each opportunity promotes a specific page; one whose page must not be promoted is dropped.
      const fitting = onChannel.filter((o) => annotateTarget(o, ctx));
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
        ...(items.length > onChannel.length ? { off_channel: items.length - onChannel.length } : {}),
        ...(onChannel.length > fitting.length ? { unpromotable_page: onChannel.length - fitting.length } : {}),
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
