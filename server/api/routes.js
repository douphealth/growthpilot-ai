import express from 'express';
import { q, now, parseJson } from '../db.js';
import { config } from '../config.js';
import { getSettings, updateSettings, isKilled, riskyChanges } from '../settings.js';
import { channelFit, setChannelFit, ALL_CHANNELS, defaultFit } from '../engine/fit.js';
import { allChannelSettings, saveChannelSettings, NATIVE_CHANNELS } from '../engine/channels.js';
import { pinsCsv } from '../engine/pins.js';
import { randomToken } from '../lib/crypto.js';
import { bus, logger, emit } from '../lib/log.js';
import { enqueue, queueStats, retryJob, cancelJob } from '../jobs/queue.js';
import { connectorCatalog, CONNECTORS } from '../connectors/index.js';
import { listIntegrations, saveIntegration, deleteIntegration, loadIntegration, setIntegrationStatus, mergeSecret } from '../integrations.js';
import { addSites, latestAnalysis } from '../engine/analyze.js';
import { recheckContent, specFor, createManualContent } from '../engine/content.js';
import { draftableWithoutAi } from '../engine/drafts.js';
import { createAction, approveAction, rejectAction, completeManual, getAction, paceRoom, paceDelay } from '../engine/actions.js';
import { setAutopilot } from '../engine/autopilot.js';
import { spentTodayUsd, llmAvailable } from '../llm/index.js';
import { strikingDistance, siteTopCtr } from '../engine/demand.js';
import { scoreSite } from '../engine/score.js';
import { loadValueModel, ga4Status } from '../engine/value.js';
import { operationalStatus } from '../engine/health.js';
import { exportSnapshot } from '../engine/backup.js';
import { backupStatus } from '../engine/offsite.js';
import { liftReport } from '../engine/experiment.js';
import { importPagesCsv, pagesSummary, listPages, STATES as PAGE_STATES } from '../engine/pages.js';
import { campaignOut, saveCampaign } from '../engine/campaigns.js';
import { adminExists, setupAdmin, setupTokenRequired, login, logout, isAuthenticated, requireAuth, changePassword, confirmPassword } from './auth.js';

const h = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (err) {
    const status = err.status || (err.permanent ? 400 : 500);
    if (status >= 500) logger('api').error(`${req.method} ${req.path}: ${err.message}`);
    if (!res.headersSent) res.status(status).json({ error: err.message, ...(err.needs_password ? { needs_password: true, changes: err.changes } : {}) });
  }
};
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
// Opaque keyset cursors: [rank, score, id] of the last row returned.
const encodeCursor = (k) => Buffer.from(JSON.stringify(k)).toString('base64url');
const decodeCursor = (c) => {
  try {
    const k = JSON.parse(Buffer.from(String(c), 'base64url').toString());
    if (Array.isArray(k) && k.length === 3 && k.every((v) => Number.isFinite(v))) return k;
  } catch { /* fall through */ }
  throw bad('Invalid cursor');
};
const id = (req, k = 'id') => {
  const n = Number(req.params[k]);
  if (!Number.isInteger(n) || n <= 0) throw bad('Invalid id');
  return n;
};
const mustSite = (siteId) => {
  const s = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  if (!s) throw bad('Site not found', 404);
  return s;
};
const siteOut = (s) => ({ ...s, autopilot: Boolean(s.autopilot), autopilot_state: parseJson(s.autopilot_state, {}), brand_terms: parseJson(s.brand_terms, []), insights: parseJson(s.insights, []) });
const oppOut = (o) => ({ ...o, details: parseJson(o.details, {}), signals: parseJson(o.signals, {}), compliance: parseJson(o.compliance, {}), score_breakdown: parseJson(o.score_breakdown, {}), expected_value: parseJson(o.expected_value, null), draft_without_ai: draftableWithoutAi(specFor(o.channel, o.kind)) });
const contentOut = (c) => {
  const meta = parseJson(c.meta, {});
  // The page text a draft was checked against stays server-side; the dashboard gets its identity.
  if (meta.source) meta.source = { url: meta.source.url, title: meta.source.title, fetched_at: meta.source.fetched_at, hash: meta.source.hash };
  return { ...c, meta, quality: parseJson(c.quality, {}) };
};
const actionOut = (a) => {
  const binding = parseJson(a.approved_binding, null);
  // The account it was approved for, or that an approval would bind to now.
  const account = binding?.account_label || (a.integration_id ? q.get('SELECT label FROM integrations WHERE id = ?', a.integration_id)?.label : null) || null;
  return { ...a, result: parseJson(a.result, {}), approved_binding: binding, account };
};

