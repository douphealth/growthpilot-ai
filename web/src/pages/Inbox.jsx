import { useState } from 'react';
import { useApi } from '../api.js';
import { Empty, Spinner, Tabs } from '../components/ui.jsx';
import { ActionItem } from '../components/work.jsx';

const VIEWS = [
  { id: 'pending_approval', label: 'Approvals', help: 'Prepared by you or Autopilot for a connected platform. Nothing is published until you approve it.' },
  { id: 'manual_todo', label: 'Manual tasks', help: 'Destinations with no permitted automation (community posts, outreach, listings). Post them yourself, then paste the live URL so it can be verified and measured.' },
  { id: 'needs_review', label: 'Needs review', help: 'The outcome is uncertain — for example a request timed out or was interrupted by the emergency stop. Check the platform before retrying so nothing is posted twice.' },
];

export default function Inbox() {
  const [view, setView] = useState('pending_approval');
  const { data: all } = useApi('/actions?status=pending_approval,manual_todo,needs_review');
  const { data, loading, reload } = useApi(`/actions?status=${view}`);
  const counts = {};
  for (const a of all || []) counts[a.status] = (counts[a.status] || 0) + 1;
  const v = VIEWS.find((x) => x.id === view);
  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Inbox</h1>
        <p className="text-sm text-zinc-500">Everything that needs a human decision, across all sites.</p>
      </div>
      <Tabs tabs={VIEWS.map((x) => ({ ...x, count: counts[x.id] }))} active={view} onChange={setView} />
      <p className="text-sm text-zinc-600">{v.help}</p>
      {loading && !data ? (
        <div className="flex justify-center py-10"><Spinner /></div>
      ) : !data?.length ? (
        <Empty title="All clear">Nothing is waiting here.</Empty>
      ) : (
        <div className="space-y-3">{data.map((a) => <ActionItem key={`${a.id}-${a.status}`} a={a} showSite onChanged={reload} />)}</div>
      )}
    </div>
  );
}
