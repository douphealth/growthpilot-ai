import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

let masterKey;
// Optional { get(), set(value) } replacing the key file (the Durable Object stores it in its database).
let keyStore;
export function setMasterKeyStore(store) {
  keyStore = store;
  masterKey = undefined;
}

/**
 * Master key for credential encryption: GP_MASTER_KEY (base64, 32 bytes) or a
 * generated key file in the data directory (created once, owner-only permissions).
 */
export function loadMasterKey() {
  if (masterKey) return masterKey;
  if (process.env.GP_MASTER_KEY) {
    const k = Buffer.from(process.env.GP_MASTER_KEY, 'base64');
    if (k.length !== 32) throw new Error('GP_MASTER_KEY must be 32 bytes, base64-encoded');
    masterKey = k;
    return masterKey;
  }
  if (keyStore) {
    const saved = keyStore.get();
    masterKey = saved ? Buffer.from(saved, 'base64') : crypto.randomBytes(32);
    if (!saved) keyStore.set(masterKey.toString('base64'));
    if (masterKey.length !== 32) throw new Error('Stored master key is corrupt (expected 32 bytes)');
    return masterKey;
  }
  const file = path.join(config.dataDir, 'master.key');
  fs.mkdirSync(config.dataDir, { recursive: true });
  if (fs.existsSync(file)) {
    masterKey = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  } else {
    masterKey = crypto.randomBytes(32);
    fs.writeFileSync(file, masterKey.toString('base64'), { mode: 0o600, flag: 'wx' });
  }
  if (masterKey.length !== 32) throw new Error('master.key is corrupt (expected 32 bytes)');
  return masterKey;
}

export function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', loadMasterKey(), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(value ?? {}), 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
}

export function decrypt(blob) {
  if (!blob) return {};
  if (!blob.startsWith('v1:')) throw new Error('Unknown secret format');
  const raw = Buffer.from(blob.slice(3), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', loadMasterKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt:${salt.toString('base64')}:${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const [alg, saltB64, hashB64] = String(stored).split(':');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, actual);
}

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
