/**
 * Cloudflare Workers entry. The dashboard is served from static assets; every /api
 * request goes to one Durable Object, which runs the unchanged Express app against
 * its built-in SQLite storage and runs background jobs from its alarm.
 */
import http from 'node:http';
import { DurableObject } from 'cloudflare:workers';
import { handleAsNodeRequest } from 'cloudflare:node';
import { config, assertValidConfig } from './config.js';
import { openDurableDb, meta } from './db.js';
import { setMasterKeyStore, loadMasterKey } from './lib/crypto.js';
import { bus, logger } from './lib/log.js';
import { recoverStale } from './jobs/queue.js';
import { runSlice, nextWakeAt, abortAll } from './jobs/worker.js';
import { createApp } from './index.js';
import { registerRuntime } from './lib/runtime.js';
import { registerBackupStore, r2Store } from './engine/offsite.js';

const PORT = 8787;
const log = logger('cloudflare');
let server;

export class GrowthPilot extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // The Worker in front sets X-Forwarded-For from CF-Connecting-IP, replacing anything the client sent.
    config.trustProxy = true;
    config.requireSetupToken = true;
    config.setupToken = process.env.GP_SETUP_TOKEN || '';
    assertValidConfig();
    openDurableDb(ctx.storage);
    const v = env.CF_VERSION_METADATA;
    registerRuntime({
      kind: 'cloudflare',
      version: { id: v?.id || null, tag: v?.tag || null, timestamp: v?.timestamp || null },
      alarmAt: () => ctx.storage.getAlarm(),
      // Durable Object SQLite keeps 30 days of point-in-time recovery; this names "now".
      bookmark: () => (ctx.storage.getCurrentBookmark ? ctx.storage.getCurrentBookmark() : null),
    });
    // Optional R2 bucket binding named BACKUPS: a destination for scheduled encrypted backups.
    if (env.BACKUPS) registerBackupStore(r2Store(env.BACKUPS));
    if (!process.env.GP_MASTER_KEY) setMasterKeyStore({ get: () => meta.get('master_key'), set: (v) => meta.set('master_key', v) });
    loadMasterKey();
    // A new instance means any job marked running belonged to an evicted one.
    const n = recoverStale(0);
    if (n) log.warn(`Re-queued ${n} jobs interrupted by a restart`);
    if (!server) {
      server = http.createServer(createApp({ serveStatic: false }));
      server.listen(PORT);
    }
    bus.on('kill', abortAll);
    // New work wakes the alarm early instead of waiting for the next scheduled check.
    bus.on('event', (e) => {
      if (e.type === 'job' && e.payload?.status === 'queued') this.wakeBy(Date.now());
      if (e.type === 'kill_switch' && !e.payload?.on) this.wakeBy(Date.now());
    });
    ctx.blockConcurrencyWhile(() => this.wakeBy(nextWakeAt()));
  }

  async wakeBy(ms) {
    const current = await this.ctx.storage.getAlarm();
    if (current == null || ms < current) await this.ctx.storage.setAlarm(ms);
  }

  fetch(request) {
    if (!process.env.GP_PUBLIC_URL) config.publicUrl = new URL(request.url).origin;
    return handleAsNodeRequest(PORT, request);
  }

  async alarm() {
    try {
      await runSlice({ budgetMs: 10 * 60_000 });
    } catch (err) {
      log.error(`Worker pass failed: ${err?.stack || err}`);
    }
    await this.ctx.storage.setAlarm(nextWakeAt());
  }
}

export default {
  fetch(request, env) {
    const headers = new Headers(request.headers);
    headers.set('x-forwarded-for', request.headers.get('cf-connecting-ip') || '0.0.0.0');
    const stub = env.APP.get(env.APP.idFromName('main'));
    return stub.fetch(new Request(request, { headers }));
  },
};
