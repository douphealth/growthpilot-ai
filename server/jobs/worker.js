import { q, now } from '../db.js';
import { config } from '../config.js';
import { isKilled } from '../settings.js';
import { claim, complete, fail, defer, recoverStale, pruneJobs, enqueue, cancelClaimed } from './queue.js';
import { logger, bus } from '../lib/log.js';
import { analyzeSite } from '../engine/analyze.js';
import { discover } from '../engine/discover.js';
import { scoreSite } from '../engine/score.js';
import { generateContent } from '../engine/content.js';
import { executeAction, verifyAction, reconcileActions, DeferError, HaltedError } from '../engine/actions.js';
import { meta } from '../db.js';
import { syncGsc, syncGa4, scanMentions, recheckBacklinks } from '../engine/monitor.js';
import { runVisibility } from '../engine/visibility.js';
import { optimizeSite } from '../engine/optimize.js';
import { runCycle, scheduleMonitors } from '../engine/autopilot.js';
import { duePriority } from '../engine/allocator.js';
import { inspectGoogleAsset, assetFor, refreshAssetRegistry } from '../engine/assets.js';
import { inspectTarget } from '../engine/readiness.js';
import { BudgetExceededError } from '../llm/index.js';

const log = logger('worker');

export const MONITOR_STEPS = { mentions: scanMentions, backlinks: recheckBacklinks, gsc: syncGsc, ga4: syncGa4 };

export const HANDLERS = {
  analyze_site: async ({ siteId }, ctx) => {const result=await analyzeSite(siteId,ctx);refreshAssetRegistry(siteId);return result;},
  inspect_asset: async ({siteId,assetId,google},ctx)=>{
    const asset=assetFor(siteId,assetId);
    if(google)return inspectGoogleAsset(siteId,assetId,ctx);
    const result=await inspectTarget(asset.url,{...ctx,siteId,fresh:true});
    return {allowed:result.allowed,reason:result.reason,indexability:result.indexability};
  },
  asset_scan: async ({siteId},ctx)=>{
    refreshAssetRegistry(siteId);
    const rows=q.all('SELECT id,url FROM url_assets WHERE site_id=? AND (checked_at IS NULL OR checked_at<?) ORDER BY query_impressions DESC,id LIMIT 5',siteId,new Date(Date.now()-86400000).toISOString());
    let checked=0,held=0;
    for(const a of rows){ctx.signal?.throwIfAborted();const r=await inspectTarget(a.url,{...ctx,siteId,fresh:true});checked++;if(!r.allowed)held++;}
    return {checked,held};
  },
  portfolio_scan: async ({siteId},ctx) => {
    const site=q.get('SELECT * FROM sites WHERE id=?',siteId);
    if (!site) throw Object.assign(new Error('Site not found'),{permanent:true});
    if (q.get("SELECT id FROM jobs WHERE site_id=? AND type IN ('analyze_site','autopilot_cycle','discover') AND status='running' LIMIT 1",siteId)) throw new Error('Site already has work running');
    if (site.status !== 'ready') await analyzeSite(siteId,ctx);
    if (ctx.signal?.aborted) throw ctx.signal.reason || new Error('Scan cancelled');
    let search=null;
    if (site.gsc_property) { try {search=await syncGsc(siteId,ctx);} catch(err){if(ctx.signal?.aborted) throw err;search={error:err.message};} }
    if (ctx.signal?.aborted) throw ctx.signal.reason || new Error('Scan cancelled');
    refreshAssetRegistry(siteId);
    const discovery=await discover(siteId,ctx); scoreSite(siteId); return {search,discovery};
  },
  discover: async ({ siteId, only }, ctx) => {
    const r = await discover(siteId, { ...ctx, only });
    scoreSite(siteId);
    return r;
  },
  score: ({ siteId }) => scoreSite(siteId),
  generate_content: ({ opportunityId }, ctx) => generateContent(opportunityId, ctx).then((id) => ({ contentId: id })),
  execute_action: ({ actionId }, ctx) => executeAction(actionId, ctx),
  verify_action: ({ actionId }, ctx) => verifyAction(actionId, ctx),
  // Each step runs on its own; a step that fails for a transient reason gets its own job
  // with its own retries and backoff, so one failing source never blocks or reruns the others.
  monitor_site: async ({ siteId }, ctx) => {
    const out = {};
    for (const k of Object.keys(MONITOR_STEPS)) {
      try {
        out[k] = await MONITOR_STEPS[k](siteId, ctx);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        const retry = !err.permanent;
        out[k] = { error: err.message, retry };
        if (retry) enqueue('monitor_step', { siteId, step: k }, { dedupeKey: `monitor:${siteId}:${k}`, siteId, runAt: Date.now() + 5 * 60_000, maxAttempts: 4 });
        logger('monitor', { siteId }).warn(`${k} failed${retry ? ' — retrying on its own' : ''}: ${err.message}`);
      }
    }
    optimizeSite(siteId);
    const failed = Object.entries(out).filter(([, v]) => v?.error).map(([k]) => k);
    return { ...out, partial: failed.length > 0, failed };
  },
  monitor_step: async ({ siteId, step }, ctx) => {
    const fn = MONITOR_STEPS[step];
    if (!fn) throw Object.assign(new Error(`Unknown monitor step ${step}`), { permanent: true });
    const r = await fn(siteId, ctx);
    if (step === 'gsc' || step === 'ga4') optimizeSite(siteId);
    return r;
  },
  sync_analytics: async ({ siteId }, { signal } = {}) => ({ gsc: await syncGsc(siteId, { signal }), ga4: await syncGa4(siteId, { signal }), optimize: optimizeSite(siteId) }),
  visibility_run: ({ siteId, promptIds }, ctx) => runVisibility(siteId, { ...ctx, promptIds }),
  optimize: ({ siteId }) => optimizeSite(siteId),
  autopilot_cycle: ({ siteId }, ctx) => runCycle(siteId, ctx),
};

