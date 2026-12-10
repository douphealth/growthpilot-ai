// Circuit breaker, job deadlines and configuration validation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
const { openDb, q } = await import('../server/db.js');
const httpLib = await import('../server/lib/http.js');
const worker = await import('../server/jobs/worker.js');
const queue = await import('../server/jobs/queue.js');
const { configProblems, config } = await import('../server/config.js');
openDb(':memory:');

test('circuit breaker: a failing host is paused after repeated failures, then recovers', async () => {
  let hits = 0;
  let healthy = false;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/x`;
  try {
    httpLib.resetCircuits();
    for (let i = 0; i < 5; i++) await assert.rejects(httpLib.http(url, { retries: 0 }), (e) => e.status === 503);
    const before = hits;
    await assert.rejects(httpLib.http(url, { retries: 0 }), (e) => e.circuit === true && e.retryable && e.retryAfterMs > 0);
    assert.equal(hits, before, 'no request is sent while the circuit is open');
    // After the cool-down a success closes it again.
    httpLib.resetCircuits();
    healthy = true;
    assert.equal((await httpLib.http(url, { retries: 0 })).status, 200);
    assert.equal(httpLib.circuitState(new URL(url).host).failures, 0);
  } finally {
    server.close();
    httpLib.resetCircuits();
  }
});

test('job deadline: a job that overruns is aborted and retried, not left running', async () => {
  worker.HANDLERS.test_hang = (_payload, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  worker.JOB_DEADLINE_MS.test_hang = 50;
  try {
    const { id } = queue.enqueue('test_hang', {});
    await worker.drain({ maxMs: 5000 });
    const job = q.get('SELECT * FROM jobs WHERE id = ?', id);
    assert.equal(job.status, 'queued', 'scheduled for a retry');
    assert.match(job.last_error, /deadline/);
  } finally {
    delete worker.HANDLERS.test_hang;
    delete worker.JOB_DEADLINE_MS.test_hang;
  }
});

test('configuration problems are reported at start-up', () => {
  assert.deepEqual(configProblems(config, {}), []);
  const bad = configProblems({ ...config, port: 0, setupToken: 'short', workerConcurrency: 0 }, { GP_PUBLIC_URL: 'not a url', GP_MASTER_KEY: 'abc' });
  for (const re of [/PORT/, /GP_PUBLIC_URL/, /GP_MASTER_KEY/, /GP_SETUP_TOKEN/, /CONCURRENCY/]) assert.ok(bad.some((p) => re.test(p)), `reports ${re}`);
});
