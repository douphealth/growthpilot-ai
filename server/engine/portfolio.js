import { q, now, parseJson } from '../db.js';
import { getSettings, isKilled } from '../settings.js';
import { eligibleCandidates, MAX_PENDING_APPROVALS, MAX_PENDING_MANUAL } from './autopilot.js';
import { actionLane, connectionLookup } from './planning.js';
import { draftableWithoutAi } from './drafts.js';
import { specFor } from './content.js';
import { llmAvailable } from '../llm/index.js';
import { enqueue } from '../jobs/queue.js';

const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
const finite = (x) => typeof x === 'number' && Number.isFinite(x) ? x : 0;
const DAY = 86400_000;
export const AGE_BOOST_MS = 2 * 3600_000;

// Compare traffic in a common unit across sites; preserve the site's own risk-aware priority.
// These are estimates, not measured ROI. Never compare dollars to events or sessions.
export function rankCandidate(o) {
  const ev = parseJson(o.expected_value, {}) || {};
  const confidence = clamp(finite(ev.confidence), 0, 1);
  const known = typeof ev.sessions === 'number' && Number.isFinite(ev.sessions) && finite(ev.cost_minutes) > 0;
  const perHour = known ? 60 * Math.max(0, ev.sessions) / ev.cost_minutes : null;
  const reach = perHour == null ? 0 : 100 * perHour / (perHour + 20);
  const base = clamp(finite(o.priority ?? o.score), 0, 100);
  const score = Math.round(known ? 0.7 * base + 0.3 * reach * (0.5 + 0.5 * confidence) : 0.7 * base);
  return { id: o.id, title: o.title, channel: o.channel, score, sessions_per_hour: perHour == null ? null : Math.round(perHour * 10) / 10,
    confidence, basis: !known ? 'unavailable' : ev.basis === 'measured' ? 'measured_inputs' : 'prior' };
}

export function rankSite(site, candidates, { settings, connected, writer, at = Date.now() }) {
  const due = site.autopilot === 1 && (!site.next_cycle_at || Date.parse(site.next_cycle_at) <= at);
  const dueSince = Date.parse(site.next_cycle_at || site.created_at || '');
  const aged = due && Number.isFinite(dueSince) && at - dueSince >= AGE_BOOST_MS;
  const room = { exec: Math.max(0, MAX_PENDING_APPROVALS - site.pending_approvals), manual: Math.max(0, MAX_PENDING_MANUAL - site.pending_manual) };
  const limits = { exec: settings.autopilot.max_actions_per_cycle, manual: settings.autopilot.max_manual_tasks_per_cycle };
  const ready = [];
  let writerBlocked = 0;
  for (const o of candidates) {
    const lane = actionLane(o, settings, connected);
    if (!room[lane] || !(limits[lane] > 0)) continue;
    if (!writer && !draftableWithoutAi(specFor(o.channel, o.kind))) { writerBlocked++; continue; }
    ready.push({ ...rankCandidate(o), lane });
  }
  ready.sort((a, b) => b.score - a.score || a.id - b.id);
  const top = ready[0] || null;
  const reason = !site.autopilot ? 'autopilot_off' : settings.kill_switch ? 'emergency_stop' : top ? 'eligible_opportunity' : writerBlocked ? 'writer_needed' : candidates.length ? 'capacity_limited' : 'discovery_needed';
  const score = top?.score ?? (candidates.length ? 5 : 15);
  return { site_id: site.id, name: site.name, domain: site.domain, status: site.status,
    enabled: site.autopilot === 1, due, aged, due_since: Number.isFinite(dueSince) ? dueSince : null, next_cycle_at: site.next_cycle_at,
    reason, score: site.autopilot ? score : null, eligible_count: site.autopilot ? candidates.length : null,
    actionable_count: site.autopilot ? ready.length : null, writer_blocked: writerBlocked, pending_approvals: site.pending_approvals,
    pending_manual: site.pending_manual, top };
}

export function comparePlans(a, b) {
  // Due cycles only: oldest overdue work cannot be starved by higher predicted value.
  return Number(b.enabled) - Number(a.enabled) || Number(b.aged) - Number(a.aged)
    || (a.aged && b.aged ? (a.due_since ?? 0) - (b.due_since ?? 0) : 0)
    || (b.score ?? -1) - (a.score ?? -1) || (a.due_since ?? 0) - (b.due_since ?? 0) || a.site_id - b.site_id;
}

