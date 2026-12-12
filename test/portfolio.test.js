import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
Object.assign(process.env, { NODE_ENV: 'test', GP_MASTER_KEY: crypto.randomBytes(32).toString('base64') });
const { openDb, q } = await import('../server/db.js');
const { DEFAULT_SETTINGS, updateSettings, invalidateSettings } = await import('../server/settings.js');
const { rankCandidate, rankSite, comparePlans, portfolioOverview, scheduleDueCycles } = await import('../server/engine/portfolio.js');
const { opportunityExpiryReason } = await import('../server/engine/discover.js');
const { loadValueModel, expectedValue } = await import('../server/engine/value.js');
const { actionLane } = await import('../server/engine/planning.js');
const at = Date.now();
const iso = (days = 0) => new Date(at - days * 86400_000).toISOString();
openDb(':memory:');
invalidateSettings();
const site = (id, patch = {}) => ({ id, domain: `site${id}.test`, name: `Site ${id}`, status: 'ready', autopilot: 1, pending_approvals: 0, pending_manual: 0, next_cycle_at: iso(), created_at: iso(1), ...patch });
const opp = (id, p = {}) => ({ id, channel: 'directory', kind: 'listing', title: 'Relevant directory', score: 80, priority: 80, expected_value: JSON.stringify({ sessions: 10, cost_minutes: 20, confidence: 0.7, basis: 'measured' }), ...p });
const opts = { settings: DEFAULT_SETTINGS, connected: () => true, writer: true, at };

test('portfolio score is comparable across different business units; forecasts remain forecasts', () => {
  const a = rankCandidate(opp(1));
  const b = rankCandidate(opp(2, { expected_value: JSON.stringify({ sessions: 10, cost_minutes: 20, confidence: 0.7, basis: 'measured', unit: 'money', value: 1000 }) }));
  assert.equal(a.score, b.score);
  assert.equal(a.sessions_per_hour, 30);
  assert.equal(a.basis, 'measured_inputs');
  assert.equal(rankCandidate(opp(3, { expected_value: null })).sessions_per_hour, null);
});
test('manual connector mode matches the actual action lane and respects review capacity', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.approval.bluesky = 'manual';
  const o = opp(1, { channel: 'bluesky', kind: 'social' });
  assert.equal(actionLane(o, settings, () => true), 'manual');
  const p = rankSite(site(1, { pending_manual: 15 }), [o], { ...opts, settings });
  assert.equal(p.actionable_count, 0);
  assert.equal(p.reason, 'capacity_limited');
});
test('missing writers are surfaced, and old due cycles are not starved', () => {
  const article = opp(1, { channel: 'devto', kind: 'publish' });
  const blocked = rankSite(site(1), [article], { ...opts, writer: false });
  assert.equal(blocked.reason, 'writer_needed');
  const old = rankSite(site(2, { next_cycle_at: iso(2) }), [], opts);
  const high = rankSite(site(3), [opp(3)], opts);
  assert.ok(comparePlans(old, high) < 0);
});
test('freshness excludes stale opportunities independently of the scoring timestamp', () => {
  assert.ok(opportunityExpiryReason({ ...opp(1), confirmed_at: iso(90), updated_at: iso() }, at));
  assert.equal(opportunityExpiryReason({ ...opp(1), confirmed_at: iso(1) }, at), null);
  assert.ok(opportunityExpiryReason({ channel: 'reddit', signals: JSON.stringify({ageDays:29}), confirmed_at: iso(2) }, at));
});
test('portfolio scheduler actually enqueues high-value due work first, keeps dedupe, and reports missing measurements', () => {
  for (const id of [1,2,3]) q.run('INSERT INTO sites (id,url,domain,status,autopilot,next_cycle_at,created_at,updated_at,ga4_property) VALUES (?,?,?,?,?,?,?,?,?)', id, `https://site${id}.test/`, `site${id}.test`, 'ready', id===3?0:1, iso(), iso(), iso(), 'properties/1');
  for (const [id,score] of [[1,60],[2,95]]) q.run('INSERT INTO opportunities (site_id,channel,kind,title,source,dedupe_key,score,priority,expected_value,discovered_at,updated_at,confirmed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', id, 'directory','listing','Relevant listing','test', `opp${id}`,score,score,opp(id).expected_value,iso(),iso(),iso());
  const ids = scheduleDueCycles(at);
  assert.equal(ids.length,2);
  assert.deepEqual(q.all("SELECT site_id FROM jobs WHERE type = 'autopilot_cycle' ORDER BY id").map(j=>j.site_id),[2,1]);
  assert.equal(scheduleDueCycles(at).length,0);
  q.run("INSERT INTO metrics (site_id,source,metric,dim,date,value,collected_at) VALUES (1,'ga4','sessions','',?,0,?)",iso(2).slice(0,10),iso());
  const p = portfolioOverview(at);
  assert.equal(p.sites.length,3);
  assert.equal(p.sites.find(s=>s.site_id===1).metrics.ga4_sessions.value,0);
  assert.equal(p.sites.find(s=>s.site_id===2).metrics.ga4_sessions,undefined);
  assert.equal(p.sites.find(s=>s.site_id===3).eligible_count,null);
});
test('stale analytics no longer supplies false measured confidence', () => {
  q.run("INSERT INTO metrics (site_id,source,metric,dim,date,value,collected_at) VALUES (2,'ga4','sessions','',?,100,?)",iso(10).slice(0,10),iso());
  const model=loadValueModel(2);
  assert.equal(model.ga4,false);
  const ev=expectedValue(opp(2),{},model,false);
  assert.equal(ev.basis,'prior');
  assert.equal(ev.confidence,0);
  assert.match(ev.evidence,/stale or unavailable/);
});
test('purpose-specific model routing rejects unknown prices and preserves default', () => {
  assert.throws(()=>updateSettings({llm:{routes:{analysis:'unknown-model'}}}),/priced model/);
  const model=Object.keys(DEFAULT_SETTINGS.llm.pricing)[0];
  const s=updateSettings({llm:{routes:{analysis:model}}});
  assert.equal(s.llm.routes.analysis,model);
  assert.equal(s.llm.routes.content,'');
});
