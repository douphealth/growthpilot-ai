import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { meta, now } from '../db.js';
import { config } from '../config.js';
import { runtime } from '../lib/runtime.js';
import { s3Client } from '../lib/s3.js';
import { logger } from '../lib/log.js';
import { exportSnapshot } from './backup.js';

/**
 * Scheduled, encrypted backups to one or more destinations, each written then read back and
 * decrypted to prove it can be restored.
 *
 * Encryption uses GP_BACKUP_KEY, a separate secret from GP_MASTER_KEY (which protects saved
 * credentials inside the snapshot). Nothing is backed up off the host without it: a plain
 * snapshot is never written to a destination.
 *
 * File format (".gpbak"): the line "GPBAK1", a JSON header line, then AES-256-GCM ciphertext of
 * the gzipped snapshot followed by the 16-byte tag. The header is authenticated as AAD, so
 * tampering with it fails decryption.
 */
const log = logger('backup');
export const ENC_FORMAT = 'growthpilot-backup-enc/1';
const MAGIC = 'GPBAK1\n';
const PREFIX = 'growthpilot/';

const deriveKey = (secret, salt) => crypto.createHmac('sha256', salt).update(`growthpilot-backup:${secret}`).digest();

export function backupKey() {
  const k = process.env.GP_BACKUP_KEY || '';
  return k.length >= 32 ? k : null;
}

export function encryptBackup(snapshot, secret) {
  const plain = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot)));
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = Buffer.from(JSON.stringify({
    format: ENC_FORMAT, kdf: 'hmac-sha256', salt: salt.toString('base64'), iv: iv.toString('base64'),
    sha256: crypto.createHash('sha256').update(plain).digest('hex'),
    schema: snapshot.schema, created_at: snapshot.created_at, counts: snapshot.counts, includes_master_key: !!snapshot.master_key,
  }));
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(secret, salt), iv);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([Buffer.from(MAGIC), header, Buffer.from('\n'), body]);
}

export function decryptBackup(bytes, secret) {
  const buf = Buffer.from(bytes);
  if (buf.subarray(0, MAGIC.length).toString() !== MAGIC) throw new Error('Not an encrypted GrowthPilot backup');
  const nl = buf.indexOf(0x0a, MAGIC.length);
  const headerBytes = buf.subarray(MAGIC.length, nl);
  const header = JSON.parse(headerBytes.toString());
  if (header.format !== ENC_FORMAT) throw new Error(`Unsupported backup format ${header.format}`);
  const body = buf.subarray(nl + 1);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret, Buffer.from(header.salt, 'base64')), Buffer.from(header.iv, 'base64'));
  decipher.setAAD(headerBytes);
  decipher.setAuthTag(body.subarray(body.length - 16));
  let plain;
  try {
    plain = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
  } catch {
    throw new Error('Backup could not be decrypted: wrong GP_BACKUP_KEY or the file is damaged');
  }
  if (crypto.createHash('sha256').update(plain).digest('hex') !== header.sha256) throw new Error('Backup checksum mismatch');
  return { header, snapshot: JSON.parse(zlib.gunzipSync(plain).toString()) };
}

// ---- destinations
const extraStores = [];
/** The Cloudflare entry registers an R2 bucket binding here. */
export function registerBackupStore(store) {
  extraStores.push(store);
}

export function r2Store(bucket) {
  return {
    kind: 'r2', label: 'R2 bucket (BACKUPS binding)',
    put: (key, bytes) => bucket.put(key, bytes),
    get: async (key) => {
      const o = await bucket.get(key);
      if (!o) throw new Error(`R2 object ${key} not found`);
      return Buffer.from(await o.arrayBuffer());
    },
    del: (key) => bucket.delete(key),
    list: async (prefix) => (await bucket.list({ prefix })).objects.map((o) => o.key).sort(),
  };
}

function dirStore(dir) {
  return {
    kind: 'dir', label: `folder ${dir}`, offHost: false,
    put: async (key, bytes) => {
      const f = path.join(dir, key);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(`${f}.tmp`, bytes, { mode: 0o600 });
      fs.renameSync(`${f}.tmp`, f);
    },
    get: async (key) => fs.readFileSync(path.join(dir, key)),
    del: async (key) => fs.rmSync(path.join(dir, key), { force: true }),
    list: async (prefix) => {
      const d = path.join(dir, prefix);
      return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.gpbak')).map((f) => `${prefix}${f}`).sort() : [];
    },
  };
}