export function apiRouter() {
  const r = express.Router();
  r.use(express.json({ limit: '1mb' }));

  // ---------- public
  r.get('/auth/status', h((req) => {
    const setupRequired = !adminExists();
    return { setup_required: setupRequired, setup_token_required: setupRequired && setupTokenRequired(), authenticated: isAuthenticated(req) };
  }));
  r.post('/auth/setup', h((req, res) => {
    if (req.headers['x-gp-csrf'] !== '1') throw bad('Missing CSRF header', 403);
    setupAdmin(req.body?.password, req.body?.setup_token);
    login(req, res, req.body.password);
    return { ok: true };
  }));
  r.post('/auth/login', h((req, res) => {
    if (req.headers['x-gp-csrf'] !== '1') throw bad('Missing CSRF header', 403);
    login(req, res, req.body?.password);
    return { ok: true };
  }));
  r.post('/auth/logout', h((req, res) => logout(req, res)));

  // Google redirects here; the state token (single use, 15 min) binds the callback to our request.
  r.get('/oauth/google/callback', async (req, res) => {
    const back = (msg, ok) => res.redirect(`/#/integrations?oauth=${ok ? 'ok' : 'error'}&msg=${encodeURIComponent(msg)}`);
    try {
      const st = q.get('SELECT * FROM oauth_states WHERE state = ?', String(req.query.state || ''));
      q.run('DELETE FROM oauth_states WHERE state = ? OR created_at < ?', String(req.query.state || ''), new Date(Date.now() - 15 * 60_000).toISOString());
      if (!st || st.created_at < new Date(Date.now() - 15 * 60_000).toISOString()) return back('OAuth state invalid or expired — try again', false);
      if (req.query.error) return back(`Google returned: ${req.query.error}`, false);
      const integ = loadIntegration('google', st.integration_id);
      const tokens = await CONNECTORS.google.exchangeCode(integ.config, String(req.query.code || ''));
      mergeSecret(st.integration_id, tokens);
      setIntegrationStatus(st.integration_id, 'ok');
      logger('integrations').info('Google account connected (read-only Search Console + Analytics)');
      return back('Google connected', true);
    } catch (err) {
      logger('integrations').error(`Google OAuth failed: ${err.message}`);
      return back(err.message, false);
    }
  });

  r.use(requireAuth);

  r.post('/auth/password', h((req) => changePassword(req.body?.current, req.body?.next)));

  // ---------- live events (SSE)
  r.get('/events', (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(`event: hello\ndata: ${JSON.stringify({ kill_switch: isKilled() })}\n\n`);
    const onEvent = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e.payload)}\n\n`);
    bus.on('event', onEvent);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      bus.off('event', onEvent);
    });
  });

  // ---------- overview
  r.get('/overview', h(() => {
    const since30 = new Date(Date.now() - 30 * 86400_000).toISOString();
    const count = (sql, ...p) => q.get(sql, ...p).n;
    const actionsByStatus = Object.fromEntries(q.all('SELECT status, COUNT(*) AS n FROM actions WHERE created_at > ? GROUP BY status', since30).map((x) => [x.status, x.n]));
    const daily = q.all(
      `SELECT substr(updated_at, 1, 10) AS date, SUM(status IN ('published', 'verified')) AS live, SUM(status = 'submitted') AS submitted, SUM(status = 'failed') AS failed
       FROM actions WHERE updated_at > ? GROUP BY date ORDER BY date`, since30,
    );
    const s = getSettings();
    return {
      kill_switch: isKilled(),
      llm_configured: llmAvailable(),
      sites: count('SELECT COUNT(*) AS n FROM sites'),
      autopilot_on: count('SELECT COUNT(*) AS n FROM sites WHERE autopilot = 1'),
      opportunities_open: count(`SELECT COUNT(*) AS n FROM opportunities WHERE status = 'new'`),
      approvals_pending: count(`SELECT COUNT(*) AS n FROM actions WHERE status = 'pending_approval'`),
      manual_pending: count(`SELECT COUNT(*) AS n FROM actions WHERE status = 'manual_todo'`),
      needs_review: count(`SELECT COUNT(*) AS n FROM actions WHERE status = 'needs_review'`),
      actions_30d: actionsByStatus,
      backlinks_live: count(`SELECT COUNT(*) AS n FROM backlinks WHERE status = 'live'`),
      mentions_30d: count(`SELECT COUNT(*) AS n FROM mentions WHERE kind != 'competitor' AND found_at > ?`, since30),
      llm: { spent_today: spentTodayUsd(), budget: s.budgets.llm_daily_usd },
      queue: queueStats(),
      integrations_ok: count(`SELECT COUNT(*) AS n FROM integrations WHERE status = 'ok'`),
      daily,
      recent: q.all(`SELECT * FROM logs WHERE level IN ('info', 'warn', 'error') ORDER BY id DESC LIMIT 25`).map((l) => ({ ...l, data: parseJson(l.data, null) })),
    };
  }));

  // ---------- sites
  r.get('/sites', h(() => q.all(`
    SELECT s.*,
      (SELECT COUNT(*) FROM opportunities o WHERE o.site_id = s.id AND o.status = 'new') AS open_opportunities,
      (SELECT COUNT(*) FROM actions a WHERE a.site_id = s.id AND a.status IN ('published', 'verified')) AS live_actions,
      (SELECT COUNT(*) FROM actions a WHERE a.site_id = s.id AND a.status = 'pending_approval') AS pending_approvals,
      (SELECT COUNT(*) FROM backlinks b WHERE b.site_id = s.id AND b.status = 'live') AS backlinks
    FROM sites s ORDER BY s.id DESC`).map(siteOut)));

  r.post('/sites', h((req) => {
    const raw = Array.isArray(req.body?.urls) ? req.body.urls : String(req.body?.urls || req.body?.url || '').split(/[\s,]+/);
    const urls = raw.map((u) => String(u).trim()).filter(Boolean);
    if (!urls.length) throw bad('Provide at least one URL');
    if (urls.length > 200) throw bad('At most 200 URLs per request');
    const results = addSites(urls);
    for (const x of results) if (x.created) enqueue('analyze_site', { siteId: x.id }, { dedupeKey: `analyze:${x.id}`, siteId: x.id, priority: 5, maxAttempts: 3 });
    if (req.body?.autopilot) for (const x of results) if (x.id) setAutopilot(x.id, true);
    return results;
  }));

  r.get('/sites/:id', h((req) => {
    const site = mustSite(id(req));
    return {
      site: siteOut(site),
      analysis: latestAnalysis(site.id),
      competitors: q.all('SELECT * FROM competitors WHERE site_id = ? ORDER BY id', site.id),
      channel_stats: q.all('SELECT * FROM channel_stats WHERE site_id = ? ORDER BY historical DESC', site.id),
      counts: {
        opportunities: Object.fromEntries(q.all('SELECT status, COUNT(*) AS n FROM opportunities WHERE site_id = ? GROUP BY status', site.id).map((x) => [x.status, x.n])),
        actions: Object.fromEntries(q.all('SELECT status, COUNT(*) AS n FROM actions WHERE site_id = ? GROUP BY status', site.id).map((x) => [x.status, x.n])),
      },
      jobs: q.all(`SELECT id, type, status, run_at, attempts, last_error FROM jobs WHERE site_id = ? AND status IN ('queued', 'running') ORDER BY run_at LIMIT 20`, site.id),
    };
  }));

  r.get('/sites/:id/search-demand', h((req) => {
    const site = mustSite(id(req));
    const synced = q.get('SELECT COUNT(*) AS n, MAX(synced_at) AS at, MAX(end_date) AS end_date FROM search_queries WHERE site_id = ?', site.id);
    const m = loadValueModel(site.id);
    return {
      connected: Boolean(site.gsc_property), rows: synced.n, synced_at: synced.at, end_date: synced.end_date, queries: strikingDistance(site.id, { limit: 20 }), ctr_model: siteTopCtr(site.id), truncated: synced.n >= 25000,
      value_model: { unit: m.unit, ga4: m.ga4, ga4_status: m.ga4_status, conversion_rate: Math.round(m.conv * 10000) / 10000, revenue_per_session: Math.round(m.revPerSession * 100) / 100, value_per_key_event: m.vpk || null },
    };
  }));

  // Which channels fit this site's audience (owner's list, or the default derived from its analysis).
  r.get('/sites/:id/channels', h((req) => {
    const site = mustSite(id(req));
    const fit = channelFit(site);
    const pd = paceDelay(site.id);
    const pace = getSettings().pacing;
    return {
      channels: [...fit.channels], source: fit.source, all: ALL_CHANNELS, default: defaultFit(latestAnalysis(site.id)?.data),
      // This week's pace: touches that can still be prepared, and when the next send may go out.
      pace: { room: paceRoom(site.id), per_week: pace.per_site_per_week, next_send_at: pd.ms ? new Date(Date.now() + pd.ms).toISOString() : null, reason: pd.reason || null },
    };
  }));

  // Native channels (Pinterest boards, short video, Facebook groups, Quora): GrowthPilot prepares
  // the work, you post it. Sizes are your own numbers; 0 means no audience yet.
  r.get('/sites/:id/native', h((req) => allChannelSettings(mustSite(id(req)).id)));
  r.put('/sites/:id/native/:channel', h((req) => {
    const site = mustSite(id(req));
    if (!NATIVE_CHANNELS.includes(req.params.channel)) throw bad('Unknown channel');
    return saveChannelSettings(site.id, req.params.channel, req.body || {});
  }));
  // Pins waiting to be posted, in Pinterest's bulk-upload CSV layout (also read by Publer and Metricool).
  r.get('/sites/:id/pins.csv', (req, res, next) => {
    try {
      const site = mustSite(id(req));
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="pins-${site.domain}.csv"`);
      res.send(pinsCsv(site.id));
    } catch (e) { next(e); }
  });

  r.patch('/sites/:id', h((req) => {
    const site = mustSite(id(req));
    const b = req.body || {};
    if ('autopilot' in b) setAutopilot(site.id, Boolean(b.autopilot));
    if ('channel_fit' in b) setChannelFit(site.id, b.channel_fit);
    const fields = {};
    if ('name' in b) fields.name = String(b.name).slice(0, 200);
    if ('gsc_property' in b) fields.gsc_property = b.gsc_property || null;
    if ('ga4_property' in b) {
      if (b.ga4_property && !/^properties\/\d+$/.test(b.ga4_property)) throw bad('GA4 property must look like properties/123456');
      fields.ga4_property = b.ga4_property || null;
    }
    if ('value_per_key_event' in b) {
      const v = b.value_per_key_event === null || b.value_per_key_event === '' ? null : Number(b.value_per_key_event);
      if (v !== null && !(Number.isFinite(v) && v >= 0 && v <= 1e6)) throw bad('Value per key event must be a number between 0 and 1,000,000');
      fields.value_per_key_event = v;
    }
    if ('brand_terms' in b) fields.brand_terms = (Array.isArray(b.brand_terms) ? b.brand_terms : String(b.brand_terms).split(',')).map((x) => String(x).trim()).filter(Boolean).slice(0, 10);
    const keys = Object.keys(fields);
    if (keys.length) q.run(`UPDATE sites SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => fields[k]), now(), site.id);
    if ('value_per_key_event' in fields || 'brand_terms' in fields) scoreSite(site.id); // value unit or branded queries changed
    return siteOut(q.get('SELECT * FROM sites WHERE id = ?', site.id));
  }));

  r.delete('/sites/:id', h((req) => {
    const site = mustSite(id(req));
    q.run(`UPDATE jobs SET status = 'cancelled' WHERE site_id = ? AND status = 'queued'`, site.id);
    q.run('DELETE FROM sites WHERE id = ?', site.id);
    logger('sites').info(`Site ${site.url} deleted`);
  }));

  const siteJob = (type, opts = {}) => h((req) => {
    const site = mustSite(id(req));
    const job = enqueue(type, { siteId: site.id, ...(opts.payload?.(req) || {}) }, { dedupeKey: `${opts.key || type}:${site.id}`, siteId: site.id, priority: 10, maxAttempts: opts.maxAttempts || 3 });
    return job;
  });
  r.post('/sites/:id/analyze', siteJob('analyze_site', { key: 'analyze' }));
  r.post('/sites/:id/discover', siteJob('discover'));
  r.post('/sites/:id/pages/sync', siteJob('sync_pages', { key: 'pages', maxAttempts: 2 }));

  // ---------- page inventory
  r.get('/sites/:id/pages', h((req) => {
    const site = mustSite(id(req));
    const state = PAGE_STATES.includes(req.query.state) ? req.query.state : undefined;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    return { summary: pagesSummary(site.id), pages: listPages(site.id, { state, limit, offset }) };
  }));
  // A CSV report from index-engine (out/urls.csv) or amazon-optimization (reports/<date>/pages.csv),
  // sent as text/csv. Rows are matched to sites by domain; ?site=<id> limits it to one site.
  r.post('/pages/import', express.text({ type: ['text/csv', 'text/plain'], limit: '30mb' }), h((req) => {
    if (typeof req.body !== 'string' || !req.body.trim()) throw bad('Send the CSV file as text/csv');
    return importPagesCsv(req.body, { siteId: req.query.site ? mustSite(Number(req.query.site)).id : null });
  }));
  r.put('/sites/:id/epc', h((req) => {
    const site = mustSite(id(req));
    const epc = req.body?.epc === null || req.body?.epc === '' ? null : Number(req.body?.epc);
    if (epc !== null && !(Number.isFinite(epc) && epc >= 0 && epc <= 100)) throw bad('Earnings per click must be a number from 0 to 100, or empty');
    const currency = String(req.body?.currency || 'USD').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw bad('Currency must be a three-letter code such as USD or EUR');
    q.run('UPDATE sites SET epc = ?, epc_currency = ?, updated_at = ? WHERE id = ?', epc, epc === null ? null : currency, now(), site.id);
    return pagesSummary(site.id);
  }));
  r.post('/sites/:id/cycle', h((req) => {
    const site = mustSite(id(req));
    if (!site.autopilot) throw bad('Enable autopilot first (or use Discover / Generate manually)');
    return enqueue('autopilot_cycle', { siteId: site.id }, { dedupeKey: `cycle:${site.id}`, siteId: site.id, priority: 10, maxAttempts: 3 });
  }));
  r.post('/sites/:id/monitor', siteJob('monitor_site', { key: 'monitor' }));
  r.post('/sites/:id/optimize', siteJob('optimize'));

  // ---------- competitors
  r.post('/sites/:id/competitors', h((req) => {
    const site = mustSite(id(req));
    const domain = String(req.body?.domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw bad('Enter a valid domain like example.com');
    q.run('INSERT INTO competitors (site_id, domain, name, source, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(site_id, domain) DO NOTHING', site.id, domain, req.body?.name || null, 'user', now());
    return q.all('SELECT * FROM competitors WHERE site_id = ?', site.id);
  }));
  r.delete('/competitors/:id', h((req) => q.run('DELETE FROM competitors WHERE id = ?', id(req)) && undefined));

  // ---------- opportunities
  r.get('/sites/:id/opportunities', h((req) => {
    const site = mustSite(id(req));
    // Filters run in SQL before the limit, so a filtered view is never emptied by rows it hides.
    // ?limit= turns on keyset pagination: { items, next_cursor, total }.
    const status = req.query.status ? String(req.query.status).split(',').slice(0, 10) : null;
    const where = ['site_id = ?'];
    const params = [site.id];
    if (status) { where.push(`status IN (${status.map(() => '?').join(',')})`); params.push(...status); }
    if (req.query.channel) { where.push('channel = ?'); params.push(String(req.query.channel)); }
    const paged = req.query.limit !== undefined || req.query.cursor !== undefined;
    const limit = paged ? Math.min(200, Math.max(1, Number(req.query.limit) || 50)) : 500;
    const base = where.join(' AND ');
    const keyed = [...where];
    const keyParams = [...params];
    if (req.query.cursor) {
      const c = decodeCursor(req.query.cursor);
      keyed.push('(COALESCE(priority, score), score, id) < (?, ?, ?)');
      keyParams.push(c[0], c[1], c[2]);
    }
    const rows = q.all(`SELECT * FROM opportunities WHERE ${keyed.join(' AND ')} ORDER BY COALESCE(priority, score) DESC, score DESC, id DESC LIMIT ?`, ...keyParams, limit + 1);
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map(oppOut);
    if (!paged) return items;
    const last = rows[limit - 1];
    return {
      items,
      next_cursor: more ? encodeCursor([last.priority ?? last.score, last.score, last.id]) : null,
      total: q.get(`SELECT COUNT(*) AS n FROM opportunities WHERE ${base}`, ...params).n,
    };
  }));
  r.patch('/opportunities/:id', h((req) => {
    const oid = id(req);
    const st = req.body?.status;
    if (!['new', 'dismissed'].includes(st)) throw bad('Status must be new or dismissed');
    q.run('UPDATE opportunities SET status = ?, status_reason = ?, updated_at = ? WHERE id = ?', st, st === 'dismissed' ? 'Dismissed by user' : null, now(), oid);
    return oppOut(q.get('SELECT * FROM opportunities WHERE id = ?', oid));
  }));
  r.post('/opportunities/:id/generate', h((req) => {
    const o = q.get('SELECT * FROM opportunities WHERE id = ?', id(req));
    if (!o) throw bad('Opportunity not found', 404);
    // Pings and formats filled from the page's own facts never need a model.
    const spec = specFor(o.channel, o.kind);
    if (!llmAvailable() && !draftableWithoutAi(spec)) throw bad(`A ${spec.label} needs original writing — connect an AI provider on the Integrations page, or use Write to write it yourself`);
    return enqueue('generate_content', { opportunityId: o.id }, { dedupeKey: `gen:${o.id}`, siteId: o.site_id, priority: 10, maxAttempts: 2 });
  }));

  r.post('/opportunities/:id/content', h(async (req) => {
    const cid = await createManualContent(id(req), { title: req.body?.title, body: req.body?.body });
    return contentOut(q.get('SELECT * FROM contents WHERE id = ?', cid));
  }));

  // ---------- content
  r.get('/sites/:id/contents', h((req) => {
    const site = mustSite(id(req));
    return q.all(`SELECT c.*, o.title AS opportunity_title, o.url AS opportunity_url, o.kind AS opportunity_kind, o.target AS opportunity_target
      FROM contents c LEFT JOIN opportunities o ON o.id = c.opportunity_id WHERE c.site_id = ? ORDER BY c.id DESC LIMIT 300`, site.id).map(contentOut);
  }));
  r.patch('/contents/:id', h((req) => {
    const cid = id(req);
    const c = q.get('SELECT * FROM contents WHERE id = ?', cid);
    if (!c) throw bad('Content not found', 404);
    if (['used'].includes(c.status)) throw bad('Content already used — it cannot be edited');
    const held = q.get(`SELECT id, status FROM actions WHERE content_id = ? AND status IN ('approved', 'running', 'submitted', 'published', 'verified', 'needs_review')`, cid);
    if (held && ('body' in (req.body || {}) || 'title' in (req.body || {}))) throw bad(`Action #${held.id} is ${held.status.replace('_', ' ')} with this exact text; reject it before editing`, 409);
    const b = req.body || {};
    if ('body' in b || 'title' in b) {
      q.run('UPDATE contents SET body = COALESCE(?, body), title = COALESCE(?, title), updated_at = ? WHERE id = ?', b.body ?? null, b.title ?? null, now(), cid);
      const quality = recheckContent(cid);
      const status = quality.passed ? (c.status === 'blocked' ? 'draft' : c.status) : 'blocked';
      q.run('UPDATE contents SET quality = ?, status = ? WHERE id = ?', quality, status, cid);
    }
    if (b.status === 'rejected') q.run(`UPDATE contents SET status = 'rejected', updated_at = ? WHERE id = ?`, now(), cid);
    return contentOut(q.get('SELECT * FROM contents WHERE id = ?', cid));
  }));
  r.post('/contents/:id/action', h((req) => {
    const actionId = createAction(id(req), { createdBy: 'user' });
    return actionOut(getAction(actionId));
  }));

  // ---------- actions & approvals
  r.get('/actions', h((req) => {
    const where = [];
    const params = [];
    if (req.query.site_id) {
      where.push('a.site_id = ?');
      params.push(Number(req.query.site_id));
    }
    if (req.query.status) {
      const sts = String(req.query.status).split(',');
      where.push(`a.status IN (${sts.map(() => '?').join(',')})`);
      params.push(...sts);
    }
    return q.all(`SELECT a.*, c.title AS content_title, c.body AS content_body, c.link_url, c.quality AS content_quality, c.meta AS content_meta, c.format,
        o.title AS opportunity_title, o.url AS opportunity_url, o.target, o.kind, o.compliance, o.score, o.priority AS opportunity_priority, o.expected_value AS opportunity_ev,
        s.url AS site_url, s.name AS site_name
      FROM actions a LEFT JOIN contents c ON c.id = a.content_id LEFT JOIN opportunities o ON o.id = a.opportunity_id JOIN sites s ON s.id = a.site_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${req.query.order === 'value' ? 'COALESCE(o.priority, -1) DESC, a.id ASC' : 'a.updated_at DESC'} LIMIT 300`, ...params)
      .map((a) => {
        const ev = parseJson(a.opportunity_ev, null);
        const { opportunity_ev: _ev, ...rest } = a;
        return {
          ...actionOut(rest), content_quality: parseJson(a.content_quality, {}), content_meta: parseJson(a.content_meta, {}), compliance: parseJson(a.compliance, {}), spec: specFor(a.channel, a.kind)?.label,
          // What the Inbox needs to order work and estimate the time it takes; null when the opportunity was never valued.
          value: ev ? { per_hour: ev.per_hour ?? null, value: ev.value ?? null, unit: ev.unit ?? null, cost_minutes: ev.cost_minutes ?? null, confidence: ev.confidence ?? null } : null,
        };
      });
  }));
  // Batch decisions: each action is approved or skipped on its own, so every approval keeps its own
  // sealed payload and account binding. A failure on one item never stops the others.
  r.post('/actions/batch', h((req) => {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    const op = req.body?.op;
    if (!['approve', 'reject'].includes(op)) throw bad('op must be approve or reject');
    if (!ids.length || ids.length > 100) throw bad('Give between 1 and 100 action ids');
    const results = ids.map((aid) => {
      try {
        const a = getAction(aid);
        if (!a) return { id: aid, ok: false, error: 'Action not found' };
        if (op === 'approve') {
          if (a.status !== 'pending_approval') return { id: aid, ok: false, error: `Action is ${a.status}` };
          approveAction(aid, {});
        } else rejectAction(aid, req.body?.reason || 'Skipped in batch');
        return { id: aid, ok: true };
      } catch (e) {
        return { id: aid, ok: false, error: e.message };
      }
    });
    return { done: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length, results };
  }));
  r.post('/actions/:id/approve', h((req) => approveAction(id(req), { body: req.body?.body, title: req.body?.title })));
  r.post('/actions/:id/reject', h((req) => rejectAction(id(req), req.body?.reason || 'Rejected by reviewer')));
  r.post('/actions/:id/complete', h((req) => completeManual(id(req), req.body?.url)));
  r.post('/actions/:id/retry', h((req) => {
    const a = getAction(id(req));
    if (!a || !['failed', 'needs_review'].includes(a.status)) throw bad('Only failed or needs-review actions can be retried');
    if (a.connector === 'manual') throw bad('Manual actions are completed by hand');
    q.run(`UPDATE actions SET status = 'approved', last_error = NULL, updated_at = ? WHERE id = ?`, now(), a.id);
    logger('actions', { siteId: a.site_id, actionId: a.id }).info(`Action #${a.id} retry requested by user (user confirmed no duplicate exists)`);
    return enqueue('execute_action', { actionId: a.id }, { dedupeKey: `exec:${a.id}`, siteId: a.site_id, priority: 10, maxAttempts: 4 });
  }));
  r.post('/actions/:id/verify', h((req) => {
    const a = getAction(id(req));
    if (!a) throw bad('Action not found', 404);
    return enqueue('verify_action', { actionId: a.id }, { dedupeKey: `verify:${a.id}`, siteId: a.site_id, priority: 10 });
  }));

  // ---------- performance
  // Portfolio results: verified placements and GA4-attributed outcomes per site over a window.
  // Outcomes are null (not zero) when GA4 is not connected, has no data or is stale, so the
  // dashboard can say "unavailable" instead of showing a false zero.
  r.get('/results', h((req) => {
    const days = Math.min(Math.max(Number(req.query.days) || 90, 7), 365);
    const since = new Date(Date.now() - days * 86400_000);
    const sinceDay = since.toISOString().slice(0, 10);
    const sinceTs = since.toISOString();
    const sites = q.all('SELECT id, domain, url FROM sites ORDER BY domain').map((site) => {
      const acts = q.get(`SELECT COUNT(*) AS total,
          SUM(status IN ('published', 'verified')) AS published,
          SUM(status = 'verified') AS verified,
          SUM(status = 'submitted') AS submitted,
          SUM(status IN ('failed', 'needs_review')) AS problems
        FROM actions WHERE site_id = ? AND created_at >= ?`, site.id, sinceTs) || {};
      // Placements GrowthPilot made (origin 'action') are counted apart from links the site
      // already had, which discovery only observed.
      const links = q.get(`SELECT SUM(status = 'live' AND origin = 'action') AS live,
          SUM(status = 'live' AND origin = 'action' AND (rel IS NULL OR rel NOT LIKE '%nofollow%')) AS followed,
          SUM(status != 'live' AND origin = 'action') AS lost,
          SUM(status = 'live' AND origin != 'action') AS preexisting
        FROM backlinks WHERE site_id = ? AND first_seen >= ?`, site.id, sinceTs) || {};
      const g = ga4Status(site.id);
      let outcomes = null;
      if (g.status === 'current' || g.status === 'stale') {
        const m = {};
        for (const r of q.all(`SELECT metric, SUM(value) AS v FROM metrics WHERE site_id = ? AND source = 'ga4_utm' AND date >= ? GROUP BY metric`, site.id, sinceDay)) m[r.metric] = r.v;
        outcomes = { sessions: m.sessions ?? 0, key_events: m.key_events ?? 0, revenue: m.revenue ?? 0 };
      }
      const pred = q.get('SELECT SUM(prior_sessions) AS predicted, SUM(sessions) AS measured, SUM(exposure) AS exposure FROM channel_stats WHERE site_id = ?', site.id) || {};
      const spend = q.get('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM llm_usage WHERE site_id = ? AND ts >= ?', site.id, sinceTs).usd;
      return {
        id: site.id, domain: site.domain, url: site.url,
        actions: { total: acts.total || 0, published: acts.published || 0, verified: acts.verified || 0, submitted: acts.submitted || 0, problems: acts.problems || 0 },
        backlinks: { live: links.live || 0, followed: links.followed || 0, lost: links.lost || 0, preexisting: links.preexisting || 0 },
        ga4: g, outcomes,
        calibration: pred.exposure > 0 ? { predicted_sessions: Math.round(pred.predicted || 0), measured_sessions: Math.round(pred.measured || 0) } : null,
        ai_spend_usd: Math.round(spend * 100) / 100,
        experiment: liftReport(site.id),
      };
    });
    const sum = (f) => sites.reduce((n, x) => n + (f(x) || 0), 0);
    const measured = sites.filter((x) => x.outcomes);
    return {
      days,
      sites,
      totals: {
        published: sum((x) => x.actions.published), verified: sum((x) => x.actions.verified), live_backlinks: sum((x) => x.backlinks.live), preexisting_backlinks: sum((x) => x.backlinks.preexisting),
        ai_spend_usd: Math.round(sum((x) => x.ai_spend_usd) * 100) / 100,
        outcomes: measured.length ? { sessions: sum((x) => x.outcomes?.sessions), key_events: sum((x) => x.outcomes?.key_events), revenue: sum((x) => x.outcomes?.revenue), sites_measured: measured.length, sites_stale: measured.filter((x) => x.ga4.status === 'stale').length } : null,
      },
    };
  }));
  r.get('/sites/:id/performance', h((req) => {
    const site = mustSite(id(req));
    const since = new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10);
    const series = q.all(`SELECT source, metric, date, SUM(value) AS value FROM metrics WHERE site_id = ? AND date >= ? AND dim = '' AND source IN ('gsc', 'ga4', 'internal') GROUP BY source, metric, date ORDER BY date`, site.id, since);
    const attribution = q.all(`SELECT dim, metric, SUM(value) AS value FROM metrics WHERE site_id = ? AND source = 'ga4_utm' AND date >= ? GROUP BY dim, metric`, site.id, since);
    const referrals = q.all(`SELECT dim AS source, SUM(value) AS sessions FROM metrics WHERE site_id = ? AND source = 'ga4_referral' AND date >= ? GROUP BY dim ORDER BY sessions DESC LIMIT 25`, site.id, since);
    return {
      series,
      attribution,
      referrals,
      channel_stats: q.all('SELECT * FROM channel_stats WHERE site_id = ? ORDER BY historical DESC', site.id),
      insights: parseJson(site.insights, []),
      ga4_property: site.ga4_property,
      gsc_property: site.gsc_property,
    };
  }));
  r.patch('/sites/:id/channels/:channel', h((req) => {
    const site = mustSite(id(req));
    const paused = req.body?.paused ? 1 : 0;
    q.run(`INSERT INTO channel_stats (site_id, channel, paused, pause_reason, manual_override, updated_at) VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(site_id, channel) DO UPDATE SET paused = excluded.paused, pause_reason = excluded.pause_reason, manual_override = 1, updated_at = excluded.updated_at`,
    site.id, req.params.channel, paused, paused ? 'Paused by user' : null, now());
  }));

  // Campaigns: their own AI budget, action limit, pages and dates.
  r.get('/sites/:id/campaigns', h((req) => q.all('SELECT * FROM campaigns WHERE site_id = ? ORDER BY id DESC', mustSite(id(req)).id).map(campaignOut)));
  r.post('/sites/:id/campaigns', h((req) => campaignOut(q.get('SELECT * FROM campaigns WHERE id = ?', saveCampaign(mustSite(id(req)).id, req.body || {})))));
  r.patch('/sites/:id/campaigns/:cid', h((req) => {
    const sid = mustSite(id(req)).id;
    const cid = Number(req.params.cid);
    const cur = q.get('SELECT * FROM campaigns WHERE id = ? AND site_id = ?', cid, sid);
    if (!cur) throw bad('Campaign not found', 404);
    const merged = { ...cur, pages: parseJson(cur.pages, []), ...(req.body || {}) };
    return campaignOut(q.get('SELECT * FROM campaigns WHERE id = ?', saveCampaign(sid, merged, cid)));
  }));
  r.get('/sites/:id/backlinks', h((req) => q.all('SELECT * FROM backlinks WHERE site_id = ? ORDER BY last_checked DESC', mustSite(id(req)).id)));
  r.get('/sites/:id/mentions', h((req) => q.all('SELECT * FROM mentions WHERE site_id = ? ORDER BY COALESCE(published_at, found_at) DESC LIMIT 300', mustSite(id(req)).id).map((m) => ({ ...m, engagement: parseJson(m.engagement, {}) }))));

  // ---------- integrations
  r.get('/integrations', h(() => ({
    catalog: connectorCatalog(),
    configured: listIntegrations(),
    env: Object.fromEntries(['anthropic', 'openai', 'perplexity', 'brave', 'github'].map((c) => [c, loadIntegration(c)?.status === 'env'])),
    google_redirect_uri: `${config.publicUrl}/api/oauth/google/callback`,
  })));
  r.post('/integrations', h((req) => {
    const b = req.body || {};
    const def = CONNECTORS[b.connector];
    if (!def) throw bad('Unknown connector');
    const values = { ...(b.values || {}) };
    for (const f of def.fields) if (f.generate === 'hex32' && !values[f.key] && !b.id) values[f.key] = randomToken(24).replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);
    // Service URLs receive this integration's credentials: HTTPS only, unless the owner marks the
    // integration as self-hosted on a private network.
    const prev = b.id ? loadIntegration(b.connector, Number(b.id))?.config || {} : {};
    const allowPrivate = (values.allowPrivate ?? prev.allowPrivate) === true;
    for (const f of def.fields) {
      if (f.type !== 'url' || !values[f.key]) continue;
      let u;
      try {
        u = new URL(values[f.key]);
      } catch {
        throw bad(`${f.label} is not a valid URL`);
      }
      if (u.protocol !== 'https:' && !(allowPrivate && u.protocol === 'http:')) throw bad(`${f.label} must start with https:// (tick "self-hosted on a private network" for a local server)`);
    }
    const iid = saveIntegration({ id: b.id, connector: b.connector, label: b.label, values });
    logger('integrations').info(`${def.name} integration ${b.id ? 'updated' : 'added'}`);
    return { id: iid };
  }));
  r.delete('/integrations/:id', h((req) => deleteIntegration(id(req))));
  r.post('/integrations/:id/test', h(async (req) => {
    const row = q.get('SELECT connector FROM integrations WHERE id = ?', id(req));
    if (!row) throw bad('Integration not found', 404);
    const integ = loadIntegration(row.connector, id(req));
    try {
      const detail = await CONNECTORS[row.connector].test(integ.config, integ);
      setIntegrationStatus(integ.id, 'ok');
      // Own social accounts: record the real follower count, which discovery uses as reach.
      if (CONNECTORS[row.connector].followers) {
        try {
          const n = await CONNECTORS[row.connector].followers(integ.config);
          const cur = q.get('SELECT public FROM integrations WHERE id = ?', integ.id);
          q.run('UPDATE integrations SET public = ? WHERE id = ?', JSON.stringify({ ...parseJson(cur?.public, {}), followers: n, followers_at: now() }), integ.id);
          return { ok: true, detail: `${detail} · ${n} followers` };
        } catch (err) {
          return { ok: true, detail: `${detail} (follower count unavailable: ${err.message})` };
        }
      }
      return { ok: true, detail };
    } catch (err) {
      setIntegrationStatus(integ.id, 'error', err.message);
      return { ok: false, detail: err.message };
    }
  }));
  r.post('/integrations/:id/oauth', h((req) => {
    const integ = loadIntegration('google', id(req));
    if (!integ) throw bad('Google integration not found', 404);
    const state = randomToken(24);
    q.run('INSERT INTO oauth_states (state, connector, integration_id, created_at) VALUES (?, ?, ?, ?)', state, 'google', integ.id, now());
    return { url: CONNECTORS.google.authUrl(integ.config, state) };
  }));
  r.get('/google/properties', h(async () => {
    const integ = loadIntegration('google');
    if (!integ?.config?.refreshToken) return { connected: false, gsc: [], ga4: [] };
    const [gsc, ga4] = await Promise.all([CONNECTORS.google.listGscSites(integ), CONNECTORS.google.listGa4Properties(integ)]);
    return { connected: true, gsc, ga4 };
  }));

  // ---------- settings & controls
  r.get('/settings', h(() => getSettings()));
  r.put('/settings', h((req) => {
    const patch = { ...(req.body || {}) };
    delete patch.kill_switch;
    const password = patch.confirm_password;
    delete patch.confirm_password;
    // Loosening a safety limit needs the admin password again, not only a live session.
    let risky;
    try {
      risky = riskyChanges(patch);
    } catch (err) {
      if (!err.status) err.status = 400;
      throw err;
    }
    if (risky.length) {
      if (!password) throw Object.assign(new Error(`Confirm with your password: ${risky.join('; ')}`), { status: 403, needs_password: true, changes: risky });
      confirmPassword(req, password);
    }
    let out;
    try {
      out = updateSettings(patch);
    } catch (err) {
      // Validation failures are the caller's input, not a server fault.
      if (!err.status) err.status = 400;
      throw err;
    }
    logger('settings').info(`Settings updated: ${Object.keys(patch).join(', ')}${risky.length ? ` (confirmed: ${risky.join('; ')})` : ''}`);
    return out;
  }));
  r.post('/kill-switch', h((req) => {
    const on = Boolean(req.body?.on);
    updateSettings({ kill_switch: on });
    if (on) bus.emit('kill');
    emit('kill_switch', { on });
    logger('controls')[on ? 'warn' : 'info'](on ? 'EMERGENCY STOP activated — all jobs halted, in-flight work aborted' : 'Emergency stop released — processing resumed');
    return { kill_switch: on };
  }));

  // ---------- operations
  r.get('/ops/health', h(() => operationalStatus()));
  // Logical backup of every table (credentials stay encrypted; sessions and the stored
  // master key are excluded). Restore it into an empty instance with scripts/restore.mjs.
  r.get('/ops/backups', h(() => backupStatus()));
  r.post('/ops/backups/run', h(() => {
    const st = backupStatus();
    if (!st.key_set) throw bad('Set GP_BACKUP_KEY (32+ characters) first');
    if (!st.stores.length) throw bad(st.store_error || 'No backup destination is configured');
    return enqueue('backup', {}, { dedupeKey: 'backup', maxAttempts: 1, priority: 10 });
  }));
  r.get('/ops/backup', (req, res, next) => {
    try {
      const snap = exportSnapshot();
      res.setHeader('content-disposition', `attachment; filename="growthpilot-backup-${snap.created_at.slice(0, 10)}.json"`);
      res.setHeader('cache-control', 'no-store');
      res.json(snap);
    } catch (err) {
      next(err);
    }
  });
  r.get('/jobs', h((req) => {
    const st = req.query.status ? String(req.query.status).split(',') : ['queued', 'running', 'dead'];
    return { stats: queueStats(), jobs: q.all(`SELECT * FROM jobs WHERE status IN (${st.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 200`, ...st).map((j) => ({ ...j, payload: parseJson(j.payload, {}), result: parseJson(j.result, null) })) };
  }));
  r.post('/jobs/:id/retry', h((req) => retryJob(id(req))));
  r.post('/jobs/:id/cancel', h((req) => cancelJob(id(req))));
  r.get('/logs', h((req) => {
    const where = [];
    const params = [];
    if (req.query.level) {
      const lv = String(req.query.level).split(',');
      where.push(`level IN (${lv.map(() => '?').join(',')})`);
      params.push(...lv);
    }
    if (req.query.site_id) {
      where.push('site_id = ?');
      params.push(Number(req.query.site_id));
    }
    if (req.query.q) {
      where.push('(message LIKE ? OR scope LIKE ?)');
      params.push(`%${req.query.q}%`, `%${req.query.q}%`);
    }
    if (req.query.before) {
      where.push('id < ?');
      params.push(Number(req.query.before));
    }
    return q.all(`SELECT * FROM logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 200`, ...params).map((l) => ({ ...l, data: parseJson(l.data, null) }));
  }));
  r.get('/usage', h(() => q.all(`SELECT substr(ts, 1, 10) AS date, provider, model, purpose, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_usd) AS cost_usd FROM llm_usage WHERE ts > ? GROUP BY date, provider, model, purpose ORDER BY date DESC`, new Date(Date.now() - 30 * 86400_000).toISOString())));

  r.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return r;
}
