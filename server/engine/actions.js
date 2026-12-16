import crypto from 'node:crypto';
import { q, now, parseJson, tx } from '../db.js';
import { getSettings, isKilled } from '../settings.js';
import { loadIntegration, setIntegrationStatus } from '../integrations.js';
import { CONNECTORS } from '../connectors/index.js';
import { enqueue } from '../jobs/queue.js';
import { checkBacklink } from '../lib/page.js';
import { qualityOf } from './content.js';
import { domainOf } from '../lib/text.js';
import { indexnowDecision } from './siblings.js';
import { pageChangedAt } from './analyze.js';
import { bindingFor, bindingMismatch, rulesHold } from './policy.js';
import { logger, emit } from '../lib/log.js';
import { markTreated } from './experiment.js';
import { campaignFor, assertActionRoom } from './campaigns.js';
import { fits } from './fit.js';

/** Which opportunity types can be executed by which connector. Everything else is a manual task. */
export const EXECUTABLE = {
  'devto:publish': 'devto',
  'hashnode:publish': 'hashnode',
  'bluesky:social': 'bluesky',
  'mastodon:social': 'mastodon',
  'indexnow:indexing': 'indexnow',
};

export class DeferError extends Error {
  constructor(untilMs, reason) {
    super(reason);
    this.name = 'DeferError';
    this.untilMs = untilMs;
  }
}

export class HaltedError extends Error {
  constructor() {
    super('Emergency stop is active');
    this.name = 'HaltedError';
  }
}

// Connectors whose API deduplicates a repeated request (Mastodon's Idempotency-Key) or for
// which a repeat is harmless (an IndexNow ping); only these are retried after an unknown outcome.
const IDEMPOTENT = new Set(['mastodon', 'indexnow']);

const permanent = (msg) => Object.assign(new Error(msg), { permanent: true });

/** Exactly what a connector receives. Approval freezes this object; publishing sends only it. */
export function buildPayload(c, site) {
  const meta = parseJson(c.meta, {});
  const link = c.link_url || site.url;
  const page = new URL(link);
  return {
    title: c.title || null,
    body: c.body || '',
    link,
    // Set only for a genuine republication (the original page) — and for an IndexNow ping,
    // where it is the page being submitted. A new article claims no canonical.
    canonical: c.channel === 'indexnow' ? `${page.origin}${page.pathname}${page.search}` : meta.canonical || null,
    tags: meta.tags || [],
    description: meta.description || null,
    displayLink: `${site.domain}${page.pathname === '/' ? '' : page.pathname}`,
  };
}

/** The approval's binding: this content, from this account, under this policy version. */
function bindingOf(connector, integ, c, by) {
  return { ...bindingFor({ connector, integ, contentId: c.id, sourceHash: parseJson(c.meta, {}).source?.hash || null }), approved_by: by };
}

const KEYS = ['body', 'canonical', 'description', 'displayLink', 'link', 'tags', 'title'];
export const payloadHash = (p) => crypto.createHash('sha256').update(JSON.stringify(p, KEYS)).digest('hex');

const failedChecks = (quality) => quality.checks.filter((x) => !x.ok && x.severity === 'block').map((x) => x.message).join('; ');

/** Freezes the approved payload and account on the action (neither can change underneath it). */
function sealApproval(actionId, payload, binding) {
  return { approved_payload: payload, approved_hash: payloadHash(payload), approved_binding: binding, approved_at: now(), target_url: payload.link };
}

