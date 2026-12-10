import { useApi, go } from '../api.js';
import { Card, Stat, Spinner, Badge, timeAgo, fmt, usd, cx } from '../components/ui.jsx';
import { BarChart } from '../components/charts.jsx';

const LEVEL_TONE = { info: 'blue', warn: 'amber', error: 'red', debug: 'gray' };

export function LogLine({ l }) {
  return (
    <li className="flex gap-3 py-2 text-sm">
      <span className="w-14 shrink-0 pt-0.5 text-[11px] text-zinc-400">{timeAgo(l.ts)}</span>
      <Badge tone={LEVEL_TONE[l.level]} className="h-fit">{l.scope}</Badge>
      <span className={cx('min-w-0 flex-1 break-words', l.level === 'error' ? 'text-[#b92e2f]' : 'text-zinc-700')}>
        {l.message}
        {l.site_id && <a className="ml-1.5 text-xs text-zinc-400 hover:text-zinc-700" href={`#/sites/${l.site_id}`}>site #{l.site_id}</a>}
      </span>
    </li>
  );
}

export default function Overview() {
  const { data: ov, loading } = useApi('/overview', { live: ['action', 'job', 'log', 'site'] });
  const { data: integ } = useApi('/integrations', { live: [] });
  if (loading && !ov) return <div className="flex justify-center py-20"><Spinner /></div>;
  if (!ov) return null;
  const a = ov.actions_30d || {};
  const live = (a.published || 0) + (a.verified || 0);
  const attempted = live + (a.submitted || 0) + (a.failed || 0) + (a.needs_review || 0);
  const configured = new Set((integ?.configured || []).map((i) => i.connector));
  const steps = [
    { done: ov.llm_configured, label: 'Connect Anthropic for analysis and writing', href: '#/integrations' },
    { done: ov.sites > 0, label: 'Add your first site', href: '#/sites' },
    { done: ['devto', 'hashnode', 'bluesky', 'mastodon', 'indexnow'].some((c) => configured.has(c)), label: 'Connect at least one publishing channel', href: '#/integrations' },
    { done: configured.has('google'), label: 'Connect Search Console + GA4 to measure results', href: '#/integrations' },
    { done: ov.autopilot_on > 0, label: 'Turn on Autopilot for a site', href: '#/sites' },
  ];
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    days.push({ x: d, y: ov.daily.find((r) => r.date === d)?.live || 0 });
  }
  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Overview</h1>
        <p className="text-sm text-zinc-500">Everything GrowthPilot is discovering, executing and measuring across your sites.</p>
      </div>
      {steps.some((s) => !s.done) && (
        <Card title="Get set up" subtitle={`${steps.filter((s) => s.done).length} of ${steps.length} done`}>
          <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {steps.map((s, i) => (
              <li key={s.label}>
                <a href={s.href} className={cx('flex h-full gap-2 rounded-lg border p-3 text-sm transition', s.done ? 'border-green-200 bg-green-50 text-green-900' : 'border-zinc-200 hover:border-[#257de0] hover:bg-blue-50/40')}>
                  <span className={cx('flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold', s.done ? 'bg-[#0f7d23] text-white' : 'bg-zinc-100 text-zinc-600')}>{s.done ? '✓' : i + 1}</span>
                  <span>{s.label}</span>
                </a>
              </li>
            ))}
          </ol>
        </Card>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Sites" value={fmt(ov.sites)} hint={`${ov.autopilot_on} on autopilot`} onClick={() => go('/sites')} />
        <Stat label="Open opportunities" value={fmt(ov.opportunities_open)} hint="scored & ready" />
        <Stat label="Awaiting you" value={fmt(ov.approvals_pending + ov.manual_pending + ov.needs_review)} hint={`incl. ${ov.manual_pending} manual task${ov.manual_pending === 1 ? "" : "s"}`} tone={ov.needs_review ? 'red' : ov.approvals_pending ? 'amber' : undefined} onClick={() => go('/inbox')} />
        <Stat label="Live (30d)" value={fmt(live)} hint={`${attempted} attempted · ${a.failed || 0} failed`} />
        <Stat label="Live backlinks" value={fmt(ov.backlinks_live)} hint="re-verified daily" />
        <Stat label="LLM spend today" value={usd(ov.llm.spent_today)} hint={`budget ${usd(ov.llm.budget)}`} tone={ov.llm.spent_today >= ov.llm.budget ? 'red' : undefined} />
      </div>
      <div className="grid gap-6 lg:grid-cols-5">
        <Card title="Publications that went live" subtitle="Published or verified actions per day, last 30 days" className="lg:col-span-3">
          <BarChart title="Live publications per day" data={days} label="Went live" caption="Counts only confirmed publications — submissions awaiting confirmation are excluded." />
          <div className="mt-4 grid grid-cols-3 gap-3 border-t border-zinc-100 pt-4 text-center text-xs">
            {[['Submitted, unconfirmed', a.submitted], ['Needs review', a.needs_review], ['Mentions (30d)', ov.mentions_30d]].map(([k, v]) => (
              <div key={k}><div className="tnum text-lg font-semibold text-zinc-900">{fmt(v || 0)}</div><div className="text-zinc-500">{k}</div></div>
            ))}
          </div>
        </Card>
        <Card title="Live activity" subtitle="Streaming from the execution log" className="lg:col-span-2" actions={<a href="#/ops" className="text-xs text-[#1b64be] hover:underline">All logs</a>}>
          {ov.recent.length ? <ul className="-my-2 max-h-[340px] divide-y divide-zinc-100 overflow-y-auto scroll-thin">{ov.recent.map((l) => <LogLine key={l.id} l={l} />)}</ul> : <p className="text-sm text-zinc-500">No activity yet.</p>}
        </Card>
      </div>
    </div>
  );
}
