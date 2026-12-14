import { useEffect, useState } from 'react';
import { api, useApi, go } from '../api.js';
import { Button, Card, Empty, Modal, Field, Textarea, Toggle, StatusBadge, PageHeader, PageSkeleton, Icon, timeAgo, fmt, useAction, cx } from '../components/ui.jsx';
import { SiteAvatar } from './Overview.jsx';
import { PortfolioPicker,usePortfolioScope } from '../components/portfolio.jsx';

export function AddSitesModal({ open, onClose, onAdded }) {
  const [text, setText] = useState('');
  const [autopilot, setAutopilot] = useState(false);
  const [busy, run] = useAction();
  const [results, setResults] = useState(null);
  const urls = text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const submit = async () => {
    const r = await run('add', () => api('/sites', { method: 'POST', body: { urls, autopilot } }));
    if (r) {
      setResults(r);
      onAdded?.();
      if (r.every((x) => !x.error)) {
        setText('');
        onClose();
      }
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Add sites" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!urls.length} loading={busy === 'add'} onClick={submit}>Add {urls.length || ''} {urls.length === 1 ? 'URL' : 'URLs'}</Button></>}>
      <div className="space-y-4">
        <Field label="URLs" help="One per line (or comma separated), up to 200. Any page works: a product, article, tool, app or landing page.">
          <Textarea rows={7} placeholder={'https://example.com\nhttps://example.com/blog/launch-post'} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
        <div className="flex items-start gap-3 rounded-xl bg-zinc-50 p-3.5 ring-1 ring-inset ring-line">
          <Toggle checked={autopilot} onChange={setAutopilot} label="Enable autopilot" />
          <div className="text-sm">
            <div className="font-medium">Start Autopilot after analysis</div>
            <div className="text-xs text-zinc-500">Discovers, scores and prepares actions on a schedule. Publishing still follows your approval policy (Settings).</div>
          </div>
        </div>
        {results?.some((r) => r.error) && (
          <ul className="space-y-1 text-sm">
            {results.filter((r) => r.error).map((r) => <li key={r.input} className="text-danger-strong">{r.input}: {r.error}</li>)}
          </ul>
        )}
      </div>
    </Modal>
  );
}

export default function Sites({ openAdd }) {
  const { data, loading, reload } = useApi('/sites');
  const [adding, setAdding] = useState(Boolean(openAdd));
  const selection=usePortfolioScope(data);
  const [busy, run] = useAction();
  useEffect(() => {
    if (openAdd) setAdding(true);
  }, [openAdd]);
  const close = () => {
    setAdding(false);
    if (openAdd) go('/sites');
  };
  const toggle = (s, on) => run(`ap${s.id}`, () => api(`/sites/${s.id}`, { method: 'PATCH', body: { autopilot: on } }).then(reload), on ? 'Autopilot enabled' : 'Autopilot paused');
  const autopilotCell = (s) => (
    <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
      <Toggle checked={s.autopilot} disabled={busy === `ap${s.id}` || s.status !== 'ready'} onChange={(on) => toggle(s, on)} label={`Autopilot for ${s.domain}`} />
      {s.autopilot_state?.paused_reason && !s.autopilot && <span className="text-[11px] text-amber-700" title={s.autopilot_state.paused_reason}>paused</span>}
    </div>
  );
  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <PageHeader title="Assets" subtitle="Each site or page you promote gets its own analysis, opportunity pipeline and measurements." actions={<Button variant="primary" onClick={() => setAdding(true)}><Icon name="plus" className="size-4" />Add sites</Button>} />
      {data?.length > 0 && <PortfolioPicker sites={data} selection={selection} reload={reload}/>}
      {loading && !data ? <PageSkeleton rows={1} /> : !data?.length ? (
        <Empty icon="globe" title="No sites yet" action={<Button variant="primary" onClick={() => setAdding(true)}><Icon name="plus" className="size-4" />Add your first URL</Button>}>Submit a URL and GrowthPilot analyzes it, finds relevant communities, lists and publications, and prepares platform-native content.</Empty>
      ) : (
        <>
          <ul className="grid gap-3 md:hidden">
            {data.map((s) => (
              <li key={s.id} className="anim-in rounded-2xl border border-line bg-surface p-4 shadow-card" onClick={() => go(`/sites/${s.id}`)}>
                <div className="flex items-center gap-3">
                  <SiteAvatar domain={s.domain} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-semibold text-zinc-900">{s.name || s.domain}</div>
                    <div className="truncate text-xs text-zinc-500">{s.url}</div>
                  </div>
                  <StatusBadge status={s.status} title={s.last_error || undefined} />
                </div>
                <div className="mt-3 grid grid-cols-4 gap-2 text-center">
                  {[['Open', s.open_opportunities], ['Approve', s.pending_approvals], ['Live', s.live_actions], ['Links', s.backlinks]].map(([k, v]) => (
                    <div key={k} className="rounded-lg bg-zinc-50 py-2"><div className="tnum text-sm font-semibold text-zinc-900">{fmt(v || 0)}</div><div className="text-[11px] text-zinc-500">{k}</div></div>
                  ))}
                </div>
                <div className="mt-3 flex items-center justify-between text-xs text-zinc-500">{autopilotCell(s)}<span>{s.autopilot ? `next ${timeAgo(s.next_cycle_at)}` : 'Autopilot off'}</span></div>
              </li>
            ))}
          </ul>
          <Card pad={false} className="hidden md:block">
            <div className="overflow-x-auto scroll-thin">
              <table className="w-full text-sm">
                <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500">
                  <tr>{['Site', 'Status', 'Autopilot', 'Open opps', 'Awaiting approval', 'Live', 'Backlinks', 'Next cycle'].map((h, i) => <th key={h} className={cx('whitespace-nowrap px-4 py-3 font-medium', i === 0 && 'pl-5', i > 2 && i < 7 && 'text-right')}>{h}</th>)}</tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {data.map((s) => (
                    <tr key={s.id} className="group cursor-pointer transition hover:bg-zinc-50" onClick={() => go(`/sites/${s.id}`)}>
                      <td className="max-w-xs py-3 pl-5 pr-4">
                        <div className="flex items-center gap-3">
                          <SiteAvatar domain={s.domain} className="size-8" />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-zinc-900 group-hover:text-accent-strong">{s.name || s.domain}</div>
                            <div className="truncate text-xs text-zinc-500">{s.url}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3"><StatusBadge status={s.status} title={s.last_error || undefined} /></td>
                      <td className="px-4 py-3">{autopilotCell(s)}</td>
                      <td className="tnum px-4 py-3 text-right font-medium">{fmt(s.open_opportunities)}</td>
                      <td className="tnum px-4 py-3 text-right">{s.pending_approvals ? <span className="font-semibold text-amber-700">{s.pending_approvals}</span> : <span className="text-zinc-400">0</span>}</td>
                      <td className="tnum px-4 py-3 text-right">{fmt(s.live_actions)}</td>
                      <td className="tnum px-4 py-3 text-right">{fmt(s.backlinks)}</td>
                      <td className="whitespace-nowrap px-4 py-3 text-xs text-zinc-500">{s.autopilot ? timeAgo(s.next_cycle_at) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
      <AddSitesModal open={adding} onClose={close} onAdded={reload} />
    </div>
  );
}