export function portfolioPlan({ dueOnly = false, at = Date.now() } = {}) {
  const settings = getSettings();
  const sites = q.all(`
    SELECT s.id, s.domain, s.name, s.status, s.autopilot, s.next_cycle_at, s.created_at,
      (SELECT COUNT(*) FROM actions a WHERE a.site_id = s.id AND a.status = 'pending_approval') AS pending_approvals,
      (SELECT COUNT(*) FROM actions a WHERE a.site_id = s.id AND a.status = 'manual_todo') AS pending_manual
    FROM sites s ${dueOnly ? 'WHERE s.autopilot = 1 AND (s.next_cycle_at IS NULL OR s.next_cycle_at <= ?)' : ''}
    ORDER BY s.id`, ...(dueOnly ? [new Date(at).toISOString()] : []));
  if (!sites.length) return { calculated_at: new Date(at).toISOString(), sites: [] };
  const connected = connectionLookup();
  const writer = sites.some(s => s.autopilot) && llmAvailable();
  const plans = sites.map(s => rankSite(s, s.autopilot ? eligibleCandidates(s.id, settings.autopilot).candidates : [], { settings, connected, writer, at }));
  return { calculated_at: new Date(at).toISOString(), sites: plans.sort(comparePlans) };
}

/** Enqueue in portfolio order at the same timestamp; keep existing queue priority, dedupe,
 * rate limits, job fairness and kill-switch behavior unchanged. No extra API calls. */
export function scheduleDueCycles(at = Date.now()) {
  if (isKilled()) return [];
  const plans = portfolioPlan({ dueOnly: true, at }).sites;
  return plans.map(p => {
    const job = enqueue('autopilot_cycle', { siteId: p.site_id }, { dedupeKey: `cycle:${p.site_id}`, siteId: p.site_id, maxAttempts: 3, runAt: at });
    q.run('UPDATE sites SET next_cycle_at = ? WHERE id = ? AND autopilot = 1', new Date(at + 3600_000).toISOString(), p.site_id);
    return job.id;
  });
}

/** Read-only performance snapshot. Missing observations are null, never invented zeros.
 * GSC property totals may overlap, so they are not summed across sites. GA4 totals are
 * hostname filtered by the ingestion job. Currency is not stored; do not aggregate revenue. */
export function portfolioOverview(at = Date.now()) {
  const plan = portfolioPlan({ at });
  const start = new Date(at - 28 * DAY).toISOString().slice(0, 10);
  const end = new Date(at - DAY).toISOString().slice(0, 10);
  const metrics = q.all(`
    SELECT site_id, source, metric, SUM(value) AS value, COUNT(DISTINCT date) AS days, MAX(date) AS latest, MAX(collected_at) AS collected_at
    FROM metrics WHERE date >= ? AND date <= ? AND
      ((source = 'gsc' AND dim = '' AND metric IN ('clicks','impressions')) OR
       (source = 'ga4' AND dim = '' AND metric IN ('sessions','key_events')) OR
       (source = 'ga4_utm' AND metric IN ('sessions','key_events')))
    GROUP BY site_id, source, metric`, start, end);
  const bySite = new Map();
  for (const m of metrics) {
    if (!bySite.has(m.site_id)) bySite.set(m.site_id, {});
    bySite.get(m.site_id)[`${m.source}_${m.metric}`] = { value: m.value, days: m.days, latest: m.latest, collected_at: m.collected_at };
  }
  const visibility = new Map(q.all(`SELECT site_id, SUM(samples) AS samples, SUM(cited) AS cited, MAX(created_at) AS latest
    FROM visibility_runs WHERE created_at >= ? GROUP BY site_id`, new Date(at - 28 * DAY).toISOString()).map(v => [v.site_id, v]));
  return { ...plan, window: { start, end, days: 28 }, sites: plan.sites.map(s => ({
    ...s, metrics: bySite.get(s.site_id) || {}, ai_visibility: visibility.get(s.site_id) || null
  })) };
}
