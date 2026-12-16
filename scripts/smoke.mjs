#!/usr/bin/env node
/**
 * Smoke test against a running GrowthPilot (local, `wrangler dev`, staging or production).
 *
 *   node scripts/smoke.mjs <base-url>                      read-only checks (safe on production)
 *   node scripts/smoke.mjs <base-url> --setup [--token T]  also creates the admin on a FRESH
 *        instance with a random password (written to --password-file, never printed) and runs
 *        an end-to-end flow: secrets, emergency stop, a site analysed by the background worker,
 *        page inventory and native channel settings.
 *   node scripts/smoke.mjs <base-url> --password-file F    signs in to an instance this script set
 *        up earlier and runs the same flow (turns the emergency stop on and off; removes the test
 *        site unless it was already there). Use on staging, not production.
 *
 * Exits non-zero on the first failed check. Prints one line per check.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

const args = process.argv.slice(2);
const base = (args.find((a) => /^https?:\/\//.test(a)) || '').replace(/\/$/, '');
const flag = (name) => args.includes(name);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (!base) {
  console.error('usage: node scripts/smoke.mjs <base-url> [--setup] [--token <setup token>] [--password-file <path>] [--site <url>]');
  process.exit(2);
}

let cookie = '';
let failures = 0;
async function req(method, path, { body, csrf = true } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: 'manual',
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(csrf ? { 'x-gp-csrf': '1' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}
async function check(name, fn) {
  const t = Date.now();
  try {
    const detail = await fn();
    console.log(`ok   ${name} (${Date.now() - t}ms)${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}: ${err.message}`);
    if (flag('--bail')) process.exit(1);
  }
}
const expect = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

await check('health', async () => {
  const r = await req('GET', '/healthz');
  expect(r.status === 200 && r.json?.ok === true, `healthz ${r.status} ${r.text.slice(0, 120)}`);
});
await check('dashboard and SPA routes', async () => {
  const root = await req('GET', '/');
  expect(root.status === 200 && /<div id="root">/.test(root.text), `/ ${root.status}`);
  const deep = await req('GET', '/sites/1');
  expect(deep.status === 200 && /<div id="root">/.test(deep.text), `/sites/1 ${deep.status}`);
  expect(/frame-ancestors 'none'/.test(root.headers.get('content-security-policy') || ''), 'CSP header missing');
});
let status;
await check('auth status', async () => {
  status = (await req('GET', '/api/auth/status')).json;
  expect(status && typeof status.setup_required === 'boolean', 'bad /api/auth/status');
  return `setup_required=${status.setup_required}${status.setup_token_required ? ' (setup token required)' : ''}`;
});
await check('API refuses unauthenticated and CSRF-less requests', async () => {
  expect((await req('GET', '/api/overview')).status === 401, 'overview without a session must be 401');
  expect([401, 403].includes((await req('POST', '/api/kill-switch', { body: { on: true }, csrf: false })).status), 'POST without CSRF header must be refused');
});

async function signedInChecks() {
  await check('session works', async () => {
    const r = await req('GET', '/api/overview');
    expect(r.status === 200, `overview ${r.status}`);
  });
  await check('credentials are encrypted and never returned', async () => {
    const secret = `smoke-${crypto.randomBytes(6).toString('hex')}`;
    const r = await req('POST', '/api/integrations', { body: { connector: 'brave', label: 'smoke', values: { apiKey: secret } } });
    expect(r.status === 200, `save ${r.status}`);
    const list = await req('GET', '/api/integrations');
    expect(!list.text.includes(secret), 'secret leaked in /api/integrations');
    expect(list.json.configured.some((i) => i.id === r.json.id && i.secrets_set.includes('apiKey')), 'secret not stored');
    await req('DELETE', `/api/integrations/${r.json.id}`);
  });
  await check('emergency stop on/off', async () => {
    expect((await req('POST', '/api/kill-switch', { body: { on: true } })).json?.kill_switch === true, 'stop');
    expect((await req('POST', '/api/kill-switch', { body: { on: false } })).json?.kill_switch === false, 'resume');
  });
  const site = opt('--site') || 'https://example.com/';
  let siteId = null;
  let existed = false;
  await check(`background worker analyses ${site}`, async () => {
    const before = (await req('GET', '/api/sites')).json;
    existed = JSON.stringify(before || '').includes(new URL(site).hostname);
    const added = await req('POST', '/api/sites', { body: { urls: [site] } });
    expect(added.status === 200 && added.json[0]?.id, `add ${added.status} ${added.text.slice(0, 200)}`);
    siteId = added.json[0].id;
    for (let i = 0; i < 45; i++) {
      const s = (await req('GET', `/api/sites/${siteId}`)).json?.site;
      if (s?.status === 'ready') return `ready after ~${i * 2}s`;
      if (s?.status === 'error') throw new Error(`analysis failed: ${s.last_error || 'error'}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error('analysis did not finish within 90s');
  });
  if (siteId) {
    await check('page inventory and native channel settings respond', async () => {
      const r = await req('GET', `/api/sites/${siteId}/pages?limit=5`);
      expect(r.status === 200 && r.json?.summary && Array.isArray(r.json.pages), `pages ${r.status}`);
      const n = await req('GET', `/api/sites/${siteId}/native`);
      expect(n.status === 200 && n.json?.pinterest && n.json?.facebook, `native ${n.status}`);
      const c = await req('GET', `/api/sites/${siteId}/pins.csv`);
      expect(c.status === 200 && /^Title,Media URL/.test(c.text || ''), `pins.csv ${c.status}`);
      return `pages=${r.json.summary.total} boards=${n.json.pinterest.boards.length}`;
    });
    await check('search demand and value model respond', async () => {
      const r = await req('GET', `/api/sites/${siteId}/search-demand`);
      expect(r.status === 200 && Array.isArray(r.json?.queries) && r.json.value_model?.unit, `search-demand ${r.status}`);
      const o = await req('GET', `/api/sites/${siteId}/opportunities?status=new`);
      expect(o.status === 200 && Array.isArray(o.json), `opportunities ${o.status}`);
      return `unit=${r.json.value_model.unit} queries=${r.json.queries.length} opportunities=${o.json.length}`;
    });
    // Leave an existing instance as it was found.
    if (!existed) await req('DELETE', `/api/sites/${siteId}`);
  }
}

if (flag('--setup') && status?.setup_required) {
  const password = crypto.randomBytes(18).toString('base64url');
  let ok = false;
  await check('setup (random admin password)', async () => {
    if (status.setup_token_required && !opt('--token')) {
      const r = await req('POST', '/api/auth/setup', { body: { password } });
      expect(r.status >= 400, 'setup without the token must be refused');
      throw new Error('this deployment requires --token <setup token>');
    }
    if (status.setup_token_required) {
      const wrong = await req('POST', '/api/auth/setup', { body: { password, setup_token: 'wrong' } });
      expect(wrong.status === 403, `a wrong setup token must be refused (got ${wrong.status})`);
    }
    const r = await req('POST', '/api/auth/setup', { body: { password, setup_token: opt('--token') } });
    expect(r.status === 200, `setup ${r.status} ${r.text.slice(0, 200)}`);
    ok = true;
    const file = opt('--password-file');
    if (file) fs.writeFileSync(file, `${base}\n${password}\n`, { mode: 0o600 });
    return file ? `password saved to ${file}` : 'password discarded';
  });
  if (ok) await signedInChecks();
} else if (opt('--password-file') && status && !status.setup_required) {
  // An instance set up earlier by this script: sign in with the password it saved (never printed).
  let ok = false;
  await check('sign in with the saved password', async () => {
    const [savedBase, password] = fs.readFileSync(opt('--password-file'), 'utf8').split('\n');
    expect(savedBase === base, `the password file belongs to ${savedBase}, not ${base}`);
    const r = await req('POST', '/api/auth/login', { body: { password } });
    expect(r.status === 200, `login ${r.status}`);
    ok = true;
  });
  if (ok) await signedInChecks();
} else if (flag('--setup')) {
  console.log('skip setup flow: the instance already has an admin (pass --password-file to sign in)');
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
