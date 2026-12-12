import { useState } from 'react';
import { Card, Badge, Button, fmt, cx } from '../components/ui.jsx';

const reasons = { eligible_opportunity: 'Work ready to prepare', writer_needed: 'Writer needed', capacity_limited: 'Review capacity reached', discovery_needed: 'Discovery needed', autopilot_off: 'Autopilot off', emergency_stop: 'Emergency stop' };
function Metric({ label, item }) {
  return <div className="min-w-0 rounded-lg bg-zinc-50 p-2.5">
    <div className="text-[11px] text-zinc-600">{label}</div>
    <div className="mt-1 tnum text-base font-semibold text-zinc-900">{item ? fmt(item.value) : '—'}</div>
    <div className="mt-0.5 text-[10px] text-zinc-500">{item ? `${item.days}/28 days · ${item.latest}` : 'Not measured'}</div>
  </div>;
}

export default function PortfolioPanel({ data, loading, error, reload }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [sort, setSort] = useState('priority');
  const list = data?.sites || [];
  const rows = list.filter(s => (!query || `${s.name || ''} ${s.domain}`.toLowerCase().includes(query.toLowerCase()))
    && (filter === 'all' || (filter === 'enabled' ? s.enabled : filter === 'due' ? s.due : filter === 'blocked' ? s.enabled && !s.actionable_count : !s.enabled)));
  if (sort === 'clicks') rows.sort((a,b) => (b.metrics?.gsc_clicks?.value ?? -1) - (a.metrics?.gsc_clicks?.value ?? -1));
  if (sort === 'sessions') rows.sort((a,b) => (b.metrics?.ga4_sessions?.value ?? -1) - (a.metrics?.ga4_sessions?.value ?? -1));
  const measured = list.filter(s => s.metrics?.gsc_clicks || s.metrics?.ga4_sessions).length;
  return <Card title="Portfolio command center" subtitle="One decision engine for every site · measured results and forecast opportunity kept separate" icon="globe" actions={<Button onClick={reload}>Refresh</Button>}>
    {error && <p role="alert" className="mb-3 rounded-lg bg-red-50 p-3 text-sm text-red-800">Could not refresh portfolio data. {data ? 'Showing the last successful snapshot.' : 'Try Refresh.'}</p>}
    {!data ? <p role="status" className="text-sm text-zinc-500">{loading ? 'Loading portfolio intelligence…' : 'Portfolio data unavailable.'}</p> : <>
      <div className="mb-5 overflow-hidden rounded-2xl bg-zinc-900 px-4 py-5 text-white md:px-6">
        <div className="text-xs font-medium uppercase tracking-widest text-zinc-400">Autonomous portfolio</div>
        <div className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
          {[['Sites',list.length],['Autopilot enabled',list.filter(s=>s.enabled).length],['Due cycles',list.filter(s=>s.due).length],['Measured sites',measured]].map(([label,v])=><div key={label}><div className="tnum text-2xl font-semibold tracking-tight">{fmt(v)}</div><div className="mt-1 text-xs text-zinc-300">{label}</div></div>)}
        </div>
        <p className="mt-4 border-t border-white/15 pt-3 text-xs text-zinc-300">Snapshot {new Date(data.calculated_at).toLocaleString()} · reporting window {data.window.start} to {data.window.end}</p>
      </div>
      <div className="mb-4 grid gap-2 sm:grid-cols-3">
        <label className="min-w-0 text-xs font-medium text-zinc-600">Find a site<input className="mt-1 block w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search domain or name" /></label>
        <label className="text-xs font-medium text-zinc-600">Autopilot status<select className="mt-1 block w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm" value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">All sites</option><option value="enabled">Enabled</option><option value="due">Due now</option><option value="blocked">Waiting for work or capacity</option><option value="off">Disabled</option></select></label>
        <label className="text-xs font-medium text-zinc-600">Sort by<select className="mt-1 block w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm" value={sort} onChange={e=>setSort(e.target.value)}><option value="priority">Portfolio priority</option><option value="clicks">Search Console clicks</option><option value="sessions">GA4 sessions</option></select></label>
      </div>
      <div className="grid gap-3 xl:grid-cols-2">
        {rows.map(s=><article key={s.site_id} className="min-w-0 rounded-xl border border-line p-4">
          <div className="flex flex-wrap items-start justify-between gap-2"><div className="min-w-0"><a href={`#/sites/${s.site_id}`} className="break-all font-semibold text-zinc-900 hover:underline">{s.name || s.domain}</a><p className="break-all text-xs text-zinc-500">{s.domain}</p></div><Badge tone={s.enabled ? (s.due ? 'amber' : 'green') : 'gray'}>{s.enabled ? (s.due ? 'Due' : 'Enabled') : 'Off'}</Badge></div>
          <div className="mt-3 flex items-center justify-between gap-3 text-xs"><span className="text-zinc-600">{reasons[s.reason] || s.reason}</span><span className="tnum font-medium">{s.score == null ? '—' : `Priority ${s.score}/100`}</span></div>
          {s.score != null && <div role="meter" aria-label="Portfolio priority" aria-valuenow={s.score} aria-valuemin={0} aria-valuemax={100} className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-100"><div className="h-full rounded-full bg-indigo-600" style={{width:`${s.score}%`}}/></div>}
          {s.top && <a className="mt-3 block rounded-lg border border-line p-3 hover:bg-zinc-50" href={`#/sites/${s.site_id}/opportunities`}><div className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Highest-ranked candidate</div><div className="mt-1 break-words text-sm font-medium">{s.top.title}</div><div className="mt-1 text-xs text-zinc-600">{s.top.sessions_per_hour == null ? 'No traffic estimate' : `Est. ${s.top.sessions_per_hour} sessions / work hour`} · {s.top.basis === 'measured_inputs' ? 'Measured inputs' : s.top.basis === 'prior' ? 'Prior assumption' : 'No estimate'}</div></a>}
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3"><Metric label="GSC property clicks" item={s.metrics?.gsc_clicks}/><Metric label="GA4 sessions" item={s.metrics?.ga4_sessions}/><Metric label="Tagged sessions" item={s.metrics?.ga4_utm_sessions}/></div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs text-zinc-600"><span>{s.actionable_count == null ? 'No automatic work planned' : `${s.actionable_count} eligible for preparation`} · {s.pending_approvals} approvals</span><span>{s.ai_visibility?.samples > 0 ? `AI API citations: ${s.ai_visibility.cited}/${s.ai_visibility.samples} samples` : 'AI citations not measured'}</span></div>
          {s.next_cycle_at && s.enabled && <p className="mt-2 text-[11px] text-zinc-500">Next cycle: {new Date(s.next_cycle_at).toLocaleString()}</p>}
        </article>)}
      </div>
      {!rows.length && <p className="rounded-lg border border-line p-5 text-sm text-zinc-600">{list.length ? 'No sites match these filters.' : 'Add a site to start collecting evidence.'} {!list.length && <a href="#/sites?add=1" className="font-medium underline">Add a site</a>}</p>}
      <p className="mt-4 text-xs leading-relaxed text-zinc-500">Priority is a forecast using existing risk-aware scores and estimated traffic per unit of work. Counts are bounded to 200 eligible opportunities per site. Partial reporting windows are labeled; missing measurements are not zero. GSC properties can overlap. AI citations refer to API samples, not consumer search rankings. No revenue or ROI is fabricated.</p>
    </>}
  </Card>;
}
