import { q, now, parseJson, tx } from '../db.js';
import { getSettings } from '../settings.js';
import { topicalRelevance, logScale, clamp01 } from '../lib/text.js';
import { latestAnalysis } from './analyze.js';
import { opportunityText } from './discover.js';
import { loadValueModel, expectedValue, priorityOf, median } from './value.js';
import { EXECUTABLE } from './actions.js';
import { loadIntegration } from '../integrations.js';

/**
 * Platform priors (0..1). These are explicit starting assumptions, shown in every score
 * breakdown as "prior"; measured channel performance and measured AI-citation shares
 * replace them as evidence accumulates.
 */
export const CHANNEL_PRIORS = {
  reddit: { ai: 0.85, credibility: 0.65, ease: 0.5 },
  hackernews: { ai: 0.7, credibility: 0.85, ease: 0.6 },
  stackexchange: { ai: 0.8, credibility: 0.85, ease: 0.45 },
  github: { ai: 0.7, credibility: 0.8, ease: 0.55 },
  devto: { ai: 0.55, credibility: 0.65, ease: 0.95 },
  hashnode: { ai: 0.45, credibility: 0.6, ease: 0.95 },
  bluesky: { ai: 0.2, credibility: 0.5, ease: 1 },
  mastodon: { ai: 0.15, credibility: 0.5, ease: 1 },
  indexnow: { ai: 0.1, credibility: 1, ease: 1 },
  directory: { ai: 0.45, credibility: 0.6, ease: 0.6 },
  web: { ai: 0.5, credibility: 0.55, ease: 0.3 },
};

const CHANNEL_DOMAINS = {
  reddit: ['reddit.com'], hackernews: ['news.ycombinator.com'], stackexchange: ['stackoverflow.com', 'stackexchange.com', 'superuser.com', 'serverfault.com'],
  github: ['github.com'], devto: ['dev.to'], hashnode: ['hashnode.com', 'hashnode.dev'], bluesky: ['bsky.app'], mastodon: [],
};

const KIND_TRAFFIC = { discussion: 0.6, community: 0.7, launch: 0.9, link_submission: 0.7, listing: 0.55, publish: 0.6, social: 0.35, indexing: 0.25, resource_page: 0.5, newsletter: 0.6, directory: 0.4, editorial: 0.55, podcast: 0.5 };
const INTENT_CONVERSION = { recommendation: 0.9, question: 0.65, launch: 0.6, listing: 0.6, community: 0.5, publish: 0.5, discussion: 0.45, social: 0.4, newsletter: 0.55, resource_page: 0.5, editorial: 0.45, podcast: 0.45, directory: 0.5, indexing: 0.3 };
const COMMERCIAL_TYPES = new Set(['saas', 'tool', 'app', 'ecommerce', 'service']);

/** Share of AI-assistant citations (from visibility runs) that land on each channel's domains. */
export function measuredCitationShare(siteId) {
  const rows = q.all('SELECT cited_domains FROM visibility_runs WHERE site_id = ? AND created_at > ?', siteId, new Date(Date.now() - 60 * 86400_000).toISOString());
  const counts = {};
  let total = 0;
  for (const r of rows) {
    for (const [d, n] of Object.entries(parseJson(r.cited_domains, {}))) {
      counts[d] = (counts[d] || 0) + n;
      total += n;
    }
  }
  if (total < 10) return null;
  const share = {};
  for (const [ch, domains] of Object.entries(CHANNEL_DOMAINS)) {
    const n = Object.entries(counts).filter(([d]) => domains.some((x) => d === x || d.endsWith(`.${x}`))).reduce((s, [, v]) => s + v, 0);
    share[ch] = { share: n / total, n, total };
  }
  return share;
}

// Factors that count toward the score. Audience is already inside traffic; ease (cheap is not
// valuable) and AI-citation priors (samples too small to rank on) are shown but not scored.
const SCORED = new Set(['relevance', 'traffic', 'credibility', 'conversion', 'historical']);

