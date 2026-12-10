import { q, now, parseJson } from './db.js';
import { encrypt, decrypt } from './lib/crypto.js';
import { CONNECTORS } from './connectors/index.js';

const ENV_FALLBACK = {
  anthropic: () => (process.env.ANTHROPIC_API_KEY ? { apiKey: process.env.ANTHROPIC_API_KEY } : null),
  openai: () => (process.env.OPENAI_API_KEY ? { apiKey: process.env.OPENAI_API_KEY } : null),
  perplexity: () => (process.env.PERPLEXITY_API_KEY ? { apiKey: process.env.PERPLEXITY_API_KEY } : null),
  brave: () => (process.env.BRAVE_API_KEY ? { apiKey: process.env.BRAVE_API_KEY } : null),
  github: () => (process.env.GITHUB_TOKEN ? { token: process.env.GITHUB_TOKEN } : null),
};

function defaults(def) {
  const out = {};
  for (const f of def.fields) if (f.default !== undefined) out[f.key] = f.default;
  return out;
}

/** Returns { id, connector, config } with secrets decrypted, or null when not configured. */
export function loadIntegration(connector, id) {
  const def = CONNECTORS[connector];
  if (!def) return null;
  const row = id
    ? q.get('SELECT * FROM integrations WHERE id = ? AND connector = ?', id, connector)
    : q.get(`SELECT * FROM integrations WHERE connector = ? ORDER BY CASE status WHEN 'ok' THEN 0 WHEN 'unverified' THEN 1 ELSE 2 END, id DESC LIMIT 1`, connector);
  if (row) {
    return { id: row.id, connector, label: row.label, status: row.status, config: { ...defaults(def), ...parseJson(row.public, {}), ...decrypt(row.secret) } };
  }
  const env = ENV_FALLBACK[connector]?.();
  return env ? { id: null, connector, label: 'environment', status: 'env', config: { ...defaults(def), ...env } } : null;
}

export function hasIntegration(connector) {
  return Boolean(loadIntegration(connector));
}

export function publicView(row) {
  const def = CONNECTORS[row.connector];
  let secretKeys = [];
  try {
    secretKeys = Object.keys(decrypt(row.secret)).filter((k) => def?.fields.some((f) => f.key === k && f.secret));
  } catch {
    secretKeys = [];
  }
  return {
    id: row.id,
    connector: row.connector,
    label: row.label,
    status: row.status,
    last_checked_at: row.last_checked_at,
    last_error: row.last_error,
    public: parseJson(row.public, {}),
    secrets_set: secretKeys,
    created_at: row.created_at,
  };
}

export function listIntegrations() {
  return q.all('SELECT * FROM integrations ORDER BY connector, id').map(publicView);
}

/** Create or update; secret fields left blank on update keep their stored value. */
export function saveIntegration({ id, connector, label, values = {}, extraSecret }) {
  const def = CONNECTORS[connector];
  if (!def) throw new Error(`Unknown connector: ${connector}`);
  const existing = id ? q.get('SELECT * FROM integrations WHERE id = ?', id) : null;
  if (id && !existing) throw new Error('Integration not found');
  const pub = existing ? parseJson(existing.public, {}) : {};
  const sec = existing ? decrypt(existing.secret) : {};
  for (const f of def.fields) {
    if (!(f.key in values)) continue;
    const v = typeof values[f.key] === 'string' ? values[f.key].trim() : values[f.key];
    if (f.secret) {
      if (v) sec[f.key] = v;
    } else {
      pub[f.key] = v;
    }
  }
  Object.assign(sec, extraSecret || {});
  for (const f of def.fields) {
    const v = f.secret ? sec[f.key] : pub[f.key];
    if (f.required && (v === undefined || v === '' || v === null)) throw new Error(`${f.label} is required`);
    if (f.type === 'url' && v) new URL(v);
  }
  const ts = now();
  if (existing) {
    q.run('UPDATE integrations SET label = ?, public = ?, secret = ?, status = ?, updated_at = ? WHERE id = ?', label ?? existing.label, pub, encrypt(sec), 'unverified', ts, id);
    return id;
  }
  const r = q.run('INSERT INTO integrations (connector, label, public, secret, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', connector, label || def.name, pub, encrypt(sec), 'unverified', ts, ts);
  return Number(r.lastInsertRowid);
}

export function mergeSecret(id, patch) {
  const row = q.get('SELECT * FROM integrations WHERE id = ?', id);
  if (!row) throw new Error('Integration not found');
  q.run('UPDATE integrations SET secret = ?, updated_at = ? WHERE id = ?', encrypt({ ...decrypt(row.secret), ...patch }), now(), id);
}

export function setIntegrationStatus(id, status, error = null) {
  if (!id) return;
  q.run('UPDATE integrations SET status = ?, last_error = ?, last_checked_at = ? WHERE id = ?', status, error, now(), id);
}

export function deleteIntegration(id) {
  q.run('DELETE FROM integrations WHERE id = ?', id);
}
