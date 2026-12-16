import { q, now, parseJson } from '../db.js';
import { getSettings, isKilled } from '../settings.js';
import { loadIntegration } from '../integrations.js';
import { enqueue } from '../jobs/queue.js';
import { analyzeSite, latestAnalysis } from './analyze.js';
import { discover } from './discover.js';
import { scoreSite } from './score.js';
import { generateContent } from './content.js';
import { createAction, EXECUTABLE, HaltedError, CooldownError, PacingError } from './actions.js';
import { optimizeSite } from './optimize.js';
import { daysSince } from '../lib/text.js';
import { logger, emit } from '../lib/log.js';
import { BudgetExceededError, LlmUnavailableError } from '../llm/index.js';
import { NeedsWriterError } from './drafts.js';
import { rulesHold } from './policy.js';
import { cohortOf, targetPageOf } from './experiment.js';
import { MATURITY_DAYS, parseValue } from './value.js';
import { paceRoom } from './actions.js';
import { channelFit } from './fit.js';

const today = () => new Date().toISOString().slice(0, 10);

// Hard caps on work waiting for a human, per site (settings.autopilot.max_pending_*). A cycle
// never pushes past them; createAction enforces them for work prepared by hand too.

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
  // The page inventory from the site's sitemaps, weekly (index state and earnings come from
  // the sibling engines' reports, imported on the Pages tab).
  if (!site.pages_synced_at || daysSince(site.pages_synced_at) >= 7) {
    jobs.push(enqueue('sync_pages', { siteId }, { dedupeKey: `pages:${siteId}`, siteId, maxAttempts: 2 }));
  }
  saveState(siteId, state);
  return jobs.length;
}

/**
 * Opportunities this site may act on now, best first: open, above the score floor, not on a
 * paused (or probing) channel, not a target in its cooldown, and not held by destination rules.
 */
export function eligibleCandidates(siteId, s = getSettings().autopilot, { rand = Math.random } = {}) {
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
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const cooledList = [...cooled];
  // Only channels that fit this site's audience, and only work worth the owner's time: the
  // expected value per hour must reach the absolute bar for the site's value unit.
  const fit = channelFit(site).channels;
  const bar = getSettings().value_bar || {};
  const worth = (o) => {
    const ev = parseValue(o.expected_value);
    if (!ev) return true;
    return ev.per_hour >= (bar[ev.unit] ?? 0);
  };
  // Exploration: estimates for a channel with no evidence are assumptions, so a channel that
  // never clears the bar on assumptions alone would never be measured. Now and then (share
  // explore_share of cycles) one such low-confidence candidate is tried, labelled as a test.
  const explorable = [];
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
    // Pages in the holdout group are left alone so promotion's effect can be measured.
    const ok = page.filter((o) => fit.has(o.channel) && !rulesHold(o) && cohortOf(site, targetPageOf(o, site)) !== 'holdout');
    candidates.push(...ok.filter(worth).slice(0, 200 - candidates.length));
    for (const o of ok) {
      const ev = parseValue(o.expected_value);
      if (ev && !worth(o) && ev.basis === 'prior' && ev.confidence < 0.3 && explorable.length < 50) explorable.push(o);
    }
    if (page.length < 200) break;
  }
  const share = Math.min(0.3, Math.max(0, s.explore_share ?? 0));
  if (explorable.length && rand() < share) {
    const pick = explorable[Math.floor(rand() * explorable.length)];
    const ev = parseValue(pick.expected_value) || {};
    // Recorded on the opportunity, so the action's prediction snapshot says it was a test.
    const marked = { ...ev, exploration: true };
    q.run('UPDATE opportunities SET expected_value = ? WHERE id = ?', JSON.stringify(marked), pick.id);
    candidates.push({ ...pick, expected_value: JSON.stringify(marked) });
  }
  return { candidates, cooldownSince };
}

/**
 * Works down each lane's ranked candidates until its quota is filled. A candidate that is
 * skipped (cooldown, blocked draft, failure) or needs a writer is backfilled by the next one;
 * a target is tried once per cycle; at most `maxTries` drafts are attempted in all.
 * tryOne returns 'created' | 'skipped' | 'free' (nothing attempted) | 'stop'.
 */
