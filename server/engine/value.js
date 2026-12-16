import { q, parseJson } from '../db.js';
import { clamp01 } from '../lib/text.js';

/**
 * Expected-value model. Ranks opportunities by what they are expected to produce per hour of
 * work, measured in the most valuable unit the site actually tracks:
 *   money (GA4 revenue, plus key events × the site's value per key event)
 *   → key events → sessions (when nothing better is measured).
 *
 * Starting assumptions are explicit priors (sessions a publication of each kind brings).
 * Measured GA4 outcomes per channel replace them through Bayesian shrinkage, so a channel with
 * little evidence stays near its prior and a channel with plenty of evidence follows its data.
 */

// Measurement window shared by outcomes and traffic, and how long a publication needs before
// "no traffic" means anything (GA4 lags ~1-2 days; referral traffic builds over weeks).
export const WINDOW_DAYS = 90;
export const MATURITY_DAYS = 14;

/** Prior: sessions one live publication of each kind brings over the window. Assumptions, labelled as such. */
export const PRIOR_SESSIONS = {
  discussion: 6, community: 12, launch: 40, link_submission: 15, listing: 8, publish: 15, social: 3,
  resource_page: 10, newsletter: 25, directory: 5, editorial: 30, podcast: 15,
  pin: 8, short: 5, group_post: 10, answer: 6,
};
/** Prior: minutes of human work per opportunity kind (writing, reading rules, submitting). */
export const COST_MINUTES = {
  discussion: 15, community: 25, launch: 60, link_submission: 10, listing: 20, publish: 30, social: 5,
  pin: 8, short: 30, group_post: 10, answer: 20,
  resource_page: 25, newsletter: 25, directory: 15, editorial: 60, podcast: 45,
};
export const REVIEW_MINUTES = 3; // automated channels: reading and approving a draft
const SESSION_PSEUDO = 20; // prior strength, in sessions, of the per-channel calibration ratio
const CONVERSION_PSEUDO = 60; // prior strength, in sessions, of per-channel conversion/revenue rates
const DEFAULT_CONVERSION = 0.02; // key events per session when the site has no GA4 data

export const priorSessions = (kind) => PRIOR_SESSIONS[kind] ?? 6;

// Channels whose links are usually followed (rel without nofollow/ugc/sponsored): only these can
// help a page Google has not indexed yet get discovered. Assumption, labelled in the breakdown.
export const FOLLOWED_LINK_CHANNELS = new Set(['web', 'directory', 'github']);
export const P_INDEX_HELP = 0.1;

// GA4 data older than this (latest complete day) is stale: no learning or ranking uses it.
export const GA4_STALE_DAYS = 4;

/**
 * The one GA4 gate shared by ranking and learning: a property is selected and its data is
 * current. Stale or missing data is "unavailable", never "zero traffic".
 */
export function ga4Status(siteId, nowMs = Date.now()) {
  const site = q.get('SELECT ga4_property FROM sites WHERE id = ?', siteId) || {};
  const r = q.get(`SELECT MAX(date) AS latest, MIN(date) AS first FROM metrics WHERE site_id = ? AND source = 'ga4'`, siteId) || {};
  const fresh = Boolean(r.latest) && r.latest >= new Date(nowMs - GA4_STALE_DAYS * 86400_000).toISOString().slice(0, 10);
  const status = !site.ga4_property ? 'not_connected' : !r.latest ? 'no_data' : fresh ? 'current' : 'stale';
  return { usable: status === 'current', status, latest: r.latest || null, first: r.first || null };
}

/** Share of the maturity period a publication has had, 0..1. */
export const maturity = (finishedAt, nowMs = Date.now()) => clamp01((nowMs - Date.parse(finishedAt)) / (MATURITY_DAYS * 86400_000));

/** Site-level and per-channel measurements the per-opportunity estimate draws on. */
export function loadValueModel(siteId) {
  const site = q.get('SELECT value_per_key_event, ga4_property, epc FROM sites WHERE id = ?', siteId) || {};
  const since = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString().slice(0, 10);
  const tot = q.get(
    `SELECT SUM(CASE WHEN metric = 'sessions' THEN value END) AS sessions, SUM(CASE WHEN metric = 'key_events' THEN value END) AS key_events,
            SUM(CASE WHEN metric = 'revenue' THEN value END) AS revenue, COUNT(*) AS n
     FROM metrics WHERE site_id = ? AND source = 'ga4' AND dim = '' AND date >= ?`, siteId, since,
  ) || {};
  const gs = ga4Status(siteId);
  const ga4 = gs.usable && tot.n > 0;
  const sessions = tot.sessions || 0;
  const conv = ga4 && sessions > 0 ? (tot.key_events || 0) / sessions : DEFAULT_CONVERSION;
  const revPerSession = ga4 && sessions > 0 ? (tot.revenue || 0) / sessions : 0;
  const vpk = site.value_per_key_event > 0 ? site.value_per_key_event : 0;
  // Amazon earnings per visit of the site's pages (amazon-optimization's clicks × the site's
  // earnings per click): the money a visit to a page is worth when GA4 records no revenue.
  const epc = site.epc > 0 ? site.epc : 0;
  const pv = epc ? q.get('SELECT SUM(amazon_clicks) AS c, SUM(ga_sessions) AS s FROM pages WHERE site_id = ? AND ga_sessions > 0 AND amazon_clicks IS NOT NULL', siteId) : null;
  const pageValueAvg = pv?.s > 0 ? (epc * (pv.c || 0)) / pv.s : null;
  const unit = revPerSession > 0 || vpk > 0 || pageValueAvg != null ? 'money' : ga4 && conv > 0 ? 'key_events' : 'sessions';
  const channels = Object.fromEntries(q.all('SELECT * FROM channel_stats WHERE site_id = ?', siteId).map((r) => [r.channel, r]));
  return { ga4, ga4_status: gs.status, conv, revPerSession, vpk, epc, pageValueAvg, unit, channels, portfolio: portfolioChannels(siteId) };
}

