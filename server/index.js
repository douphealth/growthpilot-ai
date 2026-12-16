import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { config, assertValidConfig } from './config.js';
import { openDb, closeDb, q } from './db.js';
import { loadMasterKey } from './lib/crypto.js';
import { logger } from './lib/log.js';
import { apiRouter } from './api/routes.js';
import { startWorker, stopWorker } from './jobs/worker.js';
import { readiness, versionInfo } from './engine/health.js';
import { getSettings } from './settings.js';
import { ownCoordDoc } from './engine/siblings.js';

const log = logger('server');

export function createApp({ serveStatic = true } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    next();
  });
  app.get('/healthz', (req, res) => {
    try {
      q.get('SELECT 1 AS ok');
      res.json({ ok: true, version: versionInfo() });
    } catch (err) {
      res.status(503).json({ ok: false, error: err.message });
    }
  });
  // Readiness: database, schema and scheduler. 503 when this instance cannot make progress.
  app.get('/readyz', (req, res) => {
    const r = readiness();
    res.status(r.ready ? 200 : 503).json(r);
  });
  // Public, read-only: this workspace's IndexNow claims for sibling engines (off unless enabled).
  app.get('/coord/:file', (req, res) => {
    const m = /^([a-z0-9.-]+)\.json$/i.exec(req.params.file);
    const doc = m && getSettings().siblings?.publish === true ? ownCoordDoc(q, m[1]) : null;
    if (!doc) return res.status(404).json({ error: 'Not published' });
    res.setHeader('cache-control', 'public, max-age=300');
    return res.json(doc);
  });
  app.use('/api', apiRouter());
  const dist = path.join(config.root, 'web', 'dist');
  if (!serveStatic) {
    // Static files are served by the host (Cloudflare assets).
  } else if (fs.existsSync(dist)) {
    app.use(express.static(dist, { index: false, maxAge: '1h' }));
    // root option: sendFile refuses absolute paths through a dot-folder (e.g. ~/.apps/growthpilot).
    app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile('index.html', { root: dist }));
  } else {
    app.get('/', (req, res) => res.type('text').send('Dashboard not built. Run: npm run build'));
  }
  return app;
}

export async function start() {
  assertValidConfig();
  openDb();
  loadMasterKey();
  const app = createApp();
  const server = app.listen(config.port, config.host, () => log.info(`GrowthPilot AI listening on http://${config.host}:${config.port} (public URL ${config.publicUrl})`));
  if (config.workerEnabled) startWorker();
  const shutdown = async (sig) => {
    log.info(`${sig} received — shutting down`);
    server.close();
    await stopWorker();
    closeDb();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (err) => log.error(`Unhandled rejection: ${err?.stack || err}`));
  return server;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