function touch(id, fields) {
  const keys = Object.keys(fields);
  q.run(`UPDATE actions SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => fields[k]), now(), id);
  emit('action', { id, ...fields });
}

export function getAction(id) {
  const a = q.get('SELECT * FROM actions WHERE id = ?', id);
  return a ? { ...a, result: parseJson(a.result, {}) } : null;
}

/** Plans an action for approved content: picks connector + mode from integrations and the approval policy. */
/** A target this owner already pitched within the cooldown, across all their sites. */
export class CooldownError extends Error {
  constructor(target, days) {
    super(`${target} was already targeted in the last ${days} days (portfolio-wide cooldown)`);
    this.name = 'CooldownError';
    this.permanent = true;
  }
}

/** Refused because the site's weekly pace (sent plus waiting) is used up. */
export class PacingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PacingError';
    this.permanent = true;
  }
}

/**
 * @param cooldownDays when set (Autopilot), refuses a target that any site of this workspace
 *   targeted within that many days. Checked inside the same transaction that creates the
 *   action, so two concurrent cycles cannot both claim it.
 */
export function createAction(contentId, { createdBy = 'user', cooldownDays = null } = {}) {
  const c = q.get('SELECT * FROM contents WHERE id = ?', contentId);
  if (!c) throw permanent('Content not found');
  if (['blocked', 'rejected'].includes(c.status)) throw permanent('Content must pass quality checks (edit it first) and not be rejected');
  const o = c.opportunity_id ? q.get('SELECT * FROM opportunities WHERE id = ?', c.opportunity_id) : null;
  if (!o) throw permanent('Content has no opportunity');
  const hold = rulesHold(o);
  if (hold && /prohibit/.test(hold)) throw permanent(`Not prepared: ${hold}`);
  const settings = getSettings();
  const siteRow = q.get('SELECT * FROM sites WHERE id = ?', c.site_id);
  if (!fits(siteRow, o.channel)) throw permanent(`${o.channel} is not one of this site's channels (add it under the site's Channels tab if its audience fits)`);
  // Same rule for every action, prepared by Autopilot or by hand.
  if (cooldownDays == null && o.source !== 'own-channel') cooldownDays = settings.same_target_cooldown_days;
  let connector = EXECUTABLE[`${o.channel}:${o.kind}`];
  const integ = connector ? loadIntegration(connector) : null;
  let mode = connector && integ ? settings.approval[connector] || 'approval' : 'manual';
  if (mode === 'manual' || !integ) connector = 'manual';
  if (connector === 'manual') mode = 'manual';
  // Text filled from a template is never published unattended: a person approves it.
  if (mode === 'auto' && c.model === 'template') mode = 'approval';
  const status = mode === 'manual' ? 'manual_todo' : mode === 'approval' ? 'pending_approval' : 'approved';
  const type = connector === 'manual' ? (o.channel === 'web' ? 'outreach' : 'manual') : connector === 'indexnow' ? 'ping' : 'publish';
  const ts = now();
  const site = siteRow;
  const payload = buildPayload(c, site);
  if (status === 'approved') {
    const quality = qualityOf(c, payload);
    if (!quality.passed) throw permanent(`Content fails quality checks: ${failedChecks(quality)}`);
  }
  const seal = status === 'approved'
    ? sealApproval(null, payload, bindingOf(connector, integ, c, 'policy'))
    : { approved_payload: null, approved_hash: null, approved_binding: null, approved_at: null, target_url: payload.link };
  const campaign = campaignFor(o);
  const id = tx(() => {
    // Never two in-flight actions for one opportunity, whatever number of drafts it took, and
    // never a second post to a third-party destination (a thread, list or publication). Your
    // own accounts may be posted to again once the earlier post is live, within the cooldown.
    // A sealed approval is never replaced.
    const done = o.source === 'own-channel' ? ",'published','verified'" : '';
    const live = q.get(
      `SELECT id, status FROM actions WHERE opportunity_id = ? AND status NOT IN ('cancelled', 'failed'${done}) AND idempotency_key != ? LIMIT 1`,
      o.id, `content:${c.id}`,
    );
    if (live) throw permanent(`This opportunity already has action #${live.id} (${live.status}); cancel or reject it before preparing another`);
    // An existing action for this content is reused below, so only a new one counts against the campaign.
    const isNew = !q.get('SELECT 1 FROM actions WHERE idempotency_key = ?', `content:${c.id}`);
    if (isNew) {
      assertActionRoom(campaign);
      // Pacing governor, for work prepared by hand as well as by Autopilot: this week's touches
      // plus work already waiting may not exceed the site's weekly pace.
      if (!UNPACED.has(connector) && paceRoom(c.site_id) <= 0) {
        throw new PacingError(`This site's pace is used up for this week (${settings.pacing.per_site_per_week} touches, counting work already waiting). Clear or finish waiting items, or raise the pace in Settings.`);
      }
      // Caps on work waiting for a person, per site, however it was prepared.
      const ap = settings.autopilot;
      if (status !== 'approved') {
        const col = status === 'pending_approval' ? 'pending_approval' : 'manual_todo';
        const cap = status === 'pending_approval' ? ap.max_pending_approvals : ap.max_pending_manual;
        const n = q.get('SELECT COUNT(*) AS n FROM actions WHERE site_id = ? AND status = ?', c.site_id, col).n;
        if (n >= cap) throw permanent(`This site already has ${n} item(s) waiting (${status === 'pending_approval' ? 'approvals' : 'manual tasks'}; limit ${cap}). Clear some first.`);
      }
      // One page goes to one developer blog platform per 90 days, not to both.
      if (['devto', 'hashnode'].includes(o.channel)) {
        const page = stripQuery(payload.link);
        const other = q.all(
          `SELECT id, channel, target_url FROM actions WHERE site_id = ? AND channel IN ('devto', 'hashnode') AND channel != ?
             AND created_at > ? AND status NOT IN ('cancelled', 'failed', 'rejected')`,
          c.site_id, o.channel, new Date(Date.now() - 90 * DAY).toISOString(),
        ).find((x) => stripQuery(x.target_url) === page);
        if (other) throw permanent(`This page already went to ${other.channel} (action #${other.id}) in the last 90 days; one developer platform per page`);
      }
    }
    if (cooldownDays && o.target) {
      const since = new Date(Date.now() - cooldownDays * 86400_000).toISOString();
      const clash = q.get(
        `SELECT a.id FROM actions a JOIN opportunities x ON x.id = a.opportunity_id
         WHERE x.target = ? AND a.created_at > ? AND a.status != 'cancelled' AND a.idempotency_key != ? LIMIT 1`,
        o.target, since, `content:${c.id}`,
      );
      if (clash) throw new CooldownError(o.target, cooldownDays);
    }
    const r = q.run(
      `INSERT INTO actions (site_id, opportunity_id, content_id, connector, integration_id, channel, type, mode, status, idempotency_key, created_by, created_at, updated_at,
         approved_payload, approved_hash, approved_binding, approved_at, target_url, predicted, campaign_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING`,
      c.site_id, o.id, c.id, connector, integ?.id ?? null, o.channel, type, mode, status, `content:${c.id}`, createdBy, ts, ts,
      seal.approved_payload, seal.approved_hash, seal.approved_binding, seal.approved_at, seal.target_url,
      // What the value model expected when this was chosen; never updated, so it can be checked later.
      o.expected_value ?? null, campaign?.id ?? null,
    );
    const row = q.get('SELECT id FROM actions WHERE idempotency_key = ?', `content:${c.id}`);
    if (r.changes) {
      q.run(`UPDATE contents SET status = 'queued', updated_at = ? WHERE id = ?`, ts, c.id);
      q.run(`UPDATE opportunities SET status = 'queued', updated_at = ? WHERE id = ?`, ts, o.id);
      // Same transaction as the action: an approved action always has its job.
      if (status === 'approved') enqueue('execute_action', { actionId: row.id }, { dedupeKey: `exec:${row.id}`, siteId: c.site_id, maxAttempts: 4 });
    }
    return { id: row.id, created: r.changes > 0 };
  });
  if (id.created) {
    logger('actions', { siteId: c.site_id, actionId: id.id }).info(`Action #${id.id} created: ${type} via ${connector} (${status})`);
    emit('action', { id: id.id, status });
  }
  return id.id;
}

