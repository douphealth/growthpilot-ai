import { q, now, parseJson } from '../db.js';
import { sha256 } from '../lib/crypto.js';
import { domainOf } from '../lib/text.js';
import { getSettings } from '../settings.js';
import { loadIntegration } from '../integrations.js';
import { CONNECTORS } from '../connectors/index.js';
import { askWithWebSearch, llmAvailable, withBudget, estimateTokens } from '../llm/index.js';
import { logger } from '../lib/log.js';
import { visibilityBenchmark } from './benchmarks.js';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function providers() {
  const wanted = getSettings().visibility.providers;
  const out = [];
  if (wanted.includes('anthropic') && loadIntegration('anthropic')?.config?.apiKey) out.push({ id: 'anthropic', ask: async (prompt, ctx) => askWithWebSearch({ prompt, siteId: ctx.siteId, signal: ctx.signal }), model: () => getSettings().llm.model });
  for (const id of ['openai', 'perplexity']) {
    const integ = loadIntegration(id);
    if (!wanted.includes(id) || !integ) continue;
    out.push({
      id,
      model: () => integ.config.model,
      ask: async (prompt, ctx) => {
        const { res } = await withBudget(
          {
            provider: id, model: integ.config.model, purpose: 'visibility', siteId: ctx.siteId,
            // these providers search the web themselves; allow for retrieved context
            inputTokens: estimateTokens(prompt) + 30000, maxOutputTokens: 4000,
            settle: (r) => ({ model: r.model, inputTokens: r.usage.input, outputTokens: r.usage.output }),
          },
          () => CONNECTORS[id].ask(integ.config, prompt, ctx.signal),
        );
        return res;
      },
    });
  }
  return out;
}

/** Analyses one answer: is the brand mentioned, is the domain cited, which competitors appear. */
export function analyseAnswer(answer, { domain, brandTerms, competitors }) {
  const text = answer.text || '';
  const mentioned = brandTerms.some((t) => t && new RegExp(`(^|[^\\w])${esc(t)}([^\\w]|$)`, 'i').test(text)) || text.toLowerCase().includes(domain);
  const urls = [...new Set([...(answer.citations || [])])];
  const citedDomains = {};
  for (const u of urls) {
    const d = domainOf(u);
    if (d) citedDomains[d] = (citedDomains[d] || 0) + 1;
  }
  const cited = Object.keys(citedDomains).some((d) => d === domain || d.endsWith(`.${domain}`));
  const competitorHits = {};
  for (const c of competitors) {
    const nameHit = c.name && new RegExp(`(^|[^\\w])${esc(c.name)}([^\\w]|$)`, 'i').test(text);
    const citeHit = Object.keys(citedDomains).some((d) => d === c.domain || d.endsWith(`.${c.domain}`));
    if (nameHit || citeHit || text.toLowerCase().includes(c.domain)) competitorHits[c.domain] = { mentioned: Boolean(nameHit || text.toLowerCase().includes(c.domain)), cited: citeHit };
  }
  return { mentioned, cited, citedDomains, competitorHits };
}

/**
 * Explicit IDs run exactly those prompts. Otherwise the 10 prompts sampled longest ago (never
 * sampled first) run, so every active prompt is measured in turn instead of only the first 10.
 */
export function promptsToSample(siteId, promptIds = null) {
  return promptIds?.length
    ? q.all(`SELECT * FROM visibility_prompts WHERE site_id = ? AND active = 1 AND id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 10`, siteId, JSON.stringify(promptIds))
    : q.all(
      `SELECT p.* FROM visibility_prompts p LEFT JOIN (SELECT prompt_id, MAX(created_at) AS t FROM visibility_runs WHERE site_id = ? GROUP BY prompt_id) r ON r.prompt_id = p.id
       WHERE p.site_id = ? AND p.active = 1 ORDER BY r.t IS NOT NULL, r.t, p.id LIMIT 10`, siteId, siteId,
    );
}

/**
 * Reproducible AI-visibility measurement: fixed prompt text (hashed), recorded model id and
 * parameters, N samples per prompt, raw answers and citations stored for audit.
 */
