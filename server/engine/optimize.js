import { q, now, parseJson, tx } from '../db.js';
import { scoreSite } from './score.js';
import { logger } from '../lib/log.js';

const REFERRAL_CHANNEL = [
  [/(^|\.)reddit\.com$/, 'reddit'], [/^news\.ycombinator\.com$/, 'hackernews'], [/(^|\.)github\.com$/, 'github'],
  [/(^|\.)(stackoverflow|stackexchange|superuser|serverfault)\.com$/, 'stackexchange'], [/^dev\.to$/, 'devto'],
  [/(^|\.)hashnode\.(com|dev)$/, 'hashnode'], [/^bsky\.app$/, 'bluesky'], [/(^|\.)producthunt\.com$/, 'directory'],
  [/(^|\.)alternativeto\.net$/, 'directory'],
];
const channelForReferrer = (src) => REFERRAL_CHANNEL.find(([re]) => re.test(String(src).toLowerCase()))?.[1] || null;

const EXECUTED = new Set(['running', 'submitted', 'published', 'verified', 'failed', 'needs_review']);

/**
 * Evidence-based learning: recomputes each channel's measured reliability and yield from
 * real outcomes (publication status, verified links, GA4 sessions/key events/revenue),
 * pauses channels that keep producing nothing, and derives insights with their evidence.
 */
