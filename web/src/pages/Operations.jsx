import { useMemo, useState } from 'react';
import { api, useApi } from '../api.js';
import { Button, Card, Badge, Select, Input, Spinner, Stat, StatusBadge, Tabs, PageHeader, timeAgo, fmt, usd, cx, useAction } from '../components/ui.jsx';
import { BarChart } from '../components/charts.jsx';

const LEVEL_TONE = { debug: 'gray', info: 'blue', warn: 'amber', error: 'red' };

function JobsView() {
  const [status, setStatus] = useState('queued,running,dead');
  const { data, loading, reload } = useApi(`/jobs?status=${status}`, { live: ['job'] });
  const [busy, run] = useAction();
  const [open, setOpen] = useState(null);
  const st = data?.stats || {};
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Queued" value={fmt(st.queued || 0)} />
        <Stat label="Running" value={fmt(st.running || 0)} />
        <Stat label="Dead (retries exhausted)" value={fmt(st.dead || 0)} tone={st.dead ? 'red' : undefined} />
        <Stat label="Completed (30 days)" value={fmt(st.done || 0)} />
      </div>
      <Select value={status} onChange={(e) => setStatus(e.target.value)} className="h-9 w-auto py-1">
        <option value="queued,running,dead">Active & dead</option>
        <option value="queued">Queued</option>
        <option value="running">Running</option>
        <option value="dead">Dead</option>
        <option value="done">Done</option>
        <option value="cancelled">Cancelled</option>
      </Select>
      {loading && !data ? <div className="flex justify-center py-10"><Spinner /></div> : (
        <Card pad={false}>
          {!data.jobs.length ? <p className="p-5 text-sm text-zinc-500">No jobs in this state.</p> : (
            <div className="overflow-x-auto scroll-thin">
              <table className="w-full text-sm">
                <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500"><tr>{['#', 'Type', 'Site', 'Status', 'Attempts', 'Run at', 'Error', ''].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr></thead>
                <tbody className="divide-y divide-line">
                  {data.jobs.map((j) => (
                    <tr key={j.id} className="align-top">
                      <td className="tnum px-3 py-2 text-zinc-400">{j.id}</td>
                      <td className="px-3 py-2 font-medium"><button className="hover:underline" onClick={() => setOpen(open === j.id ? null : j.id)}>{j.type}</button>{open === j.id && <pre className="mt-1 max-w-md whitespace-pre-wrap break-all rounded bg-zinc-50 p-2 text-[11px] font-normal text-zinc-600">{JSON.stringify({ payload: j.payload, result: j.result }, null, 2)}</pre>}</td>
                      <td className="px-3 py-2">{j.site_id ? <a className="text-accent-strong hover:underline" href={`#/sites/${j.site_id}`}>#{j.site_id}</a> : '—'}</td>
                      <td className="px-3 py-2"><StatusBadge status={j.status} /></td>
                      <td className="tnum px-3 py-2">{j.attempts}/{j.max_attempts}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-xs text-zinc-500">{timeAgo(j.run_at)}</td>
                      <td className="max-w-xs px-3 py-2 text-xs text-danger-strong">{j.last_error}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        {['dead', 'cancelled'].includes(j.status) && <Button size="sm" loading={busy === `r${j.id}`} onClick={() => run(`r${j.id}`, () => api(`/jobs/${j.id}/retry`, { method: 'POST' }).then(reload), 'Job re-queued')}>Retry</Button>}
                        {j.status === 'queued' && <Button size="sm" variant="ghost" loading={busy === `c${j.id}`} onClick={() => run(`c${j.id}`, () => api(`/jobs/${j.id}/cancel`, { method: 'POST' }).then(reload), 'Job cancelled')}>Cancel</Button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

function LogsView() {
  const [level, setLevel] = useState('info,warn,error');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [older, setOlder] = useState([]);
  const path = `/logs?level=${level}${query ? `&q=${encodeURIComponent(query)}` : ''}`;
  const { data, loading } = useApi(path, { live: ['log', 'action', 'job'] });
  const [more, setMore] = useState(false);
  const rows = [...(data || []), ...older];
  const loadMore = async () => {
    setMore(true);
    try {
      const last = rows.at(-1);
      setOlder([...older, ...(await api(`${path}&before=${last.id}`))]);
    } finally {
      setMore(false);
    }
  };
  return (
    <div className="space-y-4">
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); setOlder([]); setQuery(text); }}>
        <Select value={level} onChange={(e) => { setOlder([]); setLevel(e.target.value); }} className="h-9 w-auto py-1">
          <option value="info,warn,error">Info and above</option>
          <option value="warn,error">Warnings and errors</option>
          <option value="error">Errors only</option>
          <option value="debug,info,warn,error">Everything (debug)</option>
        </Select>
        <Input className="h-9 max-w-xs py-1" placeholder="Search messages…" value={text} onChange={(e) => setText(e.target.value)} />
        <Button type="submit">Search</Button>
      </form>
      {loading && !data ? <div className="flex justify-center py-10"><Spinner /></div> : (
        <Card pad={false}>
          {!rows.length ? <p className="p-5 text-sm text-zinc-500">No log entries match.</p> : (
            <ul className="divide-y divide-line font-mono text-[12px]">
              {rows.map((l) => (
                <li key={l.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-2">
                  <span className="w-36 shrink-0 text-zinc-400" title={l.ts}>{new Date(l.ts).toLocaleString()}</span>
                  <Badge tone={LEVEL_TONE[l.level]} className="w-12 justify-center">{l.level}</Badge>
                  <span className="w-24 shrink-0 truncate text-zinc-500">{l.scope}</span>
                  <span className={cx('min-w-0 flex-1 break-words font-sans text-[13px]', l.level === 'error' ? 'text-danger-strong' : 'text-zinc-800')}>
                    {l.message}
                    {(l.site_id || l.action_id || l.job_id) && <span className="ml-2 text-[11px] text-zinc-400">{[l.site_id && `site ${l.site_id}`, l.action_id && `action ${l.action_id}`, l.job_id && `job ${l.job_id}`].filter(Boolean).join(' · ')}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {rows.length >= 200 && <div className="border-t border-line p-3 text-center"><Button size="sm" loading={more} onClick={loadMore}>Load older</Button></div>}
        </Card>
      )}
    </div>
  );
}

function UsageView() {
  const { data, loading } = useApi('/usage', { live: [] });
  const daily = useMemo(() => {
    const by = {};
    for (const r of data || []) by[r.date] = (by[r.date] || 0) + r.cost_usd;
    const out = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
      out.push({ x: d.slice(5), y: by[d] || 0 });
    }
    return out;
  }, [data]);
  const byPurpose = useMemo(() => {
    const by = {};
    for (const r of data || []) {
      const k = `${r.purpose}|${r.model}`;
      by[k] = by[k] || { purpose: r.purpose, model: r.model, input: 0, output: 0, cost: 0 };
      by[k].input += r.input_tokens;
      by[k].output += r.output_tokens;
      by[k].cost += r.cost_usd;
    }
    return Object.values(by).sort((a, b) => b.cost - a.cost);
  }, [data]);
  if (loading && !data) return <div className="flex justify-center py-10"><Spinner /></div>;
  const total = byPurpose.reduce((a, b) => a + b.cost, 0);
  return (
    <div className="space-y-4">
      <Card><BarChart title={`AI spend per day — ${usd(total)} over 30 days`} data={daily} label="Spend" yFormat={(v) => `$${v.toFixed(2)}`} caption="Metered from token counts reported by each API and the prices in Settings." /></Card>
      <Card title="By purpose and model" pad={false}>
        {!byPurpose.length ? <p className="p-5 text-sm text-zinc-500">No AI usage recorded yet.</p> : (
          <table className="w-full text-sm">
            <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500"><tr>{['Purpose', 'Model', 'Input tokens', 'Output tokens', 'Cost'].map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-line">
              {byPurpose.map((r) => <tr key={`${r.purpose}|${r.model}`}><td className="px-4 py-2">{r.purpose}</td><td className="px-4 py-2 text-zinc-600">{r.model}</td><td className="tnum px-4 py-2">{fmt(r.input)}</td><td className="tnum px-4 py-2">{fmt(r.output)}</td><td className="tnum px-4 py-2">{usd(r.cost)}</td></tr>)}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

const ALERT_TONE = { critical: 'red', warning: 'amber', info: 'blue' };
const mins = (ms) => (ms == null ? '—' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** Readiness, scheduler, queue age, analytics freshness and what to do about each alert. */
function HealthCard() {
  const { data, loading } = useApi('/ops/health', { live: ['job', 'kill_switch'] });
  if (loading && !data) return <Card><Spinner /></Card>;
  if (!data) return null;
  const v = data.version || {};
  return (
    <Card title="System health" subtitle={`App ${v.app}${v.deployment ? ` · deployment ${v.deployment.slice(0, 8)}` : ''}${v.deployed_at ? ` (${timeAgo(v.deployed_at)})` : ''} · schema v${v.schema} · ${v.runtime}`}
      actions={<a className="text-sm text-accent-strong hover:underline" href="/api/ops/backup" download>Download backup</a>}>
      <div className="grid gap-4 sm:grid-cols-4">
        <Stat label="Status" value={data.ready ? 'Ready' : 'Not ready'} />
        <Stat label="Scheduler last ran" value={data.scheduler.heartbeat_at ? timeAgo(data.scheduler.heartbeat_at) : 'never'} />
        <Stat label="Oldest waiting job" value={mins(data.queue.oldest_due_age_ms)} />
        <Stat label="Next wake-up" value={data.scheduler.alarm_at ? timeAgo(data.scheduler.alarm_at) : data.scheduler.alarm_at === null ? 'none set' : 'continuous'} />
      </div>
      {data.alerts.length === 0 ? <p className="mt-4 text-sm text-success">No alerts.</p> : (
        <ul className="mt-4 divide-y divide-line rounded-lg border border-zinc-200">
          {data.alerts.map((a, i) => (
            <li key={`${a.code}${i}`} className="flex gap-3 p-3 text-sm">
              <Badge tone={ALERT_TONE[a.level] || 'gray'}>{a.level}</Badge>
              <div><div className="text-zinc-900">{a.message}</div><div className="text-xs text-zinc-500">{a.action}</div></div>
            </li>
          ))}
        </ul>
      )}
      <BackupPanel b={data.backups} />
    </Card>
  );
}

/** Scheduled encrypted backups: where they go, when the last one was verified, and a run button. */
function BackupPanel({ b }) {
  const [busy, run] = useAction();
  if (!b) return null;
  const last = b.last;
  return (
    <div className="mt-4 rounded-lg border border-zinc-200 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-zinc-900">Scheduled backups</span>
        <Badge tone={!b.configured ? 'gray' : b.overdue ? 'amber' : 'green'}>{!b.configured ? 'off' : b.overdue ? 'overdue' : 'on'}</Badge>
        {b.configured && <span className="text-xs text-zinc-500">every {b.interval_hours} h · keeps {b.keep} · {b.off_host ? 'off this host' : 'this host only'}</span>}
        <span className="ml-auto" />
        {b.configured && <Button size="sm" loading={busy === 'b'} onClick={() => run('b', () => api('/ops/backups/run', { method: 'POST' }), 'Backup queued')}>Back up now</Button>}
      </div>
      {b.configured ? (
        <div className="mt-2 space-y-1 text-xs text-zinc-600">
          <div>Destinations: {b.stores.map((s) => s.label).join(', ')}</div>
          {last ? (
            <>
              <div>Last run {timeAgo(last.at)} · {(last.bytes / 1024).toFixed(1)} KB · {last.verified_at ? `last verified restore check ${timeAgo(last.verified_at)}` : 'never verified'}</div>
              {last.destinations?.filter((d) => !d.ok).map((d) => <div key={d.label} className="text-danger-strong">{d.label}: {d.error}</div>)}
            </>
          ) : <div>No backup has run yet.</div>}
        </div>
      ) : (
        <p className="mt-2 text-xs text-zinc-600">
          {b.key_set ? (b.store_error || 'Add a destination') : 'Set a GP_BACKUP_KEY secret (32+ random characters, kept outside this app)'} and a destination: an R2 bucket bound as <code>BACKUPS</code> on Cloudflare, or <code>GP_BACKUP_S3_*</code> settings for any S3-compatible storage. Each backup is encrypted, then read back and decrypted to prove it can be restored.
        </p>
      )}
      <p className="mt-2 text-[11px] text-zinc-500">The download link gives a plain snapshot: saved credentials stay encrypted and need the same GP_MASTER_KEY. Scheduled backups also carry the app-generated master key when no GP_MASTER_KEY is set, protected by the backup key.</p>
    </div>
  );
}

export default function Operations() {
  const [tab, setTab] = useState('jobs');
  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <PageHeader title="Operations" subtitle="Health, background jobs, the execution log and AI spend." />
      <HealthCard />
      <Tabs tabs={[{ id: 'jobs', label: 'Jobs' }, { id: 'logs', label: 'Activity log' }, { id: 'usage', label: 'AI usage' }]} active={tab} onChange={setTab} />
      {tab === 'jobs' && <JobsView />}
      {tab === 'logs' && <LogsView />}
      {tab === 'usage' && <UsageView />}
    </div>
  );
}
