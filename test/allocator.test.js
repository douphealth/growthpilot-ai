import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV = 'test';
const { openDb, closeDb, q } = await import('../server/db.js');
const { DEFAULT_SETTINGS } = await import('../server/settings.js');
const { workspaceCapacity, assertWorkspaceCapacity, duePriority, cycleDelay } = await import('../server/engine/allocator.js');
const { classifyTarget } = await import('../server/engine/readiness.js');

test('workspace admission counts all sites and both approved and running work', () => {
  openDb(':memory:');
  try {
    const ts = new Date().toISOString();
    for (const id of [1,2]) q.run('INSERT INTO sites(id,url,domain,created_at,updated_at) VALUES (?,?,?,?,?)',id,'https://s'+id+'.example.com','s'+id+'.example.com',ts,ts);
    for (const [i,site,status] of [[1,1,'pending_approval'],[2,2,'pending_approval'],[3,1,'running'],[4,2,'approved'],[5,2,'manual_todo'],[6,1,'submitted']]) {
      q.run("INSERT INTO actions(site_id,connector,channel,type,mode,status,idempotency_key,created_at,updated_at) VALUES (?,'test','test','publish','approval',?,?,?,?)",site,status,'a'+i,ts,ts);
    }
    const settings = { ...DEFAULT_SETTINGS, autopilot: { ...DEFAULT_SETTINGS.autopilot, max_pending_approvals_workspace:2,max_pending_manual_workspace:2,max_pending_execution_workspace:2 } };
    assert.deepEqual(workspaceCapacity(settings).remaining,{pending_approval:0,manual_todo:1,approved:0});
    assert.throws(()=>assertWorkspaceCapacity('pending_approval',settings),/cap reached/);
    assert.throws(()=>assertWorkspaceCapacity('approved',settings),/cap reached/);
    assert.doesNotThrow(()=>assertWorkspaceCapacity('manual_todo',settings));
    q.run("UPDATE actions SET status='cancelled' WHERE idempotency_key='a1'");
    assert.equal(workspaceCapacity(settings).remaining.pending_approval,1);
  } finally { closeDb(); }
});
test('due-site priority considers opportunity quality but ages low-score work',()=>{
  const t=Date.parse('2026-01-02T00:00:00Z');
  assert.ok(duePriority(90,new Date(t).toISOString(),t)>duePriority(10,new Date(t).toISOString(),t));
  assert.ok(duePriority(10,new Date(t-48*3600000).toISOString(),t)>duePriority(90,new Date(t).toISOString(),t));
  assert.ok(cycleDelay(DEFAULT_SETTINGS.autopilot,{blocked:true,idleCycles:1})<24);
  assert.ok(cycleDelay(DEFAULT_SETTINGS.autopilot,{idleCycles:3})>24);
  assert.equal(cycleDelay(DEFAULT_SETTINGS.autopilot,{created:1,idleCycles:10}),24);
});
test('target readiness separates referral promotion from indexing and blocks unsafe redirects',()=>{
  const url='https://example.com/article';
  const base={url,status:200,contentType:'text/html',canonical:url};
  assert.equal(classifyTarget(url,base,true).allowed,true);
  assert.equal(classifyTarget(url,{...base,robots:'noindex, follow'},true).allowed,false);
  assert.equal(classifyTarget(url,{...base,robotsHeader:'noindex'},false).allowed,true);
  assert.equal(classifyTarget(url,{...base,canonical:'/other'},true).allowed,false);
  assert.equal(classifyTarget(url,{...base,canonical:'https://other.example/article'},false).allowed,false);
  assert.equal(classifyTarget(url,{...base,url:'https://other.example/article'},false).allowed,false);
  assert.equal(classifyTarget(url,{...base,url:'https://example.com/other'},false).allowed,false);
  assert.equal(classifyTarget(url,{...base,status:404},false).allowed,false);
  assert.equal(classifyTarget(url,{...base,contentType:'application/json'},false).allowed,false);
});
