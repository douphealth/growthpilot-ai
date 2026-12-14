import {test} from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test';
const {openDb,closeDb,q}=await import('../server/db.js');
const {matchedBenchmark}=await import('../server/engine/benchmarks.js');
const {modelForPurpose}=await import('../server/llm/index.js');
const {exportSnapshot,importSnapshot}=await import('../server/engine/backup.js');
test('matched visibility cohorts ignore unmatched prompts, mixed models and incomplete runs',()=>{
 const run=(date,prompt,cited,extra={})=>({created_at:date+'T12:00:00Z',provider:'a',model:'m1',prompt_hash:prompt,params:JSON.stringify({tool:'web',web_search:true,samples:2}),samples:2,cited,error:null,...extra});
 const rows=[run('2026-01-05','x',0),run('2026-01-21','x',2),run('2026-01-05','y',2),run('2026-01-22','z',2),run('2026-01-21','x',0,{samples:1}),run('2026-01-21','x',0,{error:'partial'}),run('2026-01-21','x',0,{model:'m2'})];
 const b=matchedBenchmark(rows,{nowMs:Date.parse('2026-01-29T00:00:00Z')});
 assert.equal(b.matched_strata,1);assert.equal(b.by_provider[0].delta,1);assert.equal(b.by_provider[0].matched_prompts,1);
});
test('purpose routing inherits existing defaults',()=>{
 const s={model:'main',analysis_model:'cheap',content_model:''};
 assert.equal(modelForPurpose(s,'analysis'),'cheap');assert.equal(modelForPurpose(s,'content'),'main');assert.equal(modelForPurpose(s,'visibility'),'main');
});
test('restore rejects unknown columns without partially importing data',()=>{
 openDb(':memory:');try{
 const snap=exportSnapshot();
 snap.tables.sites=[{id:1,url:'https://example.com/',domain:'example.com',invalid_column:'x'}];
 assert.throws(()=>importSnapshot(snap),/Unexpected backup column/);
 assert.equal(q.get('SELECT COUNT(*) AS n FROM sites').n,0);
 }finally{closeDb();}
});
