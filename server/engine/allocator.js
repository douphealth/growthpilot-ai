import { q } from '../db.js';
import { getSettings } from '../settings.js';

// Global admission controls for autonomous preparation; operator-initiated work is not
// silently rejected or cancelled. The final gate executes inside createAction's transaction.
export class AdmissionError extends Error {
  constructor(reason) { super(reason); this.name = 'AdmissionError'; this.permanent = true; }
}
export function workspaceCapacity(settings = getSettings()) {
  const limits = {
    pending_approval: settings.autopilot.max_pending_approvals_workspace,
    manual_todo: settings.autopilot.max_pending_manual_workspace,
    approved: settings.autopilot.max_pending_execution_workspace,
  };
  const counts = { pending_approval: 0, manual_todo: 0, approved: 0 };
  for (const r of q.all("SELECT status, COUNT(*) AS n FROM actions WHERE status IN ('pending_approval','manual_todo','approved','running') GROUP BY status")) {
    counts[r.status === 'running' ? 'approved' : r.status] += r.n;
  }
  return {
    limits, counts,
    remaining: Object.fromEntries(Object.keys(limits).map(k => [k, Math.max(0, limits[k] - counts[k])])),
  };
}
export function assertWorkspaceCapacity(status, settings = getSettings()) {
  const { remaining } = workspaceCapacity(settings);
  if (Object.hasOwn(remaining, status) && remaining[status] <= 0) {
    throw new AdmissionError('Workspace ' + status + ' cap reached');
  }
}
// A bounded, deterministic due-site order. Overdue work eventually outranks a newly due
// high-score site. Scores are dimensionless heuristics, not comparable revenue estimates.
export function duePriority(bestScore, dueAt, clock = Date.now()) {
  const score = Math.max(0, Math.min(100, Number(bestScore) || 0));
  const overdue = dueAt ? Math.max(0, (clock - Date.parse(dueAt)) / 3600000) : 0;
  return Math.floor(score / 20) + Math.min(100, Math.floor((Number.isFinite(overdue) ? overdue : 0) / 6));
}
// Backoff for recoverable blocking conditions; failure/empty-cycle safety stops remain intact.
export function cycleDelay(settings, { created = 0, blocked = false, idleCycles = 0, emptyCycles = 0 } = {}) {
  const base = settings.base_interval_hours;
  const max = settings.max_interval_hours;
  if (created > 0) return Math.min(max, base);
  if (blocked) return Math.min(max, Math.max(1, Math.min(base, 6) * 2 ** Math.min(Math.max(0, idleCycles - 1), 3)));
  return Math.min(max, base * 2 ** Math.min(Math.max(emptyCycles, idleCycles), 3));
}
