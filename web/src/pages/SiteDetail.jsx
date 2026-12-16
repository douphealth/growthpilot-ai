import { Fragment, useMemo, useState } from 'react';
import { api, useApi, go } from '../api.js';
import { Button, Card, Badge, Empty, Tabs, Toggle, StatusBadge, ScoreBar, Spinner, Select, Input, Textarea, Field, Modal, Stat, Icon, Skeleton, PageSkeleton, timeAgo, fmt, pct, usd, cx, useAction, CHANNEL_LABEL, KIND_LABEL } from '../components/ui.jsx';
import { SiteAvatar } from './Overview.jsx';
import { ContentModal, ManualWriteModal, ScoreBreakdown, ActionItem, ValueCell } from '../components/work.jsx';
import { LineChart, SERIES } from '../components/charts.jsx';

// ------------------------------------------------------------------ overview / analysis
function OverviewTab({ d, reload }) {
  const [busy, run] = useAction();
  const [comp, setComp] = useState('');
  const a = d.analysis?.data;
  const st = d.site.autopilot_state || {};
  const sum = st.last_summary;
  const addComp = () => run('c', () => api(`/sites/${d.site.id}/competitors`, { method: 'POST', body: { domain: comp } }).then(() => { setComp(''); reload(); }));
  if (!d.analysis) return <Empty title={d.site.status === 'error' ? 'Analysis failed' : 'Analysis in progress'}>{d.site.last_error || 'The page is being fetched and analyzed. This usually takes under a minute.'}</Empty>;
  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-2">
        <Card title="Analysis" subtitle={`${d.analysis.method === 'llm' ? 'AI analysis' : 'Heuristic analysis'} · ${timeAgo(d.analysis.created_at)}`} actions={<Button size="sm" loading={busy === 'an'} onClick={() => run('an', () => api(`/sites/${d.site.id}/analyze`, { method: 'POST' }), 'Re-analysis queued')}>Re-analyze</Button>}>
          <p className="text-sm text-zinc-700">{a.summary}</p>
          <dl className="mt-4 grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
            {[['Type', a.site_type?.replace('_', ' ')], ['Niche', a.niche], ['Search intent', a.search_intent], ['Monetization', a.monetization?.model], ['Primary audience', a.audience?.primary], ['Value proposition', a.value_proposition]].map(([k, v]) => (
              <div key={k}><dt className="text-xs text-zinc-500">{k}</dt><dd className="capitalize-first text-zinc-900">{v || '—'}</dd></div>
            ))}
          </dl>
          <div className="mt-4">
            <div className="mb-1.5 text-xs text-zinc-500">Keywords</div>
            <div className="flex flex-wrap gap-1.5">{(a.keywords || []).map((k) => <Badge key={k} tone="blue">{k}</Badge>)}</div>
          </div>
          {a.key_features?.length > 0 && (
            <div className="mt-4"><div className="mb-1.5 text-xs text-zinc-500">Key features (from the page)</div><ul className="list-disc space-y-0.5 pl-5 text-sm text-zinc-700">{a.key_features.slice(0, 8).map((f) => <li key={f}>{f}</li>)}</ul></div>
          )}
          {a.audience?.pain_points?.length > 0 && <div className="mt-4"><div className="mb-1.5 text-xs text-zinc-500">Audience pain points</div><div className="flex flex-wrap gap-1.5">{a.audience.pain_points.map((p) => <Badge key={p}>{p}</Badge>)}</div></div>}
          {a.promotion_angles?.length > 0 && <div className="mt-4"><div className="mb-1.5 text-xs text-zinc-500">Promotion angles</div><ul className="space-y-1 text-sm">{a.promotion_angles.map((p) => <li key={p.angle}><span className="font-medium">{p.angle}</span> <span className="text-zinc-500">— {p.why}</span></li>)}</ul></div>}
          {a.monetization?.opportunities?.length > 0 && <div className="mt-4"><div className="mb-1.5 text-xs text-zinc-500">Monetization opportunities</div><ul className="list-disc pl-5 text-sm text-zinc-700">{a.monetization.opportunities.map((p) => <li key={p}>{p}</li>)}</ul></div>}
          {a.claims_to_avoid?.length > 0 && <p className="mt-4 rounded bg-amber-50 px-3 py-2 text-xs text-amber-900"><span className="font-medium">Content will avoid:</span> {a.claims_to_avoid.join('; ')}</p>}
        </Card>
        {d.site.insights?.length > 0 && (
          <Card title="Insights" subtitle="Derived from measured outcomes — each with its evidence">
            <ul className="space-y-2 text-sm">{d.site.insights.map((i, k) => <li key={k} className="flex gap-2"><span className={i.direction === 'up' ? 'text-success' : 'text-danger-strong'}>{i.direction === 'up' ? '▲' : '▼'}</span><span>{i.text}</span></li>)}</ul>
          </Card>
        )}
      </div>
      <div className="space-y-6">
        <Card title="Autopilot">
          <div className="space-y-2 text-sm">
            <div className="flex justify-between"><span className="text-zinc-500">State</span><span>{d.site.autopilot ? <Badge tone="green">Running</Badge> : st.paused_reason ? <Badge tone="amber">Paused</Badge> : <Badge>Off</Badge>}</span></div>
            {st.paused_reason && <p className="rounded bg-amber-50 px-2 py-1.5 text-xs text-amber-900">{st.paused_reason}</p>}
            <div className="flex justify-between"><span className="text-zinc-500">Cycles run</span><span className="tnum">{st.cycles || 0}</span></div>
            <div className="flex justify-between"><span className="text-zinc-500">Interval</span><span className="tnum">{st.interval_hours ? `${st.interval_hours}h (adaptive)` : '—'}</span></div>
            <div className="flex justify-between"><span className="text-zinc-500">Last cycle</span><span>{timeAgo(d.site.last_cycle_at)}</span></div>
            <div className="flex justify-between"><span className="text-zinc-500">Next cycle</span><span>{d.site.autopilot ? timeAgo(d.site.next_cycle_at) : '—'}</span></div>
            {sum && (
              <div className="mt-2 rounded-lg bg-zinc-50 p-3 text-xs text-zinc-600">
                <div className="mb-1 font-medium text-zinc-700">Last cycle</div>
                {sum.new_opportunities} new opportunities · {sum.qualified} qualified · {sum.actions_created} actions prepared
                {sum.generation_stopped && <div className="mt-1 text-amber-700">{sum.generation_stopped}</div>}
                {sum.awaiting_writer > 0 && <div className="mt-1 text-zinc-500">{sum.awaiting_writer} need original writing — use Write, or connect an AI provider</div>}
                <div className="mt-2 flex flex-wrap gap-1">{Object.entries(sum.sources || {}).map(([k, v]) => <Badge key={k} tone={v.status === 'ok' ? 'green' : v.status === 'unavailable' ? 'gray' : 'red'} title={v.error || ''}>{k}{v.status === 'ok' ? ` +${v.new}` : ` ${v.status}`}</Badge>)}</div>
              </div>
            )}
          </div>
        </Card>
        <Card title="Competitors" subtitle="Verified domains used for gap analysis">
          <ul className="space-y-1.5 text-sm">
            {d.competitors.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-2">
                <span className="truncate">{c.name ? `${c.name} · ` : ''}<span className="text-zinc-500">{c.domain}</span></span>
                <button className="text-xs text-zinc-400 hover:text-danger-strong" onClick={() => run('d', () => api(`/competitors/${c.id}`, { method: 'DELETE' }).then(reload))}>Remove</button>
              </li>
            ))}
            {!d.competitors.length && <li className="text-xs text-zinc-500">None yet.</li>}
          </ul>
          <div className="mt-3 flex gap-2"><Input placeholder="competitor.com" value={comp} onChange={(e) => setComp(e.target.value)} className="h-8 py-1" /><Button size="sm" disabled={!comp} loading={busy === 'c'} onClick={addComp}>Add</Button></div>
        </Card>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ opportunities
