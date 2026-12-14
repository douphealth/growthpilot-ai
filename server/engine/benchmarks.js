import { q,parseJson } from '../db.js';
const DAY=86400000;
export function matchedBenchmark(rows,{nowMs=Date.now(),days=14}={}){
  const cut=Date.parse(new Date(nowMs).toISOString().slice(0,10));
  const split=cut-days*DAY, start=split-days*DAY;
  const old=new Map(),recent=new Map();
  for(const r of rows){
    const t=Date.parse(r.created_at),p=parseJson(r.params,{});
    if(!r.prompt_hash||!r.model||!p.tool||!p.web_search||r.error||!Number.isInteger(r.samples)||r.samples<1||r.samples!==p.samples||r.cited<0||r.cited>r.samples||t<start||t>=cut)continue;
    const responses=parseJson(r.responses,[]);
    if(responses.length&&responses.some(x=>x.model!==r.model))continue;
    const key=JSON.stringify([r.provider,r.model,r.prompt_hash,p.tool,p.samples]);
    const into=t<split?old:recent;
    const v=into.get(key)||{samples:0,cited:0};
    v.samples+=r.samples;v.cited+=r.cited;into.set(key,v);
  }
  const groups=new Map();
  let matched=0;
  for(const [key,b] of old){
    const a=recent.get(key);if(!a)continue;matched++;
    const [provider,model,,tool,samples]=JSON.parse(key),k=JSON.stringify([provider,model,tool,samples]);
    const g=groups.get(k)||{provider,model,tool,samples_per_run:samples,matched_prompts:0,baseline_samples:0,current_samples:0,baseline_rate:0,current_rate:0};
    g.matched_prompts++;g.baseline_samples+=b.samples;g.current_samples+=a.samples;g.baseline_rate+=b.cited/b.samples;g.current_rate+=a.cited/a.samples;groups.set(k,g);
  }
  return {matched_strata:matched,baseline_only:old.size-matched,current_only:recent.size-matched,baseline_from:new Date(start).toISOString().slice(0,10),current_from:new Date(split).toISOString().slice(0,10),through:new Date(cut-DAY).toISOString().slice(0,10),by_provider:[...groups.values()].map(g=>({...g,baseline_rate:g.baseline_rate/g.matched_prompts,current_rate:g.current_rate/g.matched_prompts,delta:(g.current_rate-g.baseline_rate)/g.matched_prompts})),method:'Equal-weighted matching prompt hash/provider/model/tool/sample configuration; descriptive API sample comparison, not causal lift.'};
}
export function visibilityBenchmark(siteId){
  const from=new Date(Date.now()-30*DAY).toISOString();
  return matchedBenchmark(q.all('SELECT provider,model,prompt_hash,params,samples,cited,error,created_at,responses FROM visibility_runs WHERE site_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 5000',siteId,from));
}
