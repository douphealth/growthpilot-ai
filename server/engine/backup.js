import { q, tx, now, SCHEMA_VERSION, currentSchemaVersion } from '../db.js';

/**
 * Logical backups. A snapshot holds every table's rows. Left out on purpose: login sessions,
 * OAuth state, and the stored master key (credentials in `integrations` stay encrypted, so a
 * restore can read them only where the same GP_MASTER_KEY is set). Logs and finished jobs are
 * left out too: they are diagnostic, not state.
 */
export const BACKUP_FORMAT = 'growthpilot-backup/1';
const TABLES = [
  'admin', 'settings', 'sites', 'analyses', 'competitors', 'opportunities', 'contents', 'actions', 'backlinks', 'mentions',
  'metrics', 'search_queries', 'channel_stats', 'visibility_prompts', 'visibility_runs', 'llm_usage', 'integrations', 'jobs',
  'url_assets', 'asset_missions', 'inspection_quota', 'action_attempts',
];
const META_KEYS_EXCLUDED = new Set(['master_key', 'scheduler_heartbeat', 'schema_version']);

export function exportSnapshot() {
  const tables = {};
  for (const t of TABLES) {
    tables[t] = t === 'jobs' ? q.all(`SELECT * FROM jobs WHERE status IN ('queued', 'running', 'dead')`) : q.all(`SELECT * FROM ${t}`);
  }
  tables.gp_meta = q.all('SELECT * FROM gp_meta').filter((r) => !META_KEYS_EXCLUDED.has(r.key));
  const counts = Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length]));
  return { format: BACKUP_FORMAT, schema: currentSchemaVersion(), created_at: now(), counts, tables };
}

/**
 * Restores a snapshot into an empty workspace (no sites, no admin). Refuses anything else, so
 * it can never overwrite live data. Interrupted jobs come back queued.
 */
export function importSnapshot(snap) {
  if (snap?.format !== BACKUP_FORMAT) throw Object.assign(new Error(`Not a ${BACKUP_FORMAT} snapshot`), { permanent: true });
  if (snap.schema > SCHEMA_VERSION) throw Object.assign(new Error(`Snapshot is schema v${snap.schema}; this code supports up to v${SCHEMA_VERSION}`), { permanent: true });
  const busy = q.get('SELECT (SELECT COUNT(*) FROM sites) + (SELECT COUNT(*) FROM admin) AS n').n;
  if (busy) throw Object.assign(new Error('Restore only into an empty workspace (this one already has sites or an admin)'), { permanent: true });
  const restored = {};
  tx(() => {
    for (const t of [...TABLES, 'gp_meta']) {
      const rows = snap.tables?.[t] || [];
      if(!Array.isArray(rows))throw new Error('Invalid backup table '+t);
      const allowed=new Set(q.all('PRAGMA table_info('+t+')').map(c=>c.name));
      if (t === 'settings') q.run('DELETE FROM settings');
      for (const row of rows) {
        if (t === 'gp_meta' && META_KEYS_EXCLUDED.has(row.key)) continue;
        const r = t === 'jobs' && row.status === 'running' ? { ...row, status: 'queued', locked_by: null } : row;
        const cols = Object.keys(r);
        if(!cols.length||cols.some(c=>!allowed.has(c)))throw new Error('Unexpected backup column in '+t);
        q.run(`INSERT OR REPLACE INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map((c) => r[c]));
      }
      restored[t] = rows.length;
    }
  });
  return restored;
}
