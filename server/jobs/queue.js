import crypto from 'node:crypto';
import { q, now, parseJson } from '../db.js';
import { emit } from '../lib/log.js';

const iso = (ms) => new Date(ms).toISOString();

/**
 * Persistent job queue. A dedupeKey prevents the same logical job from being queued
 * twice while one is pending or running (enforced by a partial unique index).
 */
export function enqueue(type, payload = {}, { runAt = Date.now(), dedupeKey = null, maxAttempts = 5, priority = 0, siteId = null } = {}) {
  if (dedupeKey) {
    const existing = q.get(`SELECT id FROM jobs WHERE dedupe_key = ? AND status IN ('queued', 'running')`, dedupeKey);
    if (existing) return { id: existing.id, deduped: true };
  }
  try {
    const r = q.run(
      'INSERT INTO jobs (type, payload, status, priority, run_at, max_attempts, dedupe_key, site_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      type, payload, 'queued', priority, iso(typeof runAt === 'number' ? runAt : Date.parse(runAt)), maxAttempts, dedupeKey, siteId ?? payload.siteId ?? null, now(),
    );
    const id = Number(r.lastInsertRowid);
    emit('job', { id, type, siteId: siteId ?? payload.siteId ?? null, status: 'queued' });
    return { id, deduped: false };
  } catch (err) {
    if (dedupeKey && /UNIQUE/.test(err.message)) {
      const existing = q.get(`SELECT id FROM jobs WHERE dedupe_key = ? AND status IN ('queued', 'running')`, dedupeKey);
      if (existing) return { id: existing.id, deduped: true };
    }
    throw err;
  }
}

/**
 * Atomically claims the next runnable job (SQLite serializes writers, so UPDATE…RETURNING is
 * race-free). Fair across sites: among due jobs of equal priority, the site with the fewest
 * jobs already running goes first, so one site's backlog cannot starve the others.
 */
export function claim(workerId) {
  // Each claim gets its own token. Finishing a job is conditional on still holding it, so a
  // worker that overran and lost its claim (recovered, re-claimed) cannot overwrite the newer
  // attempt's state.
  const token = `${workerId}#${crypto.randomUUID().slice(0, 12)}`;
  const row = q.get(
    `UPDATE jobs SET status = 'running', locked_by = ?, locked_at = ?, attempts = attempts + 1
     WHERE id = (
       SELECT j.id FROM jobs j WHERE j.status = 'queued' AND j.run_at <= ?
       ORDER BY j.priority DESC,
         (SELECT COUNT(*) FROM jobs r WHERE r.status = 'running' AND r.site_id IS j.site_id AND j.site_id IS NOT NULL) ASC,
         j.run_at ASC, j.id ASC
       LIMIT 1)
     RETURNING *`,
    token, now(), now(),
  );
  if (!row) return null;
  return { ...row, payload: parseJson(row.payload, {}) };
}

// Matches only the claim this job object came from.
const FENCE = `AND status = 'running' AND locked_by IS ?`;
const held = (r, job) => {
  if (r.changes) return true;
  emit('job', { id: job.id, type: job.type, siteId: job.site_id ?? null, status: 'fenced' });
  return false;
};

/** @returns false when this worker no longer holds the claim (nothing was changed). */
export function complete(job, result = null) {
  const r = q.run(`UPDATE jobs SET status = 'done', result = ?, finished_at = ?, locked_by = NULL, last_error = NULL WHERE id = ? ${FENCE}`, result, now(), job.id, job.locked_by ?? null);
  if (!held(r, job)) return false;
  emit('job', { id: job.id, type: job.type, siteId: job.site_id ?? null, status: 'done' });
  return true;
}

