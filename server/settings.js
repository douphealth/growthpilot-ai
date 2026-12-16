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
    // Automated sends across the whole workspace per UTC day.
    max_actions_per_day: 3,
  },
  // Pacing governor: how often each site may touch the outside world (automated sends plus
  // manual tasks you completed), enforced when actions are prepared and again when they run.
  pacing: {
    per_site_per_week: 2,
    min_hours_between: 48,
    portfolio_per_day: 3,
  },
  // Value bar: Autopilot only prepares work whose expected value per hour of your time reaches
  // this, in the site's value unit. An empty queue is an acceptable answer.
  value_bar: { money: 5, key_events: 0.3, sessions: 15 },
  // Per-connector execution limits (applied on top of each platform's own limits).
  rate_limits: {
    devto: { per_hour: 1, per_day: 1 },
    hashnode: { per_hour: 1, per_day: 1 },
    bluesky: { per_hour: 1, per_day: 1 },
    mastodon: { per_hour: 1, per_day: 1 },
    indexnow: { per_hour: 10, per_day: 10 },
  },
  // auto = execute without review; approval = queue for a human; manual = never executed by the system.
  approval: {
    devto: 'approval',
    hashnode: 'approval',
    bluesky: 'approval',
    mastodon: 'approval',
    // Nothing is sent unattended by default. index-engine owns IndexNow for the portfolio.
    indexnow: 'approval',
  },
  autopilot: {
    base_interval_hours: 72,
    max_interval_hours: 168,
    min_score: 55,
    max_actions_per_cycle: 1,
    max_manual_tasks_per_cycle: 2,
    // Work waiting for you, per site. A cycle never pushes past these (or runs discovery when
    // it could not add anything).
    max_pending_approvals: 3,
    max_pending_manual: 5,
    pause_after_empty_cycles: 4,
    pause_after_consecutive_failures: 5,
    reanalyze_after_days: 14,
    // 0 = off. AI-visibility sampling belongs to aeo-optimization; here it is opt-in.
    visibility_every_days: 0,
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
    // Audience is part of traffic, so it is not weighted again; ease and AI-citation priors are
    // not scored (cheap is not valuable, and citation samples are too small to rank on).
    weights: {
      relevance: 0.3,
      traffic: 0.25,
      credibility: 0.1,
      conversion: 0.15,
      historical: 0.2,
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
  const within = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!within(next.budgets.llm_daily_usd, 0, 500)) throw new Error('budgets.llm_daily_usd must be between 0 and 500');
  for (const [model, p] of Object.entries(next.llm?.pricing || {})) {
    // A zero price would reserve $0 and let spending run past the budget unseen.
    if (!(p && p.input > 0 && p.output > 0 && (p.per_request ?? 0) >= 0)) throw new Error(`llm.pricing.${model} needs input and output prices above 0 (USD per million tokens)`);
  }
  if (!within(next.budgets.max_actions_per_day, 0, 50)) throw new Error('budgets.max_actions_per_day must be between 0 and 50');
  const pc = next.pacing || {};
  if (!(Number.isInteger(pc.per_site_per_week) && within(pc.per_site_per_week, 0, 14))) throw new Error('pacing.per_site_per_week must be a whole number from 0 to 14');
  if (!within(pc.min_hours_between, 0, 336)) throw new Error('pacing.min_hours_between must be between 0 and 336');
  if (!(Number.isInteger(pc.portfolio_per_day) && within(pc.portfolio_per_day, 0, 50))) throw new Error('pacing.portfolio_per_day must be a whole number from 0 to 50');
  for (const [k, v] of Object.entries(next.value_bar || {})) if (!within(v, 0, 1e6)) throw new Error(`value_bar.${k} must be 0 or more`);
  const ap = next.autopilot || {};
  if (!within(ap.base_interval_hours, 6, 720)) throw new Error('autopilot.base_interval_hours must be between 6 and 720');
  for (const k of ['max_actions_per_cycle', 'max_manual_tasks_per_cycle']) if (!(Number.isInteger(ap[k]) && within(ap[k], 0, 10))) throw new Error(`autopilot.${k} must be a whole number from 0 to 10`);
  for (const k of ['max_pending_approvals', 'max_pending_manual']) if (!(Number.isInteger(ap[k]) && within(ap[k], 0, 50))) throw new Error(`autopilot.${k} must be a whole number from 0 to 50`);
  if (!within(ap.visibility_every_days, 0, 365)) throw new Error('autopilot.visibility_every_days must be between 0 (off) and 365');
  if (!within(next.visibility?.samples, 1, 20)) throw new Error('visibility.samples must be between 1 and 20');
  const ex = next.experiments || {};
  if (!(ex.holdout_share >= 0 && ex.holdout_share <= 0.5)) throw new Error('experiments.holdout_share must be between 0 and 0.5');
  if (!(Number.isInteger(ex.window_days) && ex.window_days >= 14 && ex.window_days <= 90)) throw new Error('experiments.window_days must be a whole number from 14 to 90');
  if (typeof next.siblings?.publish !== 'boolean') throw new Error('siblings.publish must be true or false');
  for (const [k, v] of Object.entries(next.rate_limits || {})) {
    if (!(within(v.per_hour, 0, 60) && within(v.per_day, 0, 500))) throw new Error(`rate_limits.${k} needs per_hour from 0 to 60 and per_day from 0 to 500`);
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

/**
 * Changes that loosen a safety limit: sending unattended, switching off sibling coordination,
 * raising a budget, rate or pace. The API asks for the admin password again before saving them.
 */
export function riskyChanges(patch, current = getSettings()) {
  const next = merge(current, patch);
  const out = [];
  for (const [k, v] of Object.entries(next.approval || {})) if (v === 'auto' && current.approval?.[k] !== 'auto') out.push(`${k} set to publish without approval`);
  if (current.siblings?.enabled && next.siblings?.enabled === false) out.push('sibling coordination switched off');
  if (next.budgets.llm_daily_usd > current.budgets.llm_daily_usd) out.push('AI budget raised');
  if (next.budgets.max_actions_per_day > current.budgets.max_actions_per_day) out.push('daily action limit raised');
  const a = current.pacing || {};
  const b = next.pacing || {};
  if (b.per_site_per_week > a.per_site_per_week || b.portfolio_per_day > a.portfolio_per_day || b.min_hours_between < a.min_hours_between) out.push('pacing loosened');
  for (const [k, v] of Object.entries(next.rate_limits || {})) {
    const was = current.rate_limits?.[k];
    if (!was || v.per_day > was.per_day || v.per_hour > was.per_hour) out.push(`${k} rate limit raised`);
  }
  const ap = current.autopilot || {};
  const nap = next.autopilot || {};
  if (nap.max_pending_approvals > ap.max_pending_approvals || nap.max_pending_manual > ap.max_pending_manual || nap.max_actions_per_cycle > ap.max_actions_per_cycle || nap.max_manual_tasks_per_cycle > ap.max_manual_tasks_per_cycle) out.push('Autopilot volume raised');
  return out;
}

export const isKilled = () => getSettings().kill_switch === true;

export function invalidateSettings() {
  cached = undefined;
}