/**
 * Approves the final text (with optional last edits). The exact payload is quality-checked
 * and frozen with a SHA-256 hash; publishing later sends only that frozen payload.
 */
export function approveAction(id, { body, title } = {}) {
  const a = getAction(id);
  if (!a || a.status !== 'pending_approval') throw permanent('Only actions awaiting approval can be approved');
  const c = q.get('SELECT * FROM contents WHERE id = ?', a.content_id);
  if (!c) throw permanent('The content for this action no longer exists');
  const site = q.get('SELECT * FROM sites WHERE id = ?', a.site_id);
  // The approver approves the account that is connected now; it is named on the binding.
  const integ = loadIntegration(a.connector, a.integration_id || undefined) || loadIntegration(a.connector);
  if (!integ) throw permanent(`Connect a ${CONNECTORS[a.connector]?.name || a.connector} account before approving`);
  const final = { ...c, title: title ?? c.title, body: body ?? c.body };
  const payload = buildPayload(final, site);
  const quality = qualityOf(c, payload);
  if (!quality.passed) throw permanent(`Not approved — the final text fails quality checks: ${failedChecks(quality)}`);
  tx(() => {
    q.run(`UPDATE contents SET body = ?, title = ?, quality = ?, status = 'approved', updated_at = ? WHERE id = ?`, final.body, final.title, quality, now(), c.id);
    touch(id, { status: 'approved', integration_id: integ.id ?? null, ...sealApproval(id, payload, bindingOf(a.connector, integ, c, 'user')) });
    enqueue('execute_action', { actionId: id }, { dedupeKey: `exec:${id}`, siteId: a.site_id, maxAttempts: 4 });
  });
  logger('actions', { siteId: a.site_id, actionId: id }).info(`Action #${id} approved`);
}

export function rejectAction(id, reason = 'Rejected by reviewer') {
  const a = getAction(id);
  if (!a || !['pending_approval', 'manual_todo', 'approved', 'needs_review'].includes(a.status)) throw permanent('Action cannot be rejected in its current state');
  touch(id, { status: 'cancelled', last_error: reason, finished_at: now() });
  q.run(`UPDATE contents SET status = 'rejected', updated_at = ? WHERE id = ?`, now(), a.content_id);
  q.run(`UPDATE opportunities SET status = 'dismissed', status_reason = ?, updated_at = ? WHERE id = ?`, reason, now(), a.opportunity_id);
  q.run(`UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE dedupe_key = ? AND status = 'queued'`, now(), `exec:${id}`);
  logger('actions', { siteId: a.site_id, actionId: id }).info(`Action #${id} cancelled: ${reason}`);
}

const liveJob = (key) => q.get(`SELECT id FROM jobs WHERE dedupe_key = ? AND status IN ('queued', 'running') LIMIT 1`, key);
const lastJob = (key) => q.get(`SELECT status, last_error FROM jobs WHERE dedupe_key = ? ORDER BY id DESC LIMIT 1`, key);

/**
 * Brings actions and their jobs back into agreement after crashes, exhausted retries or an
 * operator cancelling a job. Never sends anything itself and never re-sends a request whose
 * outcome is unknown: those go to needs_review for a human to check the platform.
 */
export function reconcileActions() {
  const out = { requeued: 0, failed: 0, cancelled: 0, review: 0, recovered: 0 };
  const ts = now();
  for (const a of q.all(`SELECT * FROM actions WHERE status IN ('approved', 'running')`)) {
    const key = `exec:${a.id}`;
    if (liveJob(key)) continue;
    const last = lastJob(key);
    const log = logger('actions', { siteId: a.site_id, actionId: a.id });
    if (a.status === 'running') {
      // The process stopped after the request may have been sent.
      if (a.external_id) {
        touch(a.id, { status: 'submitted', finished_at: a.finished_at || ts });
        enqueue('verify_action', { actionId: a.id }, { dedupeKey: `verify:${a.id}`, siteId: a.site_id });
        out.recovered++;
      } else {
        touch(a.id, { status: 'needs_review', last_error: 'Publishing was interrupted and its outcome is unknown. Check the platform for the post before retrying.' });
        log.warn(`Action #${a.id}: interrupted mid-publish with no job left — needs review`);
        out.review++;
      }
    } else if (last?.status === 'dead') {
      touch(a.id, { status: 'failed', last_error: `Gave up after its retries: ${last.last_error || 'unknown error'}`, finished_at: ts });
      log.error(`Action #${a.id} failed: execution retries exhausted`);
      out.failed++;
    } else if (last?.status === 'cancelled') {
      touch(a.id, { status: 'cancelled', last_error: 'Its execution job was cancelled', finished_at: ts });
      q.run(`UPDATE opportunities SET status = 'new', updated_at = ? WHERE id = ? AND status = 'queued'`, ts, a.opportunity_id);
      out.cancelled++;
    } else {
      // Approved but never queued (or its job record was pruned): queue it now.
      enqueue('execute_action', { actionId: a.id }, { dedupeKey: key, siteId: a.site_id, maxAttempts: 4 });
      log.warn(`Action #${a.id} was approved with no execution job — queued`);
      out.requeued++;
    }
  }
  return out;
}

