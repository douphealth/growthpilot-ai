import { q, now, parseJson } from '../db.js';

/**
 * Campaigns: a named push for a site, or for some of its pages, with its own limits on AI
 * spend and on the number of actions, and an optional date range. An opportunity belongs to
 * the most specific active campaign whose pages include the page it promotes (a campaign with
 * no pages covers the whole site). Limits are hard: work beyond them is refused, not queued.
 */
export class CampaignLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CampaignLimitError';
    this.permanent = true;
  }
}

const norm = (u) => String(u || '').replace(/[?#].*$/, '').replace(/\/$/, '');

export function activeCampaigns(siteId, atMs = Date.now()) {
  const at = new Date(atMs).toISOString();
  return q.all(`SELECT * FROM campaigns WHERE site_id = ? AND status = 'active' AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?)`, siteId, at, at)
    .map((c) => ({ ...c, pages: parseJson(c.pages, []) }));
}

/** The campaign an opportunity counts against, or null. */
export function campaignFor(o) {
  if (!o) return null;
  const page = norm(parseJson(o.details, {}).target_page || q.get('SELECT url FROM sites WHERE id = ?', o.site_id)?.url);
  const list = activeCampaigns(o.site_id);
  return list.find((c) => c.pages.length && c.pages.map(norm).includes(page)) || list.find((c) => !c.pages.length) || null;
}

/** AI spend committed to a campaign (reservations at their estimate, settled calls at cost). */
export function campaignSpend(campaignId) {
  return q.get(`SELECT COALESCE(SUM(CASE WHEN status IN ('reserved', 'expired', 'unreconciled') THEN estimate_usd ELSE cost_usd END), 0) AS s
    FROM llm_usage WHERE campaign_id = ? AND status != 'released'`, campaignId).s;
}

export function campaignActions(campaignId) {
  return q.get(`SELECT COUNT(*) AS n FROM actions WHERE campaign_id = ? AND status NOT IN ('cancelled', 'rejected')`, campaignId).n;
}

/** Throws when one more action would exceed the campaign's action limit. Call inside the creating transaction. */
export function assertActionRoom(c) {
  if (c?.max_actions != null && campaignActions(c.id) >= c.max_actions) throw new CampaignLimitError(`Campaign "${c.name}" has reached its limit of ${c.max_actions} actions`);
}

/** Throws when reserving `estimate` more AI spend would exceed the campaign's budget. Call inside the reserving transaction. */
export function assertSpendRoom(campaignId, estimate) {
  if (!campaignId) return;
  const c = q.get('SELECT * FROM campaigns WHERE id = ?', campaignId);
  if (c?.ai_budget_usd != null && campaignSpend(campaignId) + estimate > c.ai_budget_usd) {
    throw new CampaignLimitError(`Campaign "${c.name}" would exceed its AI budget of ${c.ai_budget_usd} USD`);
  }
}

export function campaignOut(c) {
  return { ...c, pages: Array.isArray(c.pages) ? c.pages : parseJson(c.pages, []), spent_usd: Math.round(campaignSpend(c.id) * 100) / 100, actions: campaignActions(c.id) };
}

export function saveCampaign(siteId, body, id = null) {
  const name = String(body.name || '').trim().slice(0, 120);
  if (!name) throw Object.assign(new Error('A campaign needs a name'), { status: 400 });
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const budget = num(body.ai_budget_usd);
  const max = num(body.max_actions);
  if (budget != null && !(budget >= 0)) throw Object.assign(new Error('AI budget must be 0 or more'), { status: 400 });
  if (max != null && !(Number.isInteger(max) && max >= 0)) throw Object.assign(new Error('Action limit must be a whole number'), { status: 400 });
  const pages = (Array.isArray(body.pages) ? body.pages : String(body.pages || '').split(/\s+/)).map((p) => String(p).trim()).filter(Boolean);
  for (const p of pages) {
    try { new URL(p); } catch { throw Object.assign(new Error(`Not a URL: ${p}`), { status: 400 }); }
  }
  const status = ['active', 'paused', 'done'].includes(body.status) ? body.status : 'active';
  // A bare date runs from the start of its first day to the end of its last day (UTC).
  const dateOf = (v, end) => (!v ? null : /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T${end ? '23:59:59.999' : '00:00:00.000'}Z` : new Date(v).toISOString());
  const fields = [name, JSON.stringify(pages), budget, max, dateOf(body.starts_at, false), dateOf(body.ends_at, true), status, now()];
  if (id) {
    const r = q.run('UPDATE campaigns SET name = ?, pages = ?, ai_budget_usd = ?, max_actions = ?, starts_at = ?, ends_at = ?, status = ?, updated_at = ? WHERE id = ? AND site_id = ?', ...fields, id, siteId);
    if (!r.changes) throw Object.assign(new Error('Campaign not found'), { status: 404 });
    return id;
  }
  return Number(q.run('INSERT INTO campaigns (name, pages, ai_budget_usd, max_actions, starts_at, ends_at, status, updated_at, site_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ...fields, siteId, now()).lastInsertRowid);
}
