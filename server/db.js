import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const MIGRATIONS = [
  // v1 — initial schema
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE admin (id INTEGER PRIMARY KEY CHECK (id = 1), password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, ip TEXT, ua TEXT);

  CREATE TABLE sites (
    id INTEGER PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    domain TEXT NOT NULL,
    name TEXT,
    status TEXT NOT NULL DEFAULT 'new',
    autopilot INTEGER NOT NULL DEFAULT 0,
    autopilot_state TEXT NOT NULL DEFAULT '{}',
    next_cycle_at TEXT,
    last_cycle_at TEXT,
    gsc_property TEXT,
    ga4_property TEXT,
    brand_terms TEXT NOT NULL DEFAULT '[]',
    insights TEXT NOT NULL DEFAULT '[]',
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE analyses (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    method TEXT NOT NULL,
    data TEXT NOT NULL,
    page TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX analyses_site ON analyses(site_id, id);

  CREATE TABLE competitors (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    domain TEXT NOT NULL,
    name TEXT,
    source TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL,
    UNIQUE (site_id, domain)
  );

  CREATE TABLE opportunities (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT,
    target TEXT,
    source TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    signals TEXT NOT NULL DEFAULT '{}',
    compliance TEXT NOT NULL DEFAULT '{}',
    score REAL NOT NULL DEFAULT 0,
    score_breakdown TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'new',
    status_reason TEXT,
    discovered_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (site_id, dedupe_key)
  );
  CREATE INDEX opp_site_status ON opportunities(site_id, status, score DESC);

  CREATE TABLE contents (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    opportunity_id INTEGER REFERENCES opportunities(id) ON DELETE SET NULL,
    channel TEXT NOT NULL,
    format TEXT NOT NULL,
    title TEXT,
    body TEXT NOT NULL,
    link_url TEXT,
    angle TEXT,
    meta TEXT NOT NULL DEFAULT '{}',
    quality TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'draft',
    model TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX contents_site ON contents(site_id, id);

  CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    opportunity_id INTEGER REFERENCES opportunities(id) ON DELETE SET NULL,
    content_id INTEGER REFERENCES contents(id) ON DELETE SET NULL,
    connector TEXT NOT NULL,
    integration_id INTEGER,
    channel TEXT NOT NULL,
    type TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    scheduled_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    external_id TEXT,
    external_url TEXT,
    last_error TEXT,
    result TEXT NOT NULL DEFAULT '{}',
    created_by TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX actions_site_status ON actions(site_id, status);
  CREATE INDEX actions_connector_started ON actions(connector, started_at);

  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued',
    priority INTEGER NOT NULL DEFAULT 0,
    run_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    locked_by TEXT,
    locked_at TEXT,
    last_error TEXT,
    result TEXT,
    dedupe_key TEXT,
    site_id INTEGER,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX jobs_claim ON jobs(status, run_at, priority);
  CREATE UNIQUE INDEX jobs_dedupe ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');

  CREATE TABLE logs (
    id INTEGER PRIMARY KEY,
    ts TEXT NOT NULL,
    level TEXT NOT NULL,
    scope TEXT NOT NULL,
    message TEXT NOT NULL,
    site_id INTEGER,
    action_id INTEGER,
    job_id INTEGER,
    data TEXT
  );
  CREATE INDEX logs_ts ON logs(id DESC);
  CREATE INDEX logs_site ON logs(site_id, id DESC);

  CREATE TABLE integrations (
    id INTEGER PRIMARY KEY,
    connector TEXT NOT NULL,
    label TEXT,
    secret TEXT NOT NULL,
    public TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'unverified',
    last_checked_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE oauth_states (state TEXT PRIMARY KEY, connector TEXT NOT NULL, integration_id INTEGER NOT NULL, created_at TEXT NOT NULL);

  CREATE TABLE metrics (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    metric TEXT NOT NULL,
    dim TEXT NOT NULL DEFAULT '',
    date TEXT NOT NULL,
    value REAL NOT NULL,
    collected_at TEXT NOT NULL,
    UNIQUE (site_id, source, metric, dim, date)
  );
  CREATE INDEX metrics_lookup ON metrics(site_id, source, metric, date);

  CREATE TABLE backlinks (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    action_id INTEGER,
    source_url TEXT NOT NULL,
    target_url TEXT,
    anchor TEXT,
    rel TEXT,
    status TEXT NOT NULL,
    http_status INTEGER,
    origin TEXT NOT NULL DEFAULT 'action',
    first_seen TEXT NOT NULL,
    last_checked TEXT NOT NULL,
    UNIQUE (site_id, source_url)
  );

  CREATE TABLE mentions (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    competitor_domain TEXT,
    url TEXT NOT NULL,
    title TEXT,
    snippet TEXT,
    author TEXT,
    published_at TEXT,
    engagement TEXT NOT NULL DEFAULT '{}',
    found_at TEXT NOT NULL,
    UNIQUE (site_id, url, kind, competitor_domain)
  );

  CREATE TABLE visibility_prompts (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    prompt TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE (site_id, prompt)
  );

  CREATE TABLE visibility_runs (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    prompt_id INTEGER,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt TEXT NOT NULL,
    prompt_hash TEXT NOT NULL,
    params TEXT NOT NULL,
    samples INTEGER NOT NULL,
    mentioned INTEGER NOT NULL,
    cited INTEGER NOT NULL,
    competitor_hits TEXT NOT NULL DEFAULT '{}',
    cited_domains TEXT NOT NULL DEFAULT '{}',
    responses TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX vis_site ON visibility_runs(site_id, created_at);

  CREATE TABLE channel_stats (
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    published INTEGER NOT NULL DEFAULT 0,
    verified INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    sessions REAL NOT NULL DEFAULT 0,
    key_events REAL NOT NULL DEFAULT 0,
    revenue REAL NOT NULL DEFAULT 0,
    historical REAL NOT NULL DEFAULT 0.5,
    paused INTEGER NOT NULL DEFAULT 0,
    pause_reason TEXT,
    manual_override INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (site_id, channel)
  );

  CREATE TABLE llm_usage (
    id INTEGER PRIMARY KEY,
    ts TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    purpose TEXT NOT NULL,
    site_id INTEGER,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0
  );
  CREATE INDEX llm_usage_ts ON llm_usage(ts);
  `,
  // v2 — immutable approvals, exact link targets, AI budget reservations
  `
  ALTER TABLE actions ADD COLUMN approved_payload TEXT;
  ALTER TABLE actions ADD COLUMN approved_hash TEXT;
  ALTER TABLE actions ADD COLUMN approved_at TEXT;
  ALTER TABLE actions ADD COLUMN target_url TEXT;
  ALTER TABLE llm_usage ADD COLUMN status TEXT NOT NULL DEFAULT 'settled';
  ALTER TABLE llm_usage ADD COLUMN estimate_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE llm_usage ADD COLUMN pricing TEXT NOT NULL DEFAULT 'known';
  CREATE INDEX llm_usage_status ON llm_usage(status);
  `,
  // v3 — expected-value ranking and Search Console demand
  `
  ALTER TABLE opportunities ADD COLUMN priority REAL;
  ALTER TABLE opportunities ADD COLUMN expected_value TEXT;
  CREATE INDEX opp_site_priority ON opportunities(site_id, status, priority DESC);
  ALTER TABLE actions ADD COLUMN predicted TEXT;
  ALTER TABLE channel_stats ADD COLUMN exposure REAL NOT NULL DEFAULT 0;
  ALTER TABLE channel_stats ADD COLUMN prior_sessions REAL NOT NULL DEFAULT 0;
  ALTER TABLE sites ADD COLUMN value_per_key_event REAL;
  CREATE TABLE search_queries (
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    query TEXT NOT NULL,
    page TEXT NOT NULL,
    clicks REAL NOT NULL DEFAULT 0,
    impressions REAL NOT NULL DEFAULT 0,
    ctr REAL NOT NULL DEFAULT 0,
    position REAL NOT NULL DEFAULT 0,
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY (site_id, query, page)
  );
  `,
  // v4 — approvals bound to one account, a ledger of publish attempts, fenced job claims
  `
  ALTER TABLE actions ADD COLUMN approved_binding TEXT;
  CREATE TABLE action_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action_id INTEGER NOT NULL,
    connector TEXT NOT NULL,
    integration_id INTEGER,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    outcome TEXT NOT NULL DEFAULT 'pending',
    detail TEXT
  );
  CREATE INDEX action_attempts_connector ON action_attempts(connector, started_at);
  CREATE INDEX action_attempts_action ON action_attempts(action_id);
  `,
  // v5 — untagged referral sessions kept apart from attributed (tagged) traffic
  `
  ALTER TABLE channel_stats ADD COLUMN referral_sessions REAL NOT NULL DEFAULT 0;
  `,
  // v6 — discovery confirmation and scoring tracked apart from edits, so scoring never
  // makes a stale opportunity look freshly confirmed
  `
  ALTER TABLE opportunities ADD COLUMN confirmed_at TEXT;
  ALTER TABLE opportunities ADD COLUMN scored_at TEXT;
  UPDATE opportunities SET confirmed_at = updated_at;
  ALTER TABLE channel_stats ADD COLUMN probation INTEGER NOT NULL DEFAULT 0;
  `,
  // v7 — persistent cache of public discovery searches
  `
  CREATE TABLE http_cache (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched_at TEXT NOT NULL);
  `,
  // v8 — holdout experiment (pages kept unpromoted to measure lift) and daily Search Console
  // clicks per page; campaigns with their own spend limits
  `
  CREATE TABLE page_cohorts (
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    page TEXT NOT NULL,
    cohort TEXT NOT NULL,
    assigned_at TEXT NOT NULL,
    first_treated_at TEXT,
    contaminated INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (site_id, page)
  );
  CREATE TABLE page_clicks (
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    page TEXT NOT NULL,
    date TEXT NOT NULL,
    clicks REAL NOT NULL DEFAULT 0,
    impressions REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (site_id, page, date)
  );
  CREATE TABLE campaigns (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    pages TEXT NOT NULL DEFAULT '[]',
    ai_budget_usd REAL,
    max_actions INTEGER,
    starts_at TEXT,
    ends_at TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  ALTER TABLE opportunities ADD COLUMN campaign_id INTEGER;
  ALTER TABLE actions ADD COLUMN campaign_id INTEGER;
  ALTER TABLE llm_usage ADD COLUMN campaign_id INTEGER;
  `,
  // v9 — failed sign-ins kept across restarts; sessions stored hashed (old raw ones dropped);
  // per-site channel list (which channels fit this site's audience)
  `
  CREATE TABLE IF NOT EXISTS login_failures (ip TEXT NOT NULL, at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_login_failures_at ON login_failures(at);
  DELETE FROM sessions;
  ALTER TABLE sites ADD COLUMN channel_fit TEXT;
  `,
  // v10 — page inventory (every page of a site with its index state and earnings, imported from
  // the sibling engines' reports or the site's sitemap); per-site channel settings (Pinterest
  // boards, Facebook groups and their rules); IndexNow handed to index-engine: open IndexNow
  // work is closed with the reason (rows are kept, nothing is deleted).
  `
  CREATE TABLE IF NOT EXISTS pages (
    id INTEGER PRIMARY KEY,
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    url_key TEXT NOT NULL,
    title TEXT,
    words INTEGER,
    in_sitemap INTEGER,
    http_status INTEGER,
    index_state TEXT NOT NULL DEFAULT 'unknown',
    index_reason TEXT,
    index_checked_at TEXT,
    commercial INTEGER,
    amazon_links INTEGER,
    amazon_clicks INTEGER,
    gsc_clicks INTEGER,
    gsc_impressions INTEGER,
    gsc_position REAL,
    ga_sessions INTEGER,
    image_url TEXT,
    sources TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    UNIQUE(site_id, url_key)
  );
  CREATE INDEX IF NOT EXISTS idx_pages_site_state ON pages(site_id, index_state);
  CREATE TABLE IF NOT EXISTS channel_settings (
    site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (site_id, channel)
  );
  ALTER TABLE sites ADD COLUMN epc REAL;
  ALTER TABLE sites ADD COLUMN epc_currency TEXT;
  ALTER TABLE sites ADD COLUMN pages_synced_at TEXT;
  UPDATE opportunities SET status = 'dismissed', status_reason = 'IndexNow is handled by index-engine for the portfolio'
   WHERE channel = 'indexnow' AND status IN ('new', 'drafted');
  UPDATE actions SET status = 'cancelled', last_error = 'IndexNow is handled by index-engine for the portfolio'
   WHERE connector = 'indexnow' AND status IN ('pending_approval', 'approved', 'queued', 'manual_todo');
  `,
];

let db;
// Set when running inside a Cloudflare Durable Object (see server/cloudflare.js).
let durable;

/** Node.js: a SQLite file through the built-in node:sqlite module. */
export function openDb(file = path.join(config.dataDir, 'growthpilot.db')) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  // Loaded lazily so the module also imports on Cloudflare, where node:sqlite does not exist.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  db = new DatabaseSync(file);
  durable = undefined;
  // Statements prepared against a previously opened database must not be reused.
  cache.clear();
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  migrate();
  return db;
}

/**
 * Cloudflare: the Durable Object's built-in SQLite storage. Its API is synchronous like
 * node:sqlite, so everything above this layer runs unchanged. Differences handled here:
 * no BEGIN/COMMIT (transactions go through transactionSync) and no PRAGMA user_version.
 */
export function openDurableDb(storage) {
  const sql = storage.sql;
  const rows = (text, params) => sql.exec(text, ...params).toArray();
  durable = storage;
  db = {
    prepare: (text) => ({
      all: (...p) => rows(text, p),
      get: (...p) => rows(text, p)[0],
      run: (...p) => {
        rows(text, p);
        return sql.exec('SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid').one();
      },
    }),
    exec: (text) => void sql.exec(text),
    close() {},
  };
  cache.clear();
  migrate();
  return db;
}

/** Latest schema version this code knows, and the version the open database is at. */
export const SCHEMA_VERSION = MIGRATIONS.length;
export const currentSchemaVersion = () => schemaVersion();

function schemaVersion(set) {
  if (!durable) {
    if (set === undefined) return db.prepare('PRAGMA user_version').get().user_version;
    return db.exec(`PRAGMA user_version = ${set}`);
  }
  db.exec('CREATE TABLE IF NOT EXISTS gp_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  if (set === undefined) return Number(db.prepare(`SELECT value FROM gp_meta WHERE key = 'schema_version'`).get()?.value || 0);
  db.prepare(`INSERT INTO gp_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(set));
}

function migrate() {
  // Small key/value table both runtimes use (scheduler heartbeat; schema version on Cloudflare).
  db.exec('CREATE TABLE IF NOT EXISTS gp_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (let v = schemaVersion(); v < MIGRATIONS.length; v++) {
    tx(() => {
      db.exec(MIGRATIONS[v]);
      schemaVersion(v + 1);
    });
  }
}

/** Small key/value store in the database (the Durable Object keeps its master key here). */
export const meta = {
  get: (key) => q.get('SELECT value FROM gp_meta WHERE key = ?', key)?.value,
  set: (key, value) => q.run('INSERT INTO gp_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value),
};

export function getDb() {
  if (!db) throw new Error('Database not opened');
  return db;
}

export function closeDb() {
  cache.clear();
  if (db) db.close();
  db = undefined;
}

// node:sqlite only binds null/number/bigint/string/Uint8Array — normalize everything else.
function norm(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (v !== null && typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}

function bind(params) {
  if (params.length === 1 && params[0] !== null && typeof params[0] === 'object' && !Array.isArray(params[0]) && !(params[0] instanceof Uint8Array) && !(params[0] instanceof Date)) {
    const out = {};
    for (const [k, v] of Object.entries(params[0])) out[k] = norm(v);
    return [out];
  }
  return params.map(norm);
}

const cache = new Map();
function stmt(sql) {
  let s = cache.get(sql);
  if (!s) {
    s = getDb().prepare(sql);
    cache.set(sql, s);
  }
  return s;
}

export const q = {
  all: (sql, ...p) => stmt(sql).all(...bind(p)),
  get: (sql, ...p) => stmt(sql).get(...bind(p)),
  run: (sql, ...p) => stmt(sql).run(...bind(p)),
};

let txDepth = 0;
export function tx(fn) {
  if (txDepth > 0) return fn();
  if (durable) {
    txDepth++;
    try {
      return durable.transactionSync(fn);
    } finally {
      txDepth--;
    }
  }
  txDepth++;
  getDb().exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    getDb().exec('COMMIT');
    return r;
  } catch (err) {
    getDb().exec('ROLLBACK');
    throw err;
  } finally {
    txDepth--;
  }
}

export function parseJson(v, fallback) {
  if (v == null || v === '') return fallback;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
}

export const now = () => new Date().toISOString();

// Clear the statement cache when the database is swapped (tests).
export function resetStatementCache() {
  cache.clear();
}