/** A human completed a manual task and reports where it went live. */
export function completeManual(id, url) {
  const a = getAction(id);
  if (!a || !['manual_todo', 'needs_review'].includes(a.status)) throw permanent('Only manual or needs-review actions can be completed by hand');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw permanent('A valid URL of the live post/listing is required');
  }
  if (!/^https?:$/.test(parsed.protocol)) throw permanent('The live URL must start with http:// or https://');
  touch(id, { status: 'submitted', external_url: parsed.toString(), finished_at: now(), result: { ...a.result, reported_by: 'user' } });
  q.run(`UPDATE contents SET status = 'used', updated_at = ? WHERE id = ?`, now(), a.content_id);
  q.run(`UPDATE opportunities SET status = 'done', updated_at = ? WHERE id = ?`, now(), a.opportunity_id);
  enqueue('verify_action', { actionId: id }, { dedupeKey: `verify:${id}`, siteId: a.site_id, runAt: Date.now() + 5000 });
}

const DAY = 86400_000;
// Channels that are not a public touch (a search engine notification) do not count toward pacing.
const UNPACED = new Set(['indexnow']);

/** When each touch of the outside world happened: first send of an automated action, or completion of a manual task. */
function touchTimes({ siteId = null, since, exceptId = 0 }) {
  const siteSql = siteId == null ? '' : 'AND a.site_id = ?';
  const siteArg = siteId == null ? [] : [siteId];
  const auto = q.all(
    `SELECT MIN(t.started_at) AS at FROM actions a JOIN action_attempts t ON t.action_id = a.id
     WHERE a.connector NOT IN ('manual', 'indexnow') AND a.id != ? ${siteSql} GROUP BY a.id HAVING at > ?`,
    exceptId, ...siteArg, since,
  );
  const manual = q.all(
    `SELECT a.finished_at AS at FROM actions a
     WHERE a.connector = 'manual' AND a.status IN ('submitted', 'published', 'verified') AND a.finished_at > ? AND a.id != ? ${siteSql}`,
    since, exceptId, ...siteArg,
  );
  return [...auto, ...manual].map((r) => Date.parse(r.at)).filter(Number.isFinite).sort((x, y) => x - y);
}

/**
 * Pacing governor: per site at most N touches a week and at least H hours apart, and at most
 * M across the whole workspace per day. Returns { ms, reason } (ms = 0: go).
 */
export function paceDelay(siteId, actionId = 0, connector = null) {
  if (UNPACED.has(connector)) return { ms: 0 };
  const p = getSettings().pacing;
  const t = Date.now();
  const iso = (ms) => new Date(t - ms).toISOString();
  const week = touchTimes({ siteId, since: iso(7 * DAY), exceptId: actionId });
  let wait = 0;
  let reason = null;
  const later = (ms, why) => {
    if (ms > wait) {
      wait = ms;
      reason = why;
    }
  };
  if (week.length >= p.per_site_per_week) {
    const k = week.length - p.per_site_per_week;
    later((week[k] ?? t) + 7 * DAY - t + 1000, `this site already had ${week.length} of its ${p.per_site_per_week} touches this week`);
  }
  const last = week[week.length - 1];
  if (last && last + p.min_hours_between * 3600_000 > t) later(last + p.min_hours_between * 3600_000 - t + 1000, `less than ${p.min_hours_between} h since this site's last touch`);
  const day = touchTimes({ since: iso(DAY), exceptId: actionId });
  if (day.length >= p.portfolio_per_day) {
    const k = day.length - p.portfolio_per_day;
    later((day[k] ?? t) + DAY - t + 1000, `the workspace already had ${day.length} of its ${p.portfolio_per_day} touches today`);
  }
  return { ms: wait, reason };
}

/** Touches this site can still take this week, counting work already waiting (approvals, tasks, queued sends). */
export function paceRoom(siteId) {
  const p = getSettings().pacing;
  const used = touchTimes({ siteId, since: new Date(Date.now() - 7 * DAY).toISOString() }).length;
  const waiting = q.get(
    `SELECT COUNT(*) AS n FROM actions WHERE site_id = ? AND connector != 'indexnow' AND status IN ('pending_approval', 'manual_todo', 'approved', 'running')`,
    siteId,
  ).n;
  return Math.max(0, p.per_site_per_week - used - waiting);
}

/** Milliseconds to wait before this connector may act again under the configured limits (0 = go). */
export function rateLimitDelay(connector) {
  const s = getSettings();
  const t = Date.now();
  const lim = s.rate_limits[connector];
  const since = (ms) => new Date(t - ms).toISOString();
  if (lim) {
    // Every attempt counts, retries included (an action's own started_at is overwritten by a retry).
    const day = q.all(`SELECT started_at FROM action_attempts WHERE connector = ? AND started_at > ? ORDER BY started_at`, connector, since(86400_000));
    if (day.length >= lim.per_day) return Date.parse(day[day.length - lim.per_day].started_at) + 86400_000 - t + 1000;
    const hour = day.filter((r) => Date.parse(r.started_at) > t - 3600_000);
    if (hour.length >= lim.per_hour) return Date.parse(hour[hour.length - lim.per_hour].started_at) + 3600_000 - t + 1000;
  }
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  const today = q.get(`SELECT COUNT(*) AS n FROM action_attempts WHERE connector != 'manual' AND started_at >= ?`, midnight.toISOString()).n;
  if (today >= s.budgets.max_actions_per_day) return midnight.getTime() + 86400_000 - t + 1000;
  return 0;
}