function OpportunitiesTab({ site }) {
  const [status, setStatus] = useState('new');
  const [channel, setChannel] = useState('');
  const listPath = `/sites/${site.id}/opportunities?status=${status}${channel ? `&channel=${channel}` : ''}&limit=50`;
  const { data, loading, reload } = useApi(listPath);
  // Further pages are fetched on demand; live refreshes update the first page only.
  const [extra, setExtra] = useState({ path: '', items: [], cursor: undefined });
  const more = extra.path === listPath ? extra : { items: [], cursor: undefined };
  const first = data?.items || [];
  const seen = new Set(first.map((o) => o.id));
  const rows = [...first, ...more.items.filter((o) => !seen.has(o.id))];
  const nextCursor = more.cursor !== undefined ? more.cursor : data?.next_cursor;
  const loadMore = () => run('more', () => api(`${listPath}&cursor=${nextCursor}`).then((r) => setExtra({ path: listPath, items: [...more.items, ...r.items], cursor: r.next_cursor })));
  const [open, setOpen] = useState(null);
  const [writing, setWriting] = useState(null);
  const [busy, run] = useAction();
  const { data: ov } = useApi('/overview', { live: [] });
  // Without an AI key, writing it yourself is the action that works; don't lead with one that can't.
  const aiOn = Boolean(ov?.llm_configured);
  const generate = (o) => run(`g${o.id}`, () => api(`/opportunities/${o.id}/generate`, { method: 'POST' }), 'Generating — it will appear under Content');
  const setSt = (o, st) => run(`s${o.id}`, () => api(`/opportunities/${o.id}`, { method: 'PATCH', body: { status: st } }).then(reload));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={status} onChange={(e) => setStatus(e.target.value)} className="h-9 w-auto py-1">
          {[['new', 'Open'], ['drafted,queued', 'In progress'], ['done', 'Done'], ['blocked', 'Blocked (compliance)'], ['dismissed', 'Dismissed'], ['expired', 'Expired'], ['new,drafted,queued,done,blocked,dismissed,expired', 'All']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </Select>
        <Select value={channel} onChange={(e) => setChannel(e.target.value)} className="h-9 w-auto py-1">
          <option value="">All channels</option>
          {Object.entries(CHANNEL_LABEL).filter(([k]) => k !== 'manual').map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
        <Button className="ml-auto" loading={busy === 'disc'} onClick={() => run('disc', () => api(`/sites/${site.id}/discover`, { method: 'POST' }), 'Discovery queued')}>Discover now</Button>
      </div>
      {loading && !data ? <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 rounded-2xl" />)}</div> : !rows.length ? <Empty title="No opportunities here">Run discovery, or change the filter.</Empty> : (
        <Card pad={false}>
          <div className="overflow-x-auto scroll-thin">
            <table className="w-full text-sm">
              <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500"><tr>{['Priority', 'Expected', 'Channel', 'Opportunity', 'Risk', 'Status', ''].map((h) => <th key={h} className="px-4 py-2.5 font-medium">{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-line">
                {rows.map((o) => (
                  <Fragment key={o.id}>
                    <tr className="cursor-pointer hover:bg-zinc-50" onClick={() => setOpen(open === o.id ? null : o.id)}>
                      <td className="px-4 py-3"><ScoreBar score={Math.round(o.priority ?? o.score)} /></td>
                      <td className="px-4 py-3"><ValueCell ev={o.expected_value} /></td>
                      <td className="whitespace-nowrap px-4 py-3"><div className="font-medium">{CHANNEL_LABEL[o.channel] || o.channel}</div><div className="text-xs text-zinc-500">{KIND_LABEL[o.kind] || o.kind}</div></td>
                      <td className="max-w-md px-4 py-3">
                        <div className="line-clamp-2 text-zinc-900">{o.title}</div>
                        {o.details?.search_query && <div className="truncate text-xs text-success" title="A Search Console query your site ranks for">Search: “{o.details.search_query.query}” · position {o.details.search_query.position}</div>}
                        <div className="truncate text-xs text-zinc-500">{o.target}{o.url && <> · <a className="text-accent-strong hover:underline" href={o.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>open ↗</a></>}</div>
                      </td>
                      <td className="px-4 py-3"><Badge tone={o.score_breakdown?.risk >= 0.6 ? 'red' : o.score_breakdown?.risk >= 0.35 ? 'amber' : 'green'}>{o.score_breakdown?.risk >= 0.6 ? 'High' : o.score_breakdown?.risk >= 0.35 ? 'Medium' : 'Low'}</Badge></td>
                      <td className="px-4 py-3"><StatusBadge status={o.status} title={o.status_reason || undefined} /></td>
                      <td className="whitespace-nowrap px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1.5">
                          {['new', 'drafted'].includes(o.status) && <>
                            {o.kind === 'indexing'
                              ? <Button size="sm" variant="primary" loading={busy === `g${o.id}`} onClick={() => generate(o)}>Prepare ping</Button>
                              : (aiOn || o.draft_without_ai) && <Button size="sm" variant="primary" loading={busy === `g${o.id}`} onClick={() => generate(o)} title={aiOn ? undefined : 'Filled from the page\'s own title, description and headings — no AI'}><Icon name="sparkles" className="size-3.5" />{aiOn ? 'Draft with AI' : 'Draft from page'}</Button>}
                            {o.kind !== 'indexing' && <Button size="sm" variant={aiOn || o.draft_without_ai ? 'secondary' : 'primary'} onClick={() => setWriting(o)}><Icon name="edit" className="size-3.5" />Write</Button>}
                          </>}
                          {['new', 'blocked'].includes(o.status) && <button className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700" title="Dismiss" aria-label={`Dismiss ${o.title}`} onClick={() => setSt(o, 'dismissed')}><Icon name="close" className="size-3.5" /></button>}
                          {['dismissed', 'expired'].includes(o.status) && <Button size="sm" variant="ghost" onClick={() => setSt(o, 'new')}>Restore</Button>}
                        </div>
                      </td>
                    </tr>
                    {open === o.id && <tr><td colSpan={7} className="bg-zinc-50/70 px-4 py-4"><ScoreBreakdown o={o} /></td></tr>}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between border-t border-line px-4 py-2.5 text-xs text-zinc-500">
            <span>Showing {rows.length} of {data?.total ?? rows.length}</span>
            {nextCursor && <Button size="sm" loading={busy === 'more'} onClick={loadMore}>Load more</Button>}
          </div>
        </Card>
      )}
      <ManualWriteModal opp={writing} onClose={() => setWriting(null)} onDone={() => { setWriting(null); reload(); go(`/sites/${site.id}/content`); }} />
    </div>
  );
}

// ------------------------------------------------------------------ content
function ContentTab({ site }) {
  const { data, loading, reload } = useApi(`/sites/${site.id}/contents`);
  const [open, setOpen] = useState(null);
  if (loading && !data) return <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 rounded-2xl" />)}</div>;
  if (!data?.length) return <Empty title="No content yet">Draft content from the Opportunities tab — with AI or by hand.</Empty>;
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {data.map((c) => (
        <button key={c.id} onClick={() => setOpen(c)} className="flex flex-col rounded-xl border border-zinc-200 bg-surface p-4 text-left shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition hover:border-zinc-300 hover:shadow-sm">
          <div className="mb-2 flex items-center gap-2">
            <StatusBadge status={c.status} />
            <span className="text-xs text-zinc-500">{CHANNEL_LABEL[c.channel]} · {c.format}</span>
            <Badge tone={c.quality?.passed ? 'green' : 'red'} className="ml-auto">Q {c.quality?.score ?? '—'}</Badge>
          </div>
          {c.title && <div className="line-clamp-1 font-medium text-zinc-900">{c.title}</div>}
          <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-sm text-zinc-600">{c.body}</p>
          <div className="mt-auto pt-3 text-[11px] text-zinc-400">{c.opportunity_target || ''} · {timeAgo(c.created_at)}</div>
        </button>
      ))}
      {open && <ContentModal content={open} onClose={() => setOpen(null)} onChanged={reload} />}
    </div>
  );
}

// ------------------------------------------------------------------ actions
function ActionsTab({ site }) {
  const [filter, setFilter] = useState('');
  const { data, loading, reload } = useApi(`/actions?site_id=${site.id}${filter ? `&status=${filter}` : ''}`);
  return (
    <div className="space-y-4">
      <Select value={filter} onChange={(e) => setFilter(e.target.value)} className="h-9 w-auto py-1">
        <option value="">All actions</option>
        <option value="pending_approval,manual_todo,needs_review">Needs you</option>
        <option value="approved,running">Queued / running</option>
        <option value="submitted">Submitted (unconfirmed)</option>
        <option value="published,verified">Live</option>
        <option value="failed,cancelled">Failed / cancelled</option>
      </Select>
      {loading && !data ? <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 rounded-2xl" />)}</div> : !data?.length ? <Empty title="No actions">Actions are created when you use a piece of content (or Autopilot does).</Empty> : (
        <div className="space-y-3">{data.map((a) => <ActionItem key={`${a.id}-${a.status}`} a={a} onChanged={reload} />)}</div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ performance
function PerformanceTab({ site, reload: reloadSite }) {
  const { data, loading, reload } = useApi(`/sites/${site.id}/performance`);
  const { data: props } = useApi('/google/properties', { live: [] });
  const [busy, run] = useAction();
  const series = (source, metric) => (data?.series || []).filter((r) => r.source === source && r.metric === metric).map((r) => ({ x: r.date, y: r.value }));
  const setProp = (field, value) => run('p', () => api(`/sites/${site.id}`, { method: 'PATCH', body: { [field]: value } }).then(() => { reload(); reloadSite(); }), 'Saved');
  const attribution = useMemo(() => {
    const by = {};
    for (const r of data?.attribution || []) {
      const [src] = r.dim.split('|');
      by[src] = by[src] || { sessions: 0, key_events: 0, revenue: 0 };
      by[src][r.metric] += r.value;
    }
    return Object.entries(by).sort((a, b) => b[1].sessions - a[1].sessions);
  }, [data]);
  if (loading && !data) return <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 rounded-2xl" />)}</div>;
  return (
    <div className="space-y-6">
      <Card title="Measurement sources" actions={<Button size="sm" loading={busy === 's'} onClick={() => run('s', () => api(`/sites/${site.id}/monitor`, { method: 'POST' }), 'Sync queued')}>Sync now</Button>}>
        {!props?.connected ? (
          <p className="text-sm text-zinc-600">Connect Google on the <a className="text-accent-strong underline" href="#/integrations">Integrations</a> page to pull Search Console and GA4 data. Until then, GrowthPilot reports publication status, verified links and mentions only.</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="text-sm"><span className="mb-1 block text-xs font-medium text-zinc-700">Search Console property</span>
              <Select value={data.gsc_property || ''} onChange={(e) => setProp('gsc_property', e.target.value)}><option value="">— none —</option>{props.gsc.map((s) => <option key={s} value={s}>{s}</option>)}</Select>
            </label>
            <label className="text-sm"><span className="mb-1 block text-xs font-medium text-zinc-700">GA4 property</span>
              <Select value={data.ga4_property || ''} onChange={(e) => setProp('ga4_property', e.target.value)}><option value="">— none —</option>{props.ga4.map((p) => <option key={p.property} value={p.property}>{p.name}</option>)}</Select>
            </label>
          </div>
        )}
      </Card>
      <SearchDemandCard site={site} onSaved={() => { reload(); reloadSite(); }} />
      <div className="grid gap-6 md:grid-cols-2">
        <Card><LineChart title="Search clicks per day (Search Console)" series={[{ name: 'Clicks', points: series('gsc', 'clicks') }]} caption="Search Console data lags 2–3 days." /></Card>
        <Card><LineChart title="Search impressions per day" series={[{ name: 'Impressions', points: series('gsc', 'impressions') }]} /></Card>
        <Card><LineChart title="Sessions per day (GA4, all traffic)" series={[{ name: 'Sessions', points: series('ga4', 'sessions') }]} /></Card>
        <Card><LineChart title="Key events per day (GA4)" series={[{ name: 'Key events', points: series('ga4', 'key_events') }]} /></Card>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Channel performance" subtitle="Measured outcomes feed opportunity scoring; channels that keep failing are paused automatically" pad={false}>
          {!data.channel_stats.length ? <p className="p-5 text-sm text-zinc-500">No executed actions yet.</p> : (
            <table className="w-full text-sm">
              <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500"><tr>{['Channel', 'Live / tried', 'Verified', 'Sessions', 'Key events', 'Learned', 'Active'].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-line">
                {data.channel_stats.map((c) => (
                  <tr key={c.channel}>
                    <td className="px-3 py-2 font-medium">{CHANNEL_LABEL[c.channel] || c.channel}</td>
                    <td className="tnum px-3 py-2">{c.published}/{c.attempts}</td>
                    <td className="tnum px-3 py-2">{c.verified}</td>
                    <td className="tnum px-3 py-2">{fmt(c.sessions)}</td>
                    <td className="tnum px-3 py-2">{fmt(c.key_events)}</td>
                    <td className="px-3 py-2"><ScoreBar score={c.historical * 100} /></td>
                    <td className="px-3 py-2"><Toggle checked={!c.paused} label={`${c.channel} active`} onChange={(on) => run('t', () => api(`/sites/${site.id}/channels/${c.channel}`, { method: 'PATCH', body: { paused: !on } }).then(reload))} />{c.pause_reason && <div className="mt-0.5 text-[11px] text-amber-700">{c.pause_reason}</div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="UTM-attributed results (GA4, 90 days)" subtitle="utm_campaign=growthpilot · utm_source = channel" pad={false}>
          {!attribution.length ? <p className="p-5 text-sm text-zinc-500">No attributed sessions yet{!data.ga4_property ? ' — select a GA4 property above' : ''}.</p> : (
            <table className="w-full text-sm">
              <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500"><tr>{['Source', 'Sessions', 'Key events', 'Revenue'].map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-line">{attribution.map(([src, v]) => <tr key={src}><td className="px-4 py-2">{CHANNEL_LABEL[src] || src}</td><td className="tnum px-4 py-2">{fmt(v.sessions)}</td><td className="tnum px-4 py-2">{fmt(v.key_events)}</td><td className="tnum px-4 py-2">{usd(v.revenue)}</td></tr>)}</tbody>
            </table>
          )}
          {data.referrals.length > 0 && (
            <div className="border-t border-line p-4">
              <div className="mb-2 text-xs font-medium text-zinc-700">Top referral sources</div>
              <ul className="space-y-1 text-sm">{data.referrals.slice(0, 8).map((r) => <li key={r.source} className="flex justify-between"><span>{r.source}</span><span className="tnum text-zinc-600">{fmt(r.sessions)}</span></li>)}</ul>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

const UNIT_LABEL = { money: 'value (revenue + key events × your value)', key_events: 'key events', sessions: 'sessions' };

function SearchDemandCard({ site, onSaved }) {
  const { data, reload } = useApi(`/sites/${site.id}/search-demand`);
  const [busy, run] = useAction();
  const [vpk, setVpk] = useState(null);
  if (!data) return null;
  const m = data.value_model;
  const value = vpk ?? (m.value_per_key_event ?? '');
  const save = () => run('v', () => api(`/sites/${site.id}`, { method: 'PATCH', body: { value_per_key_event: value === '' ? null : Number(value) } }).then(() => { setVpk(null); reload(); onSaved?.(); }), 'Saved — opportunities re-ranked');
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card title="Search demand" subtitle="Topics you rank 4–20 for (28 days, non-branded; similar wordings grouped). Discovery looks for threads asking exactly these." pad={false}>
        {!data.connected ? <p className="p-5 text-sm text-zinc-500">Choose a Search Console property above, then Sync now.</p>
          : !data.queries.length ? <p className="p-5 text-sm text-zinc-500">{data.rows ? `No striking-distance queries in ${fmt(data.rows)} synced rows.` : 'Not synced yet — click Sync now.'}</p> : (
            <div className="overflow-x-auto scroll-thin">
              <table className="w-full text-sm">
                <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500"><tr>{['Query', 'Position', 'Impressions', 'Clicks', 'Headroom'].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
                <tbody className="divide-y divide-line">
                  {data.queries.map((r) => (
                    <tr key={r.query}>
                      <td className="max-w-xs px-3 py-2"><div className="truncate">{r.query}{r.members?.length > 1 && <span className="ml-1.5 text-[11px] text-zinc-500" title={r.members.slice(1).join('\n')}>+{r.members.length - 1} related</span>}</div><div className="truncate text-[11px] text-zinc-500">{r.page}</div></td>
                      <td className="tnum px-3 py-2">{r.position}</td>
                      <td className="tnum px-3 py-2">{fmt(r.impressions)}</td>
                      <td className="tnum px-3 py-2">{fmt(r.clicks)}</td>
                      <td className="tnum px-3 py-2" title="Extra clicks a top-3 position would bring at a 10% click-through rate (a ranking aid, not a forecast)">{fmt(r.headroom)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        {data.synced_at && <p className="border-t border-line px-4 py-2 text-[11px] text-zinc-500">Synced {timeAgo(data.synced_at)} · data to {data.end_date}</p>}
      </Card>
      <Card title="How opportunities are valued" subtitle="Ranking uses expected value per hour of your time, in the best unit this site measures">
        <dl className="grid grid-cols-2 gap-y-1.5 text-sm">
          <dt className="text-zinc-600">Unit</dt><dd className="text-right">{UNIT_LABEL[m.unit]}</dd>
          <dt className="text-zinc-600">GA4 data</dt><dd className="text-right">{m.ga4 ? 'Connected' : 'Not connected — estimates only'}</dd>
          <dt className="text-zinc-600">Key events per session</dt><dd className="tnum text-right">{m.ga4 ? `${(m.conversion_rate * 100).toFixed(2)}%` : '2% (assumed)'}</dd>
          <dt className="text-zinc-600">Revenue per session</dt><dd className="tnum text-right">{m.ga4 ? m.revenue_per_session.toFixed(2) : '—'}</dd>
        </dl>
        <div className="mt-4 flex items-end gap-2">
          <label className="flex-1 text-sm"><span className="mb-1 block text-xs font-medium text-zinc-700">Value of one key event (your currency; optional)</span>
            <Input type="number" min="0" step="0.01" value={value} placeholder="e.g. 25" onChange={(e) => setVpk(e.target.value)} />
          </label>
          <Button loading={busy === 'v'} disabled={vpk === null} onClick={save}>Save</Button>
        </div>
        <p className="mt-2 text-[11px] text-zinc-500">Set this if a sign-up or lead is worth money to you but GA4 records no revenue for it. Measured channel results replace the starting estimates as posts mature (14 days).</p>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ links & mentions
function LinksTab({ site }) {
  const { data: links } = useApi(`/sites/${site.id}/backlinks`);
  const { data: mentions } = useApi(`/sites/${site.id}/mentions`);
  const [kind, setKind] = useState('own');
  const shown = (mentions || []).filter((m) => (kind === 'own' ? m.kind !== 'competitor' : m.kind === 'competitor'));
  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <Card title="Backlinks" subtitle="Earned through executed actions or found during discovery; re-checked daily" pad={false}>
        {!links?.length ? <p className="p-5 text-sm text-zinc-500">No backlinks recorded yet.</p> : (
          <table className="w-full text-sm">
            <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500"><tr>{['Source', 'rel', 'Status', 'Checked'].map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-line">
              {links.map((b) => (
                <tr key={b.id}>
                  <td className="max-w-xs px-4 py-2"><a className="block truncate text-accent-strong hover:underline" href={b.source_url} target="_blank" rel="noreferrer">{b.source_url}</a><div className="text-[11px] text-zinc-400">{b.origin}{b.anchor ? ` · “${b.anchor}”` : ''}</div></td>
                  <td className="px-4 py-2"><code className="text-xs">{b.rel || 'follow'}</code></td>
                  <td className="px-4 py-2"><StatusBadge status={b.status} /></td>
                  <td className="whitespace-nowrap px-4 py-2 text-xs text-zinc-500">{timeAgo(b.last_checked)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Mentions" subtitle="Hacker News, Reddit, Bluesky, Mastodon" actions={<Select value={kind} onChange={(e) => setKind(e.target.value)} className="h-8 w-auto py-0 text-xs"><option value="own">Your brand & domain</option><option value="competitor">Competitors</option></Select>} pad={false}>
        {!shown.length ? <p className="p-5 text-sm text-zinc-500">No mentions found yet.</p> : (
          <ul className="max-h-[520px] divide-y divide-line overflow-y-auto scroll-thin">
            {shown.map((m) => (
              <li key={m.id} className="px-4 py-3 text-sm">
                <div className="flex items-center gap-2 text-xs text-zinc-500"><Badge>{m.source}</Badge>{m.competitor_domain && <Badge tone="violet">{m.competitor_domain}</Badge>}<span>{m.author}</span><span className="ml-auto">{timeAgo(m.published_at || m.found_at)}</span></div>
                <a href={m.url} target="_blank" rel="noreferrer" className="mt-1 block font-medium text-zinc-900 hover:underline">{m.title || m.snippet?.slice(0, 120) || m.url}</a>
                {m.title && m.snippet && <p className="mt-0.5 line-clamp-2 text-xs text-zinc-600">{m.snippet}</p>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ page
// ------------------------------------------------------------------ campaigns
const EMPTY_CAMPAIGN = { name: '', pages: '', ai_budget_usd: '', max_actions: '', starts_at: '', ends_at: '' };
// Why a channel is or isn't a fit, shown next to each choice.
const CHANNEL_NOTE = {
  reddit: 'Topic communities. Manual posting; each subreddit\'s rules apply.',
  web: 'Resource pages, newsletters and journalists. Manual outreach.',
  bluesky: 'Your own account. Reaches your followers only.',
  mastodon: 'Your own account. Reaches your followers only.',
  hackernews: 'Developer and startup readers. Off-topic posts get flagged.',
  stackexchange: 'Technical Q&A. Answers must stand on their own.',
  github: 'Awesome lists. Developer tools only; links are nofollow.',
  directory: 'Launch directories. Mostly for software products.',
  devto: 'Developer blog platform. Only for a technical audience.',
  hashnode: 'Developer blog platform. Only for a technical audience.',
  pinterest: 'Your pins. Prepared from your best pages; post them yourself or bulk-upload the CSV.',
  shorts: 'TikTok, Shorts and Reels scripts with a dilemma hook. You film and post them.',
  facebook: 'Groups you belong to, with each group\'s rules. Engagement-first posts you post yourself.',
  quora: 'Questions people ask on Quora (found with Brave Search). Answers you post yourself.',
};

function ChannelsTab({ site }) {
  const { data, loading, reload } = useApi(`/sites/${site.id}/channels`, { live: ['site', 'action'] });
  const [busy, run] = useAction();
  if (loading && !data) return <PageSkeleton rows={2} />;
  if (!data) return null;
  const on = new Set(data.channels);
  const save = (list, msg) => run('ch', () => api(`/sites/${site.id}`, { method: 'PATCH', body: { channel_fit: list } }).then(reload), msg);
  const toggle = (c) => save(on.has(c) ? data.channels.filter((x) => x !== c) : [...data.channels, c], 'Channels saved');
  const next = data.pace.next_send_at;
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Stat label="Room this week" value={`${data.pace.room} of ${data.pace.per_week}`} hint="Touches that can still be prepared, after sent and waiting work" icon="target" />
        <Stat label="Next send allowed" value={next ? new Date(next).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : 'Now'} hint={next ? data.pace.reason : 'Within this site\'s pace'} icon="clock" />
      </div>
      <Card title="Channels for this site" subtitle={data.source === 'site' ? 'Your list. Work is only prepared for these channels, by Autopilot or by hand.' : 'Suggested from the site\'s audience. Change any of them to make this list your own.'}
        actions={data.source === 'site' ? <Button size="sm" loading={busy === 'ch'} onClick={() => save(null, 'Back to the suggested channels')}>Use suggested</Button> : null}>
        <ul className="divide-y divide-line">
          {data.all.map((c) => (
            <li key={c} className="flex items-center justify-between gap-4 py-2.5">
              <div className="min-w-0">
                <div className="text-sm font-medium">{CHANNEL_LABEL[c] || c}{data.default.includes(c) && <Badge className="ml-2" tone="gray">suggested</Badge>}</div>
                <div className="text-xs text-zinc-500">{CHANNEL_NOTE[c]}</div>
              </div>
              <Toggle checked={on.has(c)} disabled={busy === 'ch'} onChange={() => toggle(c)} label={`${CHANNEL_LABEL[c] || c} on for this site`} />
            </li>
          ))}
        </ul>
      </Card>
      {['pinterest', 'shorts', 'facebook', 'quora'].some((c) => on.has(c)) && <NativeSettings site={site} on={on} />}
    </div>
  );
}

const EMPTY_GROUP = { name: '', url: '', members: '', self_promo: 'unknown', links_allowed: false, every_days: 14, rules: '' };

/** Pinterest boards, short-video accounts, Facebook groups and Quora: your own numbers and rules. */
function NativeSettings({ site, on }) {
  const { data, reload } = useApi(`/sites/${site.id}/native`, { live: [] });
  const [draft, setDraft] = useState(null);
  const [busy, run] = useAction();
  const cfg = draft || data;
  if (!cfg) return <PageSkeleton rows={1} />;
  const set = (ch, patch) => setDraft({ ...cfg, [ch]: { ...cfg[ch], ...patch } });
  const save = (ch) => run(ch, () => api(`/sites/${site.id}/native/${ch}`, { method: 'PUT', body: cfg[ch] }).then(() => { setDraft(null); reload(); }), 'Saved');
  const boards = cfg.pinterest.boards || [];
  const groups = cfg.facebook.groups || [];
  const setBoard = (i, patch) => set('pinterest', { boards: boards.map((b, j) => (j === i ? { ...b, ...patch } : b)) });
  const setGroup = (i, patch) => set('facebook', { groups: groups.map((g, j) => (j === i ? { ...g, ...patch } : g)) });
  return (
    <div className="space-y-4">
      {on.has('pinterest') && (
        <Card title="Pinterest" subtitle="Monthly views are your own number from Pinterest; 0 counts as no audience yet. Each board's keywords decide which pins go on it."
          actions={<a className="text-sm font-medium text-accent-strong hover:underline" href={`/api/sites/${site.id}/pins.csv`}>Download pins CSV</a>}>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Monthly views"><Input type="number" min="0" value={cfg.pinterest.followers ?? 0} onChange={(e) => set('pinterest', { followers: e.target.value })} /></Field>
          </div>
          <ul className="mt-3 space-y-2">
            {boards.map((b, i) => (
              <li key={i} className="grid gap-2 sm:grid-cols-[1fr_2fr_auto]">
                <Input aria-label="Board name" placeholder="Board name" value={b.name} onChange={(e) => setBoard(i, { name: e.target.value })} />
                <Input aria-label="Board keywords" placeholder="Keywords (e.g. monstera, propagation)" value={b.keywords} onChange={(e) => setBoard(i, { keywords: e.target.value })} />
                <Button size="sm" variant="ghost" onClick={() => set('pinterest', { boards: boards.filter((_, j) => j !== i) })}>Remove</Button>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex gap-2">
            <Button size="sm" onClick={() => set('pinterest', { boards: [...boards, { name: '', keywords: '' }] })}>Add board</Button>
            <Button size="sm" variant="primary" loading={busy === 'pinterest'} onClick={() => save('pinterest')}>Save Pinterest</Button>
          </div>
          <p className="mt-2 text-xs text-zinc-500">The CSV uses Pinterest's bulk-upload columns (Publer and Metricool read them too), with publish dates two days apart.</p>
        </Card>
      )}
      {on.has('shorts') && (
        <Card title="Short video" subtitle="Where you post, and your followers there (0 = no audience yet).">
          <div className="flex flex-wrap items-end gap-4">
            <Field label="Followers"><Input type="number" min="0" value={cfg.shorts.followers ?? 0} onChange={(e) => set('shorts', { followers: e.target.value })} /></Field>
            {['tiktok', 'youtube', 'instagram'].map((p) => (
              <label key={p} className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={(cfg.shorts.platforms || []).includes(p)} onChange={(e) => set('shorts', { platforms: e.target.checked ? [...(cfg.shorts.platforms || []), p] : cfg.shorts.platforms.filter((x) => x !== p) })} />{{ tiktok: 'TikTok', youtube: 'YouTube Shorts', instagram: 'Reels' }[p]}</label>
            ))}
            <Button size="sm" variant="primary" loading={busy === 'shorts'} onClick={() => save('shorts')}>Save</Button>
          </div>
        </Card>
      )}
      {on.has('facebook') && (
        <Card title="Facebook groups" subtitle="Only groups listed here get posts. A group whose self-promotion rule is unknown is held until you set it; a group that bans it is never used.">
          <ul className="space-y-3">
            {groups.map((g, i) => (
              <li key={i} className="space-y-2 rounded-xl p-3 ring-1 ring-inset ring-line">
                <div className="grid gap-2 sm:grid-cols-3">
                  <Input aria-label="Group name" placeholder="Group name" value={g.name} onChange={(e) => setGroup(i, { name: e.target.value })} />
                  <Input aria-label="Group address" placeholder="https://www.facebook.com/groups/…" value={g.url} onChange={(e) => setGroup(i, { url: e.target.value })} />
                  <Input aria-label="Members" type="number" min="0" placeholder="Members" value={g.members} onChange={(e) => setGroup(i, { members: e.target.value })} />
                </div>
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <Select aria-label="Self-promotion rule" value={g.self_promo} onChange={(e) => setGroup(i, { self_promo: e.target.value })}>
                    <option value="unknown">Self-promotion: not checked</option><option value="allowed">Allowed</option><option value="limited">Limited (no links in posts)</option><option value="prohibited">Prohibited</option>
                  </Select>
                  <label className="flex items-center gap-2"><input type="checkbox" checked={g.links_allowed} onChange={(e) => setGroup(i, { links_allowed: e.target.checked })} />Links allowed in comments</label>
                  <label className="flex items-center gap-2">Every <Input aria-label="Days between posts" type="number" min="7" max="180" className="w-20" value={g.every_days} onChange={(e) => setGroup(i, { every_days: e.target.value })} /> days</label>
                  <Button size="sm" variant="ghost" onClick={() => set('facebook', { groups: groups.filter((_, j) => j !== i) })}>Remove</Button>
                </div>
                <Textarea aria-label="Group rules" rows={2} placeholder="Paste the group's rules" value={g.rules} onChange={(e) => setGroup(i, { rules: e.target.value })} />
              </li>
            ))}
          </ul>
          <div className="mt-3 flex gap-2">
            <Button size="sm" onClick={() => set('facebook', { groups: [...groups, { ...EMPTY_GROUP }] })}>Add group</Button>
            <Button size="sm" variant="primary" loading={busy === 'facebook'} onClick={() => save('facebook')}>Save groups</Button>
          </div>
        </Card>
      )}
      {on.has('quora') && (
        <Card title="Quora" subtitle="Questions are found through Brave Search. Followers are your own number (0 is fine: answers reach the question's readers).">
          <div className="flex items-end gap-3">
            <Field label="Followers"><Input type="number" min="0" value={cfg.quora.followers ?? 0} onChange={(e) => set('quora', { followers: e.target.value })} /></Field>
            <Button size="sm" variant="primary" loading={busy === 'quora'} onClick={() => save('quora')}>Save</Button>
          </div>
        </Card>
      )}
    </div>
  );
}

const STATE_LABEL = { indexed: 'Indexed', not_indexed: 'Not indexed', blocked: 'Blocked', unknown: 'Unknown' };
const STATE_TONE = { indexed: 'green', not_indexed: 'amber', blocked: 'red', unknown: 'gray' };

/** The site's pages with their index state and earnings, imported from the sibling engines. */
function PagesTab({ site }) {
  const [state, setState] = useState('');
  const { data, loading, reload } = useApi(`/sites/${site.id}/pages?limit=100${state ? `&state=${state}` : ''}`, { live: ['site'], deps: [state] });
  const [busy, run] = useAction();
  const [epc, setEpc] = useState(null);
  const upload = (file) => run('csv', async () => {
    const text = await file.text();
    const r = await api(`/pages/import?site=${site.id}`, { method: 'POST', text });
    reload();
    return r;
  }, 'Imported');
  if (loading && !data) return <PageSkeleton rows={2} />;
  const s = data?.summary;
  const epcValue = epc ?? (s?.epc ?? '');
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-4">
        {['indexed', 'not_indexed', 'blocked', 'unknown'].map((k) => <Stat key={k} label={STATE_LABEL[k]} value={fmt(s?.counts?.[k] ?? 0)} onClick={() => setState(state === k ? '' : k)} tone={state === k ? 'blue' : undefined} />)}
      </div>
      <Card title="Page inventory" subtitle="Promotion goes to the page that best matches each opportunity, never to a page that is blocked or set to noindex. Index state comes from index-engine; earnings from amazon-optimization."
        actions={<div className="flex flex-wrap gap-2">
          <Button size="sm" loading={busy === 'sync'} onClick={() => run('sync', () => api(`/sites/${site.id}/pages/sync`, { method: 'POST' }), 'Reading the sitemap')}>Read sitemap</Button>
          <label className="inline-flex cursor-pointer items-center rounded-lg px-3 py-1.5 text-sm font-medium ring-1 ring-inset ring-zinc-200 hover:bg-zinc-50">
            {busy === 'csv' ? <Spinner className="mr-2 size-3.5" /> : null}Import CSV
            <input type="file" accept=".csv,text/csv" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) upload(f); }} />
          </label>
        </div>}>
        <p className="text-xs text-zinc-500">CSV files: index-engine's <code>out/urls.csv</code> or amazon-optimization's <code>reports/&lt;date&gt;/pages.csv</code>. {s?.synced_at ? `Sitemap read ${timeAgo(s.synced_at)}.` : 'Sitemap not read yet.'} {Object.entries(s?.sources || {}).map(([k, t]) => `${k} ${timeAgo(t)}`).join(' · ')}</p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <Field label="Amazon earnings per click (site average)" help="Used for pages with Amazon clicks but no page-level earnings. Empty = unknown."><Input type="number" min="0" step="0.01" value={epcValue} onChange={(e) => setEpc(e.target.value)} /></Field>
          <Button size="sm" loading={busy === 'epc'} onClick={() => run('epc', () => api(`/sites/${site.id}/epc`, { method: 'PUT', body: { epc: epcValue, currency: s?.epc_currency || 'USD' } }).then(() => { setEpc(null); reload(); }), 'Saved')}>Save</Button>
        </div>
      </Card>
      <Card pad={false}>
        {!data?.pages?.length ? <div className="p-5"><Empty title={state ? `No ${STATE_LABEL[state].toLowerCase()} pages` : 'No pages yet'} icon="search">Read the sitemap or import a CSV from index-engine or amazon-optimization.</Empty></div> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-zinc-500"><th className="px-4 py-2 font-medium">Page</th><th className="px-4 py-2 font-medium">Index</th><th className="px-4 py-2 text-right font-medium">Search clicks</th><th className="px-4 py-2 text-right font-medium">Amazon clicks</th><th className="px-4 py-2 text-right font-medium">Value / visit</th></tr></thead>
              <tbody className="divide-y divide-line">
                {data.pages.map((p) => (
                  <tr key={p.id}>
                    <td className="max-w-md px-4 py-2"><a href={p.url} target="_blank" rel="noreferrer" className="block truncate font-medium text-zinc-900 hover:text-accent-strong">{p.title || p.url}</a><div className="truncate text-xs text-zinc-500">{p.url}</div></td>
                    <td className="px-4 py-2"><Badge tone={STATE_TONE[p.index_state]} title={p.index_reason || undefined}>{STATE_LABEL[p.index_state]}</Badge></td>
                    <td className="tnum px-4 py-2 text-right">{p.gsc_clicks == null ? '—' : fmt(p.gsc_clicks)}</td>
                    <td className="tnum px-4 py-2 text-right">{p.amazon_clicks == null ? '—' : fmt(p.amazon_clicks)}</td>
                    <td className="tnum px-4 py-2 text-right">{p.value_per_visit == null ? '—' : `${s?.epc_currency || '$'} ${p.value_per_visit.toFixed(3)}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

function CampaignsTab({ site }) {
  const { data, loading, reload } = useApi(`/sites/${site.id}/campaigns`, { live: ['action'] });
  const [edit, setEdit] = useState(null);
  const [busy, run] = useAction();
  const save = () => run('save', async () => {
    const body = { ...edit, pages: String(edit.pages || '').split(/\s+/).filter(Boolean), starts_at: edit.starts_at || null, ends_at: edit.ends_at || null };
    await api(edit.id ? `/sites/${site.id}/campaigns/${edit.id}` : `/sites/${site.id}/campaigns`, { method: edit.id ? 'PATCH' : 'POST', body });
    setEdit(null);
    reload();
  }, 'Campaign saved');
  const setStatus = (c, status) => run(`st${c.id}`, () => api(`/sites/${site.id}/campaigns/${c.id}`, { method: 'PATCH', body: { status } }).then(reload), status === 'active' ? 'Resumed' : 'Paused');
  const f = (k) => ({ value: edit?.[k] ?? '', onChange: (e) => setEdit((x) => ({ ...x, [k]: e.target.value })) });
  return (
    <div className="space-y-4">
      <Card title="Campaigns" subtitle="A push for this site or some of its pages, with its own AI budget and action limit. Work beyond a limit is refused, not queued. Pages not in any campaign use the site-wide limits."
        actions={<Button size="sm" variant="primary" onClick={() => setEdit({ ...EMPTY_CAMPAIGN })}>New campaign</Button>}>
        {loading && !data ? <Spinner /> : !data?.length ? <p className="text-sm text-zinc-500">No campaigns. Everything on this site uses the workspace limits in Settings.</p> : (
          <ul className="divide-y divide-line">
            {data.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm">
                <span className="font-medium text-zinc-900">{c.name}</span>
                <Badge tone={c.status === 'active' ? 'green' : 'gray'}>{c.status}</Badge>
                <span className="text-xs text-zinc-500">{c.pages.length ? `${c.pages.length} page${c.pages.length === 1 ? '' : 's'}` : 'whole site'}{c.ends_at ? ` · until ${c.ends_at.slice(0, 10)}` : ''}</span>
                <span className="tnum text-xs text-zinc-600">AI {usd(c.spent_usd)}{c.ai_budget_usd != null ? ` of ${usd(c.ai_budget_usd)}` : ' (no cap)'} · actions {c.actions}{c.max_actions != null ? ` of ${c.max_actions}` : ''}</span>
                <span className="ml-auto flex gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => setEdit({ ...c, pages: c.pages.join('\n'), ai_budget_usd: c.ai_budget_usd ?? '', max_actions: c.max_actions ?? '', starts_at: c.starts_at?.slice(0, 10) || '', ends_at: c.ends_at?.slice(0, 10) || '' })}>Edit</Button>
                  {c.status === 'active' ? <Button size="sm" variant="ghost" loading={busy === `st${c.id}`} onClick={() => setStatus(c, 'paused')}>Pause</Button>
                    : <Button size="sm" variant="ghost" loading={busy === `st${c.id}`} onClick={() => setStatus(c, 'active')}>Resume</Button>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Modal open={!!edit} onClose={() => setEdit(null)} title={edit?.id ? 'Edit campaign' : 'New campaign'}
        footer={<><Button onClick={() => setEdit(null)}>Cancel</Button><Button variant="primary" loading={busy === 'save'} disabled={!edit?.name} onClick={save}>Save</Button></>}>
        {edit && (
          <div className="space-y-3">
            <Field label="Name"><Input {...f('name')} placeholder="Spring launch" /></Field>
            <Field label="Pages" help="One URL per line. Leave empty for the whole site."><Textarea rows={3} {...f('pages')} placeholder={`${site.url}pricing`} /></Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="AI budget (USD)" help="Total, for the life of the campaign"><Input type="number" min="0" step="0.5" {...f('ai_budget_usd')} placeholder="no cap" /></Field>
              <Field label="Action limit" help="Posts, submissions and tasks"><Input type="number" min="0" step="1" {...f('max_actions')} placeholder="no limit" /></Field>
              <Field label="Starts"><Input type="date" {...f('starts_at')} /></Field>
              <Field label="Ends"><Input type="date" {...f('ends_at')} /></Field>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

export default function SiteDetail({ id, tab }) {
  const { data: d, loading, error, reload } = useApi(`/sites/${id}`);
  const [busy, run] = useAction();
  const [confirmDelete, setConfirmDelete] = useState(false);
  if (loading && !d) return <PageSkeleton rows={2} />;
  if (error && !d) return <Empty title="Site not found" action={<Button onClick={() => go('/sites')}>Back to sites</Button>} />;
  const s = d.site;
  const oc = d.counts.opportunities;
  const ac = d.counts.actions;
  const tabs = [
    { id: 'overview', label: 'Overview' },
    { id: 'opportunities', label: 'Opportunities', count: oc.new || 0 },
    { id: 'content', label: 'Content' },
    { id: 'actions', label: 'Actions', count: (ac.pending_approval || 0) + (ac.manual_todo || 0) + (ac.needs_review || 0) || undefined },
    { id: 'performance', label: 'Performance' },
    { id: 'links', label: 'Links & mentions' },
    { id: 'pages', label: 'Pages' },
    { id: 'channels', label: 'Channels' },
    { id: 'campaigns', label: 'Campaigns' },
  ];
  // Only work happening now; retries and re-checks scheduled for later aren't "working".
  const working = d.jobs.filter((j) => j.status === 'running' || Date.parse(j.run_at) <= Date.now());
  const toggle = (on) => run('ap', () => api(`/sites/${s.id}`, { method: 'PATCH', body: { autopilot: on } }).then(reload), on ? 'Autopilot enabled — first cycle starting' : 'Autopilot paused');
  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <section className="anim-in hero-glow relative overflow-hidden rounded-3xl border border-line bg-surface p-5 shadow-card md:p-6">
        <a href="#/sites" className="inline-flex items-center gap-1 text-xs font-medium text-zinc-500 transition hover:text-zinc-900"><Icon name="arrowRight" className="size-3 rotate-180" />All sites</a>
        <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-4">
            <SiteAvatar domain={s.domain} className="size-12 text-lg" />
            <div className="min-w-0">
              <h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-[-0.02em] text-zinc-900">{s.name || s.domain} <StatusBadge status={s.status} title={s.last_error || undefined} /></h1>
              <a href={s.url} target="_blank" rel="noreferrer" className="mt-0.5 inline-flex max-w-full items-center gap-1 truncate text-sm text-zinc-500 hover:text-accent-strong">{s.url}<Icon name="external" className="size-3" /></a>
              {working.length > 0 && <div className="mt-1.5 flex items-center gap-1.5 text-xs font-medium text-accent-strong"><Spinner className="size-3" />Working: {[...new Set(working.map((j) => j.type.replace(/_/g, ' ')))].join(', ')}</div>}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className={cx('flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm ring-1 ring-inset transition', s.autopilot ? 'bg-accent-soft text-accent-strong ring-transparent' : 'bg-surface text-zinc-700 ring-zinc-200')}>
              <Icon name="bolt" className="size-4" />
              <span className="font-medium">Autopilot</span>
              <Toggle checked={s.autopilot} disabled={busy === 'ap' || s.status !== 'ready'} onChange={toggle} label="Autopilot" />
            </label>
            {s.autopilot && <Button loading={busy === 'cy'} onClick={() => run('cy', () => api(`/sites/${s.id}/cycle`, { method: 'POST' }), 'Cycle queued')}><Icon name="play" className="size-3.5" />Run cycle now</Button>}
            <Button variant="ghost" onClick={() => setConfirmDelete(true)}>Delete</Button>
          </div>
        </div>
        <div className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[['Open opportunities', oc.new || 0, 'target'], ['Awaiting you', (ac.pending_approval || 0) + (ac.manual_todo || 0) + (ac.needs_review || 0), 'inbox'], ['Live', (ac.published || 0) + (ac.verified || 0), 'rocket'], ['Next cycle', s.autopilot ? timeAgo(s.next_cycle_at) : 'Off', 'clock']].map(([k, v, icon]) => (
            <div key={k} className="flex items-center gap-3 rounded-xl bg-zinc-50/80 px-3 py-2.5 ring-1 ring-inset ring-line">
              <Icon name={icon} className="size-4 text-zinc-400" />
              <div className="min-w-0"><div className="tnum truncate text-sm font-semibold text-zinc-900">{typeof v === 'number' ? fmt(v) : v}</div><div className="truncate text-[11px] text-zinc-500">{k}</div></div>
            </div>
          ))}
        </div>
      </section>
      <Tabs tabs={tabs} active={tab} onChange={(t) => go(`/sites/${s.id}/${t}`)} />
      {tab === 'overview' && <OverviewTab d={d} reload={reload} />}
      {tab === 'opportunities' && <OpportunitiesTab site={s} />}
      {tab === 'content' && <ContentTab site={s} />}
      {tab === 'actions' && <ActionsTab site={s} />}
      {tab === 'performance' && <PerformanceTab site={s} reload={reload} />}
      {tab === 'links' && <LinksTab site={s} />}
      {tab === 'pages' && <PagesTab site={s} />}
      {tab === 'channels' && <ChannelsTab site={s} />}
      {tab === 'campaigns' && <CampaignsTab site={s} />}
      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete this site?" footer={<><Button onClick={() => setConfirmDelete(false)}>Cancel</Button><Button variant="danger" loading={busy === 'del'} onClick={() => run('del', () => api(`/sites/${s.id}`, { method: 'DELETE' }).then(() => go('/sites')), 'Site deleted')}>Delete permanently</Button></>}>
        <p className="text-sm text-zinc-600">This permanently deletes {s.url} with its analysis, opportunities, content, action history and measurements. Posts already published on other platforms are not affected. This cannot be undone.</p>
      </Modal>
    </div>
  );
}
