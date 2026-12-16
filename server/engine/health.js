import { q, meta, SCHEMA_VERSION, currentSchemaVersion } from '../db.js';
import { config } from '../config.js';
import { isKilled, getSettings } from '../settings.js';
import { oldestDueAgeMs } from '../jobs/queue.js';
import { runtime } from '../lib/runtime.js';
import { spentTodayUsd } from '../llm/index.js';
import pkg from '../../package.json' with { type: 'json' };
import { backupStatus } from './offsite.js';

// Thresholds. The scheduler runs every 30 s on Node and at least every 5 min on Cloudflare.
export const HEARTBEAT_STALE_MS = 15 * 60_000;
export const QUEUE_AGE_ALERT_MS = 20 * 60_000;
export const ANALYTICS_STALE_DAYS = 3;

const ageMs = (iso) => (iso ? Date.now() - Date.parse(iso) : Infinity);
const pkgVersion = pkg.version;

/** Build/version identity: package version plus the deployment id where the host has one. */
export function versionInfo() {
  return { app: pkgVersion, runtime: runtime.kind, deployment: runtime.version?.id || null, tag: runtime.version?.tag || null, deployed_at: runtime.version?.timestamp || null, schema: SCHEMA_VERSION };
}

/**
 * Readiness: can this instance serve and make progress? Fails on a broken database, a schema
 * behind the code, or a stalled scheduler while work is waiting. Public: no internals.
 */
export function readiness() {
  const checks = {};
  try {
    q.get('SELECT 1 AS ok');
    checks.database = true;
  } catch {
    checks.database = false;
  }
  checks.schema = checks.database && currentSchemaVersion() === SCHEMA_VERSION;
  const hb = checks.database ? meta.get('scheduler_heartbeat') : null;
  const waiting = checks.database ? oldestDueAgeMs() : 0;
  // A quiet scheduler is fine when nothing is due; a stale one with due work is not.
  checks.scheduler = !config.workerEnabled || isKilledSafe() || ageMs(hb) < HEARTBEAT_STALE_MS || waiting === 0;
  return { ready: Object.values(checks).every(Boolean), checks, version: versionInfo() };
}

const isKilledSafe = () => {
  try {
    return isKilled();
  } catch {
    return false;
  }
};