const nicheOf = (siteId) => {
  const row = q.get('SELECT data FROM analyses WHERE site_id = ? ORDER BY id DESC LIMIT 1', siteId);
  return String(parseJson(row?.data, {})?.niche || '').toLowerCase().trim();
};
// How much another site's evidence counts: fully in the same niche, partly otherwise.
export const SAME_NICHE_WEIGHT = 1;
export const OTHER_NICHE_WEIGHT = 0.35;

/**
 * What each channel did on the owner's other sites, weighted by niche similarity. Sessions
 * count only from sites whose GA4 data is current; publish success counts from every site.
 * Used as the starting point for a channel this site has little evidence for.
 */
export function portfolioChannels(siteId) {
  const niche = nicheOf(siteId);
  const out = {};
  const rows = q.all('SELECT * FROM channel_stats WHERE site_id != ?', siteId);
  const ga4ok = new Map();
  const nicheW = new Map();
  for (const r of rows) {
    if (!ga4ok.has(r.site_id)) {
      ga4ok.set(r.site_id, ga4Status(r.site_id).usable);
      const n = nicheOf(r.site_id);
      nicheW.set(r.site_id, niche && n === niche ? SAME_NICHE_WEIGHT : OTHER_NICHE_WEIGHT);
    }
    const w = nicheW.get(r.site_id);
    const c = (out[r.channel] ||= { sites: 0, attempts: 0, published: 0, sessions: 0, prior_sessions: 0, exposure: 0, key_events: 0, revenue: 0 });
    c.sites++;
    c.attempts += w * (r.attempts || 0);
    c.published += w * (r.published || 0);
    if (ga4ok.get(r.site_id)) {
      c.sessions += w * (r.sessions || 0);
      c.prior_sessions += w * (r.prior_sessions || 0);
      c.exposure += w * (r.exposure || 0);
      c.key_events += w * (r.key_events || 0);
      c.revenue += w * (r.revenue || 0);
    }
  }
  return out;
}

/**
 * Expected value of one opportunity.
 * @param o opportunity row
 * @param factors heuristic factors from scoreOpportunity (relevance, traffic, ...)
 * @param model loadValueModel(siteId)
 * @param automated whether a connector publishes it (only a review is needed)
 */
