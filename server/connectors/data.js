import { http } from '../lib/http.js';
import { config } from '../config.js';
import { testAnthropic } from '../llm/index.js';

export const anthropic = {
  id: 'anthropic',
  name: 'Anthropic (Claude)',
  category: 'llm',
  description: 'Powers analysis, content generation and Claude AI-visibility checks (with web search citations).',
  docsUrl: 'https://platform.claude.com/docs',
  fields: [{ key: 'apiKey', label: 'API key', type: 'password', secret: true, required: true, help: 'platform.claude.com → API keys' }],
  test: (cfg) => testAnthropic(cfg.apiKey),
};

export const openaiCompatible = {
  id: 'openai_compatible',
  name: 'OpenAI-compatible model (bring your own key)',
  category: 'llm',
  description: 'Use any OpenAI-compatible chat API (OpenAI, OpenRouter, Together, a local server…) for analysis and drafting instead of Anthropic. Add the model\'s price under Settings → LLM pricing so spend stays within the budget (for a free local model, a token price such as 0.01).',
  docsUrl: 'https://platform.openai.com/docs/api-reference/chat',
  fields: [
    { key: 'baseUrl', label: 'API base URL', type: 'url', default: 'https://api.openai.com/v1', help: 'Ends in /v1 for most providers' },
    { key: 'apiKey', label: 'API key', type: 'password', secret: true, help: 'Leave empty for a local server that needs none' },
    { key: 'model', label: 'Model', type: 'text', required: true, placeholder: 'gpt-5-mini' },
    { key: 'allowPrivate', label: 'Local or private-network server (allow http and private addresses)', type: 'boolean', default: false },
  ],
  async test(cfg) {
    const base = String(cfg.baseUrl || '').replace(/\/+$/, '');
    const res = (await http(`${base}/models`, { allowPrivate: cfg.allowPrivate === true, headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}, timeoutMs: 15000 })).json();
    const ids = (res.data || []).map((m) => m.id);
    if (ids.length && !ids.includes(cfg.model)) throw new Error(`Connected, but model "${cfg.model}" is not in this provider's model list`);
    return `Connected; model ${cfg.model} ${ids.length ? 'available' : 'set (provider does not list models)'}`;
  },
};

export const openai = {
  id: 'openai',
  name: 'OpenAI',
  category: 'visibility',
  description: 'AI-visibility checks against OpenAI models with web search (Responses API, url citations).',
  docsUrl: 'https://platform.openai.com/docs/api-reference/responses',
  fields: [
    { key: 'apiKey', label: 'API key', type: 'password', secret: true, required: true },
    { key: 'model', label: 'Model', type: 'text', default: 'gpt-5-mini' },
  ],
  async test(cfg) {
    const m = (await http(`https://api.openai.com/v1/models/${encodeURIComponent(cfg.model)}`, { headers: { authorization: `Bearer ${cfg.apiKey}` } })).json();
    return `Key valid; model ${m.id} available`;
  },
  async ask(cfg, prompt, signal) {
    const res = (await http('https://api.openai.com/v1/responses', {
      method: 'POST', headers: { authorization: `Bearer ${cfg.apiKey}` }, json: { model: cfg.model, input: prompt, tools: [{ type: 'web_search' }], max_output_tokens: 4000 }, signal, timeoutMs: 120000, retries: 2,
    })).json();
    let text = '';
    const citations = new Set();
    for (const item of res.output || []) {
      if (item.type !== 'message') continue;
      for (const c of item.content || []) {
        if (c.type === 'output_text') {
          text += c.text;
          for (const a of c.annotations || []) if (a.type === 'url_citation' && a.url) citations.add(a.url);
        }
      }
    }
    return { text, citations: [...citations], retrieved: [], model: res.model || cfg.model, usage: { input: res.usage?.input_tokens || 0, output: res.usage?.output_tokens || 0 } };
  },
};

export const perplexity = {
  id: 'perplexity',
  name: 'Perplexity',
  category: 'visibility',
  description: 'AI-visibility checks against Perplexity Sonar, which returns its cited sources.',
  docsUrl: 'https://docs.perplexity.ai',
  fields: [
    { key: 'apiKey', label: 'API key', type: 'password', secret: true, required: true },
    { key: 'model', label: 'Model', type: 'text', default: 'sonar' },
  ],
  async test(cfg) {
    const r = await this.ask(cfg, 'Reply with the single word: ok');
    return `Key valid; ${r.model} responded`;
  },
  async ask(cfg, prompt, signal) {
    const res = (await http('https://api.perplexity.ai/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${cfg.apiKey}` }, json: { model: cfg.model, messages: [{ role: 'user', content: prompt }], max_tokens: 4000 }, signal, timeoutMs: 120000, retries: 2,
    })).json();
    const citations = new Set([...(res.citations || []), ...(res.search_results || []).map((r) => r.url)].filter(Boolean));
    return {
      text: res.choices?.[0]?.message?.content || '',
      citations: [...citations],
      retrieved: [],
      model: res.model || cfg.model,
      usage: { input: res.usage?.prompt_tokens || 0, output: res.usage?.completion_tokens || 0 },
    };
  },
};

