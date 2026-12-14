#!/usr/bin/env node
/**
 * Restores a GrowthPilot backup (from GET /api/ops/backup) into an EMPTY Node.js data folder.
 *
 *   GP_DATA_DIR=./restored GP_MASTER_KEY=<same key as the source> node scripts/restore.mjs backup.json
 *
 * Refuses to write into a workspace that already has sites or an admin. Saved credentials can
 * be decrypted only with the same GP_MASTER_KEY the source instance used.
 */
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/restore.mjs <backup.json>');
  process.exit(2);
}
const { openDb, closeDb } = await import('../server/db.js');
const { importSnapshot } = await import('../server/engine/backup.js');
openDb();
try {
  const restored = importSnapshot(JSON.parse(fs.readFileSync(file, 'utf8')));
  for (const [t, n] of Object.entries(restored)) if (n) console.log(`${t.padEnd(20)} ${n}`);
  const {updateSettings}=await import('../server/settings.js');
  updateSettings({kill_switch:true});
  console.log('restore complete; emergency stop enabled until operator verification');
} catch (err) {
  console.error(`restore failed: ${err.message}`);
  process.exitCode = 1;
} finally {
  closeDb();
}
