import { q, meta, parseJson, now } from '../db.js';

const DAY_MS = 86400_000;
export const dateKey = (offset = 0, clock = Date.now()) => new Date(clock - offset * DAY_MS).toISOString().slice(0, 10);
const validDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const coverageKey = (siteId) => 'ga4_coverage:' + siteId;

/** Stored only after every report/page succeeds. Historical rows without provenance are not evidence of zero. */
export function ga4Coverage(siteId) {
  const property = q.get('SELECT ga4_property FROM sites WHERE id = ?', siteId)?.ga4_property;
  const stored = parseJson(meta.get(coverageKey(siteId)), {});
  return property && stored.property === property
    ? { property, dates: stored.dates || {}, synced_at: stored.synced_at || null }
    : { property: property || null, dates: {}, synced_at: null };
}

export function recordGa4Coverage(siteId, property, from, through, currency = null) {
  if (!property || !validDate(from) || !validDate(through) || from > through) throw new Error('Invalid GA4 coverage');
  const current = ga4Coverage(siteId);
  if (current.property !== property) throw new Error('GA4 property changed during sync');
  const dates = { ...current.dates };
  const code = /^[A-Z]{3}$/.test(currency || '') ? currency : null;
  const oldest = dateKey(366);
  for (let t = Math.max(Date.parse(from), Date.parse(oldest)); t <= Date.parse(through); t += DAY_MS) dates[dateKey(0, t)] = code;
  for (const d of Object.keys(dates)) if (d < oldest) delete dates[d];
  meta.set(coverageKey(siteId), JSON.stringify({ property, dates, synced_at: now() }));
}

export function currencyForDates(coverage, dates) {
  const codes = new Set(dates.map((d) => coverage.dates[d]));
  return codes.size === 1 && !codes.has(null) && !codes.has(undefined) ? [...codes][0] : null;
}

export function measurementStatus(siteId, nowMs = Date.now(), staleDays = 4) {
  const coverage = ga4Coverage(siteId);
  const dates = Object.keys(coverage.dates).filter((d) => d <= dateKey(1, nowMs)).sort();
  const legacy = q.get("SELECT MAX(date) AS latest, MIN(date) AS first FROM metrics WHERE site_id = ? AND source = 'ga4'", siteId) || {};
  const latest = dates.at(-1) || legacy.latest || null;
  const first = dates[0] || legacy.first || null;
  const fresh = latest && latest >= dateKey(staleDays, nowMs);
  const status = !coverage.property ? 'not_connected' : !latest ? 'no_data' : !fresh ? 'stale' : !dates.length ? 'unverified' : 'current';
  return { usable: status === 'current', status, latest, first, covered_days: dates.length, synced_at: coverage.synced_at, currency: currencyForDates(coverage, dates) };
}

const validToken = (token) => /^(?:opp\d+|gp[a-f0-9]{32})$/.test(token || '');
export function trackingIdentity(url) {
  try {
    const u = new URL(url);
    const token = u.searchParams.get('utm_content');
    const source = u.searchParams.get('utm_source');
    if (u.searchParams.get('utm_campaign') === 'growthpilot' && validToken(token) && source) return { token, source };
  } catch { /* malformed or untagged URL */ }
  return null;
}

/** Preserve existing tracking links. New tagged drafts have unique tokens; untagged platforms stay untagged. */
export function ownTrackingTokens(siteId) {
  const tokens = new Set(q.all('SELECT id FROM opportunities WHERE site_id = ?', siteId).map((r) => 'opp' + r.id));
  for (const r of q.all('SELECT link_url FROM contents WHERE site_id = ? AND link_url IS NOT NULL', siteId)) {
    const id = trackingIdentity(r.link_url);
    if (id) tokens.add(id.token);
  }
  for (const r of q.all('SELECT target_url FROM actions WHERE site_id = ? AND target_url IS NOT NULL', siteId)) {
    const id = trackingIdentity(r.target_url);
    if (id) tokens.add(id.token);
  }
  return tokens;
}

