import { q, now, parseJson, tx } from '../db.js';
import { scoreSite } from './score.js';
import { WINDOW_DAYS, MATURITY_DAYS, priorSessions, ga4Status } from './value.js';
import { attributedOutcomes, predictionCalibration } from './attribution.js';
import { logger } from '../lib/log.js';

const REFERRAL_CHANNEL = [
  [/(^|\.)reddit\.com$/, 'reddit'], [/^news\.ycombinator\.com$/, 'hackernews'], [/(^|\.)github\.com$/, 'github'],
  [/(^|\.)(stackoverflow|stackexchange|superuser|serverfault)\.com$/, 'stackexchange'], [/^dev\.to$/, 'devto'],
  [/(^|\.)hashnode\.(com|dev)$/, 'hashnode'], [/^bsky\.app$/, 'bluesky'], [/(^|\.)producthunt\.com$/, 'directory'],
  [/(^|\.)alternativeto\.net$/, 'directory'],
];
// GA4 normally processes a day within 1-2 days; older than this, its data is stale.
export { GA4_STALE_DAYS } from './value.js';
const channelForReferrer = (src) => REFERRAL_CHANNEL.find(([re]) => re.test(String(src).toLowerCase()))?.[1] || null;

export { WINDOW_DAYS, MATURITY_DAYS };

/** Resolved outcome of an action, or null while it is still in flight / awaiting verification. */
function outcome(a) {
  if (a.status === 'failed') return 'failed';
  if (a.status === 'verified') return 'verified';
  if (a.status === 'published' || (a.status === 'submitted' && a.result.terminal)) return 'published';
  return null;
}

/**
 * Evidence-based learning: recomputes each channel's measured reliability and yield from
 * real outcomes (publication status, verified links, GA4 sessions/key events/revenue),
 * pauses channels that keep producing nothing, and derives insights with their evidence.
 */
