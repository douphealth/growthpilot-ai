// The Cloudflare storage path (openDurableDb), run against a stand-in that enforces the
// Durable Object SQL rules: no BEGIN/SAVEPOINT, no PRAGMA user_version, transactions
// only through transactionSync. The real runtime is exercised with `npx wrangler dev`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

process.env.NODE_ENV = 'test';
const { openDurableDb, q, tx, meta } = await import('../server/db.js');
const { setMasterKeyStore, loadMasterKey, encrypt, decrypt } = await import('../server/lib/crypto.js');
const queue = await import('../server/jobs/queue.js');
const { nextWakeAt } = await import('../server/jobs/worker.js');

function fakeStorage(file = new DatabaseSync(':memory:')) {
  file.exec('PRAGMA foreign_keys = ON');
  const cursor = (rows) => ({
    toArray: () => rows,
    one: () => {
      if (rows.length !== 1) throw new Error(`Expected exactly one result, got ${rows.length}`);
      return rows[0];
    },
  });
  return {
    file,
    sql: {
      exec(text, ...params) {
        if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b|PRAGMA\s+user_version/im.test(text)) throw new Error('not authorized: SQLITE_AUTH');
        if (!params.length && /;\s*\S/.test(text)) {
          file.exec(text);
          return cursor([]);
        }
        return cursor(file.prepare(text).all(...params));
      },
    },
    transactionSync(fn) {
      file.exec('BEGIN');
      try {
        const r = fn();
        file.exec('COMMIT');
        return r;
      } catch (err) {
        file.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

test('durable storage: migrates, writes, reports ids/changes and rolls back', () => {
  const storage = fakeStorage();
  openDurableDb(storage);
  assert.ok(Number(meta.get('schema_version')) > 0);

  const r = q.run('INSERT INTO sites (url, domain, created_at, updated_at) VALUES (?, ?, ?, ?)', 'https://a.test/', 'a.test', 'now', 'now');
  assert.equal(r.changes, 1);
  assert.equal(Number(r.lastInsertRowid), q.get('SELECT id FROM sites').id);

  assert.throws(() => tx(() => {
    q.run('INSERT INTO sites (url, domain, created_at, updated_at) VALUES (?, ?, ?, ?)', 'https://b.test/', 'b.test', 'now', 'now');
    throw new Error('boom');
  }), /boom/);
  assert.equal(q.get('SELECT COUNT(*) AS n FROM sites').n, 1);

  // Reopening the same storage keeps the data and does not re-run migrations.
  openDurableDb(fakeStorage(storage.file));
  assert.equal(q.get('SELECT COUNT(*) AS n FROM sites').n, 1);
});

test('durable storage: master key is generated once and persisted', () => {
  openDurableDb(fakeStorage());
  const store = { get: () => meta.get('master_key'), set: (v) => meta.set('master_key', v) };
  setMasterKeyStore(store);
  const k1 = loadMasterKey();
  const sealed = encrypt({ token: 'x' });
  setMasterKeyStore(store); // as after a restart
  assert.deepEqual(loadMasterKey(), k1);
  assert.deepEqual(decrypt(sealed), { token: 'x' });
});

test('alarm scheduling: wakes for due jobs, otherwise within the cap', () => {
  openDurableDb(fakeStorage());
  const soon = nextWakeAt(60_000);
  assert.ok(soon > Date.now() && soon <= Date.now() + 60_000);
  queue.enqueue('optimize', { siteId: null }, { runAt: Date.now() + 5_000 });
  const t = nextWakeAt(60_000);
  assert.ok(Math.abs(t - (Date.now() + 5_000)) < 1500, `expected ~5s, got ${t - Date.now()}ms`);
});

test('alarm scheduling: an active emergency stop does not re-fire the alarm for overdue jobs', async () => {
  const { updateSettings } = await import('../server/settings.js');
  openDurableDb(fakeStorage());
  queue.enqueue('optimize', { siteId: null }, { runAt: Date.now() - 60_000 });
  assert.ok(nextWakeAt(60_000) <= Date.now() + 1000, 'overdue work wakes immediately');
  updateSettings({ kill_switch: true });
  assert.ok(nextWakeAt(60_000) >= Date.now() + 59_000, 'stopped: wait the full interval instead of looping');
  updateSettings({ kill_switch: false });
});

test('setup token: public deployments refuse setup without it, and a wrong one is rejected', async () => {
  const { config } = await import('../server/config.js');
  const auth = await import('../server/api/auth.js');
  openDurableDb(fakeStorage());
  const saved = { require: config.requireSetupToken, token: config.setupToken };
  try {
    config.requireSetupToken = true;
    config.setupToken = '';
    assert.throws(() => auth.setupAdmin('a-long-password'), (e) => e.status === 503);
    config.setupToken = 'correct-token';
    assert.throws(() => auth.setupAdmin('a-long-password', 'wrong-token!!'), (e) => e.status === 403);
    assert.throws(() => auth.setupAdmin('a-long-password'), (e) => e.status === 403);
    assert.equal(auth.adminExists(), false);
    auth.setupAdmin('a-long-password', 'correct-token');
    assert.equal(auth.adminExists(), true);
  } finally {
    config.requireSetupToken = saved.require;
    config.setupToken = saved.token;
  }
});