export async function fillLanes(lanes, quota, { maxTries, stop, tryOne }) {
  const used = new Set();
  const tally = { created: 0, tries: 0, duplicate_target: 0, stopped: false };
  for (const lane of ['exec', 'manual']) {
    for (const o of lanes[lane]) {
      if (quota[lane] <= 0) break;
      if (stop() || tally.tries >= maxTries) return tally;
      if (o.target && used.has(o.target)) {
        tally.duplicate_target++;
        continue;
      }
      const r = await tryOne(o, lane);
      if (r === 'stop') {
        tally.stopped = true;
        return tally;
      }
      if (r === 'free') continue;
      tally.tries++;
      if (o.target) used.add(o.target);
      if (r === 'created') {
        quota[lane]--;
        tally.created++;
      }
    }
  }
  return tally;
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
  // Room first: with the waiting-work caps or this week's pace already used up, nothing could
  // be added, so discovery (outbound requests, and AI spend where used) is not run at all.
  const pendingApprovals = q.get(`SELECT COUNT(*) AS n FROM actions WHERE site_id = ? AND status = 'pending_approval'`, siteId).n;
  const pendingManual = q.get(`SELECT COUNT(*) AS n FROM actions WHERE site_id = ? AND status = 'manual_todo'`, siteId).n;
  const room = paceRoom(siteId);
  const capRoom = Math.max(0, s.max_pending_approvals - pendingApprovals) + Math.max(0, s.max_pending_manual - pendingManual);
  let disc = { inserted: 0, skipped_for_room: true };
  if (room > 0 && capRoom > 0) {
    disc = await discover(siteId, { signal });
    scoreSite(siteId);
  } else {
    log.info(`Discovery skipped: ${room === 0 ? 'this week\'s pace for the site is used up' : 'waiting work is at its caps'}`);
  }

  const { candidates } = room > 0 && capRoom > 0 ? eligibleCandidates(siteId, s) : { candidates: [] };
  // The lane is the mode the action will really get: a connected integration whose channel is
  // set to manual publishing produces a manual task, not an automated action.
  const approval = getSettings().approval;
  const laneOf = (o) => {
    const conn = EXECUTABLE[`${o.channel}:${o.kind}`];
    return conn && (approval[conn] || 'approval') !== 'manual' && loadIntegration(conn) ? 'exec' : 'manual';
  };
  const lanes = { exec: [], manual: [] };
  for (const o of candidates) lanes[laneOf(o)].push(o);
  // Quota per lane: the per-cycle maximum, never more than the room left under the caps on
  // work waiting for a person. Skipped candidates (cooldown, blocked draft, needs a writer,
  // duplicate target) are backfilled from the next best in the same lane.
  const quota = {
    exec: Math.max(0, Math.min(s.max_actions_per_cycle, s.max_pending_approvals - pendingApprovals, room)),
    manual: Math.max(0, Math.min(s.max_manual_tasks_per_cycle, s.max_pending_manual - pendingManual, room)),
  };
  // Both lanes share the week's room: never prepare more than it allows in all.
  if (quota.exec + quota.manual > room) quota.manual = Math.max(0, room - quota.exec);
  // Bounded: at most this many drafts are attempted per cycle, however many are skipped.
  const maxTries = 3 * (quota.exec + quota.manual) + 3;
  const cooldownDays = getSettings().same_target_cooldown_days;
  let generationStopped = null;
  let awaitingWriter = 0;
  const stillOn = () => q.get('SELECT autopilot FROM sites WHERE id = ?', siteId)?.autopilot === 1;
  const skipped = { cooldown: 0, blocked: 0, duplicate_target: 0, failed: 0 };
  const tally = await fillLanes(lanes, quota, {
    maxTries,
    // Stopped, killed, or Autopilot turned off (or the site deleted) while the cycle ran.
    stop: () => signal?.aborted || isKilled() || !stillOn(),
    tryOne: async (o) => {
      try {
        const contentId = await generateContent(o.id, { signal, createdBy: 'autopilot' });
        if (q.get('SELECT status FROM contents WHERE id = ?', contentId).status === 'blocked') {
          skipped.blocked++;
          return 'skipped';
        }
        createAction(contentId, { createdBy: 'autopilot', cooldownDays });
        return 'created';
      } catch (err) {
        if (err instanceof NeedsWriterError) {
          // Not a failure and no work done: this format needs a person or an AI provider.
          awaitingWriter++;
          return 'free';
        }
        if (err instanceof PacingError) {
          // The site's weekly pace is used up: nothing more can be prepared this cycle.
          log.info(err.message);
          return 'stop';
        }
        if (err instanceof CooldownError) {
          skipped.cooldown++;
          log.info(`Skipped opportunity #${o.id}: ${err.message}`);
          return 'skipped';
        }
        if (err instanceof BudgetExceededError || err instanceof LlmUnavailableError) {
          generationStopped = err.message;
          log.warn(`Content generation stopped: ${err.message}`);
          return 'stop';
        }
        if (signal?.aborted) throw err;
        skipped.failed++;
        log.warn(`Could not prepare opportunity #${o.id}: ${err.message}`);
        return 'skipped';
      }
    },
  });
  const created = tally.created;
  skipped.duplicate_target = tally.duplicate_target;

  scheduleMonitors(siteId);
  optimizeSite(siteId);

  // Adaptive frequency and stopping conditions.
  const qualified = candidates.length;
  // A cycle that had no room is not an empty one: the queue is full, not the niche.
  if (!disc.skipped_for_room) state.empty_cycles = qualified === 0 && disc.inserted === 0 ? (state.empty_cycles || 0) + 1 : 0;
  const recent = q.all(`SELECT status FROM actions WHERE site_id = ? AND created_by = 'autopilot' AND status IN ('published', 'verified', 'failed', 'submitted') ORDER BY updated_at DESC LIMIT ?`, siteId, s.pause_after_consecutive_failures);
  const failingStreak = recent.length >= s.pause_after_consecutive_failures && recent.every((r) => r.status === 'failed');
  const intervalH = Math.min(s.max_interval_hours, s.base_interval_hours * 2 ** Math.min(state.empty_cycles || 0, 3));
  state.cycles = (state.cycles || 0) + 1;
  state.interval_hours = intervalH;
  state.last_summary = { at: now(), new_opportunities: disc.inserted, qualified, actions_created: created, generation_stopped: generationStopped, awaiting_writer: awaitingWriter, skipped, sources: disc.report, room_this_week: room, discovery_skipped: Boolean(disc.skipped_for_room) };
  // Re-read: the user may have switched Autopilot off while this cycle ran. A cycle may
  // pause Autopilot, but it must never switch it back on.
  const current = q.get('SELECT autopilot, autopilot_state FROM sites WHERE id = ?', siteId);
  if (!current) return { skipped: 'site deleted during cycle' };
  // Merge into what is stored now, not the copy read at the start: scheduleMonitors (and the
  // user) may have written fields during the cycle, and the stale copy would erase them.
  const stored = parseJson(current.autopilot_state, {});
  for (const k of ['last_monitor_date']) if (stored[k] !== undefined) state[k] = stored[k];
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
  const next = new Date(Date.now() + intervalH * 3600_000).toISOString();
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
