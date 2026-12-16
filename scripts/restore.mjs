#!/usr/bin/env node
/**
 * Restores a GrowthPilot backup into an EMPTY Node.js data folder. Accepts either a plain
 * snapshot (GET /api/ops/backup, .json) or an encrypted scheduled backup (.gpbak).
 *
 *   GP_DATA_DIR=./restored GP_BACKUP_KEY=<backup key> node scripts/restore.mjs backup.gpbak
 *   GP_DATA_DIR=./restored GP_MASTER_KEY=<same key as the source> node scripts/restore.mjs backup.json
 *
 * Refuses to write into a workspace that already has sites or an admin. Saved credentials can
 * be decrypted only with the source's master key: either GP_MASTER_KEY, or the generated key
 * an encrypted backup carries (written to <data dir>/master.key when that file is absent).
 * Posts that were being sent when the backup was taken come back as "needs review", never resent.
 */
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/restore.mjs <backup.json|backup.gpbak>');
  process.exit(2);
}
const raw = fs.readFileSync(file);
let snapshot;
if (raw.subarray(0, 7).toString() === 'GPBAK1\n') {
  if (!process.env.GP_BACKUP_KEY) {
    console.error('restore failed: this backup is encrypted; set GP_BACKUP_KEY');
    process.exit(1);
  }
  const { decryptBackup } = await import('../server/engine/offsite.js');
  try {
    snapshot = decryptBackup(raw, process.env.GP_BACKUP_KEY).snapshot;
  } catch (err) {
    console.error(`restore failed: ${err.message}`);
    process.exit(1);
  }
} else {
  snapshot = JSON.parse(raw.toString('utf8'));
}

const { config } = await import('../server/config.js');
if (snapshot.master_key && !process.env.GP_MASTER_KEY) {
  const keyFile = path.join(config.dataDir, 'master.key');
  fs.mkdirSync(config.dataDir, { recursive: true });
  if (fs.existsSync(keyFile)) {
    if (fs.readFileSync(keyFile, 'utf8').trim() !== snapshot.master_key) {
      console.error(`restore failed: ${keyFile} exists with a different key; restore into an empty data folder`);
      process.exit(1);
    }
  } else fs.writeFileSync(keyFile, snapshot.master_key, { mode: 0o600, flag: 'wx' });
}
delete snapshot.master_key;

const { openDb, closeDb } = await import('../server/db.js');
const { importSnapshot } = await import('../server/engine/backup.js');
openDb();
try {
  const restored = importSnapshot(snapshot);
  for (const [t, n] of Object.entries(restored)) if (n) console.log(`${t.padEnd(20)} ${n}`);
  console.log('restore complete');
} catch (err) {
  console.error(`restore failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  closeDb();
}