// Created on first use: Workers forbid generating random values while a module loads.
let id;
const workerId = () => (id ??= `worker:${crypto.randomUUID().slice(0, 8)}`);
const inflight = new Map();
let timer;
let schedTimer;
let running = false;

// Longest a job may run before it is aborted and retried later. Network calls inside a
// job have their own timeouts; this bounds the whole job (and keeps Durable Object alarm
// passes inside their 15-minute wall-clock limit).
export const JOB_DEADLINE_MS = {
  default: 10 * 60_000,
  execute_action: 3 * 60_000,
  verify_action: 2 * 60_000,
  analyze_site: 5 * 60_000,
  visibility_run: 12 * 60_000,
};

class DeadlineError extends Error {
  constructor(ms) {
    super(`Exceeded its ${Math.round(ms / 1000)}s deadline`);
    this.name = 'DeadlineError';
  }
}

async function runJob(job, { hardDeadlineAt = Infinity } = {}) {
  const ac = new AbortController();
  inflight.set(job.id, ac);
  const jlog = logger('worker', { jobId: job.id, siteId: job.site_id });
  const started = Date.now();
  const limit = Math.max(1000, Math.min(JOB_DEADLINE_MS[job.type] || JOB_DEADLINE_MS.default, hardDeadlineAt - started));
  const deadline = setTimeout(() => ac.abort(new DeadlineError(limit)), limit);
  const siteGone = () => job.site_id != null && !q.get('SELECT 1 AS x FROM sites WHERE id = ?', job.site_id);
  try {
    if (siteGone()) {
      cancelClaimed(job, 'Site was deleted');
      jlog.info(`Job ${job.type}#${job.id} cancelled: its site was deleted`);
      return;
    }
    const handler = HANDLERS[job.type];
    if (!handler) throw Object.assign(new Error(`Unknown job type ${job.type}`), { permanent: true });
    const result = await handler(job.payload, { signal: ac.signal, jobId: job.id });
    complete(job, result ?? null);
    jlog.debug(`Job ${job.type}#${job.id} done in ${Date.now() - started}ms`);
  } catch (err) {
    if (siteGone()) {
      cancelClaimed(job, 'Site was deleted while the job ran');
      jlog.info(`Job ${job.type}#${job.id} cancelled: its site was deleted`);
    } else if (err instanceof DeferError) {
      defer(job, err.untilMs, err.message);
      jlog.info(`Job ${job.type}#${job.id} deferred: ${err.message}`);
    } else if (ac.signal.reason instanceof DeadlineError) {
      const dead = fail(job, ac.signal.reason);
      jlog.warn(`Job ${job.type}#${job.id} ${ac.signal.reason.message}; ${dead ? 'giving up' : 'will retry'}`);
    } else if (err instanceof HaltedError || (ac.signal.aborted && isKilled())) {
      defer(job, Date.now() + 60_000, 'Emergency stop active');
      jlog.warn(`Job ${job.type}#${job.id} halted by emergency stop`);
    } else if (err instanceof BudgetExceededError) {
      const midnight = new Date();
      midnight.setUTCHours(24, 5, 0, 0);
      defer(job, midnight.getTime(), err.message);
      jlog.warn(`Job ${job.type}#${job.id} deferred to next budget window`);
    } else {
      const dead = fail(job, err, { permanent: Boolean(err.permanent) });
      jlog[dead ? 'error' : 'warn'](`Job ${job.type}#${job.id} ${dead ? 'failed permanently' : 'failed, will retry'}: ${err.message}`);
    }
  } finally {
    clearTimeout(deadline);
    inflight.delete(job.id);
  }
}

function tick() {
  if (!running || isKilled()) return;
  while (inflight.size < config.workerConcurrency) {
    const job = claim(workerId());
    if (!job) break;
    runJob(job);
  }
}

