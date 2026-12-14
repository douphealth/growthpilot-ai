// Unclear publish results are settled by reading the platform through the approved account:
// found -> recorded, never resent; absent on two spaced checks -> retried once; unreadable ->
// left for a person. The connector's read is stubbed; nothing external is contacted.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
const { openDb, q } = await import('../server/db.js');
const { loadMasterKey, encrypt } = await import('../server/lib/crypto.js');
const actions = await import('../server/engine/actions.js');
const { CONNECTORS } = await import('../server/connectors/index.js');
openDb(':memory:');
loadMasterKey();

const ts = (ms = 0) => new Date(Date.now() + ms).toISOString();
let site;
let integ;
let seq = 0;
const payload = { title: 'A real article title', body: 'Body text', link: 'https://a.test/page', canonical: 'https://a.test/page' };

function unclearAction({ startedAgoMs = 20 * 60_000, result = {} } = {}) {
  const aid = Number(q.run(
    `INSERT INTO actions (site_id, connector, channel, type, mode, status, idempotency_key, integration_id, approved_payload, approved_hash, approved_binding, result, created_at, updated_at)
     VALUES (?, 'devto', 'devto', 'publish', 'approval', 'needs_review', ?, ?, ?, ?, '{}', ?, ?, ?)`,
    site, `u${++seq}`, integ, JSON.stringify(payload), actions.payloadHash(payload), JSON.stringify(result), ts(), ts(),
  ).lastInsertRowid);
  q.run(`INSERT INTO action_attempts (action_id, connector, integration_id, started_at, outcome) VALUES (?, 'devto', ?, ?, 'unknown')`, aid, integ, ts(-startedAgoMs));
  return aid;
}
const get = (id) => actions.getAction(id);
const jobs = (key) => q.all('SELECT * FROM jobs WHERE dedupe_key = ?', key);

before(() => {
  site = Number(q.run(`INSERT INTO sites (url, domain, name, status, created_at, updated_at) VALUES ('https://a.test/', 'a.test', 'a', 'ready', ?, ?)`, ts(), ts()).lastInsertRowid);
  integ = Number(q.run(`INSERT INTO integrations (connector, label, secret, public, status, created_at, updated_at) VALUES ('devto', 'me', ?, '{}', 'ok', ?, ?)`, encrypt({ apiKey: 'k' }), ts(), ts()).lastInsertRowid);
});

test('platform check waits for the platform to settle before reading', async () => {
  let reads = 0;
  CONNECTORS.devto.findPublished = async () => { reads++; return null; };
  const id = unclearAction({ startedAgoMs: 60_000 });
  await assert.rejects(actions.reconcileUnknown(id), actions.DeferError);
  assert.equal(reads, 0);
  assert.equal(get(id).status, 'needs_review');
});

test('a post found on the platform is recorded and verified, never resent', async () => {
  let since;
  CONNECTORS.devto.findPublished = async (_cfg, c, o) => { since = o.since; return c.title === payload.title ? { externalId: '42', url: 'https://dev.to/me/a-real-article', state: 'published' } : null; };
  const id = unclearAction();
  const r = await actions.reconcileUnknown(id);
  assert.equal(r.found, true);
  const a = get(id);
  assert.equal(a.status, 'published');
  assert.equal(a.external_id, '42');
  assert.ok(since <= Date.now() - 20 * 60_000, 'searches from the attempt start');
  assert.equal(jobs(`verify:${id}`).length, 1);
  assert.equal(jobs(`exec:${id}`).length, 0, 'no new send');
  assert.equal(q.get(`SELECT outcome FROM action_attempts WHERE action_id = ?`, id).outcome, 'published');
  assert.equal(actions.canReconcile(a), false);
});

test('absent on one check is not enough; absent on a second, later check retries once', async () => {
  CONNECTORS.devto.findPublished = async () => null;
  const id = unclearAction();
  await assert.rejects(actions.reconcileUnknown(id), actions.DeferError);
  assert.equal(get(id).status, 'needs_review');
  assert.ok(get(id).result.reconcile.absent_at);
  // A second check too soon still waits.
  await assert.rejects(actions.reconcileUnknown(id), actions.DeferError);
  assert.equal(jobs(`exec:${id}`).length, 0);
  // Second check after the interval: retried once, with the same approval.
  const a = get(id);
  q.run('UPDATE actions SET result = ? WHERE id = ?', JSON.stringify({ ...a.result, reconcile: { ...a.result.reconcile, absent_at: ts(-actions.RECONCILE_RECHECK_MS - 1000) } }), id);
  const r = await actions.reconcileUnknown(id);
  assert.equal(r.retried, true);
  assert.equal(get(id).status, 'approved');
  assert.equal(jobs(`exec:${id}`).length, 1);
  // If that retry also ends unclear, it is not retried a second time.
  q.run(`UPDATE actions SET status = 'needs_review' WHERE id = ?`, id);
  q.run(`INSERT INTO action_attempts (action_id, connector, started_at, outcome) VALUES (?, 'devto', ?, 'unknown')`, id, ts(-20 * 60_000));
  const b = get(id);
  q.run('UPDATE actions SET result = ? WHERE id = ?', JSON.stringify({ ...b.result, reconcile: { ...b.result.reconcile, absent_at: ts(-actions.RECONCILE_RECHECK_MS - 1000) } }), id);
  const r2 = await actions.reconcileUnknown(id);
  assert.ok(r2.manual, 'second unclear outcome goes to a person');
  assert.equal(get(id).status, 'needs_review');
  assert.equal(jobs(`exec:${id}`).length, 1);
});

test('when the platform cannot be read, or the account is gone, it stays with a person', async () => {
  CONNECTORS.devto.findPublished = async () => { throw new Error('HTTP 500'); };
  const id = unclearAction();
  for (let i = 0; i < 2; i++) await assert.rejects(actions.reconcileUnknown(id), actions.DeferError);
  const r = await actions.reconcileUnknown(id);
  assert.match(r.manual, /platform check failed/);
  assert.equal(actions.canReconcile(get(id)), false);

  const id2 = unclearAction();
  q.run('UPDATE actions SET integration_id = 999 WHERE id = ?', id2);
  const r2 = await actions.reconcileUnknown(id2);
  assert.match(r2.manual, /no longer connected/);
  assert.equal(jobs(`exec:${id2}`).length, 0);
});

test('connectors without a platform read are never auto-checked', () => {
  const id = unclearAction();
  q.run(`UPDATE actions SET connector = 'indexnow' WHERE id = ?`, id);
  assert.equal(actions.canReconcile(get(id)), false);
});
