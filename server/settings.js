import { q, now, parseJson } from './db.js';

export const DEFAULT_SETTINGS = {
  kill_switch: false,
  llm: {
    // Which connected provider writes and analyses when both are connected.
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    effort: 'medium',
    // USD per million tokens, used to meter spend against the daily budget.
    pricing: {
      'claude-opus-5-5': { input: 4, output: 20 },
      'claude-sonnet-5-5': { input: 2, output: 10 },
      'claude-haiku-5-5': { input: 0.1, output: 0.5 },
      'claude-fable-5-2': { input: 8, output: 40 },
    },
    // Server-side web search, billed per search on top of tokens (AI-visibility checks).
    web_search_usd_per_1k: 10,
  },
  budgets: {
    llm_daily_usd: 5,
    max_actions_per_day: 20,
  },
  // Per-connector execution limits (applied on top of each platform's own limits).
  rate_limits: {
    devto: { per_hour: 1, per_day: 3 },
    hashnode: { per_hour: 1, per_day: 3 },
    bluesky: { per_hour: 2, per_day: 8 },
    mastodon: { per_hour: 2, per_day: 8 },
    indexnow: { per_hour: 10, per_day: 50 },
  },
  // auto = execute without review; approval = queue for a human; manual = never executed by the system.
  approval: {
    devto: 'approval',
    hashnode: 'approval',
    bluesky: 'approval',
    mastodon: 'approval',
    indexnow: 'auto',
  },
  autopilot: {
    base_interval_hours: 24,
    max_interval_hours: 168,
    min_score: 55,
    max_actions_per_cycle: 3,
    max_manual_tasks_per_cycle: 5,
    pause_after_empty_cycles: 4,
    pause_after_consecutive_failures: 5,
    reanalyze_after_days: 14,
    visibility_every_days: 7,
  },
  // Coordination with sibling engines that publish portfolio-coord/1 files (see README).
  siblings: {
    enabled: true,
    // Serve /coord/<domain>.json (portfolio-coord/1) so sibling engines can see IndexNow sends.
    publish: false,
    owner: 'douphealth',
    branch: 'main',
    repos: ['index-engine', 'aeo-optimization', 'backlink-command-center', 'amazon-optimization'],
    indexnow_owner: 'amazon-optimization',
  },
  // Holdout test: a share of the site's pages (never the home page) is kept out of Autopilot
  // so promotion's effect on their Search Console clicks can be measured against them.
  // Active only for sites with a Search Console property; 0 turns it off.
  experiments: { holdout_share: 0.1, window_days: 28, min_pages_per_arm: 8 },
  scoring: {
    weights: {
      relevance: 0.24,
      audience: 0.12,
      traffic: 0.12,
      credibility: 0.08,
      ai_citation: 0.1,
      conversion: 0.12,
      ease: 0.08,
      historical: 0.14,
    },
    risk_penalty: 0.4,
    block_risk: 0.85,
    min_relevance: 0.08,
  },
  visibility: {
    samples: 2,
    providers: ['anthropic', 'openai', 'perplexity'],
  },
  same_target_cooldown_days: 30,
};

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function merge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

let cached;

export function getSettings() {
  if (cached) return cached;
  const rows = q.all('SELECT key, value FROM settings');
  const stored = {};
  for (const r of rows) stored[r.key] = parseJson(r.value, undefined);
  cached = merge(DEFAULT_SETTINGS, stored);
  return cached;
}

const VALID_MODES = new Set(['auto', 'approval', 'manual']);

/** Validates and persists a partial settings update (top-level keys merged). */
export function updateSettings(patch) {
  const current = getSettings();
  const next = merge(current, patch);
  // validation
  for (const [k, v] of Object.entries(next.approval || {})) {
    if (!VALID_MODES.has(v)) throw new Error(`approval.${k} must be auto, approval or manual`);
  }
  if (!(next.budgets.llm_daily_usd >= 0)) throw new Error('budgets.llm_daily_usd must be >= 0');
  for (const [model, p] of Object.entries(next.llm?.pricing || {})) {
    if (!(p && p.input >= 0 && p.output >= 0 && (p.per_request ?? 0) >= 0)) throw new Error(`llm.pricing.${model} needs non-negative input and output prices (USD per million tokens)`);
  }
  if (!(next.budgets.max_actions_per_day >= 0)) throw new Error('budgets.max_actions_per_day must be >= 0');
  const ex = next.experiments || {};
  if (!(ex.holdout_share >= 0 && ex.holdout_share <= 0.5)) throw new Error('experiments.holdout_share must be between 0 and 0.5');
  if (!(Number.isInteger(ex.window_days) && ex.window_days >= 14 && ex.window_days <= 90)) throw new Error('experiments.window_days must be a whole number from 14 to 90');
  if (typeof next.siblings?.publish !== 'boolean') throw new Error('siblings.publish must be true or false');
  for (const [k, v] of Object.entries(next.rate_limits || {})) {
    if (!(v.per_hour >= 0 && v.per_day >= 0)) throw new Error(`rate_limits.${k} must have non-negative per_hour/per_day`);
  }
  for (const [k, v] of Object.entries(next.scoring.weights)) {
    if (!(v >= 0 && v <= 1)) throw new Error(`scoring.weights.${k} must be between 0 and 1`);
  }
  if (!['anthropic', 'openai_compatible'].includes(next.llm?.provider ?? 'anthropic')) throw new Error('llm.provider must be anthropic or openai_compatible');
  const sib = next.siblings || {};
  const ghName = /^[A-Za-z0-9_.-]{1,100}$/;
  if (!ghName.test(sib.owner || '') || !ghName.test(sib.branch || '') || !Array.isArray(sib.repos) || !sib.repos.every((r) => ghName.test(r)) || !(sib.indexnow_owner === '' || ghName.test(sib.indexnow_owner || ''))) {
    throw new Error('siblings needs a GitHub owner, branch and repository names (letters, digits, "-", "_", ".")');
  }
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(next.llm.effort)) throw new Error('llm.effort is invalid');
  const ts = now();
  for (const key of Object.keys(patch)) {
    if (!(key in DEFAULT_SETTINGS)) throw new Error(`Unknown setting: ${key}`);
    q.run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', key, JSON.stringify(next[key]), ts);
  }
  cached = undefined;
  return getSettings();
}

export const isKilled = () => getSettings().kill_switch === true;

export function invalidateSettings() {
  cached = undefined;
}