export const brave = {
  id: 'brave',
  name: 'Brave Search API',
  category: 'discovery',
  description: 'Web search for resource pages, newsletters, directories, editorial and podcast opportunities.',
  docsUrl: 'https://api-dashboard.search.brave.com/app/documentation/web-search/get-started',
  fields: [{ key: 'apiKey', label: 'Subscription token', type: 'password', secret: true, required: true }],
  async search(cfg, query, { count = 10, signal } = {}) {
    const res = (await http(`${config.apiBase.brave}/web/search?q=${encodeURIComponent(query)}&count=${count}&safesearch=moderate`, {
      headers: { 'x-subscription-token': cfg.apiKey, accept: 'application/json' }, signal,
    })).json();
    return (res.web?.results || []).map((r) => ({ url: r.url, title: r.title, description: r.description, age: r.age || r.page_age || null }));
  },
  async test(cfg) {
    const r = await this.search(cfg, 'indexnow protocol', { count: 1 });
    return `Search OK (${r.length} result)`;
  },
};

export const github = {
  id: 'github',
  name: 'GitHub',
  category: 'discovery',
  description: 'Finds curated "awesome" lists and resource repositories; a token raises the API rate limit.',
  docsUrl: 'https://docs.github.com/rest/search/search',
  fields: [{ key: 'token', label: 'Token (read-only, public repos)', type: 'password', secret: true, required: false }],
  headers: (cfg) => ({ accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(cfg?.token ? { authorization: `Bearer ${cfg.token}` } : {}) }),
  async test(cfg) {
    const r = (await http(`${config.apiBase.github}/rate_limit`, { headers: this.headers(cfg) })).json();
    return `OK — search quota ${r.resources?.search?.remaining ?? '?'} / ${r.resources?.search?.limit ?? '?'}`;
  },
};

export const reddit = {
  id: 'reddit',
  name: 'Reddit (read-only)',
  category: 'discovery',
  description: 'Discovers relevant communities and threads and reads each subreddit\'s rules. Posting stays manual by design.',
  docsUrl: 'https://www.reddit.com/dev/api',
  fields: [
    { key: 'clientId', label: 'Client ID', type: 'text', required: true, help: 'reddit.com/prefs/apps → create a "script" app' },
    { key: 'clientSecret', label: 'Client secret', type: 'password', secret: true, required: true },
  ],
  _token: null,
  async token(cfg, signal) {
    if (this._token && this._token.key === cfg.clientId && this._token.exp > Date.now() + 60000) return this._token.value;
    const res = (await http('https://www.reddit.com/api/v1/access_token', {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
      signal,
      retries: 1,
    })).json();
    if (!res.access_token) throw new Error(`Reddit auth failed: ${res.error || 'no token'}`);
    this._token = { key: cfg.clientId, value: res.access_token, exp: Date.now() + (res.expires_in || 3600) * 1000 };
    return res.access_token;
  },
  async get(cfg, path, signal) {
    if (cfg?.clientId) {
      const t = await this.token(cfg, signal);
      return (await http(`${config.apiBase.reddit}${path}`, { headers: { authorization: `Bearer ${t}` }, signal })).json();
    }
    // Unauthenticated JSON is heavily rate limited and may be refused; callers treat failure as "source unavailable".
    const [p, qs] = path.split('?');
    return (await http(`${config.apiBase.redditPublic}${p}.json${qs ? `?${qs}` : ''}`, { signal })).json();
  },
  async test(cfg) {
    await this.token(cfg);
    return 'App-only OAuth token obtained';
  },
};

export const stackexchange = {
  id: 'stackexchange',
  name: 'Stack Exchange',
  category: 'discovery',
  description: 'Finds unanswered, relevant questions. An app key raises the daily quota from 300 to 10,000 requests.',
  docsUrl: 'https://api.stackexchange.com/docs',
  fields: [{ key: 'key', label: 'App key (optional)', type: 'text', required: false }],
  async test(cfg) {
    const r = (await http(`${config.apiBase.stackexchange}/info?site=stackoverflow${cfg.key ? `&key=${encodeURIComponent(cfg.key)}` : ''}`)).json();
    return `OK — quota remaining ${r.quota_remaining}`;
  },
};