export function scoreOpportunity(o, ctx) {
  const s = ctx.settings.scoring;
  const signals = parseJson(o.signals, {});
  const compliance = parseJson(o.compliance, {});
  const prior = CHANNEL_PRIORS[o.channel] || { ai: 0.4, credibility: 0.5, ease: 0.4 };
  const a = ctx.analysis;
  const evidence = {};

  // relevance — measured overlap with the site's key terms, or the source's stated prior
  const brand = a.name && a.name.trim().length >= 3 && a.name.length <= 40 ? [a.name] : [];
  const core = [...brand, ...(a.keywords || []).slice(0, 3), ...(a.topics || []).slice(0, 2)];
  const terms = [...(a.keywords || []).slice(0, 15), ...(a.topics || []), ...(a.entities || []).slice(0, 5)];
  let relevance;
  // A stated prior is accepted only where the owner chose the channel for this site (own
  // accounts, listing sites): the channel list is the relevance check there. Everything found
  // in the wild is measured against the site's terms.
  const priorOk = signals.relevancePrior != null && ['own-channel', 'catalog'].includes(o.source);
  if (priorOk) {
    relevance = signals.relevancePrior;
    evidence.relevance = "prior (a channel in this site's channel list)";
  } else {
    const rel = topicalRelevance(opportunityText(o), { core, terms });
    relevance = rel.relevance;
    evidence.relevance = rel.onTopic ? `matched ${rel.matched.slice(0, 5).join(', ')}` : rel.matched.length ? `only a generic term matched (${rel.matched[0]})` : 'no site term matched';
    if (rel.onTopic && o.kind === 'discussion' && !topicalRelevance(o.title, { core, terms }).onTopic) {
      relevance *= 0.5;
      evidence.relevance += ' (in the text only, not the title)';
    }
    // A Search Console query the site already ranks for is proven relevance: judge the thread
    // against that query's own words as well, and keep whichever match is stronger.
    const sq = parseJson(o.details, {}).search_query;
    if (sq?.query) {
      const words = sq.query.split(/\s+/).filter((w) => w.length >= 3);
      const qr = topicalRelevance(o.title || '', { core: [sq.query], terms: words });
      if (qr.onTopic && qr.relevance > relevance) {
        relevance = qr.relevance;
        evidence.relevance = `title matches your search query "${sq.query}" (${qr.matched.slice(0, 4).join(', ')})`;
      }
    }
  }

  // audience — measured size where the platform exposes it
  let audience;
  if (signals.audience != null) {
    audience = signals.audience > 0 ? logScale(signals.audience, signals.audienceRef || 1000) : 0;
    evidence.audience = `${signals.audience} (${signals.audienceKind === 'followers' ? 'followers' : o.channel === 'reddit' && o.kind === 'community' ? 'subscribers' : o.channel === 'github' ? 'stars' : 'points/score'})`;
  } else {
    audience = signals.audiencePrior ?? 0.35;
    evidence.audience = 'prior';
  }

  const fresh = signals.ageDays != null && ['discussion'].includes(o.kind) ? Math.exp(-signals.ageDays / 7) : 1;
  // Your own account reaches its followers and no one else: no followers, no traffic.
  const reach = signals.audienceKind === 'followers' ? audience : 0.4 + 0.6 * audience;
  const traffic = clamp01((KIND_TRAFFIC[o.kind] ?? 0.4) * reach * (0.3 + 0.7 * fresh));
  if (fresh < 1) evidence.traffic = `freshness ${(fresh * 100).toFixed(0)}%`;

  const credibility = signals.credibilityPrior ?? prior.credibility;

  let ai = signals.aiPrior ?? prior.ai;
  const cite = ctx.citationShare?.[o.channel];
  if (cite) {
    ai = clamp01(0.5 * ai + 0.5 * Math.min(1, cite.share * 5));
    evidence.ai_citation = `${cite.n}/${cite.total} measured AI citations point at ${o.channel}`;
  }

  let conversion = INTENT_CONVERSION[signals.intent] ?? INTENT_CONVERSION[o.kind] ?? 0.4;
  if (COMMERCIAL_TYPES.has(a.site_type) && ['recommendation', 'listing', 'launch'].includes(signals.intent)) conversion = clamp01(conversion + 0.1);

  const ease = o.channel in ctx.autoChannels ? 1 : prior.ease;

  const stats = ctx.channelStats[o.channel];
  const historical = stats ? stats.historical : 0.5;
  if (stats) evidence.historical = `${stats.published}/${stats.attempts} published, ${stats.sessions} sessions`;

  const factors = { relevance, audience, traffic, credibility, ai_citation: ai, conversion, ease, historical };
  const weights = Object.fromEntries(Object.entries(s.weights).filter(([k]) => SCORED.has(k)));
  let sumW = 0;
  let raw = 0;
  for (const [k, v] of Object.entries(factors)) {
    if (!SCORED.has(k)) continue;
    raw += (weights[k] ?? 0) * v;
    sumW += weights[k] ?? 0;
  }
  raw = sumW ? raw / sumW : 0;
  const risk = clamp01(compliance.risk ?? 0.3);
  const score = Math.round(100 * clamp01(raw * (1 - s.risk_penalty * risk)));
  const round = (x) => Math.round(x * 100) / 100;
  return {
    score,
    breakdown: { factors: Object.fromEntries(Object.entries(factors).map(([k, v]) => [k, round(v)])), risk: round(risk), weights, evidence, raw: round(raw) },
    blocked: risk >= s.block_risk,
    irrelevant: relevance < s.min_relevance,
  };
}

