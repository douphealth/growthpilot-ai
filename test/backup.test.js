// Scheduled encrypted backups and safe restore. Runs against an in-memory database and a
// local stand-in for an S3-compatible bucket (no real object storage is contacted).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-bk-'));
Object.assign(process.env, { NODE_ENV: 'test', GP_DATA_DIR: dir, GP_BACKUP_DIR: 'off' });
delete process.env.GP_MASTER_KEY;
const { openDb, q, meta } = await import('../server/db.js');
const { loadMasterKey } = await import('../server/lib/crypto.js');
const backup = await import('../server/engine/backup.js');
const offsite = await import('../server/engine/offsite.js');
openDb(':memory:');
loadMasterKey();
const KEY = crypto.randomBytes(24).toString('base64');
const ts = () => new Date().toISOString();

// A minimal S3 stand-in: put/get/delete objects and ListObjectsV2.
const objects = new Map();
const authHeaders = [];
let s3;
before(async () => {
  s3 = http.createServer((req, res) => {
    authHeaders.push(req.headers.authorization || '');
    const u = new URL(req.url, 'http://x');
    const key = decodeURIComponent(u.pathname.split('/').slice(2).join('/'));
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'PUT') { objects.set(key, Buffer.concat(chunks)); res.end(); return; }
      if (req.method === 'DELETE') { objects.delete(key); res.statusCode = 204; res.end(); return; }
      if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
        const prefix = u.searchParams.get('prefix') || '';
        res.end(`<ListBucketResult>${[...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`);
        return;
      }
      if (req.method === 'GET' && objects.has(key)) { res.end(objects.get(key)); return; }
      res.statusCode = 404;
      res.end('<Error><Code>NoSuchKey</Code></Error>');
    });
  });
  await new Promise((r) => s3.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    GP_BACKUP_S3_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, GP_BACKUP_S3_BUCKET: 'bk',
    GP_BACKUP_S3_ACCESS_KEY_ID: 'AKIDTEST', GP_BACKUP_S3_SECRET_ACCESS_KEY: 'secret', GP_BACKUP_KEEP: '2',
  });
  q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES ('https://a.test/', 'a.test', 'a', 'ready', ?, ?)`, ts(), ts());
});
after(() => s3.close());

test('encrypted backup round-trips; a wrong key or an edited header is refused', () => {
  const snap = backup.exportSnapshot();
  const bytes = offsite.encryptBackup(snap, KEY);
  assert.ok(!bytes.includes(Buffer.from('a.test')), 'site data is not readable in the file');
  assert.deepEqual(offsite.decryptBackup(bytes, KEY).snapshot.counts, snap.counts);
  assert.throws(() => offsite.decryptBackup(bytes, `${KEY}x`), /wrong GP_BACKUP_KEY/);
  const tampered = Buffer.from(bytes.toString('latin1').replace('"schema":', '"schema" :'), 'latin1');
  assert.throws(() => offsite.decryptBackup(tampered, KEY), /could not be decrypted/);
});

test('without GP_BACKUP_KEY nothing is backed up off the host', async () => {
  delete process.env.GP_BACKUP_KEY;
  assert.equal(offsite.backupStatus().configured, false);
  assert.equal(offsite.backupStatus().due, false);
  await assert.rejects(offsite.runBackup(), /GP_BACKUP_KEY/);
  assert.equal(objects.size, 0);
});

test('scheduled backup is written, read back, verified, and old copies pruned', async () => {
  process.env.GP_BACKUP_KEY = KEY;
  assert.equal(offsite.backupStatus().due, true);
  for (let i = 0; i < 3; i++) {
    await offsite.runBackup();
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(objects.size, 2, 'keeps GP_BACKUP_KEEP copies');
  const st = offsite.backupStatus();
  assert.equal(st.due, false);
  assert.equal(st.off_host, true);
  assert.ok(st.last.verified_at);
  assert.equal(st.last.destinations[0].ok, true);
  assert.equal(st.last.includes_master_key, true, 'the generated key travels with the backup');
  assert.match(authHeaders.at(-1), /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  const latest = [...objects.values()].at(-1);
  const { snapshot } = offsite.decryptBackup(latest, KEY);
  assert.equal(snapshot.master_key, loadMasterKey().toString('base64'));
});

test('a destination that fails is reported, and retried only after a pause', async () => {
  const good = process.env.GP_BACKUP_S3_ENDPOINT;
  process.env.GP_BACKUP_S3_ENDPOINT = 'http://127.0.0.1:1';
  meta.set('backup_last', JSON.stringify({ at: new Date(Date.now() - 3 * 86400_000).toISOString(), verified_at: new Date(Date.now() - 3 * 86400_000).toISOString() }));
  await assert.rejects(offsite.runBackup(), /failed at every destination/);
  const st = offsite.backupStatus();
  assert.equal(st.overdue, true, 'still overdue: the failed run verified nothing');
  assert.equal(st.due, false, 'no retry every 30 s after a failure');
  assert.equal(st.last.destinations[0].ok, false);
  process.env.GP_BACKUP_S3_ENDPOINT = good;
});

test('restore never re-sends a post that was in flight, and keeps the attempt ledger', () => {
  const sid = q.get('SELECT id FROM sites').id;
  const aid = Number(q.run(`INSERT INTO actions (site_id, connector, channel, type, mode, status, idempotency_key, created_at, updated_at) VALUES (?, 'devto', 'devto', 'publish', 'approval', 'running', 'r1', ?, ?)`, sid, ts(), ts()).lastInsertRowid);
  q.run(`INSERT INTO action_attempts (action_id, connector, started_at) VALUES (?, 'devto', ?)`, aid, ts());
  q.run(`INSERT INTO jobs (type, payload, status, run_at, max_attempts, dedupe_key, locked_by, created_at) VALUES ('execute_action', ?, 'running', ?, 4, ?, 'w1', ?)`, JSON.stringify({ actionId: aid }), ts(), `exec:${aid}`, ts());
  q.run(`INSERT INTO jobs (type, payload, status, run_at, max_attempts, dedupe_key, locked_by, created_at) VALUES ('score', '{}', 'running', ?, 4, 'score:1', 'w1', ?)`, ts(), ts());
  const snap = backup.exportSnapshot();
  assert.equal(snap.counts.action_attempts, 1);
  // Restore into an emptied workspace.
  for (const t of ['action_attempts', 'actions', 'jobs', 'sites', 'admin']) q.run(`DELETE FROM ${t}`);
  backup.importSnapshot(snap);
  const a = q.get('SELECT * FROM actions WHERE id = ?', aid);
  assert.equal(a.status, 'needs_review');
  assert.equal(q.get(`SELECT status FROM jobs WHERE dedupe_key = ?`, `exec:${aid}`).status, 'dead');
  assert.equal(q.get(`SELECT status FROM jobs WHERE dedupe_key = 'score:1'`).status, 'queued', 'other jobs resume');
  assert.equal(q.get('SELECT COUNT(*) AS n FROM action_attempts').n, 1);
});