export async function runVisibility(siteId, { signal, promptIds } = {}) {
  const log = logger('visibility', { siteId });
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const provs = providers();
  if (!provs.length) {
    log.warn('No AI providers configured for visibility checks (add Anthropic, OpenAI or Perplexity)');
    return { skipped: 'no providers' };
  }
  const prompts = promptsToSample(siteId, promptIds);
  let budgetStop = null;
  const brandTerms = parseJson(site.brand_terms, []);
  const competitors = q.all('SELECT domain, name FROM competitors WHERE site_id = ?', siteId);
  const samples = Math.max(1, Math.min(5, getSettings().visibility.samples));
  let runs = 0;
  for (const p of prompts) {
    if (budgetStop) break;
    for (const prov of provs) {
      if (budgetStop) break;
      const responses = [];
      let mentioned = 0;
      let cited = 0;
      const compAgg = {};
      const domainAgg = {};
      let error = null;
      for (let i = 0; i < samples; i++) {
        try {
          const ans = await prov.ask(p.prompt, { siteId, signal });
          const r = analyseAnswer(ans, { domain: site.domain, brandTerms, competitors });
          if (r.mentioned) mentioned++;
          if (r.cited) cited++;
          for (const [d, n] of Object.entries(r.citedDomains)) domainAgg[d] = (domainAgg[d] || 0) + n;
          for (const [d, h] of Object.entries(r.competitorHits)) {
            compAgg[d] = compAgg[d] || { mentioned: 0, cited: 0 };
            compAgg[d].mentioned += Number(h.mentioned);
            compAgg[d].cited += Number(h.cited);
          }
          responses.push({ text: ans.text.slice(0, 6000), citations: ans.citations.slice(0, 40), model: ans.model, mentioned: r.mentioned, cited: r.cited });
        } catch (err) {
          if (signal?.aborted) throw err;
          error = err.message;
          log.warn(`Visibility ${prov.id} failed: ${err.message}`);
          // Out of budget: stop the whole run; the prompts not reached are first in line next time.
          if (err.name === 'BudgetExceededError') budgetStop = err.message;
          if (err.permanent || budgetStop) break;
        }
      }
      if (!responses.length && !error) continue;
      if(new Set(responses.map(r=>r.model)).size>1)error='Mixed response models; excluded from matched benchmarks';
      q.run(
        `INSERT INTO visibility_runs (site_id, prompt_id, provider, model, prompt, prompt_hash, params, samples, mentioned, cited, competitor_hits, cited_domains, responses, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        siteId, p.id, prov.id, responses[0]?.model || prov.model(), p.prompt, sha256(p.prompt).slice(0, 16),
        { web_search: true, samples, tool: prov.id === 'anthropic' ? 'web_search_20260318' : 'web_search' },
        responses.length, mentioned, cited, compAgg, domainAgg, responses, error, now(),
      );
      runs++;
    }
  }
  log.info(`Visibility check complete: ${runs} prompt×provider runs${budgetStop ? ` (stopped: ${budgetStop})` : ''}`);
  return { runs, prompts: prompts.length, ...(budgetStop ? { stopped: budgetStop } : {}) };
}

/** Wilson 95% interval for k successes in n samples; null when there are no samples. */
export function wilson(k, n) {
  if (!n) return null;
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const rates = (v) => ({
  ...v,
  // No samples is "not measured", never 0%.
  mention_rate: v.samples ? v.mentioned / v.samples : null,
  citation_rate: v.samples ? v.cited / v.samples : null,
  mention_ci: wilson(v.mentioned, v.samples),
  citation_ci: wilson(v.cited, v.samples),
});

/**
 * Trend per day, overall and per provider/model. Rates are stratified because pooling a day
 * when one provider failed with a day when it answered would show a change that is only a
 * change in who was asked. These are API samples with web search, not consumer AI-search ranks.
 */
export function visibilitySummary(siteId) {
  const rows = q.all('SELECT id, provider, model, prompt_id, prompt, samples, mentioned, cited, competitor_hits, created_at FROM visibility_runs WHERE site_id = ? ORDER BY created_at DESC LIMIT 500', siteId);
  const byDay = {};
  const byStratum = {};
  const add = (m, k, r) => {
    m[k] = m[k] || { samples: 0, mentioned: 0, cited: 0 };
    m[k].samples += r.samples;
    m[k].mentioned += r.mentioned;
    m[k].cited += r.cited;
  };
  for (const r of rows) {
    const d = r.created_at.slice(0, 10);
    add(byDay, d, r);
    const key = `${r.provider}|${r.model}`;
    byStratum[key] = byStratum[key] || {};
    add(byStratum[key], d, r);
  }
  return {
    method: 'api_samples',
    benchmark:visibilityBenchmark(siteId),
    note: 'Answers sampled through provider APIs with web search, with 95% intervals. They indicate visibility; they are not the rankings people see in consumer AI search.',
    trend: Object.entries(byDay).sort().map(([date, v]) => ({ date, ...rates(v) })),
    by_provider: Object.entries(byStratum).map(([key, days]) => {
      const [provider, model] = key.split('|');
      return { provider, model, trend: Object.entries(days).sort().map(([date, v]) => ({ date, ...rates(v) })) };
    }),
    latest: rows.slice(0, 60).map((r) => ({ ...r, competitor_hits: parseJson(r.competitor_hits, {}) })),
  };
}