/** Records a failure; retries with exponential backoff + jitter until max_attempts, then marks dead. */
export function fail(job, err, { permanent = false } = {}) {
  const message = String(err?.message || err).slice(0, 2000);
  const dead = permanent || job.attempts >= job.max_attempts;
  let r;
  if (dead) {
    r = q.run(`UPDATE jobs SET status = 'dead', last_error = ?, finished_at = ?, locked_by = NULL WHERE id = ? ${FENCE}`, message, now(), job.id, job.locked_by ?? null);
  } else {
    const delay = Math.min(3600_000, 30_000 * 2 ** (job.attempts - 1)) + Math.floor(Math.random() * 5000);
    const wait = Math.max(delay, err?.retryAfterMs || 0);
    r = q.run(`UPDATE jobs SET status = 'queued', last_error = ?, run_at = ?, locked_by = NULL WHERE id = ? ${FENCE}`, message, iso(Date.now() + wait), job.id, job.locked_by ?? null);
  }
  if (!held(r, job)) return dead;
  emit('job', { id: job.id, type: job.type, siteId: job.site_id ?? null, status: dead ? 'dead' : 'retrying', error: message });
  return dead;
}

/** Re-queues without spending an attempt (rate limits, kill switch, budget windows). */
export function defer(job, runAtMs, reason) {
  const r = q.run(`UPDATE jobs SET status = 'queued', run_at = ?, attempts = MAX(0, attempts - 1), locked_by = NULL, last_error = ? WHERE id = ? ${FENCE}`, iso(runAtMs), reason || null, job.id, job.locked_by ?? null);
  if (!held(r, job)) return;
  emit('job', { id: job.id, type: job.type, siteId: job.site_id ?? null, status: 'deferred', reason });
}

export function cancelJob(id) {
  q.run(`UPDATE jobs SET status = 'cancelled', finished_at = ?, locked_by = NULL WHERE id = ? AND status IN ('queued')`, now(), id);
}

/** Ends a claimed job without running or retrying it (e.g. its site was deleted). */
export function cancelClaimed(job, reason) {
  const r = q.run(`UPDATE jobs SET status = 'cancelled', finished_at = ?, locked_by = NULL, last_error = ? WHERE id = ? ${FENCE}`, now(), reason, job.id, job.locked_by ?? null);
  if (!held(r, job)) return;
  emit('job', { id: job.id, type: job.type, siteId: job.site_id ?? null, status: 'cancelled' });
}

export function retryJob(id) {
  q.run(`UPDATE jobs SET status = 'queued', run_at = ?, attempts = 0, last_error = NULL, finished_at = NULL WHERE id = ? AND status IN ('dead', 'failed', 'cancelled')`, now(), id);
}

/**
 * Jobs left 'running' by a crashed process are returned to the queue — unless they have used
 * all their attempts: a job that keeps taking the process down must not loop forever.
 */
export function recoverStale(maxAgeMs = 15 * 60_000) {
  const cutoff = iso(Date.now() - maxAgeMs);
  const dead = q.run(
    `UPDATE jobs SET status = 'dead', locked_by = NULL, finished_at = ?, last_error = 'Interrupted on every attempt (process restart or crash while running)'
     WHERE status = 'running' AND locked_at < ? AND attempts >= max_attempts`,
    now(), cutoff,
  );
  const r = q.run(`UPDATE jobs SET status = 'queued', locked_by = NULL, run_at = ? WHERE status = 'running' AND locked_at < ?`, now(), cutoff);
  return Number(r.changes) + Number(dead.changes);
}

/** Age of the oldest job that is due but not yet started (ms), 0 when nothing is waiting. */
export function oldestDueAgeMs() {
  const t = q.get(`SELECT MIN(run_at) AS t FROM jobs WHERE status = 'queued' AND run_at <= ?`, now())?.t;
  return t ? Math.max(0, Date.now() - Date.parse(t)) : 0;
}

export function queueStats() {
  const rows = q.all('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status');
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

export function pruneJobs(days = 30) {
  q.run(`DELETE FROM jobs WHERE status IN ('done', 'cancelled') AND finished_at < ?`, iso(Date.now() - days * 86400_000));
  q.run('DELETE FROM logs WHERE ts < ?', iso(Date.now() - days * 3 * 86400_000));
}
