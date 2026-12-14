import {test} from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test';
const {openDb,closeDb,q}=await import('../server/db.js');
const {ensureAsset,refreshAssetRegistry,recordTargetEvidence,assetReport,hermesHandoff,propertyContains,reserveInspection,resetPropertyEvidence,MAX_INSPECTIONS_PER_PROPERTY_DAY}=await import('../server/engine/assets.js');
const {exportSnapshot,importSnapshot}=await import('../server/engine/backup.js');
test('asset evidence is durable, deduplicated and separated from foreign domains and Google status',()=>{
  openDb(':memory:');
  try{
    const ts='2026-01-15T12:00:00Z';
    q.run("INSERT INTO sites(id,url,domain,gsc_property,created_at,updated_at) VALUES(1,'https://example.com/','example.com','sc-domain:example.com',?,?)",ts,ts);
    for(const [query,page,impressions] of [['a','https://example.com/a',10],['b','https://example.com/a',20],['c','https://www.example.com/a/',15],['d','https://other.example/a',1000]])q.run('INSERT INTO search_queries(site_id,query,page,clicks,impressions,start_date,end_date,synced_at) VALUES(1,?,?,1,?,?,?,?)',query,page,impressions,'2026-01-01','2026-01-14',ts);
    assert.deepEqual(refreshAssetRegistry(1),{assets:2,demand_assets:1});
    const a=ensureAsset(1,'https://example.com/a?utm_source=x');
    assert.equal(a.query_impressions,30);
    assert.equal(a.google_verdict,null);
    assert.equal(ensureAsset(1,'https://other.example/'),null);
    recordTargetEvidence(1,a.url,{allowed:false,reason:'HTTP 404'},ts);
    assert.equal(assetReport(1).missions.length,1);
    assert.equal(hermesHandoff(1).mode,'READ_ONLY');
    assert.match(hermesHandoff(1).objective,/HTTP 404/);
    recordTargetEvidence(1,a.url,{allowed:true,indexability:'unknown'},'2026-01-16T12:00:00Z');
    recordTargetEvidence(1,a.url,{allowed:false,reason:'stale'},ts);
    assert.equal(assetReport(1).missions.length,0);
    assert.equal(assetReport(1).assets.find(x=>x.id===a.id).http_state,'ready');
    resetPropertyEvidence(1,'gsc');
    assert.equal(assetReport(1).assets.find(x=>x.id===a.id).query_impressions,null);
    assert.equal(q.get('SELECT COUNT(*) AS n FROM search_queries').n,0);
    const snapshot=exportSnapshot();
    closeDb();openDb(':memory:');importSnapshot(snapshot);
    assert.equal(assetReport(1).total,2);
  }finally{closeDb();}
});
test('URL Inspection property matching and shared quota are bounded',()=>{
  assert.equal(propertyContains('sc-domain:example.com','https://www.example.com/a'),true);
  assert.equal(propertyContains('sc-domain:example.com','https://badexample.com/a'),false);
  assert.equal(propertyContains('https://example.com/blog/','https://example.com/blog/a'),true);
  assert.equal(propertyContains('https://example.com/blog/','https://example.com/blogger/a'),false);
  openDb(':memory:');try{
    for(let i=0;i<MAX_INSPECTIONS_PER_PROPERTY_DAY;i++)assert.equal(reserveInspection('sc-domain:example.com','2026-01-01'),true);
    assert.equal(reserveInspection('sc-domain:example.com','2026-01-01'),false);
    assert.equal(reserveInspection('sc-domain:example.com','2026-01-02'),true);
  }finally{closeDb();}
});