export function expectedValue(o, factors, model, automated) {
  const kind = o.kind;
  const page = parseJson(o.signals, {})?.page || {};
  const base = priorSessions(kind);
  // How this opportunity compares to a typical one of its kind: relevance and reach.
  const relevanceRatio = (factors.relevance ?? 0.6) / 0.6;
  const KIND_REF = 0.5; // traffic factor of a typical opportunity, see score.js
  const reachRatio = (factors.traffic ?? KIND_REF) / KIND_REF;
  // No reach at all (an own account with no followers) means no visits, not a floor of 10%.
  const multiplier = factors.traffic === 0 ? 0 : Math.min(3, Math.max(0.1, relevanceRatio * reachRatio));

  const st = model.channels[o.channel];
  // Two-level shrinkage. The channel's record across the owner's other sites (niche-weighted)
  // moves the prior; this site's own matured posts then move it further, and take over as
  // they accumulate.
  const pf = model.portfolio?.[o.channel];
  const pfCal = pf && pf.prior_sessions > 0 ? (SESSION_PSEUDO + pf.sessions) / (SESSION_PSEUDO + pf.prior_sessions) : 1;
  const expected = st?.prior_sessions || 0;
  const observed = model.ga4 ? st?.sessions || 0 : 0;
  const calibration = model.ga4 && expected > 0 ? (SESSION_PSEUDO * pfCal + observed) / (SESSION_PSEUDO + expected) : pfCal;
  const exposure = model.ga4 ? st?.exposure || 0 : 0;
  const pfExposure = pf?.exposure || 0;
  // Evidence from other sites is worth less than this site's own.
  const confidence = Math.round(100 * ((exposure + 0.5 * pfExposure) / (exposure + 0.5 * pfExposure + 5))) / 100;

  const sessions = base * multiplier * calibration;
  const chSessions = model.ga4 ? st?.sessions || 0 : 0;
  // Conversion rates shrink towards the channel's rate on your other sites (itself shrunk
  // towards this site's overall rate), then towards this site's own channel record.
  const pfSessions = pf?.sessions || 0;
  const convBase = pfSessions > 0 ? ((pf.key_events || 0) + CONVERSION_PSEUDO * model.conv) / (pfSessions + CONVERSION_PSEUDO) : model.conv;
  const revBase = pfSessions > 0 ? ((pf.revenue || 0) + CONVERSION_PSEUDO * model.revPerSession) / (pfSessions + CONVERSION_PSEUDO) : model.revPerSession;
  const conv = (((model.ga4 ? st?.key_events || 0 : 0) + CONVERSION_PSEUDO * convBase) / (chSessions + CONVERSION_PSEUDO));
  const revPer = (((model.ga4 ? st?.revenue || 0 : 0) + CONVERSION_PSEUDO * revBase) / (chSessions + CONVERSION_PSEUDO));
  const keyEvents = sessions * conv;
  // A visit to the promoted page is worth that page's measured earnings per visit when known;
  // otherwise the site's GA4 revenue per session, else its average Amazon earnings per visit.
  const pageVpv = Number.isFinite(page.value_per_visit) ? page.value_per_visit : null;
  const moneyPerSession = pageVpv ?? (revPer > 0 ? revPer : model.pageValueAvg ?? 0);
  const revenue = sessions * moneyPerSession;
  const pPrior = pf && pf.attempts > 0 ? (1 + pf.published) / (2 + pf.attempts) : automated ? 0.85 : 0.7;
  const pSuccess = st && st.attempts ? (2 * pPrior + st.published) / (2 + st.attempts) : pPrior;
  // Where GA4 records revenue, purchases are usually key events too: adding a value per key
  // event on top would count the same sale twice, so the set value applies only without revenue.
  const value = model.unit === 'money' ? revenue + (model.revPerSession > 0 || pageVpv != null || model.pageValueAvg != null ? 0 : keyEvents * model.vpk) : model.unit === 'key_events' ? keyEvents : sessions;
  // A page Google has not indexed can be helped by a followed link from an indexed page. Shown
  // as indexed-page-days (an assumption, not money), never added to the value.
  const indexHelp = page.index_state === 'not_indexed' && FOLLOWED_LINK_CHANNELS.has(o.channel) ? P_INDEX_HELP : 0;
  const costMinutes = automated ? REVIEW_MINUTES : COST_MINUTES[kind] ?? 20;
  const ev = pSuccess * value;
  const r = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
  return {
    unit: model.unit,
    objective: 'referral',
    value: r(ev, 3),
    per_hour: r(ev / (costMinutes / 60), 3),
    sessions: r(pSuccess * sessions, 1),
    key_events: r(pSuccess * keyEvents, 3),
    revenue: r(pSuccess * revenue, 2),
    p_success: r(pSuccess),
    cost_minutes: costMinutes,
    page_value: pageVpv != null ? { per_visit: r(pageVpv, 4), basis: 'page' } : moneyPerSession > 0 && model.unit === 'money' ? { per_visit: r(moneyPerSession, 4), basis: revPer > 0 ? 'site_ga4' : 'site_amazon' } : null,
    index_state: page.index_state || null,
    indexed_page_days: indexHelp ? r(pSuccess * indexHelp * WINDOW_DAYS, 1) : 0,
    confidence,
    basis: exposure > 0 ? 'measured' : pfExposure > 0 ? 'portfolio' : 'prior',
    evidence: exposure > 0
      ? `${o.channel}: ${observed} sessions measured vs ${r(expected, 0)} predicted (×${r(calibration)}) over ${r(exposure, 1)} matured posts`
      : pfExposure > 0 ? `${o.channel} on your other sites: ${r(pf.sessions, 0)} sessions vs ${r(pf.prior_sessions, 0)} predicted (×${r(pfCal)}, niche-weighted) — no matured posts on this site yet`
        : model.ga4 ? `No matured ${o.channel} posts yet — prior of ${base} sessions per ${kind}` : `GA4 not connected — prior of ${base} sessions per ${kind}`,
  };
}

/** Value-per-hour mapped to 0..100 against a reference (the owner's value bar; 50 = exactly at the bar). */
export function valueScore(perHour, median) {
  if (!(median > 0)) return perHour > 0 ? 100 : 0;
  return 100 * (perHour / (perHour + median));
}

/**
 * Final ranking. With no measurements the heuristic score leads and value-per-hour (priors and
 * effort) contributes a third; as measured evidence accumulates the measured value takes over.
 */
export function priorityOf(score, ev, median, risk, riskPenalty) {
  const w = 0.35 + 0.5 * ev.confidence;
  const vs = valueScore(ev.per_hour, median) * (1 - riskPenalty * clamp01(risk));
  return Math.round(10 * ((1 - w) * score + w * vs)) / 10;
}

export function median(xs) {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export const parseValue = (v) => parseJson(v, null);