let lastMaintenance = 0;
function schedule() {
  // Heartbeat: readiness reports the scheduler as stalled when this stops advancing.
  meta.set('scheduler_heartbeat', now());
  if (isKilled()) return;
  const ts = now();
  const rec = reconcileActions();
  if (rec.requeued || rec.failed || rec.cancelled || rec.review || rec.recovered) log.warn('Reconciled actions with their jobs', rec);
  // Due autopilot cycles. next_cycle_at is pushed ahead so a slow cycle isn't queued twice.
  for (const s of q.all(`SELECT s.id, s.next_cycle_at, (SELECT MAX(COALESCE(o.priority,o.score)) FROM opportunities o WHERE o.site_id=s.id AND o.status='new') AS best_score FROM sites s WHERE s.autopilot=1 AND (s.next_cycle_at IS NULL OR s.next_cycle_at <= ?)`, ts)) {
    enqueue('autopilot_cycle', { siteId: s.id }, { dedupeKey: `cycle:${s.id}`, siteId: s.id, maxAttempts: 3, priority: duePriority(s.best_score, s.next_cycle_at) });
    q.run('UPDATE sites SET next_cycle_at = ? WHERE id = ?', new Date(Date.now() + 3600_000).toISOString(), s.id);
  }
  // Daily monitoring for every analysed site that has activity, even without autopilot.
  for (const s of q.all(`SELECT s.id FROM sites s WHERE s.status = 'ready' AND (s.gsc_property IS NOT NULL OR s.ga4_property IS NOT NULL OR EXISTS (SELECT 1 FROM actions a WHERE a.site_id=s.id))`)) scheduleMonitors(s.id);
  if (Date.now() - lastMaintenance > 3600_000) {
    lastMaintenance = Date.now();
    const n = recoverStale();
    if (n) log.warn(`Recovered ${n} stale jobs`);
    pruneJobs();
  }
}

export function startWorker() {
  if (running) return;
  running = true;
  const n = recoverStale(0);
  if (n) log.warn(`Re-queued ${n} jobs left running by a previous process`);
  timer = setInterval(tick, 1000);
  schedTimer = setInterval(schedule, 30_000);
  setTimeout(schedule, 2000);
  bus.on('kill', abortAll);
  log.info(`Worker started (${workerId()}, concurrency ${config.workerConcurrency})`);
}

export function abortAll() {
  for (const ac of inflight.values()) ac.abort(new Error('Emergency stop'));
}

export async function stopWorker(timeoutMs = 10000) {
  running = false;
  clearInterval(timer);
  clearInterval(schedTimer);
  const deadline = Date.now() + timeoutMs;
  while (inflight.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (inflight.size) abortAll();
}

/**
 * One bounded pass for hosts without a long-running process (a Durable Object alarm):
 * schedules due work, then runs jobs at the configured concurrency until none are due
 * or the time budget is spent. Jobs already started are always awaited.
 */
export async function runSlice({ budgetMs = 10 * 60_000, hardLimitMs = 14 * 60_000 } = {}) {
  schedule();
  const deadline = Date.now() + budgetMs;
  const hardDeadlineAt = Date.now() + hardLimitMs;
  const active = new Set();
  for (;;) {
    while (!isKilled() && Date.now() < deadline && active.size < config.workerConcurrency) {
      const job = claim(workerId());
      if (!job) break;
      const p = runJob(job, { hardDeadlineAt }).finally(() => active.delete(p));
      active.add(p);
    }
    if (!active.size) return;
    await Promise.race(active);
  }
}

/** When the next job or Autopilot cycle is due (ms), capped so schedules are re-checked regularly. */
export function nextWakeAt(maxWaitMs = 5 * 60_000) {
  // While the emergency stop is on nothing may run, so overdue jobs must not pull the
  // alarm forward (that re-fired every second). Releasing the stop wakes the worker.
  if (isKilled()) return Date.now() + maxWaitMs;
  const job = q.get(`SELECT MIN(run_at) AS t FROM jobs WHERE status = 'queued'`)?.t;
  const cycle = q.get(`SELECT MIN(next_cycle_at) AS t FROM sites WHERE autopilot = 1`)?.t;
  const times = [Date.now() + maxWaitMs, job && Date.parse(job), cycle && Date.parse(cycle)].filter(Number.isFinite);
  return Math.max(Date.now() + 1000, Math.min(...times));
}

/** Runs queued jobs until idle — used by tests and the CLI. */
export async function drain({ maxMs = 60000, types } = {}) {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const job = claim(`${workerId()}:drain`);
    if (!job) {
      if (!inflight.size) return;
      await new Promise((r) => setTimeout(r, 50));
    } else if (types && !types.includes(job.type)) {
      defer(job, Date.now() + 1, 'skipped by drain filter');
      return;
    } else {
      await runJob(job);
    }
    if (Date.now() > deadline) throw new Error('drain timeout');
  }
}

export const inflightCount = () => inflight.size;
