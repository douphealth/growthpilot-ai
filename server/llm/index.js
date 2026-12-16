import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { q, now, tx } from '../db.js';
import { getSettings } from '../settings.js';
import { z } from 'zod';
import { loadIntegration } from '../integrations.js';
import { http } from '../lib/http.js';
import { assertSpendRoom } from '../engine/campaigns.js';

export class BudgetExceededError extends Error {
  constructor(spent, limit, needed = 0) {
    super(needed
      ? `Daily LLM budget would be exceeded: $${spent.toFixed(2)} committed of $${limit.toFixed(2)}, this call may cost up to $${needed.toFixed(2)}. Raise it in Settings or wait until tomorrow (UTC).`
      : `Daily LLM budget reached ($${spent.toFixed(2)} of $${limit.toFixed(2)}). Raise it in Settings or wait until tomorrow (UTC).`);
    this.name = 'BudgetExceededError';
    this.permanent = true;
  }
}

export class PricingUnknownError extends Error {
  constructor(model) {
    super(`No price is configured for model "${model}", so its spend cannot be kept within the daily budget. Add it under Settings → LLM pricing (USD per million input/output tokens).`);
    this.name = 'PricingUnknownError';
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
  // No SDK-internal retries: each attempt gets its own budget reservation, and the job
  // queue retries with backoff. Hidden retries could each be billed against one reservation.
  cachedClient = new Anthropic({ apiKey: key, maxRetries: 0, timeout: 10 * 60 * 1000 });
  cachedKey = key;
  return cachedClient;
}

/**
 * The configured writing/analysis provider: Anthropic when connected, otherwise an
 * OpenAI-compatible endpoint the owner connected. null = no AI; everything runs without it.
 */
export function llmProvider() {
  const preferred = getSettings().llm.provider || 'anthropic';
  const anth = loadIntegration('anthropic');
  const compat = loadIntegration('openai_compatible');
  const has = { anthropic: Boolean(anth?.config?.apiKey), openai_compatible: Boolean(compat?.config?.model && compat?.config?.baseUrl) };
  if (has[preferred]) return preferred === 'anthropic' ? { kind: 'anthropic' } : { kind: 'openai_compatible', config: compat.config };
  if (has.anthropic) return { kind: 'anthropic' };
  if (has.openai_compatible) return { kind: 'openai_compatible', config: compat.config };
  return null;
}

export const llmAvailable = () => Boolean(llmProvider());

export function priceFor(model) {
  const p = getSettings().llm.pricing || {};
  return p[model] || null;
}

// A reservation still open after this long belonged to a call that never settled (crash,
// restart); it stays counted at its worst-case estimate.
const RESERVATION_TTL_MS = 30 * 60_000;
// Conservative token estimate for text we send: ~3 characters per token.
export const estimateTokens = (...texts) => Math.ceil(texts.reduce((n, t) => n + String(t ?? '').length, 0) / 3);

// price: USD per million input/output tokens, plus an optional flat per_request fee (e.g. a provider's search tool).
const costOf = (price, inputTokens, outputTokens) => (inputTokens * price.input + outputTokens * price.output) / 1e6 + (price.per_request || 0);

/** Committed spend today: settled costs plus open (or expired) reservations at their estimate. */
export function spentTodayUsd() {
  const day = new Date().toISOString().slice(0, 10);
  return q.get(
    `SELECT COALESCE(SUM(CASE WHEN status IN ('reserved', 'expired', 'unreconciled') THEN estimate_usd ELSE cost_usd END), 0) AS s
     FROM llm_usage WHERE ts >= ? AND status != 'released'`, `${day}T00:00:00.000Z`,
  ).s;
}

export function checkBudget() {
  const limit = getSettings().budgets.llm_daily_usd;
  const spent = spentTodayUsd();
  if (spent >= limit) throw new BudgetExceededError(spent, limit);
}

/**
 * Atomically reserves the worst-case cost of one model call against today's budget, so
 * concurrent jobs cannot all pass the check and overspend together. Refuses models
 * without a configured price instead of treating them as free.
 */
export function reserveBudget({ provider = 'anthropic', model, inputTokens, maxOutputTokens, extraUsd = 0, purpose, siteId, campaignId }) {
  const price = priceFor(model);
  if (!price) throw new PricingUnknownError(model);
  const estimate = costOf(price, inputTokens, maxOutputTokens) + extraUsd;
  return tx(() => {
    q.run(`UPDATE llm_usage SET status = 'expired' WHERE status = 'reserved' AND ts < ?`, new Date(Date.now() - RESERVATION_TTL_MS).toISOString());
    const limit = getSettings().budgets.llm_daily_usd;
    const committed = spentTodayUsd();
    if (committed + estimate > limit) throw new BudgetExceededError(committed, limit, estimate);
    assertSpendRoom(campaignId, estimate);
    const r = q.run(
      `INSERT INTO llm_usage (ts, provider, model, purpose, site_id, input_tokens, output_tokens, cost_usd, status, estimate_usd, pricing, campaign_id)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'reserved', ?, 'known', ?)`,
      now(), provider, model, purpose, siteId ?? null, estimate, campaignId ?? null,
    );
    return { id: Number(r.lastInsertRowid), model, estimate };
  });
}

/**
 * Replaces a reservation with the measured cost. If the response came from a model with
 * no configured price (a server-side fallback), the worst-case estimate is kept and the
 * row is marked pricing='unknown' so the dashboard can say so.
 */
export function settleBudget(reservation, { model, inputTokens = 0, outputTokens = 0, extraUsd = 0 }) {
  const price = priceFor(model || reservation.model);
  const cost = price ? costOf(price, inputTokens, outputTokens) + extraUsd : reservation.estimate;
  q.run(
    `UPDATE llm_usage SET status = 'settled', model = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, pricing = ? WHERE id = ?`,
    model || reservation.model, inputTokens, outputTokens, cost, price ? 'known' : 'unknown', reservation.id,
  );
  return cost;
}

/** A call the provider rejected before doing any work: nothing was billed. */
export function releaseBudget(reservation) {
  q.run(`UPDATE llm_usage SET status = 'released' WHERE id = ? AND status = 'reserved'`, reservation.id);
}

/**
 * A call whose billing is unknown (timeout, dropped connection, server error, abort while in
 * flight): the provider may have done — and charged for — the work. Its worst-case estimate
 * stays counted against the budget.
 */
export function holdBudget(reservation, reason) {
  q.run(`UPDATE llm_usage SET status = 'unreconciled', pricing = 'unknown' WHERE id = ? AND status = 'reserved'`, reservation.id);
}

/** True only for answers that mean the request was refused before any model work. */
export function notBilled(err) {
  const s = err?.status;
  return [400, 401, 403, 404, 413, 422, 429].includes(s);
}

/** Runs `call` inside a reservation; settles from its usage, or releases if it threw. */
export async function withBudget(opts, call) {
  const reservation = reserveBudget(opts);
  let res;
  try {
    res = await call();
  } catch (err) {
    if (err?.usage) settleBudget(reservation, err.usage);
    else if (notBilled(err)) releaseBudget(reservation);
    else holdBudget(reservation, err?.message || err);
    throw err;
  }
  return { res, cost: settleBudget(reservation, opts.settle(res)) };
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
export async function generateStructured({ system, prompt, schema, purpose, siteId, campaignId, effort, maxTokens = 16000, signal }) {
  const provider = llmProvider();
  if (!provider) throw new LlmUnavailableError();
  if (provider.kind === 'openai_compatible') return generateCompatible({ cfg: provider.config, system, prompt, schema, purpose, siteId, campaignId, maxTokens, signal });
  const s = getSettings().llm;
  const api = client();
  const { res } = await withBudget(
    {
      model: s.model, purpose, siteId, campaignId, maxOutputTokens: maxTokens,
      // prompt + system + the JSON schema sent with the request
      inputTokens: estimateTokens(system, prompt) + 2000,
      settle: (r) => {
        const t = usageTokens(r.usage);
        return { model: r.model, inputTokens: t.input, outputTokens: t.output };
      },
    },
    () => api.beta.messages.parse(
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
    ),
  );
  assertUsable(res);
  if (!res.parsed_output) throw new Error('Model returned no parseable structured output.');
  return { data: res.parsed_output, model: res.model };
}

/**
 * Structured output from an OpenAI-compatible chat API (json_schema response format),
 * validated with the same zod schema. Same reservation rules as Anthropic: the model needs a
 * configured price, and uncertain outcomes keep their estimate counted.
 */
async function generateCompatible({ cfg, system, prompt, schema, purpose, siteId, campaignId, maxTokens, signal }) {
  const base = String(cfg.baseUrl).replace(/\/+$/, '');
  const jsonSchema = z.toJSONSchema(schema);
  const { res } = await withBudget(
    {
      provider: 'openai_compatible', model: cfg.model, purpose, siteId, campaignId, maxOutputTokens: maxTokens,
      inputTokens: estimateTokens(system, prompt, JSON.stringify(jsonSchema)),
      settle: (r) => ({ model: cfg.model, inputTokens: r.usage?.prompt_tokens || 0, outputTokens: r.usage?.completion_tokens || 0 }),
    },
    async () => {
      try {
        return (await http(`${base}/chat/completions`, {
          allowPrivate: cfg.allowPrivate === true,
          credentialed: Boolean(cfg.apiKey),
          method: 'POST',
          headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
          json: {
            model: cfg.model,
            max_tokens: maxTokens,
            messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
            response_format: { type: 'json_schema', json_schema: { name: 'output', strict: true, schema: jsonSchema } },
          },
          signal, timeoutMs: 10 * 60_000, retries: 0,
        })).json();
      } catch (err) {
        throw Object.assign(err, { status: err.status });
      }
    },
  );
  const choice = res.choices?.[0];
  if (choice?.finish_reason === 'length') throw new Error('Model output hit max_tokens before finishing.');
  if (choice?.message?.refusal) throw Object.assign(new Error(`The model declined this request: ${choice.message.refusal}`), { permanent: true });
  let parsed;
  try {
    parsed = schema.parse(JSON.parse(choice?.message?.content || ''));
  } catch (err) {
    throw new Error(`Model returned output that does not match the expected structure: ${err.message.slice(0, 200)}`);
  }
  return { data: parsed, model: res.model || cfg.model };
}

/**
 * Asks Claude with the web search server tool, for AI-visibility measurement.
 * Returns the answer text plus every URL cited or retrieved.
 */
export async function askWithWebSearch({ prompt, siteId, signal, model }) {
  const s = getSettings().llm;
  const useModel = model || s.model;
  const searchUsd = (s.web_search_usd_per_1k ?? 10) / 1000;
  const MAX_SEARCHES = 5;
  const api = client();
  const messages = [{ role: 'user', content: prompt }];
  let res;
  const blocks = [];
  for (let turn = 0; turn < 4; turn++) {
    ({ res } = await withBudget(
      {
        model: useModel, purpose: 'visibility', siteId, maxOutputTokens: 8000,
        // search results are returned as input: allow ~15k tokens per search
        inputTokens: estimateTokens(JSON.stringify(messages)) + MAX_SEARCHES * 15000,
        extraUsd: MAX_SEARCHES * searchUsd,
        settle: (r) => {
          const t = usageTokens(r.usage);
          return { model: r.model, inputTokens: t.input, outputTokens: t.output, extraUsd: (r.usage?.server_tool_use?.web_search_requests || 0) * searchUsd };
        },
      },
      () => api.beta.messages.create(
        {
          model: useModel,
          max_tokens: 8000,
          messages,
          tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: MAX_SEARCHES }],
          output_config: { effort: 'low' },
          betas: [FALLBACK_BETA],
          fallbacks: 'default',
        },
        { signal },
      ),
    ));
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