export function optimizeSite(siteId) {
  const log = logger('optimize', { siteId });
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const since = new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10);
  const actions = q.all('SELECT * FROM actions WHERE site_id = ?', siteId).map((a) => ({ ...a, result: parseJson(a.result, {}) }));
  const ga4Connected = Boolean(site.ga4_property) && q.get(`SELECT COUNT(*) AS n FROM metrics WHERE site_id = ? AND source = 'ga4'`, siteId).n > 0;

  const stats = {};
  const ch = (c) => (stats[c] = stats[c] || { attempts: 0, published: 0, verified: 0, failures: 0, sessions: 0, key_events: 0, revenue: 0 });
  for (const a of actions) {
    if (!EXECUTED.has(a.status) && !(a.status === 'submitted')) continue;
    const s = ch(a.channel);
    s.attempts++;
    if (['published', 'verified'].includes(a.status) || (a.status === 'submitted' && a.result.terminal)) s.published++;
    if (a.status === 'verified') s.verified++;
    if (a.status === 'failed') s.failures++;
  }
  // UTM-attributed outcomes (utm_source = channel, utm_content = opp<ID>)
  const oppOutcome = {};
  for (const m of q.all(`SELECT metric, dim, SUM(value) AS v FROM metrics WHERE site_id = ? AND source = 'ga4_utm' AND date >= ? GROUP BY metric, dim`, siteId, since)) {
    const [src, content] = m.dim.split('|');
    const s = ch(src);
    s[m.metric] += m.v;
    const opp = /^opp(\d+)$/.exec(content || '')?.[1];
    if (opp) {
      oppOutcome[opp] = oppOutcome[opp] || { sessions: 0, key_events: 0, revenue: 0 };
      oppOutcome[opp][m.metric] += m.v;
    }
  }
  // Plain referrals for channels where links carry no UTM (communities, lists, directories)
  for (const m of q.all(`SELECT dim, SUM(value) AS v FROM metrics WHERE site_id = ? AND source = 'ga4_referral' AND metric = 'sessions' AND date >= ? GROUP BY dim`, siteId, since)) {
    const c = channelForReferrer(m.dim);
    if (c && stats[c]) stats[c].sessions += m.v;
  }

  const existing = Object.fromEntries(q.all('SELECT * FROM channel_stats WHERE site_id = ?', siteId).map((r) => [r.channel, r]));
  const insights = [];
  tx(() => {
    for (const [channel, s] of Object.entries(stats)) {
      const n = s.attempts;
      const reliability = (1 + s.published) / (2 + n);
      const yieldScore = ga4Connected
        ? 1 - Math.exp(-((s.sessions + 20 * s.key_events) / Math.max(1, s.published)) / 15)
        : (1 + s.verified) / (2 + s.published);
      const historical = (n / (n + 3)) * (0.5 * reliability + 0.5 * yieldScore) + (3 / (n + 3)) * 0.5;
      const prev = existing[channel];
      let paused = prev?.paused || 0;
      let reason = prev?.pause_reason || null;
      if (!prev?.manual_override) {
        if (n >= 5 && s.published === 0) {
          paused = 1;
          reason = `No successful publication in ${n} attempts`;
        } else if (ga4Connected && s.published >= 6 && s.sessions === 0 && s.key_events === 0) {
          paused = 1;
          reason = `No measured traffic after ${s.published} publications`;
        } else if (paused && reason && !prev.manual_override) {
          paused = 0;
          reason = null;
        }
      }
      if (paused && !prev?.paused) log.warn(`Channel ${channel} paused: ${reason}`);
      q.run(
        `INSERT INTO channel_stats (site_id, channel, attempts, published, verified, failures, sessions, key_events, revenue, historical, paused, pause_reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(site_id, channel) DO UPDATE SET attempts = excluded.attempts, published = excluded.published, verified = excluded.verified, failures = excluded.failures,
           sessions = excluded.sessions, key_events = excluded.key_events, revenue = excluded.revenue, historical = excluded.historical,
           paused = CASE WHEN channel_stats.manual_override = 1 THEN channel_stats.paused ELSE excluded.paused END,
           pause_reason = CASE WHEN channel_stats.manual_override = 1 THEN channel_stats.pause_reason ELSE excluded.pause_reason END,
           updated_at = excluded.updated_at`,
        siteId, channel, n, s.published, s.verified, s.failures, s.sessions, s.key_events, s.revenue, historical, paused, reason, now(),
      );
      if (s.published >= 2 && ga4Connected) {
        insights.push({ type: 'channel', subject: channel, direction: s.sessions / s.published >= 5 ? 'up' : 'down', text: `${channel}: ${s.sessions} sessions and ${s.key_events} key events from ${s.published} publications`, evidence: { ...s } });
      } else if (n >= 3) {
        insights.push({ type: 'channel', subject: channel, direction: s.published / n >= 0.6 ? 'up' : 'down', text: `${channel}: ${s.published}/${n} attempts went live, ${s.verified} with a verified link`, evidence: { ...s } });
      }
    }
  });

  // Messaging angles: only when at least two angles have attributed traffic.
  const angles = {};
  for (const c of q.all('SELECT opportunity_id, angle FROM contents WHERE site_id = ? AND angle IS NOT NULL AND opportunity_id IS NOT NULL', siteId)) {
    const out = oppOutcome[c.opportunity_id];
    if (!out) continue;
    angles[c.angle] = angles[c.angle] || { sessions: 0, key_events: 0, n: 0 };
    angles[c.angle].sessions += out.sessions;
    angles[c.angle].key_events += out.key_events;
    angles[c.angle].n++;
  }
  const rankedAngles = Object.entries(angles).map(([angle, v]) => ({ angle, ...v, per: (v.sessions + 20 * v.key_events) / v.n })).sort((x, y) => y.per - x.per);
  if (rankedAngles.length >= 2) {
    const top = rankedAngles[0];
    const bottom = rankedAngles[rankedAngles.length - 1];
    insights.push({ type: 'angle', subject: top.angle, direction: 'up', text: `Angle "${top.angle}" averaged ${top.per.toFixed(1)} weighted sessions per post`, evidence: top });
    insights.push({ type: 'angle', subject: bottom.angle, direction: 'down', text: `Angle "${bottom.angle}" averaged ${bottom.per.toFixed(1)} weighted sessions per post`, evidence: bottom });
  }

  // Search Console trend: last 7 days vs the 7 before (GSC data lags ~2–3 days).
  const gsc = q.all(`SELECT date, value FROM metrics WHERE site_id = ? AND source = 'gsc' AND metric = 'clicks' AND dim = '' ORDER BY date DESC LIMIT 14`, siteId);
  if (gsc.length === 14) {
    const recent = gsc.slice(0, 7).reduce((s, r) => s + r.value, 0);
    const prior = gsc.slice(7).reduce((s, r) => s + r.value, 0);
    insights.push({ type: 'search', subject: 'gsc_clicks', direction: recent >= prior ? 'up' : 'down', text: `Search clicks: ${recent} in the latest 7 days vs ${prior} the week before`, evidence: { recent, prior } });
  }

  // AI visibility trend
  const vis = q.all(`SELECT substr(created_at, 1, 10) AS d, SUM(samples) AS s, SUM(mentioned) AS m, SUM(cited) AS c FROM visibility_runs WHERE site_id = ? GROUP BY d ORDER BY d DESC LIMIT 2`, siteId);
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

export { channelForReferrer };