/** Only confirmed, non-indexing publications. Ambiguous historic tags never get credited to an arbitrary action. */
export function publishedAttributions(siteId) {
  const rows = q.all(`SELECT a.id, a.opportunity_id, a.content_id, a.channel, a.finished_at, a.predicted, a.target_url,
    c.link_url AS content_link, c.angle, o.kind AS opp_kind
    FROM actions a LEFT JOIN contents c ON c.id = a.content_id LEFT JOIN opportunities o ON o.id = a.opportunity_id
    WHERE a.site_id = ? AND a.status IN ('published','verified') AND a.finished_at IS NOT NULL
      AND a.connector != 'indexnow' AND COALESCE(o.kind,'') != 'indexing'`, siteId);
  const groups = new Map();
  for (const a of rows) {
    const url = a.target_url || a.content_link;
    const id = url ? trackingIdentity(url) : a.opportunity_id ? { token: 'opp' + a.opportunity_id, source: a.channel } : null;
    if (!id || id.source !== a.channel || !validDate(a.finished_at.slice(0, 10))) continue;
    const key = id.source + '|' + id.token;
    if (groups.has(key)) groups.set(key, null);
    else groups.set(key, { ...a, predicted: parseJson(a.predicted, null), date: a.finished_at.slice(0, 10) });
  }
  return new Map([...groups].filter(([, a]) => a));
}

const blank = () => ({ sessions: 0, key_events: 0, revenue: 0 });
const metricNames = new Set(['sessions', 'key_events', 'revenue']);
export function hasCompleteHorizon(a, coverage, horizonDays = 14) {
  for (let i = 0; i < horizonDays; i++) {
    if (!Object.hasOwn(coverage.dates, dateKey(-i, Date.parse(a.date)))) return false;
  }
  return true;
}

/** A single attribution contract shared by Results and learning; never infer causal lift from tags. */
export function attributedOutcomes(siteId, { since, through = dateKey(1), horizonDays = 14 } = {}) {
  const coverage = ga4Coverage(siteId);
  const dates = Object.keys(coverage.dates).filter((d) => (!since || d >= since) && d <= through).sort();
  const included = new Set(dates);
  const currency = currencyForDates(coverage, dates);
  const publications = publishedAttributions(siteId);
  const totals = blank(), byAction = new Map();
  for (const a of publications.values()) byAction.set(a.id, { total: blank(), horizon: blank() });
  let unmatched_sessions = 0;
  if (dates.length) {
    for (const r of q.all(`SELECT metric, dim, date, SUM(value) AS v FROM metrics WHERE site_id = ?
      AND source = 'ga4_utm' AND date >= ? AND date <= ? GROUP BY metric, dim, date`, siteId, dates[0], dates.at(-1))) {
      if (!included.has(r.date) || !metricNames.has(r.metric) || !Number.isFinite(r.v)) continue;
      const a = publications.get(r.dim);
      if (!a || r.date < a.date) {
        if (r.metric === 'sessions') unmatched_sessions += r.v;
        continue;
      }
      if (r.metric === 'revenue' && !currency) continue;
      const out = byAction.get(a.id);
      totals[r.metric] += r.v;
      out.total[r.metric] += r.v;
      if (Date.parse(r.date) < Date.parse(a.date) + horizonDays * DAY_MS) out.horizon[r.metric] += r.v;
    }
  }
  const mature = [...publications.values()].filter((a) => (!since || a.date >= since) &&
    dateKey(1 - horizonDays, Date.parse(a.date)) <= through && hasCompleteHorizon(a, coverage, horizonDays));
  return { totals: { ...totals, revenue: currency ? totals.revenue : null, currency }, byAction, mature, dates, coverage, unmatched_sessions };
}

export function predictionCalibration(measurement) {
  let predicted = 0, measured = 0, posts = 0;
  for (const a of measurement.mature) {
    if (!Number.isFinite(a.predicted?.sessions)) continue;
    predicted += a.predicted.sessions;
    measured += measurement.byAction.get(a.id).horizon.sessions;
    posts++;
  }
  return posts ? { predicted_sessions: Math.round(predicted * 10) / 10, measured_sessions: measured, posts } : null;
}
