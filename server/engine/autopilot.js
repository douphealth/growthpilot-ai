import { q, now, parseJson } from '../db.js';
import { getSettings, isKilled } from '../settings.js';
import { loadIntegration } from '../integrations.js';
import { enqueue } from '../jobs/queue.js';
import { analyzeSite, latestAnalysis } from './analyze.js';
import { discover } from './discover.js';
import { scoreSite } from './score.js';
import { generateContent } from './content.js';
import { createAction, EXECUTABLE, HaltedError, CooldownError } from './actions.js';
import { optimizeSite } from './optimize.js';
import { daysSince } from '../lib/text.js';
import { logger, emit } from '../lib/log.js';
import { BudgetExceededError, LlmUnavailableError } from '../llm/index.js';
import { NeedsWriterError } from './drafts.js';
import { rulesHold } from './policy.js';
import { MATURITY_DAYS } from './value.js';
import { actionLane, connectionLookup } from './planning.js';
import { opportunityExpiryReason } from './discover.js';

const today = () => new Date().toISOString().slice(0, 10);

// Hard caps on work waiting for a human, per site. A cycle never pushes past them.
export const MAX_PENDING_APPROVALS = 10;
export const MAX_PENDING_MANUAL = 15;

export function siteState(site) {
  return parseJson(site.autopilot_state, {});
}

function saveState(siteId, state, extra = {}) {
  const cols = Object.keys(extra);
  q.run(`UPDATE sites SET autopilot_state = ?${cols.map((c) => `, ${c} = ?`).join('')}, updated_at = ? WHERE id = ?`, state, ...cols.map((c) => extra[c]), now(), siteId);
}

/** Queues the recurring monitors a site needs (deduplicated per day / per interval). */
export function scheduleMonitors(siteId) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const state = siteState(site);
  const s = getSettings();
  const jobs = [];
  if (state.last_monitor_date !== today()) {
    jobs.push(enqueue('monitor_site', { siteId }, { dedupeKey: `monitor:${siteId}`, siteId }));
    state.last_monitor_date = today();
  }
  const lastVis = q.get('SELECT MAX(created_at) AS t FROM visibility_runs WHERE site_id = ?', siteId).t;
  if (!lastVis || daysSince(lastVis) >= s.autopilot.visibility_every_days) {
    jobs.push(enqueue('visibility_run', { siteId }, { dedupeKey: `visibility:${siteId}`, siteId, maxAttempts: 2 }));
  }
  saveState(siteId, state);
  return jobs.length;
}

/**
 * Opportunities this site may act on now, best first: open, above the score floor, not on a
 * paused (or probing) channel, not a target in its cooldown, and not held by destination rules.
 */
export function eligibleCandidates(siteId, s = getSettings().autopilot) {
  const paused = new Set(q.all('SELECT channel FROM channel_stats WHERE site_id = ? AND paused = 1', siteId).map((r) => r.channel));
  // A channel back from an automatic pause is on probation: one probe post at a time, until
  // that post has had time to show results, instead of resuming at full volume.
  const probeSince = new Date(Date.now() - MATURITY_DAYS * 86400_000).toISOString();
  for (const r of q.all(
    `SELECT c.channel FROM channel_stats c WHERE c.site_id = ? AND c.probation = 1 AND EXISTS (
       SELECT 1 FROM actions a
       WHERE a.site_id = c.site_id AND a.channel = c.channel AND a.created_at > ? AND a.status NOT IN ('cancelled', 'failed'))`,
    siteId, probeSince,
  )) paused.add(r.channel);
  const cooldownSince = new Date(Date.now() - getSettings().same_target_cooldown_days * 86400_000).toISOString();
  const cooled = new Set(
    // Portfolio-wide: one owner should not pitch two of its sites to the same community,
    // list or publication inside the cooldown.
    q.all(`SELECT DISTINCT o.target FROM actions a JOIN opportunities o ON o.id = a.opportunity_id WHERE a.created_at > ? AND a.status != 'cancelled' AND o.target IS NOT NULL`, cooldownSince).map((r) => r.target),
  );
  // Ineligible opportunities are excluded before the limit, so paused channels, cooling
  // targets and destinations with unknown or prohibitive rules cannot crowd out eligible work.
  const pausedList = [...paused];
  const cooledList = [...cooled];
  // Destination rules are checked in code, so pages are read until 200 eligible ones are
  // found: a run of held destinations at the top can never starve the rest.
  const candidates = [];
  for (let offset = 0; candidates.length < 200; offset += 200) {
    const page = q.all(
      `SELECT * FROM opportunities WHERE site_id = ? AND status = 'new' AND score >= ?
         AND channel NOT IN (SELECT value FROM json_each(?))
         AND (target IS NULL OR target NOT IN (SELECT value FROM json_each(?)))
       ORDER BY COALESCE(priority, score) DESC, score DESC, id DESC LIMIT 200 OFFSET ?`,
      siteId, s.min_score, JSON.stringify(pausedList), JSON.stringify(cooledList), offset,
    );
    candidates.push(...page.filter((o) => !rulesHold(o) && !opportunityExpiryReason(o)).slice(0, 200 - candidates.length));
    if (page.length < 200) break;
  }
  return { candidates, cooldownSince };
}

