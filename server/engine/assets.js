import { q, tx, now } from '../db.js';
import { canonicalUrl, domainOf } from '../lib/text.js';
import { loadIntegration } from '../integrations.js';
import { CONNECTORS } from '../connectors/index.js';

const DAY_MS=86400000;
export const MAX_INSPECTIONS_PER_PROPERTY_DAY=20;
const error=(msg)=>Object.assign(new Error(msg),{permanent:true});
function validUrl(site, raw) {
  try {
    const u=new URL(raw);
    if (!/^https?:$/.test(u.protocol)||u.username||u.password||domainOf(u.href)!==site.domain) return null;
    u.hash='';
    for (const k of [...u.searchParams.keys()]) if (/^utm_|^(gclid|fbclid|dclid|msclkid)$/i.test(k)) u.searchParams.delete(k);
    return u.href;
  } catch {return null;}
}
export function ensureAsset(siteId, raw, source='target') {
  const site=q.get('SELECT id,domain FROM sites WHERE id=?',siteId);
  const url=site&&validUrl(site,raw);
  const key=url&&canonicalUrl(url);
  if (!key) return null;
  q.run('INSERT INTO url_assets(site_id,url_key,url,source,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(site_id,url_key) DO NOTHING',siteId,key,url,source,now());
  return q.get('SELECT * FROM url_assets WHERE site_id=? AND url_key=?',siteId,key);
}
// Query/page evidence is a lower bound from returned GSC rows, not complete page totals.
export function refreshAssetRegistry(siteId) {
  const site=q.get('SELECT * FROM sites WHERE id=?',siteId);
  if (!site) return {assets:0};
  return tx(()=>{
    ensureAsset(siteId,site.url,'submitted');
    if (!site.gsc_property) return {assets:q.get('SELECT COUNT(*) AS n FROM url_assets WHERE site_id=?',siteId).n};
    const rows=q.all('SELECT page,SUM(clicks) AS clicks,SUM(impressions) AS impressions,MIN(start_date) AS start,MAX(end_date) AS end FROM search_queries WHERE site_id=? GROUP BY page ORDER BY impressions DESC,page LIMIT 5000',siteId);
    q.run('UPDATE url_assets SET query_clicks=NULL,query_impressions=NULL,demand_from=NULL,demand_through=NULL,demand_property=NULL WHERE site_id=?',siteId);
    const seen=new Set();
    for(const row of rows){
      const asset=ensureAsset(siteId,row.page,'search-console');
      if(!asset||seen.has(asset.id))continue;
      seen.add(asset.id);
      // Alias rows are not summed: keep the strongest returned URL rather than double count.
      q.run('UPDATE url_assets SET query_clicks=?,query_impressions=?,demand_from=?,demand_through=?,demand_property=?,updated_at=? WHERE id=?',row.clicks,row.impressions,row.start,row.end,site.gsc_property,now(),asset.id);
    }
    return {assets:q.get('SELECT COUNT(*) AS n FROM url_assets WHERE site_id=?',siteId).n,demand_assets:seen.size};
  });
}
function mission(assetId,kind,reason) {
  const ts=now();
  if (!reason) {
    q.run("UPDATE asset_missions SET status='resolved',updated_at=? WHERE asset_id=? AND kind=? AND status='open'",ts,assetId,kind);
    return;
  }
  q.run("INSERT INTO asset_missions(asset_id,kind,owner,status,reason,opened_at,updated_at) VALUES (?,?,'index-engine','open',?,?,?) ON CONFLICT(asset_id,kind) DO UPDATE SET status='open',reason=excluded.reason,updated_at=excluded.updated_at,opened_at=CASE WHEN asset_missions.status='resolved' THEN excluded.opened_at ELSE asset_missions.opened_at END",assetId,kind,reason.slice(0,500),ts,ts);
}
export function recordTargetEvidence(siteId,raw,result,checkedAt=now()) {
  if(!siteId)return;
  tx(()=>{
    const asset=ensureAsset(siteId,raw);
    if(!asset)return;
    // A cached result cannot move the timestamp of evidence forward.
    if(asset.checked_at&&asset.checked_at>checkedAt)return;
    const referralReady=result.referral_allowed??result.allowed;
    const issue=referralReady?(result.indexability==='noindex'?'Review intentional noindex before any indexing action':result.indexability==='alternate_canonical'?'Review alternate canonical before any indexing action':null):result.reason||'Target not ready';
    q.run('UPDATE url_assets SET checked_at=?,http_state=?,http_reason=?,indexability=?,checked_url=?,updated_at=? WHERE id=?',checkedAt,referralReady?'ready':'held',issue,result.indexability||'unknown',result.checked_url||null,now(),asset.id);
    mission(asset.id,'target_readiness',issue);
  });
}
export function propertyContains(property,url){
  try{
    const u=new URL(url);
    if(property?.startsWith('sc-domain:')){
      const d=property.slice(10).toLowerCase();
      return !!d&&(u.hostname.toLowerCase()===d||u.hostname.toLowerCase().endsWith('.'+d));
    }
    const p=new URL(property);
    return u.origin===p.origin&&u.href.startsWith(p.href.endsWith('/')?p.href:p.href+'/');
  }catch{return false;}
}
export function reserveInspection(property,day=now().slice(0,10)){
  return tx(()=>{
    q.run('INSERT INTO inspection_quota(property,day,attempts) VALUES (?,?,0) ON CONFLICT(property,day) DO NOTHING',property,day);
    return q.run('UPDATE inspection_quota SET attempts=attempts+1 WHERE property=? AND day=? AND attempts<?',property,day,MAX_INSPECTIONS_PER_PROPERTY_DAY).changes>0;
  });
}
export function assetFor(siteId,assetId){
  const asset=q.get('SELECT * FROM url_assets WHERE id=? AND site_id=?',assetId,siteId);
  if(!asset)throw error('Asset not found');
  return asset;
}
// Google reports its indexed version, not a live URL test. This is explicit operator work;
// routine quota ownership remains with Index Engine. Failed requests consume our local quota.
export async function inspectGoogleAsset(siteId,assetId,{signal}={}){
  const site=q.get('SELECT * FROM sites WHERE id=?',siteId);
  const asset=assetFor(siteId,assetId);
  const property=site?.gsc_property;
  if(!propertyContains(property,asset.url))throw error('The selected Search Console property does not cover this URL');
  const integration=loadIntegration('google');
  if(!integration?.config?.refreshToken)throw error('Connect Google first');
  if(asset.google_property===property&&asset.google_checked_at&&Date.now()-Date.parse(asset.google_checked_at)<DAY_MS)return {cached:true,verdict:asset.google_verdict};
  signal?.throwIfAborted();
  if(!reserveInspection(property))throw error('Local inspection budget reached for this property today');
  const response=await CONNECTORS.google.inspectUrl(integration,property,asset.url,signal);
  signal?.throwIfAborted();
  const r=response?.inspectionResult?.indexStatusResult;
  if(!r||!r.verdict)throw new Error('Google returned no index status');
  const evidence=Object.fromEntries(['verdict','coverageState','robotsTxtState','indexingState','pageFetchState','lastCrawlTime','googleCanonical','userCanonical'].map(k=>[k,r[k]??null]));
  return tx(()=>{
    if(q.get('SELECT gsc_property FROM sites WHERE id=?',siteId)?.gsc_property!==property)throw error('Search Console property changed during inspection');
    const current=assetFor(siteId,assetId);
    if(current.url!==asset.url)throw error('Asset URL changed during inspection');
    q.run('UPDATE url_assets SET google_checked_at=?,google_property=?,google_verdict=?,google_evidence=?,updated_at=? WHERE id=?',now(),property,r.verdict,evidence,now(),asset.id);
    const reason=r.verdict==='PASS'?null:'Review Google indexed-version evidence: '+(r.coverageState||r.verdict);
    mission(asset.id,'google_index',reason);
    return {verdict:r.verdict,evidence};
  });
}
export function assetReport(siteId,{limit=100,offset=0}={}){
  const total=q.get('SELECT COUNT(*) AS n FROM url_assets WHERE site_id=?',siteId).n;
  const assets=q.all('SELECT * FROM url_assets WHERE site_id=? ORDER BY CASE WHEN query_impressions IS NULL THEN 1 ELSE 0 END,query_impressions DESC,id LIMIT ? OFFSET ?',siteId,limit,offset).map(r=>({...r,google_evidence:r.google_evidence?JSON.parse(r.google_evidence):null}));
  const missions=q.all("SELECT m.*,a.url FROM asset_missions m JOIN url_assets a ON a.id=m.asset_id WHERE a.site_id=? AND m.status='open' ORDER BY a.query_impressions DESC,m.updated_at DESC LIMIT 100",siteId);
  return {total,assets,missions,next_offset:offset+assets.length<total?offset+assets.length:null};
}
// A local, explicit handoff for an authenticated operator to submit to Hermes. No fake
// remote run/receipt, and no production writes requested.
export function hermesHandoff(siteId){
  const site=q.get('SELECT domain FROM sites WHERE id=?',siteId);
  if(!site)throw error('Site not found');
  const {missions}=assetReport(siteId);
  const lines=missions.slice(0,10).map(m=>m.url+' — '+m.reason);
  return {mode:'READ_ONLY',sites:[site.domain],objective:('Review these observed URL blockers with Index Engine ownership; validate intent and actual current evidence before suggesting changes. No production writes.\n'+lines.join('\n')).slice(0,4000)};
}
// Never relabel one property's historical rows as another property's measurement.
export function resetPropertyEvidence(siteId,source){
  if(source==='gsc'){
    q.run("DELETE FROM metrics WHERE site_id=? AND source='gsc'",siteId);
    q.run('DELETE FROM search_queries WHERE site_id=?',siteId);
    q.run('UPDATE url_assets SET query_clicks=NULL,query_impressions=NULL,demand_from=NULL,demand_through=NULL,demand_property=NULL,google_checked_at=NULL,google_property=NULL,google_verdict=NULL,google_evidence=NULL WHERE site_id=?',siteId);
    q.run("UPDATE asset_missions SET status='resolved',updated_at=? WHERE kind='google_index' AND asset_id IN (SELECT id FROM url_assets WHERE site_id=?)",now(),siteId);
  }else if(source==='ga4'){
    q.run("DELETE FROM metrics WHERE site_id=? AND source IN ('ga4','ga4_utm','ga4_referral')",siteId);
    q.run('DELETE FROM gp_meta WHERE key=?','ga4_coverage:'+siteId);
    q.run('UPDATE channel_stats SET sessions=0,key_events=0,revenue=0,exposure=0,prior_sessions=0,referral_sessions=0,historical=0.5 WHERE site_id=?',siteId);
  }
}
