import crypto from 'node:crypto';
import { q, now } from '../db.js';
import { getSettings } from '../settings.js';

/**
 * Holdout test of promotion's effect on organic search.
 *
 * Each page that Autopilot would promote (never the home page) is assigned once, by a stable
 * hash, to "treatment" or "holdout". Autopilot leaves holdout pages alone. After the test
 * window, the change in Search Console clicks of treated pages (window before vs after their
 * first verified promotion) is compared with the change of holdout pages over the same dates.
 * The difference is the measured lift, reported with a 95% interval, or "insufficient" until
 * both groups have enough pages and complete data. A holdout page that is promoted anyway (by
 * hand) is marked contaminated and left out.
 */
const norm = (u) => {
  try {
    const x = new URL(u);
    x.hash = '';
    x.search = '';
    return x.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
};
const isHome = (page, site) => norm(page) === norm(site.url);

export function experimentActive(site) {
  const share = getSettings().experiments?.holdout_share ?? 0;
  return Boolean(site?.gsc_property) && share > 0;
}

/** The page's cohort, assigned on first sight; null when the page is not in the test. */
export function cohortOf(site, page) {
  const p = norm(page);
  if (!p || !experimentActive(site) || isHome(p, site)) return null;
  const row = q.get('SELECT cohort FROM page_cohorts WHERE site_id = ? AND page = ?', site.id, p);
  if (row) return row.cohort;
  const share = getSettings().experiments.holdout_share;
  const h = crypto.createHash('sha256').update(`${site.id}|${p}`).digest().readUInt32BE(0) / 2 ** 32;
  const cohort = h < share ? 'holdout' : 'treatment';
  q.run('INSERT OR IGNORE INTO page_cohorts (site_id, page, cohort, assigned_at) VALUES (?, ?, ?, ?)', site.id, p, cohort, now());
  return q.get('SELECT cohort FROM page_cohorts WHERE site_id = ? AND page = ?', site.id, p).cohort;
}

/** The page an opportunity promotes: its matched page, else the site's URL. */
export function targetPageOf(o, site) {
  try {
    return JSON.parse(o.details || '{}').target_page || site.url;
  } catch {
    return site.url;
  }
}

/** Records a verified promotion of a page: starts its "after" window, or spoils a holdout. */
export function markTreated(siteId, page) {
  const p = norm(page);
  if (!p) return;
  const ts = now();
  q.run(`UPDATE page_cohorts SET first_treated_at = COALESCE(first_treated_at, ?) WHERE site_id = ? AND page = ? AND cohort = 'treatment'`, ts, siteId, p);
  q.run(`UPDATE page_cohorts SET contaminated = 1 WHERE site_id = ? AND page = ? AND cohort = 'holdout'`, siteId, p);
}

const DAY = 86400_000;
const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);
function clicks(siteId, page, fromMs, toMs) {
  return q.get('SELECT COALESCE(SUM(clicks), 0) AS c, COUNT(*) AS days FROM page_clicks WHERE site_id = ? AND page = ? AND date >= ? AND date < ?', siteId, page, dayStr(fromMs), dayStr(toMs));
}
function meanVar(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length - 1);
  return { m, v };
}

export function liftReport(siteId, nowMs = Date.now()) {
  const site = q.get('SELECT * FROM sites WHERE id = ?', siteId);
  const cfg = getSettings().experiments || {};
  const W = (cfg.window_days || 28) * DAY;
  const minN = cfg.min_pages_per_arm || 8;
  const pages = q.all('SELECT * FROM page_cohorts WHERE site_id = ? AND contaminated = 0', siteId);
  const base = {
    active: experimentActive(site), holdout_share: cfg.holdout_share ?? 0, window_days: W / DAY,
    pages: { treatment: pages.filter((p) => p.cohort === 'treatment').length, holdout: pages.filter((p) => p.cohort === 'holdout').length },
  };
  if (!base.active) return { ...base, status: 'off', reason: site?.gsc_property ? 'Holdout share is 0' : 'Needs a Search Console property' };
  // Treated pages whose "after" window is complete; Search Console data lags ~3 days.
  const lastData = q.get('SELECT MAX(date) AS d FROM page_clicks WHERE site_id = ?', siteId)?.d;
  const dataEnd = lastData ? Date.parse(lastData) + DAY : 0;
  const treated = pages.filter((p) => p.cohort === 'treatment' && p.first_treated_at && Date.parse(p.first_treated_at) + W <= Math.min(nowMs, dataEnd));
  const holdout = pages.filter((p) => p.cohort === 'holdout');
  const logRatio = (page, t0) => {
    const pre = clicks(siteId, page, t0 - W, t0);
    const post = clicks(siteId, page, t0, t0 + W);
    return Math.log((post.c + 1) / (pre.c + 1));
  };
  const out = { ...base, treated_measurable: treated.length };
  if (treated.length < minN || holdout.length < minN) {
    return { ...out, status: 'insufficient', reason: `Needs ${minN} pages in each group with a complete ${W / DAY}-day window (treated: ${treated.length}, holdout: ${holdout.length})` };
  }
  // Holdout pages are compared over the same dates as each treated page.
  const tr = [];
  const ho = [];
  for (const p of treated) {
    const t0 = Date.parse(p.first_treated_at);
    tr.push(logRatio(p.page, t0));
    ho.push(holdout.reduce((a, h) => a + logRatio(h.page, t0), 0) / holdout.length);
  }
  const holdoutOwn = holdout.map((h) => logRatio(h.page, treated.reduce((a, p) => a + Date.parse(p.first_treated_at), 0) / treated.length));
  const a = meanVar(tr);
  const b = meanVar(holdoutOwn);
  const diff = a.m - meanVar(ho).m;
  const se = Math.sqrt(a.v / tr.length + b.v / holdoutOwn.length);
  const pct = (x) => Math.round((Math.exp(x) - 1) * 1000) / 10;
  return {
    ...out, status: 'measured', n_treated: tr.length, n_holdout: holdout.length,
    lift_pct: pct(diff), ci95_pct: [pct(diff - 1.96 * se), pct(diff + 1.96 * se)],
    significant: diff - 1.96 * se > 0 || diff + 1.96 * se < 0,
    method: `Change in Search Console clicks, ${W / DAY} days before vs after the first verified promotion, treated pages minus holdout pages over the same dates`,
  };
}

/** Stores daily clicks per page from a Search Console [date, page] report; drops days older than 180. */
export function storePageClicks(siteId, rows) {
  for (const r of rows) {
    const p = norm(r.keys[1]);
    if (p) q.run(`INSERT INTO page_clicks (site_id, page, date, clicks, impressions) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site_id, page, date) DO UPDATE SET clicks = excluded.clicks, impressions = excluded.impressions`, siteId, p, r.keys[0], r.clicks, r.impressions);
  }
  q.run('DELETE FROM page_clicks WHERE site_id = ? AND date < ?', siteId, dayStr(Date.now() - 180 * DAY));
}