/**
 * One autopilot cycle: analyze (if stale) → discover → score → select → generate →
 * plan actions under the approval policy → monitor → learn → schedule the next cycle.
 */
export async function runCycle(siteId, { signal } = {}) {
  const log = logger('autopilot', { siteId });
  let site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  if (!site) return { skipped: 'site deleted' };
  if (!site.autopilot) return { skipped: 'autopilot off' };
  if (isKilled()) throw new HaltedError();
  const s = getSettings().autopilot;
  const state = siteState(site);
  log.info('Autopilot cycle started');

  let analysis = latestAnalysis(siteId);
  if (!analysis || daysSince(analysis.created_at) > s.reanalyze_after_days) {
    await analyzeSite(siteId, { signal });
    analysis = latestAnalysis(siteId);
  }
  signal?.throwIfAborted();
  if (isKilled()) throw new HaltedError();
  const disc = await discover(siteId, { signal });
  signal?.throwIfAborted();
  if (isKilled()) throw new HaltedError();
  scoreSite(siteId);

  const { candidates } = eligibleCandidates(siteId, s);

  const pendingApprovals = q.get(`SELECT COUNT(*) AS n FROM actions WHERE site_id = ? AND status = 'pending_approval'`, siteId).n;
  const pendingManual = q.get(`SELECT COUNT(*) AS n FROM actions WHERE site_id = ? AND status = 'manual_todo'`, siteId).n;
  const policy = getSettings();
  const connected = connectionLookup();
  const executable = candidates.filter((o) => actionLane(o, policy, connected) === 'exec');
  const manual = candidates.filter((o) => !executable.includes(o));
  const selected = [...executable.slice(0, s.max_actions_per_cycle), ...manual.slice(0, s.max_manual_tasks_per_cycle)];
  // Room left under the caps; checked before each draft so the caps are never exceeded.
  const room = { exec: MAX_PENDING_APPROVALS - pendingApprovals, manual: MAX_PENDING_MANUAL - pendingManual };
  const cooldownDays = getSettings().same_target_cooldown_days;
  // never two selections for the same target in one cycle
  const usedTargets = new Set();
  let created = 0;
  let generationStopped = null;
  let budgetStopped = false;
  let awaitingWriter = 0;
  const stillOn = () => q.get('SELECT autopilot FROM sites WHERE id = ?', siteId)?.autopilot === 1;
  for (const o of selected) {
    if (signal?.aborted || isKilled()) break;
    // Turned off (or deleted) while this cycle was running: prepare nothing further.
    if (!stillOn()) break;
    if (o.target && usedTargets.has(o.target)) continue;
    const lane = executable.includes(o) ? 'exec' : 'manual';
    if (room[lane] <= 0) continue;
    usedTargets.add(o.target);
    try {
      const contentId = await generateContent(o.id, { signal, createdBy: 'autopilot' });
      signal?.throwIfAborted();
      if (isKilled()) throw new HaltedError();
      if (!stillOn()) break;
      const c = q.get('SELECT status FROM contents WHERE id = ?', contentId);
      if (c.status === 'blocked') continue;
      // Account configuration may change while a draft is being generated. Recheck the
      // actual lane and its remaining capacity before creating the action.
      const actualLane = actionLane(o, getSettings(), connectionLookup());
      if (actualLane !== lane || room[actualLane] <= 0) continue;
      const actionId = createAction(contentId, { createdBy: 'autopilot', cooldownDays });
      const st = q.get('SELECT status FROM actions WHERE id = ?', actionId)?.status;
      if (st === 'pending_approval' || st === 'manual_todo') room[lane]--;
      created++;
    } catch (err) {
      if (err instanceof NeedsWriterError) {
        // Not a failure: this format needs a person or an AI provider to write it.
        awaitingWriter++;
        usedTargets.delete(o.target);
        continue;
      }
      if (err instanceof CooldownError) {
        log.info(`Skipped opportunity #${o.id}: ${err.message}`);
        continue;
      }
      if (err instanceof BudgetExceededError || err instanceof LlmUnavailableError) {
        generationStopped = err.message;
        budgetStopped = err instanceof BudgetExceededError;
        log.warn(`Content generation stopped: ${err.message}`);
        break;
      }
      if (signal?.aborted || err instanceof HaltedError) throw err;
      log.warn(`Could not prepare opportunity #${o.id}: ${err.message}`);
    }
  }

  signal?.throwIfAborted();
  if (isKilled()) throw new HaltedError();
  if (!stillOn()) return { skipped: 'autopilot turned off or site deleted during cycle' };
  scheduleMonitors(siteId);
  optimizeSite(siteId);

  // Adaptive frequency and stopping conditions.
  const qualified = candidates.length;
  state.empty_cycles = qualified === 0 && disc.inserted === 0 ? (state.empty_cycles || 0) + 1 : 0;
  const recent = q.all(`SELECT status FROM actions WHERE site_id = ? AND created_by = 'autopilot' AND status IN ('published', 'verified', 'failed', 'submitted') ORDER BY updated_at DESC LIMIT ?`, siteId, s.pause_after_consecutive_failures);
  const failingStreak = recent.length >= s.pause_after_consecutive_failures && recent.every((r) => r.status === 'failed');
  const intervalH = Math.min(s.max_interval_hours, s.base_interval_hours * 2 ** Math.min(state.empty_cycles, 3));
  state.cycles = (state.cycles || 0) + 1;
  state.interval_hours = intervalH;
  state.last_summary = { at: now(), new_opportunities: disc.inserted, qualified, actions_created: created, generation_stopped: generationStopped, awaiting_writer: awaitingWriter, sources: disc.report };
  // Re-read: the user may have switched Autopilot off while this cycle ran. A cycle may
  // pause Autopilot, but it must never switch it back on.
  const current = q.get('SELECT autopilot, autopilot_state FROM sites WHERE id = ?', siteId);
  if (!current) return { skipped: 'site deleted during cycle' };
  let autopilot = 1;
  if (current.autopilot !== 1) {
    autopilot = 0;
    state.paused_reason = parseJson(current.autopilot_state, {}).paused_reason ?? null;
  } else if (state.empty_cycles >= s.pause_after_empty_cycles) {
    autopilot = 0;
    state.paused_reason = `No new qualified opportunities in ${state.empty_cycles} consecutive cycles`;
  } else if (failingStreak) {
    autopilot = 0;
    state.paused_reason = `Last ${s.pause_after_consecutive_failures} autopilot actions failed`;
  } else {
    state.paused_reason = null;
  }
  // Preserve the monitor marker written by scheduleMonitors, rather than overwriting it
  // with the pre-cycle snapshot. Resume budget-blocked generation in the next UTC window.
  const monitorDate = parseJson(current.autopilot_state, {}).last_monitor_date;
  if (monitorDate) state.last_monitor_date = monitorDate;
  const normalNext = Date.now() + intervalH * 3600_000;
  const budgetNext = new Date();
  budgetNext.setUTCHours(24, 5, 0, 0);
  const next = new Date(budgetStopped ? budgetNext.getTime() : normalNext).toISOString();
  saveState(siteId, state, { autopilot, next_cycle_at: autopilot ? next : null, last_cycle_at: now() });
  if (!autopilot && current.autopilot === 1) log.warn(`Autopilot paused: ${state.paused_reason}`);
  log.info(`Cycle done: ${disc.inserted} new opportunities, ${qualified} qualified, ${created} actions prepared; next in ${intervalH}h`);
  emit('site', { id: siteId });
  site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  return state.last_summary;
}

export function setAutopilot(siteId, on) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  if (!site) throw Object.assign(new Error('Site not found'), { permanent: true });
  const state = siteState(site);
  if (on) {
    state.empty_cycles = 0;
    state.paused_reason = null;
  }
  // Turning it on queues the first cycle now: queuing wakes the Cloudflare alarm, whereas a
  // due time alone waited for the next scheduled check (up to 5 minutes). next_cycle_at is
  // pushed ahead as the scheduler does, so the cycle isn't queued twice.
  saveState(siteId, state, { autopilot: on ? 1 : 0, next_cycle_at: on ? new Date(Date.now() + 3600_000).toISOString() : null });
  if (on && site.status === 'ready') enqueue('autopilot_cycle', { siteId }, { dedupeKey: `cycle:${siteId}`, siteId, maxAttempts: 3 });
  else if (on) q.run('UPDATE sites SET next_cycle_at = ? WHERE id = ?', now(), siteId);
  if (!on) q.run(`UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE dedupe_key = ? AND status = 'queued'`, now(), `cycle:${siteId}`);
  logger('autopilot', { siteId }).info(`Autopilot ${on ? 'enabled' : 'disabled'}`);
}
