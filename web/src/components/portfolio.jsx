import { useState, useEffect } from 'react';
import { api, go } from '../api.js';
import { Button, Icon, useAction, fmt, cx } from './ui.jsx';
const KEY='growthpilot.portfolio.scope.v1';
function readScope(){try{const x=JSON.parse(localStorage.getItem(KEY));return Array.isArray(x)?x.filter(Number.isSafeInteger):null;}catch{return null;}}
export function usePortfolioScope(sites){
  const [scope,setScope]=useState(readScope);
  useEffect(()=>{const update=()=>setScope(readScope());window.addEventListener('storage',update);window.addEventListener('gp:scope',update);return()=>{window.removeEventListener('storage',update);window.removeEventListener('gp:scope',update);};},[]);
  const selected=(sites||[]).filter(s=>scope===null||scope.includes(s.id));
  const ids=selected.map(s=>s.id);
  function select(next){const value=next===null?null:[...new Set(next)];try{localStorage.setItem(KEY,JSON.stringify(value));window.dispatchEvent(new Event('gp:scope'));}catch{}setScope(value);}
  return {ids,all:scope===null,select,selected};
}
export function PortfolioPicker({sites=[],selection,reload,compact=false}){
  const {ids,all,select}=selection;
  const [expanded,setExpanded]=useState(!compact),[filter,setFilter]=useState(''),[confirm,setConfirm]=useState(false);
  const [busy,run]=useAction();
  const shown=sites.filter(s=>((s.name||'')+' '+s.domain).toLowerCase().includes(filter.toLowerCase()));
  const toggle=id=>select(ids.includes(id)?ids.filter(x=>x!==id):[...ids,id]);
  const act=async action=>{const r=await run(action,()=>api('/sites/batch',{method:'POST',body:{ids,action}}),action==='start'?'Autopilot enabled for selected sites':action==='pause'?'Autopilot paused for selected sites':'Selected work queued');if(r){setConfirm(false);reload?.();}};
  return <section className="rounded-2xl border border-line bg-surface p-4 md:p-5">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><div className="flex items-center gap-2 text-sm font-semibold text-zinc-900"><Icon name="globe"/>Website portfolio</div><div className="mt-1 text-xs text-zinc-500" aria-live="polite">{ids.length} of {sites.length} selected</div></div>
      <div className="flex flex-wrap gap-2"><Button size="sm" onClick={()=>select(null)} disabled={all}>Select all</Button><Button size="sm" onClick={()=>select([])} disabled={!ids.length}>Clear</Button><Button size="sm" onClick={()=>setExpanded(x=>!x)} aria-expanded={expanded}>{expanded?'Hide websites':'Choose websites'}</Button><Button size="sm" onClick={()=>go('/sites?add=1')}><Icon name="plus"/>Add website</Button></div></div>
    {expanded&&<div className="mt-4"><input className="w-full rounded-lg border border-line bg-bg px-3 py-2 text-sm text-zinc-900" aria-label="Find website" placeholder="Search websites…" value={filter} onChange={e=>setFilter(e.target.value)}/><div className="mt-3 grid max-h-72 grid-cols-1 gap-2 overflow-y-auto scroll-thin sm:grid-cols-2 xl:grid-cols-3">{shown.map(s=><label key={s.id} className={cx('flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm',ids.includes(s.id)?'border-accent bg-accent-soft':'border-line bg-bg')}><input type="checkbox" className="size-4 shrink-0 accent-[var(--gp-accent)]" checked={ids.includes(s.id)} onChange={()=>toggle(s.id)}/><span className="min-w-0 flex-1"><span className="block truncate font-medium text-zinc-900">{s.name||s.domain}</span><span className="block truncate text-xs text-zinc-500">{s.domain}</span></span><span className={cx('size-2 shrink-0 rounded-full',s.autopilot?'bg-success':'bg-zinc-400')} title={s.autopilot?'Autopilot on':'Autopilot off'}/></label>)}{!shown.length&&<p className="text-sm text-zinc-500">No matching websites.</p>}</div></div>}
    <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-4"><Button variant="primary" disabled={!ids.length||!!busy} loading={busy==='scan'} onClick={()=>act('scan')}><Icon name="sparkles"/>Find growth opportunities</Button><Button disabled={!ids.length||!!busy} loading={busy==='measure'} onClick={()=>act('measure')}>Measure SEO &amp; AI visibility</Button><Button disabled={!ids.length||!!busy} onClick={()=>setConfirm(x=>!x)}>Enable Autopilot</Button><Button disabled={!ids.length||!!busy} loading={busy==='pause'} onClick={()=>act('pause')}>Pause Autopilot</Button></div>
    {confirm&&<div className="mt-3 rounded-xl border border-line bg-bg p-3 text-sm text-zinc-700">Enable scheduled work for {fmt(ids.length)} selected websites? Publishing follows the existing approval policy and budgets.<div className="mt-3 flex gap-2"><Button variant="primary" disabled={!!busy||!ids.length} loading={busy==='start'} onClick={()=>act('start')}>Confirm enable</Button><Button onClick={()=>setConfirm(false)}>Cancel</Button></div></div>}
    <p className="mt-3 text-xs text-zinc-500">Selection changes scope only. Discovery and measurement do not publish. Pause stops recurring Autopilot cycles, not previously approved publication jobs.</p>
  </section>;
}
