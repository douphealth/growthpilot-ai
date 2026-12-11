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
    emit('job', { id, type, status: 'queued' });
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
  const row = q.get(
    `UPDATE jobs SET status = 'running', locked_by = ?, locked_at = ?, attempts = attempts + 1
     WHERE id = (
       SELECT j.id FROM jobs j WHERE j.status = 'queued' AND j.run_at <= ?
       ORDER BY j.priority DESC,
         (SELECT COUNT(*) FROM jobs r WHERE r.status = 'running' AND r.site_id IS j.site_id AND j.site_id IS NOT NULL) ASC,
         j.run_at ASC, j.id ASC
       LIMIT 1)
     RETURNING *`,
    workerId, now(), now(),
  );
  if (!row) return null;
  return { ...row, payload: parseJson(row.payload, {}) };
}

export function complete(job, result = null) {
  q.run(`UPDATE jobs SET status = 'done', result = ?, finished_at = ?, locked_by = NULL, last_error = NULL WHERE id = ?`, result, now(), job.id);
  emit('job', { id: job.id, type: job.type, status: 'done' });
}

/** Records a failure; retries with exponential backoff + jitter until max_attempts, then marks dead. */
export function fail(job, err, { permanent = false } = {}) {
  const message = String(err?.message || err).slice(0, 2000);
  const dead = permanent || job.attempts >= job.max_attempts;
  if (dead) {
    q.run(`UPDATE jobs SET status = 'dead', last_error = ?, finished_at = ?, locked_by = NULL WHERE id = ?`, message, now(), job.id);
  } else {
    const delay = Math.min(3600_000, 30_000 * 2 ** (job.attempts - 1)) + Math.floor(Math.random() * 5000);
    const wait = Math.max(delay, err?.retryAfterMs || 0);
    q.run(`UPDATE jobs SET status = 'queued', last_error = ?, run_at = ?, locked_by = NULL WHERE id = ?`, message, iso(Date.now() + wait), job.id);
  }
  emit('job', { id: job.id, type: job.type, status: dead ? 'dead' : 'retrying', error: message });
  return dead;
}

/** Re-queues without spending an attempt (rate limits, kill switch, budget windows). */
export function defer(job, runAtMs, reason) {
  q.run(`UPDATE jobs SET status = 'queued', run_at = ?, attempts = MAX(0, attempts - 1), locked_by = NULL, last_error = ? WHERE id = ?`, iso(runAtMs), reason || null, job.id);
  emit('job', { id: job.id, type: job.type, status: 'deferred', reason });
}

export function cancelJob(id) {
  q.run(`UPDATE jobs SET status = 'cancelled', finished_at = ?, locked_by = NULL WHERE id = ? AND status IN ('queued')`, now(), id);
}

/** Ends a claimed job without running or retrying it (e.g. its site was deleted). */
export function cancelClaimed(job, reason) {
  q.run(`UPDATE jobs SET status = 'cancelled', finished_at = ?, locked_by = NULL, last_error = ? WHERE id = ?`, now(), reason, job.id);
  emit('job', { id: job.id, type: job.type, status: 'cancelled' });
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
