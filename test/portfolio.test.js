import {test} from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV='test';
const {openDb,closeDb,q}=await import('../server/db.js');
const {addSites}=await import('../server/engine/analyze.js');
const {PORTFOLIO,ensurePortfolio,portfolioBatch,portfolioMetrics}=await import('../server/engine/portfolio.js');
test('portfolio bootstrap preserves canonical aliases and user settings and does not queue work',()=>{
  openDb(':memory:');try{
    assert.equal(ensurePortfolio('off'),0);
    const [old]=addSites(['http://www.gearuptofit.com/']);
    q.run('UPDATE sites SET name=?,gsc_property=? WHERE id=?','Existing name','sc-domain:gearuptofit.com',old.id);
    assert.equal(PORTFOLIO.length,21);
    assert.equal(ensurePortfolio('alexios'),20);
    assert.equal(q.get('SELECT COUNT(*) AS n FROM sites').n,21);
    assert.equal(q.get('SELECT name FROM sites WHERE id=?',old.id).name,'Existing name');
    assert.equal(q.get('SELECT COUNT(*) AS n FROM jobs').n,0);
    assert.equal(q.get('SELECT COUNT(*) AS n FROM sites WHERE autopilot=1').n,0);
    const victim=q.get('SELECT id FROM sites WHERE id!=? LIMIT 1',old.id);
    q.run('DELETE FROM sites WHERE id=?',victim.id);
    assert.equal(ensurePortfolio('alexios'),0);
    assert.equal(q.get('SELECT COUNT(*) AS n FROM sites').n,20);
    assert.equal(addSites(['https://new.example.com/'])[0].created,true);
  }finally{closeDb();}
});
test('portfolio batch validates atomically, deduplicates and targets selected sites only',()=>{
  openDb(':memory:');try{
    const [a,b,c]=addSites(['a.example.com','b.example.com','c.example.com']);
    assert.throws(()=>portfolioBatch([a.id,99999],'scan'),/no longer exists/);
    assert.equal(q.get('SELECT COUNT(*) AS n FROM jobs').n,0);
    assert.throws(()=>portfolioBatch([],'scan'),/Select/);
    portfolioBatch([a.id,a.id,b.id],'scan');portfolioBatch([a.id,b.id],'scan');
    assert.equal(q.get("SELECT COUNT(*) AS n FROM jobs WHERE type='portfolio_scan'").n,2);
    assert.equal(q.get('SELECT COUNT(*) AS n FROM jobs WHERE site_id=?',c.id).n,0);
    portfolioBatch([b.id],'start');assert.equal(q.get('SELECT autopilot FROM sites WHERE id=?',b.id).autopilot,1);
    assert.equal(q.get('SELECT autopilot FROM sites WHERE id=?',a.id).autopilot,0);
    portfolioBatch([b.id],'pause');assert.equal(q.get('SELECT autopilot FROM sites WHERE id=?',b.id).autopilot,0);
    portfolioBatch([a.id],'measure');
    assert.equal(q.get("SELECT COUNT(*) AS n FROM jobs WHERE type IN ('monitor_site','visibility_run')").n,2);
    assert.equal(q.get('SELECT COUNT(*) AS n FROM actions').n,0);
    assert.equal(portfolioMetrics().sites[0].search,null);assert.equal(portfolioMetrics().sites[0].ai,null);
  }finally{closeDb();}
});
