import { useApi,go } from '../api.js';
import { Card,Stat,Badge,Icon,Button,PageSkeleton,Callout,timeAgo,fmt,usd,cx } from '../components/ui.jsx';
import { PortfolioPicker,usePortfolioScope } from '../components/portfolio.jsx';
const LEVEL_TONE = { info: 'blue', warn: 'amber', error: 'red', debug: 'gray' };
const LEVEL_DOT = { info: 'bg-blue-700', warn: 'bg-amber-600', error: 'bg-red-700', debug: 'bg-zinc-400' };

export function LogLine({ l }) {
  return (
    <li className="relative flex gap-3 py-2.5 pl-5 text-sm">
      <span className={cx('absolute left-0 top-[15px] size-2 rounded-full ring-4 ring-surface', LEVEL_DOT[l.level] || LEVEL_DOT.debug)} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <Badge tone={LEVEL_TONE[l.level]}>{l.scope}</Badge>
          <span className="text-[11px] text-zinc-400">{timeAgo(l.ts)}</span>
          {l.site_id && <a className="ml-auto text-[11px] text-zinc-400 hover:text-accent-strong" href={`#/sites/${l.site_id}`}>site #{l.site_id}</a>}
        </div>
        <p className={cx('mt-1 break-words leading-snug', l.level === 'error' ? 'text-danger-strong' : 'text-zinc-700')}>{l.message}</p>
      </div>
    </li>
  );
}


function measuredSearch(rows){const used=new Set(),list=[];for(const r of rows.filter(x=>x.property&&x.search).sort((a,b)=>b.search.days-a.search.days)){if(!used.has(r.property)){used.add(r.property);list.push(r.search);}}return {count:list.length,days:list.length?Math.min(...list.map(x=>x.days)):0,clicks:list.length?list.reduce((n,x)=>n+(x.clicks||0),0):null,impressions:list.length?list.reduce((n,x)=>n+(x.impressions||0),0):null};}
export default function Overview(){
  const {data:ov,error:ovError,loading}=useApi('/overview',{live:['action','job','site']});
  const {data:sites,error:sitesError,reload}=useApi('/sites',{live:['site','action','job']});
  const {data:metrics,error:metricsError}=useApi('/portfolio/metrics',{live:['job','site','action']});
  const selection=usePortfolioScope(sites);
  if((loading&&!ov)||(!sites&&!sitesError))return <PageSkeleton/>;
  if(ovError||sitesError||!ov)return <Callout tone="red" title="Dashboard could not load">{ovError?.message||sitesError?.message||'No overview data'}</Callout>;
  const chosen=selection.selected,rows=(metrics?.sites||[]).filter(r=>selection.ids.includes(r.id)),gsc=measuredSearch(rows);
  const samples=rows.reduce((n,r)=>n+(r.ai?.samples||0),0),cited=rows.reduce((n,r)=>n+(r.ai?.cited||0),0),links=rows.reduce((n,r)=>n+r.placed_links,0);
  const pending=chosen.reduce((n,s)=>n+s.pending_approvals,0),active=chosen.filter(s=>s.autopilot).length,ready=chosen.filter(s=>s.status==='ready').length,opps=chosen.reduce((n,s)=>n+s.open_opportunities,0);
  const priorities=new Map(rows.map(r=>[r.id,r.opportunities?.best_priority ?? null]));
  const top=[...chosen].filter(s=>priorities.get(s.id)!=null).sort((a,b)=>priorities.get(b.id)-priorities.get(a.id)||a.id-b.id).slice(0,3);
  const coverage=gsc.count?gsc.count+' unique properties · at least '+gsc.days+'/28 days recorded':'Connect and sync Search Console';
  return <div className="mx-auto max-w-7xl space-y-5">
    <section className="gp-command-hero rounded-3xl p-6 md:p-8"><div className="flex flex-wrap items-start justify-between gap-4"><div><p className="text-xs font-semibold uppercase tracking-[.18em] text-[#b8a8ff]">GrowthPilot intelligence</p><h1 className="mt-2 text-3xl font-semibold tracking-tight md:text-4xl">Portfolio command center</h1><p className="mt-2 max-w-xl text-sm text-[#bdbacb]">Organic search, AI visibility and verified distribution outcomes in one place.</p></div><div className="rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium">{ov.kill_switch?'Emergency stop':ov.queue?.running?'Processing':'Scheduler idle'} · {fmt(active)} selected on Autopilot</div></div>
    <div className="mt-7 grid grid-cols-2 gap-3 lg:grid-cols-4">{[['Organic clicks',metrics&&!metricsError?fmt(gsc.clicks):'—',coverage],['Search impressions',metrics&&!metricsError?fmt(gsc.impressions):'—',metrics?metrics.from+' to '+metrics.through:'Awaiting data'],['AI citation samples',samples?fmt(cited):'—',samples?fmt(cited)+' of '+fmt(samples)+' answers · mixed prompts/providers':'No measured answers'],['Live links placed',metrics&&!metricsError&&chosen.length?fmt(links):'—','Verified GrowthPilot placements · all time']].map(([label,value,detail])=><div key={label} className="gp-command-kpi rounded-2xl p-4"><div className="text-xs font-medium text-[#bdbacb]">{label}</div><div className="mt-3 text-3xl font-semibold tabular-nums tracking-tight">{value}</div><div className="mt-2 text-xs leading-relaxed text-[#bdbacb]">{detail}</div></div>)}</div><p className="mt-3 text-xs text-[#bdbacb]">GSC rows may be incomplete. AI API samples are not consumer-search rankings. No incremental lift is inferred.</p></section>
    {metricsError&&<Callout tone="amber" title="Measurement unavailable">{metricsError.message}</Callout>}
    <PortfolioPicker sites={sites||[]} selection={selection} reload={reload} compact/>
    {ov.workspace_capacity&&<Card title="Workspace admission" subtitle="Shared limits across all websites; existing work is never cancelled to enforce a limit."><div className="grid gap-3 sm:grid-cols-3">{[['pending_approval','Approvals'],['manual_todo','Manual tasks'],['approved','Execution backlog']].map(([key,label])=><div key={key} className="rounded-xl bg-surface-2 p-3"><div className="text-xs text-zinc-500">{label}</div><div className="text-lg font-semibold tabular-nums">{fmt(ov.workspace_capacity.counts[key])} / {fmt(ov.workspace_capacity.limits[key])}</div><div className="text-xs text-zinc-500">{fmt(ov.workspace_capacity.remaining[key])} slots available</div></div>)}</div></Card>}
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4"><Stat label="Selected websites" value={fmt(chosen.length)} icon="globe" hint={fmt(ready)+' analyzed'}/><Stat label="Open opportunities" value={fmt(opps)} icon="target" hint="Selected sites only"/><Stat label="Approval decisions" value={fmt(pending)} icon="inbox" hint="Selected sites only" onClick={()=>go('/inbox')}/><Stat label="AI spend today" value={usd(ov.llm.spent_today)} icon="coin" hint={'Whole workspace · budget '+usd(ov.llm.budget)}/></div>
    <div className="grid gap-5 lg:grid-cols-5"><Card className="lg:col-span-3" title="Growth pipeline" subtitle="Best scored open opportunity per site (not estimated revenue)" icon="target">{!top.length?<p className="py-6 text-sm text-zinc-500">Select websites and find growth opportunities to populate the pipeline.</p>:<div className="space-y-4">{top.map(s=><a key={s.id} href={'#/sites/'+s.id+'/opportunities'} className="block rounded-xl border border-line p-3 hover:border-accent"><div className="flex items-center gap-3"><SiteAvatar domain={s.domain}/><div className="min-w-0 flex-1"><div className="truncate text-sm font-semibold text-zinc-900">{s.name||s.domain}</div><div className="text-xs text-zinc-500">{s.domain}</div></div><div className="text-lg font-semibold text-zinc-900">{fmt(priorities.get(s.id))}/100</div></div><div className="mt-3 h-1.5 overflow-hidden rounded-full bg-zinc-100"><div className="h-full rounded-full bg-accent" style={{width:Math.max(0,Math.min(100,priorities.get(s.id)))+'%'}}/></div></a>)}</div>}<Button className="mt-4" onClick={()=>go('/sites')}>Manage all assets <Icon name="arrowRight"/></Button></Card>
    <Card className="lg:col-span-2" title="What needs attention" subtitle="Selected sites and workspace controls" icon="bolt"><div className="space-y-3 text-sm text-zinc-700">{ov.kill_switch&&<Callout tone="red" title="Emergency stop active">Resume in Growth Engine before work can run.</Callout>}<div className="rounded-xl bg-surface-2 p-3"><div className="font-semibold">{fmt(chosen.length-ready)} sites need analysis</div><div className="mt-1 text-xs text-zinc-500">Run Find growth opportunities.</div></div><div className="rounded-xl bg-surface-2 p-3"><div className="font-semibold">{fmt(chosen.filter(s=>!s.gsc_property).length)} sites need a Search Console mapping</div><div className="mt-1 text-xs text-zinc-500">Connect Google and pick actual properties.</div></div><div className="rounded-xl bg-surface-2 p-3"><div className="font-semibold">{fmt(ov.needs_review+ov.manual_pending+ov.approvals_pending)} workspace decisions</div><div className="mt-1 text-xs text-zinc-500">Approval and review queues remain global.</div></div></div><div className="mt-4 flex flex-wrap gap-2"><Button onClick={()=>go('/integrations')}>Integrations</Button><Button onClick={()=>go('/inbox')}>Decisions</Button><Button onClick={()=>go('/results')}>Results</Button></div></Card></div>
    <details className="rounded-2xl border border-line bg-surface p-4"><summary className="cursor-pointer text-sm font-medium text-zinc-900">Workspace activity log</summary><ul className="mt-3 max-h-72 overflow-auto scroll-thin">{ov.recent.map(l=><LogLine key={l.id} l={l}/>)}</ul></details></div>;
}
const AVATAR_HUES = ['from-indigo-500 to-violet-500', 'from-sky-500 to-indigo-500', 'from-emerald-500 to-teal-500', 'from-amber-500 to-orange-500', 'from-pink-500 to-rose-500', 'from-violet-500 to-fuchsia-500'];
export function SiteAvatar({ domain = '', className = 'size-9' }) {
  let h = 0;
  for (const c of domain) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return <span className={cx('flex shrink-0 items-center justify-center rounded-xl bg-gradient-to-br text-sm font-semibold uppercase text-white', AVATAR_HUES[h % AVATAR_HUES.length], className)} aria-hidden>{domain.replace(/^www\./, '').charAt(0) || '?'}</span>;
}
