import { useEffect, useMemo, useState } from 'react';
import { api, useApi } from '../api.js';
import { Empty, Tabs, PageHeader, Skeleton, Callout, Button, Select, Kbd, useAction } from '../components/ui.jsx';
import { ActionItem } from '../components/work.jsx';

const VIEWS = [
  { id: 'pending_approval', label: 'Approvals', help: 'Prepared by you or Autopilot for a connected platform. Nothing is published until you approve it.' },
  { id: 'manual_todo', label: 'Manual tasks', help: 'Destinations with no permitted automation (community posts, outreach, listings). Post them yourself, then paste the live URL so it can be verified and measured.' },
  { id: 'needs_review', label: 'Needs review', help: 'The outcome is uncertain — for example a request timed out or was interrupted by the emergency stop. GrowthPilot checks the platform automatically where it can; otherwise check it yourself before retrying so nothing is posted twice.' },
];

const typing = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);

export default function Inbox() {
  const [view, setView] = useState('pending_approval');
  const [siteId, setSiteId] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const [focus, setFocus] = useState(0);
  const [busy, run] = useAction();
  const siteQ = siteId ? `&site_id=${siteId}` : '';
  const { data: sites } = useApi('/sites', { live: ['site'] });
  const { data: all } = useApi(`/actions?status=pending_approval,manual_todo,needs_review${siteQ}`);
  // Highest value per minute of your time first, so the first tasks you clear are the ones that matter.
  const { data, loading, reload } = useApi(`/actions?status=${view}&order=value${siteQ}`);
  const counts = {};
  for (const a of all || []) counts[a.status] = (counts[a.status] || 0) + 1;
  const v = VIEWS.find((x) => x.id === view);
  const items = data || [];

  useEffect(() => { setSelected(new Set()); setFocus(0); }, [view, siteId]);
  useEffect(() => { if (focus >= items.length && items.length) setFocus(items.length - 1); }, [items.length, focus]);

  const minutes = useMemo(() => items.reduce((n, a) => n + (a.value?.cost_minutes ?? 0), 0), [items]);
  const unknownTime = items.filter((a) => a.value?.cost_minutes == null).length;

  // Keyboard: j/k move, c copy (& open), a approve, s skip, u jump to the live-URL field, x select.
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(document.activeElement)) return;
      if (!items.length) return;
      const el = document.querySelector(`[data-inbox-item="${focus}"]`);
      const click = (k) => el?.querySelector(`[data-hotkey="${k}"]`)?.click();
      if (e.key === 'j') { setFocus((f) => Math.min(items.length - 1, f + 1)); e.preventDefault(); }
      else if (e.key === 'k') { setFocus((f) => Math.max(0, f - 1)); e.preventDefault(); }
      else if (['c', 'a', 's'].includes(e.key)) { click(e.key); e.preventDefault(); }
      else if (e.key === 'u') { el?.querySelector('[data-hotkey="u"]')?.focus(); e.preventDefault(); }
      else if (e.key === 'x' && view === 'pending_approval') { toggle(items[focus]?.id, !selected.has(items[focus]?.id)); e.preventDefault(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  useEffect(() => { document.querySelector(`[data-inbox-item="${focus}"]`)?.scrollIntoView({ block: 'nearest' }); }, [focus]);

  const toggle = (aid, on) => setSelected((s) => { const n = new Set(s); if (on) n.add(aid); else n.delete(aid); return n; });
  const batch = (op) => run(op, async () => {
    const r = await api('/actions/batch', { method: 'POST', body: { op, ids: [...selected] } });
    setSelected(new Set());
    reload();
    if (r.failed) throw new Error(`${r.done} done, ${r.failed} not: ${r.results.find((x) => !x.ok)?.error}`);
  }, op === 'approve' ? 'Approved — queued for execution' : 'Skipped');

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <PageHeader title="Decisions" subtitle="Everything that needs a human decision, across all sites, highest value for your time first." />
      <Tabs tabs={VIEWS.map((x) => ({ ...x, count: counts[x.id] }))} active={view} onChange={setView} />
      <div className="flex flex-wrap items-center gap-3">
        <Select aria-label="Site" className="w-auto" value={siteId} onChange={(e) => setSiteId(e.target.value)}>
          <option value="">All sites</option>
          {(sites || []).map((s) => <option key={s.id} value={s.id}>{s.name || s.domain}</option>)}
        </Select>
        {items.length > 0 && (
          <span className="text-sm text-zinc-600">
            {items.length} item{items.length === 1 ? '' : 's'}
            {view === 'manual_todo' && <> · about {minutes} min{unknownTime ? ` (+${unknownTime} not estimated)` : ''}</>}
          </span>
        )}
        <span className="ml-auto hidden text-xs text-zinc-500 md:inline">
          <Kbd>j</Kbd>/<Kbd>k</Kbd> move · <Kbd>c</Kbd> copy{view === 'manual_todo' ? ' & open' : ''} · {view === 'pending_approval' ? <><Kbd>a</Kbd> approve · <Kbd>x</Kbd> select · </> : null}{view === 'manual_todo' ? <><Kbd>u</Kbd> live URL · </> : null}<Kbd>s</Kbd> skip
        </span>
      </div>
      <Callout tone={view === 'needs_review' ? 'red' : view === 'manual_todo' ? 'amber' : 'blue'}>{v.help}</Callout>
      {view === 'pending_approval' && items.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm text-zinc-600">
            <input type="checkbox" className="size-4" checked={selected.size === items.length} onChange={(e) => setSelected(e.target.checked ? new Set(items.map((a) => a.id)) : new Set())} />
            Select all
          </label>
          <Button size="sm" variant="success" disabled={!selected.size} loading={busy === 'approve'} onClick={() => batch('approve')}>Approve {selected.size || ''}</Button>
          <Button size="sm" variant="ghost" disabled={!selected.size} loading={busy === 'reject'} onClick={() => batch('reject')}>Skip {selected.size || ''}</Button>
          {selected.size > 0 && <span className="text-xs text-zinc-500">Each approval is sealed to its own text and account.</span>}
        </div>
      )}
      {loading && !data ? (
        <div className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-32 rounded-2xl" />)}</div>
      ) : !items.length ? (
        <Empty icon="check" title="All clear">Nothing is waiting here. New items appear as Autopilot and your drafts produce them.</Empty>
      ) : (
        <div className="space-y-3">
          {items.map((a, i) => (
            <div key={`${a.id}-${a.status}`} onMouseDown={() => setFocus(i)}>
              <ActionItem a={a} index={i} focused={i === focus} showSite onChanged={reload}
                selected={selected.has(a.id)} onSelect={view === 'pending_approval' ? (on) => toggle(a.id, on) : undefined} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