export function backupStores() {
  const e = process.env;
  const stores = [...extraStores];
  if (e.GP_BACKUP_S3_ENDPOINT) {
    stores.push({ ...s3Client({ endpoint: e.GP_BACKUP_S3_ENDPOINT, bucket: e.GP_BACKUP_S3_BUCKET, region: e.GP_BACKUP_S3_REGION || 'auto', accessKeyId: e.GP_BACKUP_S3_ACCESS_KEY_ID, secretAccessKey: e.GP_BACKUP_S3_SECRET_ACCESS_KEY }), offHost: true });
  }
  // A folder on the same machine is a convenience, not disaster recovery; Node only.
  if (runtime.kind === 'node' && e.GP_BACKUP_DIR !== 'off') stores.push(dirStore(e.GP_BACKUP_DIR || path.join(config.dataDir, 'backups')));
  return stores.map((s) => ({ offHost: s.kind !== 'dir', ...s }));
}

const intervalHours = () => Math.max(1, Number(process.env.GP_BACKUP_INTERVAL_HOURS) || 24);
const keep = () => Math.max(1, Number(process.env.GP_BACKUP_KEEP) || 14);

export function backupStatus() {
  const last = (() => { try { return JSON.parse(meta.get('backup_last') || 'null'); } catch { return null; } })();
  let stores = [];
  let storeError = null;
  try {
    stores = backupStores().map((s) => ({ kind: s.kind, label: s.label, off_host: s.offHost }));
  } catch (err) {
    storeError = err.message;
  }
  const ok = last?.verified_at ? Date.parse(last.verified_at) : 0;
  return {
    configured: !!backupKey() && stores.length > 0,
    key_set: !!backupKey(),
    off_host: stores.some((s) => s.off_host),
    stores, store_error: storeError,
    interval_hours: intervalHours(), keep: keep(),
    last,
    // After a failed attempt, wait an hour (or the interval, if shorter) before trying again.
    due: !!backupKey() && stores.length > 0 && Date.now() - ok >= intervalHours() * 3600_000
      && Date.now() - (last?.at ? Date.parse(last.at) : 0) >= Math.min(intervalHours(), 1) * 3600_000,
    overdue: !!backupKey() && stores.length > 0 && Date.now() - ok >= 2 * intervalHours() * 3600_000,
  };
}

/** Writes one encrypted backup to every destination, reads each back to verify it, then prunes old ones. */
export async function runBackup() {
  const secret = backupKey();
  if (!secret) throw Object.assign(new Error('GP_BACKUP_KEY is not set (at least 32 characters)'), { permanent: true });
  const stores = backupStores();
  if (!stores.length) throw Object.assign(new Error('No backup destination is configured'), { permanent: true });
  const generatedKey = process.env.GP_MASTER_KEY ? null : (await import('../lib/crypto.js')).loadMasterKey().toString('base64');
  const snap = exportSnapshot({ masterKey: generatedKey });
  const bytes = encryptBackup(snap, secret);
  const key = `${PREFIX}${snap.created_at.replace(/[:.]/g, '-')}.gpbak`;
  const results = [];
  for (const s of stores) {
    const r = { kind: s.kind, label: s.label, off_host: s.offHost };
    try {
      await s.put(key, bytes);
      // Restore drill: the copy at the destination must decrypt and match what was written.
      const back = decryptBackup(await s.get(key), secret);
      if (JSON.stringify(back.snapshot.counts) !== JSON.stringify(snap.counts)) throw new Error('read-back row counts differ');
      r.ok = true;
      const all = (await s.list(PREFIX)).filter((k) => k.endsWith('.gpbak'));
      const old = all.slice(0, Math.max(0, all.length - keep()));
      for (const k of old) await s.del(k);
      r.pruned = old.length;
    } catch (err) {
      r.ok = false;
      r.error = err.message;
    }
    results.push(r);
  }
  const okCount = results.filter((r) => r.ok).length;
  const record = {
    at: now(), key, bytes: bytes.length, counts: snap.counts, schema: snap.schema, includes_master_key: !!generatedKey,
    destinations: results, verified_at: okCount ? now() : JSON.parse(meta.get('backup_last') || '{}').verified_at || null,
  };
  meta.set('backup_last', JSON.stringify(record));
  if (!okCount) throw new Error(`Backup failed at every destination: ${results.map((r) => `${r.label}: ${r.error}`).join('; ')}`);
  if (okCount < results.length) log.warn('Backup written to some destinations only', { results });
  else log.info(`Backup ${key} written and verified (${bytes.length} bytes, ${results.length} destination(s))`);
  return record;
}