// Actions being executed by this process. A Durable Object or Node server is one process, so
// this stops a second concurrent run of the same action (e.g. resuming an "interrupted" send
// that is in fact still in flight); after a restart it is empty, which is what recovery needs.
const inFlight = new Set();

export async function executeAction(actionId, opts = {}) {
  if (inFlight.has(actionId)) return { skipped: 'already executing' };
  inFlight.add(actionId);
  try {
    return await runAction(actionId, opts);
  } finally {
    inFlight.delete(actionId);
  }
}

async function runAction(actionId, { signal } = {}) {
  const a = getAction(actionId);
  if (!a) throw permanent('Action not found');
  const log = logger('execute', { siteId: a.site_id, actionId });
  if (['submitted', 'published', 'verified', 'cancelled', 'failed'].includes(a.status)) return { skipped: a.status };
  if (['pending_approval', 'manual_todo'].includes(a.status)) throw permanent(`Action is ${a.status}; it cannot run`);
  const def = CONNECTORS[a.connector];
  if (!def?.publish) throw permanent(`Connector ${a.connector} cannot publish`);

  if (a.status === 'running' && a.external_id) {
    touch(actionId, { status: 'submitted' });
    enqueue('verify_action', { actionId }, { dedupeKey: `verify:${actionId}`, siteId: a.site_id });
    return { recovered: true };
  }
  if (a.status === 'running' || a.status === 'needs_review') {
    if (!IDEMPOTENT.has(a.connector)) {
      touch(actionId, { status: 'needs_review', last_error: 'A previous attempt was interrupted after the request was sent. Check the platform for a duplicate before retrying.' });
      log.warn(`Action #${actionId} needs review: interrupted mid-publish`);
      return { needsReview: true };
    }
  }
  if (isKilled()) throw new HaltedError();
  const wait = rateLimitDelay(a.connector);
  if (wait > 0) throw new DeferError(Date.now() + wait, `Rate limit for ${a.connector}; retry in ${Math.ceil(wait / 60000)} min`);
  const pace = paceDelay(a.site_id, a.id, a.connector);
  if (pace.ms > 0) throw new DeferError(Date.now() + pace.ms, `Paced: ${pace.reason}; retry in ${Math.ceil(pace.ms / 3600_000)} h`);

  const c = q.get('SELECT * FROM contents WHERE id = ?', a.content_id);
  const site = q.get('SELECT * FROM sites WHERE id = ?', a.site_id);
  if (!c) throw permanent('The content for this action no longer exists');
  const back = (reason) => {
    touch(actionId, { status: 'pending_approval', last_error: `${reason}. Review it and approve again.` });
    log.warn(`Action #${actionId} sent back for approval: ${reason}`);
    return { needsApproval: true, reason };
  };
  // Only the account the action was approved for: never a substitute.
  const integ = a.integration_id != null ? loadIntegration(a.connector, a.integration_id) : loadIntegration(a.connector);
  const boundToEnv = a.integration_id == null && integ?.id != null;
  let payload = parseJson(a.approved_payload, null);
  let binding = parseJson(a.approved_binding, null);
  if (!a.approved_hash && a.mode === 'auto' && a.status === 'approved') {
    // Created before approvals were sealed, under the auto policy: seal what is there now.
    if (!integ) return back('No connected account for this channel');
    payload = buildPayload(c, site);
    binding = bindingOf(a.connector, integ, c, 'policy');
    touch(actionId, sealApproval(actionId, payload, binding));
  } else if (!payload || payloadHash(payload) !== a.approved_hash) {
    return back('The approved text is missing or does not match its approval hash');
  }
  const mismatch = boundToEnv ? 'A different account is connected than the one approved' : bindingMismatch(binding, { connector: a.connector, integ });
  if (mismatch) return back(mismatch);
  // The publishing policy is read again at send time: a channel switched to manual or to
  // approval since then stops unattended sends.
  const policy = getSettings().approval[a.connector] || 'approval';
  if (policy === 'manual') {
    touch(actionId, { status: 'manual_todo', mode: 'manual', last_error: 'Publishing for this channel was switched to manual' });
    return { manual: true };
  }
  if (policy === 'approval' && binding.approved_by !== 'user') return back('This channel now requires approval');

  // The destination is checked again at send time: its rules may now prohibit or be unknown,
  // and the owner may have paused the channel since approval.
  const opp = a.opportunity_id ? q.get('SELECT * FROM opportunities WHERE id = ?', a.opportunity_id) : null;
  const hold = opp && rulesHold(opp);
  if (hold && /prohibit/.test(hold)) {
    touch(actionId, { status: 'cancelled', last_error: `Not sent: ${hold}`, finished_at: now() });
    log.warn(`Action #${actionId} cancelled at send time: ${hold}`);
    return { held: hold };
  }
  if (hold) return back(hold);
  const chan = q.get('SELECT paused, manual_override FROM channel_stats WHERE site_id = ? AND channel = ?', a.site_id, a.channel);
  if (chan?.paused && chan.manual_override) return back('You paused this channel');

  if (a.connector === 'indexnow') {
    // When the page content actually changed (content fingerprints), not when GrowthPilot
    // first noticed the opportunity: a sibling's later send of the same version holds this one.
    const changedAt = pageChangedAt(a.site_id) || opp?.discovered_at;
    const d = await indexnowDecision(site.domain, payload.canonical, { changedAt });
    if (d.defer) throw new DeferError(Date.now() + 6 * 3600_000, `Held: ${d.reason}`);
    if (!d.go) {
      touch(actionId, { status: 'cancelled', last_error: `Held to avoid a duplicate send: ${d.reason}`, finished_at: now() });
      q.run(`UPDATE opportunities SET status = 'dismissed', updated_at = ? WHERE id = ?`, now(), a.opportunity_id);
      log.info(`Action #${actionId} held: ${d.reason}`);
      return { held: d.reason };
    }
  }
  const quality = qualityOf(c, payload);
  if (!quality.passed) {
    touch(actionId, { status: 'failed', last_error: `Final text fails quality checks: ${failedChecks(quality)}`, finished_at: now() });
    log.warn(`Action #${actionId} not published: final text fails quality checks`);
    throw permanent(`Final text fails quality checks: ${failedChecks(quality)}`);
  }
  // Reserve this attempt atomically: the stop switch, the rate limits and the action's state
  // are checked and the attempt recorded in one transaction, so two workers (or a late one)
  // cannot both send, and concurrent sends cannot both fit under the same limit.
  const ts = now();
  const attempt = tx(() => {
    if (isKilled()) return { halted: true };
    const w = rateLimitDelay(a.connector);
    if (w > 0) return { wait: w };
    const pc = paceDelay(a.site_id, a.id, a.connector);
    if (pc.ms > 0) return { wait: pc.ms, paced: pc.reason };
    const claimed = q.run(`UPDATE actions SET status = 'running', started_at = ?, attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ? AND status = ?`, ts, ts, actionId, a.status);
    if (!claimed.changes) return { lost: true };
    const r = q.run('INSERT INTO action_attempts (action_id, connector, integration_id, started_at) VALUES (?, ?, ?, ?)', actionId, a.connector, integ.id ?? null, ts);
    return { id: Number(r.lastInsertRowid) };
  });
  if (attempt.halted) throw new HaltedError();
  if (attempt.wait) throw new DeferError(Date.now() + attempt.wait, attempt.paced ? `Paced: ${attempt.paced}` : `Rate limit for ${a.connector}; retry in ${Math.ceil(attempt.wait / 60000)} min`);
  if (attempt.lost) return { skipped: 'another worker took this action' };
  const settle = (outcome, detail = null) => q.run('UPDATE action_attempts SET outcome = ?, detail = ?, finished_at = ? WHERE id = ?', outcome, detail, now(), attempt.id);
  emit('action', { id: actionId, status: 'running' });
  log.info(`Executing action #${actionId} via ${def.name} (account: ${integ.label || 'environment'})`);
  try {
    const res = await def.publish(integ.config, payload, { signal, idempotencyKey: a.idempotency_key });
    const status = res.state === 'published' && !res.terminal ? 'published' : 'submitted';
    touch(actionId, { status, external_id: res.externalId, external_url: res.url, finished_at: now(), result: { ...a.result, note: res.note || null, terminal: Boolean(res.terminal) } });
    settle(status, res.url || null);
    q.run(`UPDATE contents SET status = 'used', updated_at = ? WHERE id = ?`, now(), c.id);
    q.run(`UPDATE opportunities SET status = 'done', updated_at = ? WHERE id = ?`, now(), a.opportunity_id);
    setIntegrationStatus(integ.id, 'ok');
    log.info(`Action #${actionId} ${status === 'published' ? 'published' : 'submitted'}${res.url ? `: ${res.url}` : ''}${res.note ? ` — ${res.note}` : ''}`);
    if (!res.terminal) enqueue('verify_action', { actionId }, { dedupeKey: `verify:${actionId}`, siteId: a.site_id, runAt: Date.now() + 60_000 });
    return { status, url: res.url };
  } catch (err) {
    if (signal?.aborted) {
      settle('unknown', 'aborted in flight');
      touch(actionId, { status: 'needs_review', last_error: `Aborted while the request was in flight (${signal.reason?.message || 'emergency stop'}). Check the platform for the post before retrying.` });
      throw err;
    }
    if (err.status === 401 || err.status === 403) setIntegrationStatus(integ.id, 'error', err.message);
    // A network error or a server error (5xx) may have been processed anyway. Only a
    // connector with provider-side idempotency may be retried blindly; anything else waits
    // for a person to check the platform, so a post is never sent twice.
    const ambiguous = err.network || err.status >= 500;
    if (ambiguous && !IDEMPOTENT.has(a.connector)) {
      settle('unknown', err.message);
      touch(actionId, { status: 'needs_review', last_error: `Outcome unknown (${err.message}). Check the platform before retrying.` });
      log.warn(`Action #${actionId}: outcome unknown after ${err.network ? 'a network error' : `HTTP ${err.status}`} — marked for review`);
      return { needsReview: true };
    }
    if (err.retryable && !err.permanent) {
      settle('retry', err.message);
      touch(actionId, { status: 'approved', last_error: err.message });
      throw err;
    }
    settle('failed', err.message);
    touch(actionId, { status: 'failed', last_error: err.message, finished_at: now() });
    log.error(`Action #${actionId} failed: ${err.message}`);
    throw permanent(err.message);
  }
}
/**
 * Settles an unclear publish (needs_review after a timeout, 5xx or interruption) by reading
 * the platform through the approved account:
 *  - the post is there: the action is recorded as sent and verified as usual;
 *  - it is confirmed absent on two checks at least RECHECK_MS apart: the send is retried once,
 *    under the same approval, account and idempotency key;
 *  - it can't be checked (no reader, account gone, errors): it stays with a person.
 * Reads never post anything, so this is safe while the emergency stop is on; the retry itself
 * still goes through every send-time check in runAction.
 */
