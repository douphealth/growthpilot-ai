import { useState } from 'react';
import { useApi, go } from '../api.js';
import { usePortfolioScope } from '../components/portfolio.jsx';
import { Button, Card, Badge, Empty, Stat, Tabs, PageHeader, PageSkeleton, Callout, fmt, usd } from '../components/ui.jsx';

const WINDOWS = [{ id: '30', label: '30 days' }, { id: '90', label: '90 days' }, { id: '365', label: '12 months' }];

const GA4_LABEL = {
  current: { tone: 'green', text: 'GA4 current' },
  stale: { tone: 'amber', text: 'GA4 stale' },
  no_data: { tone: 'gray', text: 'GA4 no data yet' },
  not_connected: { tone: 'gray', text: 'GA4 not connected' },
  unverified: { tone: 'amber', text: 'GA4 needs fresh sync' },
};

/** A measured value, or an explicit "unavailable" label instead of a false zero. */
function Measured({ value, format = fmt, why = 'unavailable' }) {
  if (value == null) return <span className="text-zinc-400" title="No current GA4 data for this site">{why}</span>;
  return <span className="tnum">{format(value)}</span>;
}

const money = (value, currency) => value == null || !currency ? '—' : new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value);

export default function Results() {
  const [days, setDays] = useState('90');
  const {data:sites,error:sitesError}=useApi('/sites',{live:['site']});
  const selection=usePortfolioScope(sites);
  const scoped=selection.all?'':'&ids='+selection.ids.join(',');
  const {data,error,loading}=useApi(sites?'/results?days='+days+scoped:null,{live:['action','site'],deps:[days,scoped]});

  if(sitesError) return <Callout tone="red" title="Website scope unavailable">{sitesError.message}</Callout>;
  if(!sites||(loading&&!data)||(!data&&!error)) return <PageSkeleton/>;
  if (error) return <Callout tone="red" title="Results could not be loaded">{error.message}</Callout>;
  const t = data.totals;
  const o = t.outcomes;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={selection.ids.length+' of '+sites.length+' websites selected'}
        title="Verified outcomes"
        subtitle="What actually went live and what it measurably brought in. Only unambiguous published-action tags in complete GA4 reporting days count. Attribution is not proof of incremental lift."
        actions={<div className="flex flex-wrap gap-2"><Button onClick={()=>go('/sites')}>Change websites</Button><Tabs tabs={WINDOWS} active={days} onChange={setDays}/></div>}
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Published" value={fmt(t.published)} icon="rocket" hint={`${fmt(t.verified)} verified live`} />
        <Stat label="Links placed, live" value={fmt(t.live_backlinks)} icon="link" hint={`Checked on the page${t.preexisting_backlinks ? ` · ${fmt(t.preexisting_backlinks)} already existed, not counted` : ''}`} />
        <Stat label="Attributed sessions" value={o ? fmt(o.sessions) : '—'} icon="chart" hint={o ? `${o.sites_measured} site${o.sites_measured === 1 ? '' : 's'} measured · ${o.sites_partial || 0} partial · ${o.sites_stale || 0} stale excluded` : 'Unavailable: sync GA4'} tone={o?.sites_stale ? 'amber' : undefined} />
        <Stat label="Attributed revenue" value={o ? money(o.revenue, o.currency) : '—'} icon="coin" hint={o ? `${fmt(o.key_events)} key events · AI spend ${usd(t.ai_spend_usd)}` : `AI spend ${usd(t.ai_spend_usd)}`} />
      </div>

      {!o && data.sites.length > 0 && (
        <Callout tone="blue" title="Outcomes require current, verified GA4 coverage">
          Published and verified counts are real. Sessions, key events and revenue need a GA4 property per site: connect Google under Growth Engine → Integrations, then pick each site's property on its Performance tab.
        </Callout>
      )}

      <Card title="By site" subtitle={`Last ${WINDOWS.find((w) => w.id === days).label}`} pad={false}>
        {data.sites.length === 0 ? (
          <div className="p-6"><Empty title="No sites yet" icon="globe" action={<Button onClick={() => go('/sites?add=1')}>Add a site</Button>}>Add a site and its results show up here.</Empty></div>
        ) : (
          <div className="overflow-x-auto scroll-thin">
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="border-b border-line text-left text-xs font-medium text-zinc-500">
                  <th className="px-4 py-2.5">Site</th>
                  <th className="px-3 py-2.5 text-right">Published</th>
                  <th className="px-3 py-2.5 text-right">Verified</th>
                  <th className="px-3 py-2.5 text-right">Live links</th>
                  <th className="px-3 py-2.5 text-right">Sessions</th>
                  <th className="px-3 py-2.5 text-right">Key events</th>
                  <th className="px-3 py-2.5 text-right">Revenue</th>
                  <th className="px-3 py-2.5 text-right" title="Sessions the value model predicted for matured posts, against what GA4 measured">Predicted → measured</th>
                  <th className="px-4 py-2.5">Data</th>
                </tr>
              </thead>
              <tbody>
                {data.sites.map((s) => {
                  const g = GA4_LABEL[s.ga4.status] || GA4_LABEL.not_connected;
                  return (
                    <tr key={s.id} onClick={() => go(`/sites/${s.id}/performance`)} className="cursor-pointer border-b border-line last:border-0 hover:bg-zinc-50">
                      <td className="px-4 py-3 font-medium text-zinc-900">{s.domain}</td>
                      <td className="tnum px-3 py-3 text-right">{fmt(s.actions.published)}</td>
                      <td className="tnum px-3 py-3 text-right">{fmt(s.actions.verified)}{s.actions.problems > 0 && <Badge tone="red" className="ml-1.5" title="Failed or outcome unknown">{s.actions.problems}</Badge>}</td>
                      <td className="tnum px-3 py-3 text-right">{fmt(s.backlinks.live)}</td>
                      <td className="px-3 py-3 text-right"><Measured value={s.outcomes?.sessions} /></td>
                      <td className="px-3 py-3 text-right"><Measured value={s.outcomes?.key_events} /></td>
                      <td className="px-3 py-3 text-right"><Measured value={s.outcomes?.revenue} format={(v) => money(v, s.outcomes?.currency)} /></td>
                      <td className="px-3 py-3 text-right">{s.calibration ? <span className="tnum">{fmt(s.calibration.predicted_sessions)} → {fmt(s.calibration.measured_sessions)}</span> : <span className="text-zinc-400" title="No post has matured yet (14 days)">not matured</span>}</td>
                      <td className="px-4 py-3"><Badge tone={g.tone} title={s.ga4.latest ? `Latest GA4 day ${s.ga4.latest}` : undefined}>{g.text}</Badge>{s.coverage?.days > 0 && <div className="text-xs text-zinc-500 mt-1">{s.coverage.days}/{days} days covered</div>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