export function loadScoringContext(siteId) {
  const analysis = latestAnalysis(siteId);
  const settings = getSettings();
  const channelStats = Object.fromEntries(q.all('SELECT * FROM channel_stats WHERE site_id = ?', siteId).map((r) => [r.channel, r]));
  const autoChannels = Object.fromEntries(Object.entries(settings.approval).filter(([, m]) => m === 'auto'));
  return { analysis: analysis?.data || {}, settings, channelStats, autoChannels, citationShare: measuredCitationShare(siteId), valueModel: loadValueModel(siteId) };
}

/** Heuristic score plus expected value per hour, blended into the priority used for ranking. */
export function rankOpportunities(rows, ctx) {
  const connected = {};
  const scored = rows.map((o) => {
    const r = scoreOpportunity(o, ctx);
    // Published by a connected integration: the human cost is reviewing the draft.
    const conn = EXECUTABLE[`${o.channel}:${o.kind}`];
    if (conn && !(conn in connected)) connected[conn] = Boolean(loadIntegration(conn));
    const automated = Boolean(conn && connected[conn]);
    const ev = expectedValue(o, r.breakdown.factors, ctx.valueModel, automated);
    return { o, r, ev };
  });
  // Reference point: the owner's absolute value bar for the site's unit, not the median of
  // whatever happens to be open (that would always put half of a worthless queue "above average").
  const bar = ctx.settings.value_bar?.[ctx.valueModel.unit];
  const ref = bar > 0 ? bar : median(scored.filter((x) => x.o.status === 'new' && !x.r.blocked && !x.r.irrelevant && x.ev.objective === 'referral').map((x) => x.ev.per_hour));
  for (const x of scored) x.priority = priorityOf(x.r.score, x.ev, ref, x.r.breakdown.risk, ctx.settings.scoring.risk_penalty);
  return scored;
}

/** Rescores open opportunities. New ones that are non-compliant or off-topic are set aside with a reason. */
export function scoreSite(siteId) {
  const ctx = loadScoringContext(siteId);
  // Dismissed opportunities are not candidates for anything, so they are not rescored.
  const rows = q.all(`SELECT * FROM opportunities WHERE site_id = ? AND status IN ('new', 'blocked')`, siteId);
  let scored = 0;
  let unchanged = 0;
  const ranked = rankOpportunities(rows, ctx);
  tx(() => {
    for (const { o, r, ev, priority } of ranked) {
      let status = o.status;
      let reason = o.status_reason;
      if (o.status === 'new' && r.blocked) {
        status = 'blocked';
        reason = 'Compliance risk too high (platform rules restrict self-promotion)';
      } else if (o.status === 'new' && r.irrelevant) {
        status = 'dismissed';
        reason = 'Low topical relevance';
      }
      // Scoring is not a confirmation that the opportunity still exists (confirmed_at), and it
      // only counts as a modification (updated_at) when it changes the status.
      // Written only when something changed: a rescore that reproduces the stored result
      // costs no database write.
      const bd = JSON.stringify(r.breakdown);
      const evs = JSON.stringify(ev);
      if (o.score === r.score && o.priority === priority && o.status === status && o.score_breakdown === bd && o.expected_value === evs) {
        unchanged++;
        continue;
      }
      const ts = now();
      q.run('UPDATE opportunities SET score = ?, score_breakdown = ?, priority = ?, expected_value = ?, status = ?, status_reason = ?, scored_at = ?, updated_at = ? WHERE id = ?',
        r.score, bd, priority, evs, status, reason, ts, status !== o.status ? ts : o.updated_at, o.id);
      scored++;
    }
  });
  return { scored, unchanged };
}