export const RECONCILE_SETTLE_MS = 5 * 60_000;
export const RECONCILE_RECHECK_MS = 10 * 60_000;
export function canReconcile(a) {
  return a?.status === 'needs_review' && Boolean(CONNECTORS[a.connector]?.findPublished) && !['found', 'manual'].includes(a.result?.reconcile?.state);
}
export async function reconcileUnknown(actionId, { signal } = {}) {
  const a = getAction(actionId);
  if (!canReconcile(a)) return { skipped: a?.status || 'missing' };
  const log = logger('reconcile', { siteId: a.site_id, actionId });
  const rec = { ...(a.result?.reconcile || {}) };
  const toManual = (why) => {
    touch(actionId, { result: { ...a.result, reconcile: { ...rec, state: 'manual', reason: why, checked_at: now() } } });
    log.warn(`Action #${actionId}: cannot check the platform automatically (${why}); left for review`);
    return { manual: why };
  };
  const attempt = q.get(`SELECT started_at FROM action_attempts WHERE action_id = ? ORDER BY id DESC LIMIT 1`, actionId);
  if (!attempt) return toManual('no recorded send attempt');
  const since = Date.parse(attempt.started_at) - 60_000;
  // Give the platform time to show a post that did go through before reading.
  if (Date.now() - Date.parse(attempt.started_at) < RECONCILE_SETTLE_MS) throw new DeferError(Date.parse(attempt.started_at) + RECONCILE_SETTLE_MS, 'Waiting before checking the platform');
  const integ = a.integration_id != null ? loadIntegration(a.connector, a.integration_id) : loadIntegration(a.connector);
  if (!integ) return toManual('the approved account is no longer connected');
  const payload = parseJson(a.approved_payload, null);
  if (!payload || payloadHash(payload) !== a.approved_hash) return toManual('the approved text is missing');
  let found;
  try {
    found = await CONNECTORS[a.connector].findPublished(integ.config, payload, { since, signal });
  } catch (err) {
    rec.errors = (rec.errors || 0) + 1;
    if (rec.errors >= 3) return toManual(`platform check failed: ${err.message}`);
    touch(actionId, { result: { ...a.result, reconcile: { ...rec, last_error: err.message, checked_at: now() } } });
    throw new DeferError(Date.now() + RECONCILE_RECHECK_MS, `Platform check failed: ${err.message}`);
  }
  if (found) {
    const status = found.state === 'published' ? 'published' : 'submitted';
    touch(actionId, { status, external_id: found.externalId, external_url: found.url, last_error: null, finished_at: now(), result: { ...a.result, note: 'Found on the platform after an unclear result', reconcile: { ...rec, state: 'found', checked_at: now() } } });
    q.run(`UPDATE action_attempts SET outcome = ?, detail = ?, finished_at = COALESCE(finished_at, ?) WHERE action_id = ? AND outcome = 'unknown'`, status, found.url || 'reconciled', now(), actionId);
    q.run(`UPDATE contents SET status = 'used', updated_at = ? WHERE id = ?`, now(), a.content_id);
    if (a.opportunity_id) q.run(`UPDATE opportunities SET status = 'done', updated_at = ? WHERE id = ?`, now(), a.opportunity_id);
    enqueue('verify_action', { actionId }, { dedupeKey: `verify:${actionId}`, siteId: a.site_id });
    log.info(`Action #${actionId}: the post exists on the platform (${found.url || found.externalId}); recorded, not resent`);
    return { found: true, url: found.url };
  }
  const first = rec.absent_at ? Date.parse(rec.absent_at) : null;
  if (!first) {
    touch(actionId, { result: { ...a.result, reconcile: { ...rec, absent_at: now(), checked_at: now() } } });
    throw new DeferError(Date.now() + RECONCILE_RECHECK_MS, 'Not found on the platform yet; checking once more before retrying');
  }
  if (Date.now() - first < RECONCILE_RECHECK_MS) throw new DeferError(first + RECONCILE_RECHECK_MS, 'Waiting for the second check');
  if (rec.retried) return toManual('still absent after one automatic retry');
  // Confirmed absent twice: retry once under the same approval and idempotency key.
  const moved = q.run(`UPDATE actions SET status = 'approved', last_error = 'Confirmed not posted on the platform (two checks); retrying once', result = ?, updated_at = ? WHERE id = ? AND status = 'needs_review'`,
    JSON.stringify({ ...a.result, reconcile: { ...rec, retried: true, checked_at: now() } }), now(), actionId);
  if (!moved.changes) return { skipped: 'state changed' };
  q.run(`UPDATE action_attempts SET outcome = 'absent', finished_at = COALESCE(finished_at, ?) WHERE action_id = ? AND outcome = 'unknown'`, now(), actionId);
  enqueue('execute_action', { actionId }, { dedupeKey: `exec:${actionId}`, siteId: a.site_id, maxAttempts: 4 });
  log.info(`Action #${actionId}: confirmed absent on the platform twice; retrying once`);
  return { retried: true };
}

