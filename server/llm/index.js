import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { q, now } from '../db.js';
import { getSettings } from '../settings.js';
import { loadIntegration } from '../integrations.js';

export class BudgetExceededError extends Error {
  constructor(spent, limit) {
    super(`Daily LLM budget reached ($${spent.toFixed(2)} of $${limit.toFixed(2)}). Raise it in Settings or wait until tomorrow (UTC).`);
    this.name = 'BudgetExceededError';
    this.permanent = true;
  }
}

export class LlmUnavailableError extends Error {
  constructor() {
    super('No Anthropic API key configured. Add the Anthropic integration (or set ANTHROPIC_API_KEY).');
    this.name = 'LlmUnavailableError';
    this.permanent = true;
  }
}

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
let cachedClient;
let cachedKey;

function client() {
  const integ = loadIntegration('anthropic');
  const key = integ?.config?.apiKey;
  if (!key) throw new LlmUnavailableError();
  if (cachedClient && cachedKey === key) return cachedClient;
  cachedClient = new Anthropic({ apiKey: key, maxRetries: 3, timeout: 10 * 60 * 1000 });
  cachedKey = key;
  return cachedClient;
}

export const llmAvailable = () => Boolean(loadIntegration('anthropic')?.config?.apiKey);

export function priceFor(model) {
  const p = getSettings().llm.pricing || {};
  return p[model] || null;
}

export function spentTodayUsd() {
  const day = new Date().toISOString().slice(0, 10);
  return q.get('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM llm_usage WHERE ts >= ?', `${day}T00:00:00.000Z`).s;
}

export function checkBudget() {
  const limit = getSettings().budgets.llm_daily_usd;
  const spent = spentTodayUsd();
  if (spent >= limit) throw new BudgetExceededError(spent, limit);
}

export function recordUsage({ provider = 'anthropic', model, requestedModel, inputTokens = 0, outputTokens = 0, purpose, siteId }) {
  const price = priceFor(model) || priceFor(requestedModel) || { input: 0, output: 0 };
  const cost = (inputTokens * price.input + outputTokens * price.output) / 1e6;
  q.run(
    'INSERT INTO llm_usage (ts, provider, model, purpose, site_id, input_tokens, output_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    now(), provider, model || requestedModel, purpose, siteId ?? null, inputTokens, outputTokens, cost,
  );
  return cost;
}

function usageTokens(usage) {
  if (!usage) return { input: 0, output: 0 };
  const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
  return { input, output: usage.output_tokens || 0 };
}

function assertUsable(res) {
  if (res.stop_reason === 'refusal') {
    const cat = res.stop_details?.category ? ` (${res.stop_details.category})` : '';
    const err = new Error(`The model declined this request${cat}.`);
    err.permanent = true;
    throw err;
  }
  if (res.stop_reason === 'max_tokens') throw new Error('Model output hit max_tokens before finishing.');
}

/**
 * Structured generation validated against a zod schema. Returns { data, model }.
 * Uses server-side refusal fallbacks so a policy decline is retried on the fallback model.
 */
export async function generateStructured({ system, prompt, schema, purpose, siteId, effort, maxTokens = 16000, signal }) {
  checkBudget();
  const s = getSettings().llm;
  const res = await client().beta.messages.parse(
    {
      model: s.model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: prompt }],
      output_config: { effort: effort || s.effort, format: betaZodOutputFormat(schema) },
      betas: [FALLBACK_BETA],
      fallbacks: 'default',
    },
    { signal },
  );
  const t = usageTokens(res.usage);
  recordUsage({ model: res.model, requestedModel: s.model, inputTokens: t.input, outputTokens: t.output, purpose, siteId });
  assertUsable(res);
  if (!res.parsed_output) throw new Error('Model returned no parseable structured output.');
  return { data: res.parsed_output, model: res.model };
}

/**
 * Asks Claude with the web search server tool, for AI-visibility measurement.
 * Returns the answer text plus every URL cited or retrieved.
 */
export async function askWithWebSearch({ prompt, siteId, signal, model }) {
  checkBudget();
  const s = getSettings().llm;
  const useModel = model || s.model;
  const messages = [{ role: 'user', content: prompt }];
  let res;
  const blocks = [];
  for (let turn = 0; turn < 4; turn++) {
    res = await client().beta.messages.create(
      {
        model: useModel,
        max_tokens: 8000,
        messages,
        tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 5 }],
        output_config: { effort: 'low' },
        betas: [FALLBACK_BETA],
        fallbacks: 'default',
      },
      { signal },
    );
    const t = usageTokens(res.usage);
    recordUsage({ model: res.model, requestedModel: useModel, inputTokens: t.input, outputTokens: t.output, purpose: 'visibility', siteId });
    blocks.push(...res.content);
    if (res.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: res.content });
  }
  assertUsable(res);
  let text = '';
  const cited = new Set();
  const retrieved = new Set();
  for (const b of blocks) {
    if (b.type === 'text') {
      text += b.text;
      for (const c of b.citations || []) if (c.url) cited.add(c.url);
    } else if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      for (const r of b.content) if (r.url) retrieved.add(r.url);
    }
  }
  return { text, citations: [...cited], retrieved: [...retrieved], model: res.model };
}

export async function testAnthropic(apiKey, model) {
  const c = new Anthropic({ apiKey, maxRetries: 1, timeout: 20000 });
  const m = await c.models.retrieve(model || getSettings().llm.model);
  return `Key valid; model ${m.id} available`;
}
