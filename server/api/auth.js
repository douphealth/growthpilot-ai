import crypto from 'node:crypto';
import { q, now } from '../db.js';
import { config } from '../config.js';
import { hashPassword, verifyPassword, randomToken } from '../lib/crypto.js';

const COOKIE = 'gp_session';
// Sessions are stored as SHA-256 hashes: a copy of the database (or a backup) holds no usable cookie.
const sid = (id) => crypto.createHash('sha256').update(String(id)).digest('hex');
const WINDOW_MS = 15 * 60_000;
const PER_IP = 10;
// Across all addresses, so spreading guesses over many IPs does not get around the limit.
const GLOBAL = 50;

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export const adminExists = () => Boolean(q.get('SELECT id FROM admin WHERE id = 1'));

export const setupTokenRequired = () => Boolean(config.setupToken) || config.requireSetupToken;

export function setupAdmin(password, token) {
  if (adminExists()) throw Object.assign(new Error('Already set up'), { status: 409 });
  if (config.setupToken) {
    const a = Buffer.from(String(token ?? ''));
    const b = Buffer.from(config.setupToken);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw Object.assign(new Error('Invalid setup token'), { status: 403 });
  } else if (config.requireSetupToken) {
    throw Object.assign(new Error('This deployment needs a setup token before the workspace can be created. Set the GP_SETUP_TOKEN secret (Worker → Settings → Variables and secrets), then enter it here.'), { status: 503 });
  }
  if (typeof password !== 'string' || password.length < 10) throw Object.assign(new Error('Password must be at least 10 characters'), { status: 400 });
  q.run('INSERT INTO admin (id, password_hash, created_at) VALUES (1, ?, ?)', hashPassword(password), now());
}

export function changePassword(current, next) {
  const row = q.get('SELECT password_hash FROM admin WHERE id = 1');
  if (!row || !verifyPassword(current, row.password_hash)) throw Object.assign(new Error('Current password is incorrect'), { status: 400 });
  if (typeof next !== 'string' || next.length < 10) throw Object.assign(new Error('Password must be at least 10 characters'), { status: 400 });
  q.run('UPDATE admin SET password_hash = ? WHERE id = 1', hashPassword(next));
  q.run('DELETE FROM sessions');
}

// Failed sign-ins are kept in the database, so a restart (or a Durable Object eviction) does not reset the count.
function rateLimited(ip) {
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  q.run('DELETE FROM login_failures WHERE at < ?', since);
  const mine = q.get('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ? AND at >= ?', ip, since).n;
  const all = q.get('SELECT COUNT(*) AS n FROM login_failures WHERE at >= ?', since).n;
  return mine >= PER_IP || all >= GLOBAL;
}

const passwordOk = (password) => {
  const row = q.get('SELECT password_hash FROM admin WHERE id = 1');
  return Boolean(row && typeof password === 'string' && verifyPassword(password, row.password_hash));
};

/** Re-entry of the admin password for changes that loosen a safety limit. Counts as a sign-in attempt. */
export function confirmPassword(req, password) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (rateLimited(ip)) throw Object.assign(new Error('Too many attempts — try again in 15 minutes'), { status: 429 });
  if (!passwordOk(password)) {
    q.run('INSERT INTO login_failures (ip, at) VALUES (?, ?)', ip, now());
    throw Object.assign(new Error('Password is incorrect'), { status: 403 });
  }
}

export function login(req, res, password) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (rateLimited(ip)) throw Object.assign(new Error('Too many attempts — try again in 15 minutes'), { status: 429 });
  if (!passwordOk(password)) {
    q.run('INSERT INTO login_failures (ip, at) VALUES (?, ?)', ip, now());
    throw Object.assign(new Error('Invalid password'), { status: 401 });
  }
  const id = randomToken();
  const exp = new Date(Date.now() + config.sessionTtlHours * 3600_000);
  q.run('INSERT INTO sessions (id, created_at, expires_at, ip, ua) VALUES (?, ?, ?, ?, ?)', sid(id), now(), exp.toISOString(), ip, String(req.headers['user-agent'] || '').slice(0, 200));
  q.run('DELETE FROM sessions WHERE expires_at < ?', now());
  const secure = config.publicUrl.startsWith('https://') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Expires=${exp.toUTCString()}${secure}`);
}

export function logout(req, res) {
  const id = parseCookies(req.headers.cookie)[COOKIE];
  if (id) q.run('DELETE FROM sessions WHERE id = ?', sid(id));
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

export function isAuthenticated(req) {
  const id = parseCookies(req.headers.cookie)[COOKIE];
  if (!id) return false;
  const s = q.get('SELECT expires_at FROM sessions WHERE id = ?', sid(id));
  return Boolean(s && s.expires_at > now());
}

/**
 * Session auth for the API. Mutating requests must also carry the X-GP-CSRF header:
 * browsers cannot send custom headers cross-site without a CORS preflight, which this server never grants.
 */
export function requireAuth(req, res, next) {
  if (!isAuthenticated(req)) return res.status(401).json({ error: 'Authentication required' });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-gp-csrf'] !== '1') {
    return res.status(403).json({ error: 'Missing CSRF header' });
  }
  next();
}
