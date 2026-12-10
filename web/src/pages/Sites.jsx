import { useState } from 'react';
import { api, useApi, go } from '../api.js';
import { Button, Card, Empty, Modal, Field, Textarea, Toggle, StatusBadge, Spinner, timeAgo, fmt, useAction } from '../components/ui.jsx';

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
        <div className="flex items-start gap-3 rounded-lg bg-zinc-50 p-3">
          <Toggle checked={autopilot} onChange={setAutopilot} label="Enable autopilot" />
          <div className="text-sm">
            <div className="font-medium">Start Autopilot after analysis</div>
            <div className="text-xs text-zinc-500">Discovers, scores and prepares actions on a schedule. Publishing still follows your approval policy (Settings).</div>
          </div>
        </div>
        {results?.some((r) => r.error) && (
          <ul className="space-y-1 text-sm">
            {results.filter((r) => r.error).map((r) => <li key={r.input} className="text-[#b92e2f]">{r.input}: {r.error}</li>)}
          </ul>
        )}
      </div>
    </Modal>
  );
}

export default function Sites() {
  const { data, loading, reload } = useApi('/sites');
  const [adding, setAdding] = useState(false);
  const [busy, run] = useAction();
  const toggle = (s, on) => run(`ap${s.id}`, () => api(`/sites/${s.id}`, { method: 'PATCH', body: { autopilot: on } }).then(reload), on ? 'Autopilot enabled' : 'Autopilot paused');
  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Sites</h1>
          <p className="text-sm text-zinc-500">Each URL gets its own analysis, opportunity pipeline and measurements.</p>
        </div>
        <Button variant="primary" onClick={() => setAdding(true)}>+ Add sites</Button>
      </div>
      {loading && !data ? <div className="flex justify-center py-20"><Spinner /></div> : !data?.length ? (
        <Empty title="No sites yet" action={<Button variant="primary" onClick={() => setAdding(true)}>Add your first URL</Button>}>Submit a URL and GrowthPilot analyzes it, finds relevant communities, lists and publications, and prepares platform-native content.</Empty>
      ) : (
        <Card pad={false}>
          <div className="overflow-x-auto scroll-thin">
            <table className="w-full text-sm">
              <thead className="border-b border-zinc-100 text-left text-xs text-zinc-500">
                <tr>{['Site', 'Status', 'Autopilot', 'Open opps', 'Awaiting approval', 'Live', 'Backlinks', 'Next cycle'].map((h) => <th key={h} className="whitespace-nowrap px-4 py-2.5 font-medium">{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-zinc-100">
                {data.map((s) => (
                  <tr key={s.id} className="cursor-pointer hover:bg-zinc-50" onClick={() => go(`/sites/${s.id}`)}>
                    <td className="max-w-xs px-4 py-3">
                      <div className="truncate font-medium text-zinc-900">{s.name || s.domain}</div>
                      <div className="truncate text-xs text-zinc-500">{s.url}</div>
                    </td>
                    <td className="px-4 py-3"><StatusBadge status={s.status} title={s.last_error || undefined} /></td>
                    <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                      <div className="flex items-center gap-2">
                        <Toggle checked={s.autopilot} disabled={busy === `ap${s.id}` || s.status !== 'ready'} onChange={(on) => toggle(s, on)} label="Autopilot" />
                        {s.autopilot_state?.paused_reason && !s.autopilot && <span className="text-[11px] text-amber-700" title={s.autopilot_state.paused_reason}>paused</span>}
                      </div>
                    </td>
                    <td className="tnum px-4 py-3">{fmt(s.open_opportunities)}</td>
                    <td className="tnum px-4 py-3">{s.pending_approvals ? <span className="font-semibold text-amber-700">{s.pending_approvals}</span> : 0}</td>
                    <td className="tnum px-4 py-3">{fmt(s.live_actions)}</td>
                    <td className="tnum px-4 py-3">{fmt(s.backlinks)}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-zinc-500">{s.autopilot ? timeAgo(s.next_cycle_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      <AddSitesModal open={adding} onClose={() => setAdding(false)} onAdded={reload} />
    </div>
  );
}