/** Detailed operational status with actionable alerts (authenticated). */
export async function operationalStatus() {
  const r = readiness();
  const hb = meta.get('scheduler_heartbeat') || null;
  const dueAge = oldestDueAgeMs();
  const since24h = new Date(Date.now() - 86400_000).toISOString();
  const queue = Object.fromEntries(q.all('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').map((x) => [x.status, x.n]));
  const deadRecent = q.all(`SELECT type, COUNT(*) AS n, MAX(last_error) AS last_error FROM jobs WHERE status = 'dead' AND finished_at > ? GROUP BY type`, since24h);
  const needsReview = q.get(`SELECT COUNT(*) AS n FROM actions WHERE status = 'needs_review'`).n;
  const integrationErrors = q.all(`SELECT id, connector, label, last_error, last_checked_at FROM integrations WHERE status = 'error'`);
  const freshness = q.all(`
    SELECT s.id, s.domain, s.gsc_property, s.ga4_property,
      (SELECT MAX(collected_at) FROM metrics m WHERE m.site_id = s.id AND m.source = 'gsc') AS gsc_at,
      (SELECT MAX(collected_at) FROM metrics m WHERE m.site_id = s.id AND m.source = 'ga4') AS ga4_at
    FROM sites s WHERE s.gsc_property IS NOT NULL OR s.ga4_property IS NOT NULL`);
  let alarmAt;
  try {
    alarmAt = await runtime.alarmAt();
  } catch {
    alarmAt = undefined;
  }
  const settings = getSettings();
  const spent = spentTodayUsd();
  const killed = isKilled();

  const alerts = [];
  const add = (level, code, message, action) => alerts.push({ level, code, message, action });
  if (!r.checks.database) add('critical', 'database', 'The database is not answering.', 'Check the runtime logs; on Cloudflare, the Durable Object may be failing to start.');
  if (r.checks.database && !r.checks.schema) add('critical', 'schema', `Database schema is at v${currentSchemaVersion()}, the code expects v${SCHEMA_VERSION}.`, 'Restart the instance so migrations run, or roll back the deployment.');
  if (!r.checks.scheduler) add('critical', 'scheduler_stalled', `The scheduler last ran ${hb ? `${Math.round(ageMs(hb) / 60000)} min ago` : 'never'} while jobs are waiting.`, 'On Cloudflare, check that the Durable Object alarm is set (below); on Node, restart the process.');
  if (dueAge > QUEUE_AGE_ALERT_MS && !killed) add('warning', 'queue_backlog', `The oldest due job has waited ${Math.round(dueAge / 60000)} min.`, 'Check Operations for a job type that keeps running long or failing.');
  if (killed) add('warning', 'kill_switch', 'Emergency stop is on: no jobs run.', 'Release it on the Operations page when ready.');
  for (const d of deadRecent) add('warning', 'dead_jobs', `${d.n} ${d.type} job(s) gave up in the last 24 h. Last error: ${d.last_error}`, 'Fix the cause, then retry them from Operations.');
  if (needsReview) add('warning', 'needs_review', `${needsReview} action(s) have an unknown outcome.`, 'Check each platform for the post, then mark it done or cancel it in the Inbox.');
  for (const i of integrationErrors) add('warning', 'integration_error', `${i.label || i.connector} integration is failing: ${i.last_error || 'error'}`, 'Reconnect or update its credentials on Integrations.');
  for (const f of freshness) {
    if (f.gsc_property && ageMs(f.gsc_at) > ANALYTICS_STALE_DAYS * 86400_000) add('warning', 'stale_gsc', `Search Console data for ${f.domain} is ${f.gsc_at ? `${Math.floor(ageMs(f.gsc_at) / 86400_000)} days old` : 'missing'}.`, 'Run Sync now on the site\'s Performance tab and check the Google integration.');
    if (f.ga4_property && ageMs(f.ga4_at) > ANALYTICS_STALE_DAYS * 86400_000) add('warning', 'stale_ga4', `GA4 data for ${f.domain} is ${f.ga4_at ? `${Math.floor(ageMs(f.ga4_at) / 86400_000)} days old` : 'missing'}.`, 'Run Sync now on the site\'s Performance tab and check the Google integration.');
  }
  if (alarmAt === null && config.workerEnabled && !killed) add('critical', 'no_alarm', 'No Durable Object alarm is set, so background work will not run.', 'Open any page of the dashboard (the object re-arms on start) and check the logs.');
  const bk = backupStatus();
  if (!bk.key_set) add('info', 'backups_off', 'Scheduled backups are off.', 'Set a GP_BACKUP_KEY secret (32+ random characters, stored somewhere other than this app) and a destination: an R2 binding named BACKUPS on Cloudflare, or GP_BACKUP_S3_* settings.');
  else if (!bk.stores.length) add('warning', 'backups_no_destination', 'GP_BACKUP_KEY is set but no backup destination is configured.', 'Bind an R2 bucket as BACKUPS, or set GP_BACKUP_S3_ENDPOINT, _BUCKET, _ACCESS_KEY_ID and _SECRET_ACCESS_KEY.');
  else {
    if (bk.overdue) add('warning', 'backup_overdue', `No verified backup for ${bk.last?.verified_at ? `${Math.round(ageMs(bk.last.verified_at) / 3600_000)} h` : 'ever'}.`, bk.last?.destinations?.find((d) => !d.ok)?.error || 'Run a backup from Operations and check its result.');
    else if (bk.last?.destinations?.some((d) => !d.ok)) add('warning', 'backup_partial', 'The last backup failed at a destination.', bk.last.destinations.filter((d) => !d.ok).map((d) => `${d.label}: ${d.error}`).join('; '));
    if (!bk.off_host) add('info', 'backup_on_host', 'Backups are only kept on this machine.', 'Add an off-host destination (GP_BACKUP_S3_*) so a disk failure does not take the backups with it.');
  }
  if (settings.budgets.llm_daily_usd > 0 && spent >= 0.9 * settings.budgets.llm_daily_usd) add('info', 'ai_budget', `AI spend today is ${spent.toFixed(2)} of ${settings.budgets.llm_daily_usd} USD.`, 'Raise the daily budget in Settings if drafts are being held.');

  return {
    ...r,
    scheduler: { heartbeat_at: hb, age_ms: Number.isFinite(ageMs(hb)) ? ageMs(hb) : null, alarm_at: alarmAt == null ? alarmAt ?? null : new Date(alarmAt).toISOString() },
    queue: { ...queue, oldest_due_age_ms: dueAge },
    analytics: freshness.map((f) => ({ site_id: f.id, domain: f.domain, gsc_synced_at: f.gsc_at, ga4_synced_at: f.ga4_at })),
    backups: bk,
    alerts,
  };
}