function recordBacklink(a, sourceUrl, link) {
  const ts = now();
  q.run(
    `INSERT INTO backlinks (site_id, action_id, source_url, target_url, anchor, rel, status, origin, first_seen, last_checked)
     VALUES (?, ?, ?, ?, ?, ?, 'live', 'action', ?, ?)
     ON CONFLICT(site_id, source_url) DO UPDATE SET target_url = excluded.target_url, anchor = excluded.anchor, rel = excluded.rel, status = 'live', last_checked = excluded.last_checked`,
    a.site_id, a.id, sourceUrl, link?.href || null, link?.anchor || null, link?.rel || null, ts, ts,
  );
}

/**
 * The exact pages a verified link may point at: the page this action promoted. The site's
 * own URL is used only for older actions that recorded no target.
 */
export function linkTargets(a, site) {
  const payload = parseJson(a.approved_payload, null);
  const promoted = [a.target_url, payload?.link].filter(Boolean);
  return [...new Set(promoted.length ? promoted : [site.url])];
}

/**
 * Confirms an action really went live and links to the exact target page (not merely the
 * domain). Distinguishes submitted vs published vs verified. Re-checks are scheduled by
 * deferring this same job (DeferError), which the per-action dedupe key cannot block.
 */
export async function verifyAction(actionId, { signal } = {}) {
  const a = getAction(actionId);
  if (!a || !['submitted', 'published'].includes(a.status)) return { skipped: a?.status };
  const log = logger('verify', { siteId: a.site_id, actionId });
  const site = q.get('SELECT * FROM sites WHERE id = ?', a.site_id);
  const targets = linkTargets(a, site);
  const attempts = (a.result.verify_attempts || 0) + 1;
  const result = { ...a.result, verify_attempts: attempts, last_verified_at: now() };
  const wrongTarget = (link) => `Live, and it links to ${site.domain}, but not to the page this action promoted (${targets[0]})${link?.href ? `; it links to ${link.href}` : ''}.`;

  if (a.connector === 'manual') {
    const chk = await checkBacklink(a.external_url, site.domain, { signal, targets });
    if (chk.reachable && chk.found) {
      recordBacklink(a, a.external_url, chk.link);
      touch(actionId, { status: 'verified', result: { ...result, link: chk.link, note: null } });
      markTreated(a.site_id, targets[0]);
      log.info(`Verified: ${a.external_url} is live and links to ${chk.link.href}${chk.link?.rel ? ` (rel="${chk.link.rel}")` : ''}`);
    } else if (chk.reachable) {
      const note = chk.domainOnly ? wrongTarget(chk.link) : 'Page is live but no link to your page was found in its HTML (it may be rendered by JavaScript or removed).';
      touch(actionId, { status: 'published', result: { ...result, note } });
      log.info(`Page live but target link not found: ${a.external_url}`);
    } else {
      const note = `Could not reach the URL: ${chk.error}`;
      touch(actionId, { result: { ...result, note: attempts < 4 ? note : `${note}. Gave up after ${attempts} checks.` } });
      if (attempts < 4) throw new DeferError(Date.now() + attempts * 6 * 3600_000, note);
    }
    return { status: getAction(actionId).status };
  }

  const def = CONNECTORS[a.connector];
  if (!def?.verify) return { skipped: 'no-verify' };
  const integ = loadIntegration(a.connector, a.integration_id || undefined) || loadIntegration(a.connector);
  if (!integ) throw permanent('Integration removed; cannot verify');
  const v = await def.verify(integ.config, a, { domain: site.domain, targets, signal });
  if (!v.exists) {
    touch(actionId, { status: 'failed', last_error: 'The post no longer exists on the platform (deleted or removed by moderators).', result });
    log.warn(`Action #${actionId}: post not found on platform`);
    return { status: 'failed' };
  }
  if (!v.live) {
    const note = attempts < 6 ? 'Exists as a draft/unpublished item' : `Still unpublished after ${attempts} checks; no further checks scheduled.`;
    touch(actionId, { status: 'submitted', result: { ...result, note } });
    if (attempts < 6) throw new DeferError(Date.now() + 12 * 3600_000, note);
    return { status: 'submitted' };
  }
  let found = v.linkFound;
  let link = v.link;
  let domainOnly = v.domainOnly;
  if (v.checkHtml && v.url) {
    const chk = await checkBacklink(v.url, site.domain, { signal, targets });
    found = chk.found;
    link = chk.link;
    domainOnly = chk.domainOnly;
  }
  if (found) {
    recordBacklink(a, v.url || a.external_url, link);
    touch(actionId, { status: 'verified', external_url: v.url || a.external_url, result: { ...result, link, note: null } });
    markTreated(a.site_id, targets[0]);
    log.info(`Verified live with link to ${link?.href || targets[0]}: ${v.url || a.external_url}`);
  } else {
    touch(actionId, { status: 'published', external_url: v.url || a.external_url, result: { ...result, note: domainOnly ? wrongTarget(link) : 'Live, but the link to your page could not be confirmed' } });
    log.info(`Published (target link not confirmed): ${v.url || a.external_url}`);
  }
  return { status: getAction(actionId).status };
}

export const actionDomain = (a) => domainOf(a.external_url || '');

function stripQuery(u) {
  try {
    const x = new URL(u);
    return `${x.origin}${x.pathname.replace(/\/$/, '')}`;
  } catch {
    return String(u || '');
  }
}
