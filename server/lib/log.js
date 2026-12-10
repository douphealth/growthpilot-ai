import { EventEmitter } from 'node:events';
import { q, now } from '../db.js';
import { config } from '../config.js';

/** In-process event bus feeding the dashboard's Server-Sent Events stream. */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = LEVELS[process.env.GP_LOG_LEVEL || 'info'] ?? 20;

/**
 * Structured log: persisted to the logs table (the execution log the UI shows),
 * mirrored to stdout as JSON lines, and broadcast to live dashboards.
 */
export function log(level, scope, message, ctx = {}) {
  const { siteId, actionId, jobId, ...data } = ctx;
  const entry = {
    ts: now(),
    level,
    scope,
    message,
    site_id: siteId ?? null,
    action_id: actionId ?? null,
    job_id: jobId ?? null,
    data: Object.keys(data).length ? data : null,
  };
  if ((LEVELS[level] ?? 20) >= minLevel) {
    try {
      const r = q.run(
        'INSERT INTO logs (ts, level, scope, message, site_id, action_id, job_id, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        entry.ts, level, scope, message, entry.site_id, entry.action_id, entry.job_id, entry.data,
      );
      entry.id = Number(r.lastInsertRowid);
    } catch {
      // Logging must never take the process down (e.g. DB closed during shutdown).
    }
    if (!config.isTest) process.stdout.write(JSON.stringify(entry) + '\n');
    bus.emit('event', { type: 'log', payload: entry });
  }
  return entry;
}

export const logger = (scope, base = {}) => ({
  debug: (m, c) => log('debug', scope, m, { ...base, ...c }),
  info: (m, c) => log('info', scope, m, { ...base, ...c }),
  warn: (m, c) => log('warn', scope, m, { ...base, ...c }),
  error: (m, c) => log('error', scope, m, { ...base, ...c }),
});

export function emit(type, payload) {
  bus.emit('event', { type, payload });
}
