// Settings bounds and serving the dashboard from a dot-folder.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
const { openDb, q } = await import('../server/db.js');
const { loadMasterKey } = await import('../server/lib/crypto.js');
const { updateSettings } = await import('../server/settings.js');
const { createApp } = await import('../server/index.js');
openDb(':memory:');
loadMasterKey();

const ts = (ms = 0) => new Date(Date.now() + ms).toISOString();
let site;
let server;
let base;
before(async () => {
  site = Number(q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES ('https://www.a.test/', 'www.a.test', 'a', 'ready', ?, ?)`, ts(), ts()).lastInsertRowid);
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test('settings refuse an out-of-range holdout share', () => {
  assert.throws(() => updateSettings({ experiments: { holdout_share: 0.9, window_days: 28, min_pages_per_arm: 8 } }), /holdout_share/);
});

test('the dashboard loads when the app lives under a dot-folder (e.g. ~/.apps/growthpilot)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { config } = await import('../server/config.js');
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gp-')), '.apps', 'growthpilot');
  fs.mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html><title>GrowthPilot</title>');
  const prev = config.root;
  config.root = root;
  const s = createApp().listen(0, '127.0.0.1');
  try {
    await new Promise((r) => s.once('listening', r));
    for (const p of ['/', '/sites/1']) {
      const r = await fetch(`http://127.0.0.1:${s.address().port}${p}`);
      assert.equal(r.status, 200, p);
      assert.match(await r.text(), /GrowthPilot/);
    }
  } finally {
    s.close();
    config.root = prev;
  }
});