export function optimizeSite(siteId) {
  const log = logger('optimize', { siteId });
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const sinceIso = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString();
  const since = sinceIso.slice(0, 10);
  // Same window for outcomes and for the traffic they are judged by.
  const actions = q
    .all('SELECT a.*, o.kind AS opp_kind FROM actions a LEFT JOIN opportunities o ON o.id = a.opportunity_id WHERE a.site_id = ? AND COALESCE(a.finished_at, a.updated_at) >= ?', siteId, sinceIso)
    .map((a) => ({ ...a, result: parseJson(a.result, {}), predicted: parseJson(a.predicted, null) }));
  // GA4 counts only while its data is current: a sync that stopped days ago must not make
  // every recent publication look like it brought no traffic.
  const ga4Connected = ga4Status(siteId).usable;
  const measurement = attributedOutcomes(siteId, { since, horizonDays: MATURITY_DAYS });

  const stats = {};
  const ch = (c) => (stats[c] = stats[c] || { attempts: 0, published: 0, verified: 0, failures: 0, mature: 0, exposure: 0, prior_sessions: 0, sessions: 0, key_events: 0, revenue: 0, referral_sessions: 0 });
  for (const a of actions) {
    const out = outcome(a);
    if (!out) continue; // in flight or awaiting verification: neither success nor failure yet
    const s = ch(a.channel);
    s.attempts++;
    if (out === 'failed') {
      s.failures++;
      continue;
    }
    s.published++;
    if (out === 'verified') s.verified++;
  }
  // Match measured traffic to precisely the same completed 14-day exposures used by the priors.
  // An untagged publication, ambiguous legacy tag, or incomplete window is not a zero.
  if (ga4Connected) {
    for (const a of measurement.mature) {
      const s = ch(a.channel);
      const measured = measurement.byAction.get(a.id).horizon;
      s.mature++;
      s.exposure++;
      s.prior_sessions += priorSessions(a.opp_kind || 'discussion');
      s.sessions += measured.sessions;
      s.key_events += measured.key_events;
      s.revenue += measured.revenue;
    }
  }
  if (measurement.unmatched_sessions) log.info(`${measurement.unmatched_sessions} tagged sessions had no unambiguous eligible publication and were not credited`);
  // Plain referrals for channels where links carry no UTM (communities, lists, directories).
  // Context only, never credit: a visit from reddit.com after our post may come from any
  // thread. They are kept apart (referral_sessions), never added to attributed sessions,
  // conversions or revenue, and serve only as evidence against pausing a channel for "no
  // traffic". Counted from the day of the channel's first publication on.
  const firstPub = {};
  for (const a of actions) {
    if (!['published', 'verified'].includes(outcome(a)) || !a.finished_at) continue;
    const d = a.finished_at.slice(0, 10);
    if (!firstPub[a.channel] || d < firstPub[a.channel]) firstPub[a.channel] = d;
  }
  for (const m of q.all(`SELECT dim, date, SUM(value) AS v FROM metrics WHERE site_id = ? AND source = 'ga4_referral' AND metric = 'sessions' AND date >= ? GROUP BY dim, date`, siteId, since)) {
    const c = channelForReferrer(m.dim);
    if (c && stats[c] && firstPub[c] && m.date >= firstPub[c]) stats[c].referral_sessions += m.v;
  }

  const existing = Object.fromEntries(q.all('SELECT * FROM channel_stats WHERE site_id = ?', siteId).map((r) => [r.channel, r]));
  // An automatically paused channel has no new actions, so it would never be re-evaluated
  // once its old ones leave the window: include it so it can move to probation.
  for (const [c, r] of Object.entries(existing)) if (r.paused && !r.manual_override) ch(c);
  const insights = [];
  tx(() => {
    for (const [channel, s] of Object.entries(stats)) {
      const n = s.attempts;
      const reliability = (1 + s.published) / (2 + n);
      // Per unit of maturity-weighted exposure: posts too young to have results do not
      // dilute the yield (they used to count as full publications with zero traffic).
      const yieldScore = ga4Connected
        ? 1 - Math.exp(-((s.sessions + 20 * s.key_events) / Math.max(1, s.exposure)) / 15)
        : (1 + s.verified) / (2 + s.published);
      const historical = (n / (n + 3)) * (0.5 * reliability + 0.5 * yieldScore) + (3 / (n + 3)) * 0.5;
      const prev = existing[channel];
      let paused = prev?.paused || 0;
      let reason = prev?.pause_reason || null;
      let probation = prev?.probation || 0;
      if (!prev?.manual_override) {
        if (n >= 5 && s.published === 0) {
          paused = 1;
          reason = `No successful publication in ${n} attempts`;
        } else if (channel !== 'indexnow' && ga4Connected && s.mature >= 6 && s.sessions === 0 && s.key_events === 0 && s.referral_sessions === 0) {
          paused = 1;
          reason = `No measured traffic in ${WINDOW_DAYS} days from ${s.mature} publications live for at least ${MATURITY_DAYS} days`;
        } else if (paused && reason && !prev.manual_override) {
          // The evidence that paused it has aged out of the window, not been disproved:
          // resume with one probe post at a time (see Autopilot) until it shows results.
          paused = 0;
          reason = null;
          probation = 1;
        }
        if (probation && (s.sessions > 0 || s.key_events > 0 || s.referral_sessions > 0)) probation = 0;
      }
      if (paused && !prev?.paused) log.warn(`Channel ${channel} paused: ${reason}`);
      q.run(
        `INSERT INTO channel_stats (site_id, channel, attempts, published, verified, failures, sessions, key_events, revenue, historical, paused, pause_reason, exposure, prior_sessions, referral_sessions, probation, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(site_id, channel) DO UPDATE SET attempts = excluded.attempts, published = excluded.published, verified = excluded.verified, failures = excluded.failures,
           sessions = excluded.sessions, key_events = excluded.key_events, revenue = excluded.revenue, historical = excluded.historical,
           exposure = excluded.exposure, prior_sessions = excluded.prior_sessions, referral_sessions = excluded.referral_sessions,
           paused = CASE WHEN channel_stats.manual_override = 1 THEN channel_stats.paused ELSE excluded.paused END,
           pause_reason = CASE WHEN channel_stats.manual_override = 1 THEN channel_stats.pause_reason ELSE excluded.pause_reason END,
           probation = CASE WHEN channel_stats.manual_override = 1 THEN channel_stats.probation ELSE excluded.probation END,
           updated_at = excluded.updated_at`,
        siteId, channel, n, s.published, s.verified, s.failures, s.sessions, s.key_events, s.revenue, historical, paused, reason, s.exposure, s.prior_sessions, s.referral_sessions, probation, now(),
      );
      if (s.published >= 2 && ga4Connected) {
        insights.push({ type: 'channel', subject: channel, direction: s.sessions / s.published >= 5 ? 'up' : 'down', text: `${channel}: ${s.sessions} sessions and ${s.key_events} key events in ${s.mature} complete 14-day publication windows`, evidence: { ...s } });
      } else if (n >= 3) {
        insights.push({ type: 'channel', subject: channel, direction: s.published / n >= 0.6 ? 'up' : 'down', text: `${channel}: ${s.published}/${n} attempts went live, ${s.verified} with a verified link`, evidence: { ...s } });
      }
    }
  });

  // Mature zero-result variants count too; drafts and incomplete exposures never train the model.
  const angles = {};
  if (ga4Connected) for (const a of measurement.mature) {
    if (!a.angle) continue;
    const out = measurement.byAction.get(a.id).horizon;
    angles[a.angle] = angles[a.angle] || { sessions: 0, key_events: 0, n: 0 };
    angles[a.angle].sessions += out.sessions;
    angles[a.angle].key_events += out.key_events;
    angles[a.angle].n++;
  }
  const rankedAngles = Object.entries(angles).map(([angle, v]) => ({ angle, ...v, per: (v.sessions + 20 * v.key_events) / v.n })).sort((x, y) => y.per - x.per);
  if (rankedAngles.length >= 2) {
    const top = rankedAngles[0];
    const bottom = rankedAngles[rankedAngles.length - 1];
    insights.push({ type: 'angle', subject: top.angle, direction: 'up', text: `Angle "${top.angle}" averaged ${top.per.toFixed(1)} weighted sessions per post`, evidence: top });
    insights.push({ type: 'angle', subject: bottom.angle, direction: 'down', text: `Angle "${bottom.angle}" averaged ${bottom.per.toFixed(1)} weighted sessions per post`, evidence: bottom });
  }

  // The prediction and measured outcome use exactly the same eligible cohort and horizon.
  const calibration = ga4Connected ? predictionCalibration(measurement) : null;
  if (calibration?.posts >= 3) {
    const { predicted_sessions: predicted, measured_sessions: measured, posts } = calibration;
    insights.push({ type: 'prediction', subject: 'sessions', direction: measured >= predicted ? 'up' : 'down',
      text: `Value model: ${Math.round(predicted)} sessions predicted for ${posts} matured posts, ${measured} measured`,
      evidence: { predicted, measured, posts } });
  }

  // Search Console trend: last 7 days vs the 7 before (GSC data lags ~2–3 days).
  const gscTrend = compareWeeks(q.all(`SELECT date, value FROM metrics WHERE site_id = ? AND source = 'gsc' AND metric = 'clicks' AND dim = ''`, siteId));
  if (gscTrend) {
    const { recent, prior, recentRange, priorRange } = gscTrend;
    insights.push({ type: 'search', subject: 'gsc_clicks', direction: recent >= prior ? 'up' : 'down', text: `Search clicks: ${recent} (${recentRange}) vs ${prior} (${priorRange})`, evidence: gscTrend });
  }

  // AI visibility trend
  // Compared only across the prompt × provider × model cells measured on both days, so a
  // change in which prompts or providers answered is not reported as a change in visibility.
  const days = q.all(`SELECT DISTINCT substr(created_at, 1, 10) AS d FROM visibility_runs WHERE site_id = ? AND samples > 0 ORDER BY d DESC LIMIT 2`, siteId).map((r) => r.d);
  const vis = [];
  if (days.length === 2) {
    const cells = (d) => Object.fromEntries(q.all(
      `SELECT prompt_id || '|' || provider || '|' || model AS k, SUM(samples) AS s, SUM(mentioned) AS m, SUM(cited) AS c FROM visibility_runs WHERE site_id = ? AND substr(created_at, 1, 10) = ? AND samples > 0 GROUP BY k`, siteId, d,
    ).map((r) => [r.k, r]));
    const [now0, prev] = [cells(days[0]), cells(days[1])];
    const shared = Object.keys(now0).filter((k) => prev[k]);
    const sum = (m, d) => shared.reduce((acc, k) => ({ d, s: acc.s + m[k].s, m: acc.m + m[k].m, c: acc.c + m[k].c, cells: shared.length }), { d, s: 0, m: 0, c: 0 });
    if (shared.length) vis.push(sum(now0, days[0]), sum(prev, days[1]));
  }
  if (vis.length === 2 && vis[0].s && vis[1].s) {
    const a = vis[0].m / vis[0].s;
    const b = vis[1].m / vis[1].s;
    insights.push({ type: 'visibility', subject: 'mention_rate', direction: a >= b ? 'up' : 'down', text: `AI mention rate ${(a * 100).toFixed(0)}% (${vis[0].m}/${vis[0].s}) on ${vis[0].d} vs ${(b * 100).toFixed(0)}% (${vis[1].m}/${vis[1].s}) on ${vis[1].d}`, evidence: { latest: vis[0], previous: vis[1] } });
  }

  q.run('UPDATE sites SET insights = ?, updated_at = ? WHERE id = ?', insights, now(), siteId);
  scoreSite(siteId);
  log.info(`Optimization pass: ${Object.keys(stats).length} channels evaluated, ${insights.length} insights`);
  return { channels: Object.keys(stats).length, insights: insights.length, ga4Connected };
}

/**
 * Two consecutive 7-day calendar windows ending at the latest day with data. Returns null
 * unless every one of the 14 days is present, so gaps never compare unequal periods.
 */
export function compareWeeks(rows) {
  const byDate = new Map(rows.map((r) => [r.date, r.value]));
  if (!byDate.size) return null;
  const end = [...byDate.keys()].sort().at(-1);
  const day = (offset) => new Date(Date.parse(`${end}T00:00:00Z`) - offset * 86400_000).toISOString().slice(0, 10);
  const days = Array.from({ length: 14 }, (_, i) => day(i));
  if (!days.every((d) => byDate.has(d))) return null;
  const sum = (ds) => ds.reduce((n, d) => n + byDate.get(d), 0);
  return { recent: sum(days.slice(0, 7)), prior: sum(days.slice(7)), recentRange: `${days[6]}–${days[0]}`, priorRange: `${days[13]}–${days[7]}` };
}

export { channelForReferrer };
