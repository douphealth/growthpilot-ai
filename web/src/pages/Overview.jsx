import { useApi, go } from '../api.js';
import { Card, Stat, Badge, Icon, Button, PageSkeleton, StatusBadge, Meter, timeAgo, fmt, usd, cx } from '../components/ui.jsx';
import { BarChart } from '../components/charts.jsx';
import PortfolioPanel from './PortfolioPanel.jsx';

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

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

/** The few things most worth doing next, ranked: problems first, then decisions, then setup, then pipeline. */
function nextActions(ov, portfolio, steps) {
  const out = [];
  if (ov.kill_switch) out.push({ tone: 'red', icon: 'stop', title: 'Emergency stop is on', text: 'Nothing runs or publishes until you resume processing.', href: '#/ops', cta: 'Review' });
  if (ov.needs_review) out.push({ tone: 'red', icon: 'alert', title: `${ov.needs_review} publication${ov.needs_review === 1 ? '' : 's'} need a check`, text: 'The outcome is uncertain. Check the platform before retrying so nothing posts twice.', href: '#/inbox', cta: 'Check now' });
  if (ov.approvals_pending) out.push({ tone: 'amber', icon: 'check', title: `${ov.approvals_pending} draft${ov.approvals_pending === 1 ? '' : 's'} awaiting your approval`, text: 'Nothing is published until you approve it.', href: '#/inbox', cta: 'Review' });
  if (ov.manual_pending) out.push({ tone: 'amber', icon: 'edit', title: `${ov.manual_pending} manual task${ov.manual_pending === 1 ? '' : 's'} ready to post`, text: 'Text is written for you. Post it, then paste the live URL so it can be verified.', href: '#/inbox', cta: 'Open' });
  const next = steps.find((s) => !s.done);
  if (next) out.push({ tone: 'accent', icon: 'rocket', title: next.label, text: next.why, href: next.href, cta: 'Set up' });
  if (!ov.kill_switch) for (const s of (portfolio?.sites || []).filter(x => x.enabled && x.top).slice(0, 3)) {
    out.push({ tone: 'accent', icon: 'target', title: `${s.name || s.domain}: ${s.top.title}`, text: `Portfolio priority ${s.score}/100 · ${s.top.basis === 'measured_inputs' ? 'Measured inputs' : 'Estimate'}`, href: `#/sites/${s.site_id}/opportunities`, cta: 'Review' });
  }
  return out.slice(0, 5);
}

const ACTION_TONE = {
  red: 'bg-red-50 text-red-700 ring-red-200',
  amber: 'bg-amber-50 text-amber-700 ring-amber-200',
  accent: 'bg-accent-soft text-accent-strong ring-transparent',
};

export default function Overview() {
  const { data: ov, loading } = useApi('/overview', { live: ['action', 'job', 'log', 'site'] });
  const { data: integ } = useApi('/integrations', { live: [] });
  const { data: sites } = useApi('/sites', { live: ['site', 'action'] });
  const portfolio = useApi('/portfolio', { live: ['site', 'action'] });
  if (loading && !ov) return <PageSkeleton />;
  if (!ov) return null;
  const a = ov.actions_30d || {};
  const live = (a.published || 0) + (a.verified || 0);
  const attempted = live + (a.submitted || 0) + (a.failed || 0) + (a.needs_review || 0);
  const configured = new Set((integ?.configured || []).map((i) => i.connector));
  const steps = [
    { done: ov.sites > 0, label: 'Add your first site', why: 'Any page works: a product, article, tool or landing page.', href: '#/sites?add=1' },
    { done: ov.llm_configured, label: 'Connect an AI provider (optional)', why: 'Anthropic or any OpenAI-compatible model, for articles and replies. Without one, posts and listings are drafted from your page\'s own facts.', href: '#/integrations' },
    { done: ['devto', 'hashnode', 'bluesky', 'mastodon', 'indexnow'].some((c) => configured.has(c)), label: 'Connect a publishing channel', why: 'Lets approved posts publish through official APIs.', href: '#/integrations' },
    { done: configured.has('google'), label: 'Connect Search Console + GA4', why: 'Measures real traffic and conversions so ranking learns what works.', href: '#/integrations' },
    { done: ov.autopilot_on > 0, label: 'Turn on Autopilot', why: 'Discovers, ranks and prepares work for a site every day.', href: '#/sites' },
  ];
  const doneSteps = steps.filter((s) => s.done).length;
  const todo = nextActions(ov, portfolio.data, steps);
  const awaiting = ov.approvals_pending + ov.manual_pending + ov.needs_review;
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    days.push({ x: d, y: ov.daily.find((r) => r.date === d)?.live || 0 });
  }
  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <section className="anim-in hero-glow relative overflow-hidden rounded-3xl border border-line bg-surface px-6 py-7 shadow-card md:px-8">
        <div className="grid-dots pointer-events-none absolute inset-y-0 right-0 hidden w-1/2 opacity-60 [mask-image:linear-gradient(to_left,black,transparent)] md:block" aria-hidden />
        <div className="relative flex flex-wrap items-end justify-between gap-5">
          <div className="min-w-0">
            <div className="text-sm font-medium text-zinc-500">{greeting()}</div>
            <h1 className="mt-1 text-[28px] font-semibold leading-tight tracking-[-0.025em] text-zinc-900 md:text-[32px]">
              {awaiting ? <>You have <span className="brand-text">{awaiting} thing{awaiting === 1 ? '' : 's'}</span> to decide</> : ov.opportunities_open ? <><span className="brand-text">{fmt(ov.opportunities_open)} opportunities</span> are ready</> : <>Let’s find your <span className="brand-text">next audience</span></>}
            </h1>
            <p className="mt-2 max-w-xl text-sm text-zinc-500">
              {fmt(ov.sites)} site{ov.sites === 1 ? '' : 's'} · {fmt(ov.autopilot_on)} on Autopilot · {fmt(live)} publication{live === 1 ? '' : 's'} went live in the last 30 days
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => go('/inbox')}><Icon name="inbox" className="size-4" />Open inbox</Button>
            <Button variant="primary" onClick={() => go('/sites?add=1')}><Icon name="plus" className="size-4" />Add sites</Button>
          </div>
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-5">
        <Card title="Next best actions" subtitle="Ranked: problems first, then decisions, then growth" icon="sparkles" className="lg:col-span-3" pad={false}>
          {todo.length ? (
            <ul className="divide-y divide-line px-2 pb-2">
              {todo.map((t) => (
                <li key={t.title}>
                  <a href={t.href} className="group flex items-center gap-3.5 rounded-xl px-3 py-3 transition hover:bg-zinc-50">
                    <span className={cx('flex size-9 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset', ACTION_TONE[t.tone])}><Icon name={t.icon} className="size-4" /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-zinc-900">{t.title}</span>
                      <span className="block truncate text-xs text-zinc-500">{t.text}</span>
                    </span>
                    <span className="hidden shrink-0 items-center gap-1 text-xs font-medium text-accent-strong sm:flex">{t.cta}<Icon name="arrowRight" className="size-3.5 transition group-hover:translate-x-0.5" /></span>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <div className="flex items-center gap-3 px-5 pb-5 pt-2 text-sm text-zinc-600"><span className="flex size-9 items-center justify-center rounded-xl bg-green-50 text-green-700"><Icon name="check" className="size-4" /></span>All clear. Autopilot will surface new work as it finds it.</div>
          )}
        </Card>

        <Card title="Setup" subtitle={doneSteps === steps.length ? 'Everything is connected' : `${doneSteps} of ${steps.length} complete`} icon="rocket" className="lg:col-span-2">
          <Meter value={doneSteps} max={steps.length} tone="brand-gradient" className="mb-4" />
          <ol className="space-y-1">
            {steps.map((s) => (
              <li key={s.label}>
                <a href={s.href} className={cx('flex items-center gap-3 rounded-lg px-2 py-1.5 text-sm transition', s.done ? 'text-zinc-500' : 'text-zinc-800 hover:bg-zinc-50')}>
                  <span className={cx('flex size-5 shrink-0 items-center justify-center rounded-full', s.done ? 'bg-success text-white' : 'ring-1 ring-inset ring-zinc-300')}>{s.done && <Icon name="check" className="size-3" strokeWidth={2.6} />}</span>
                  <span className={cx('flex-1', s.done && 'line-through decoration-zinc-300')}>{s.label}</span>
                  {!s.done && <Icon name="arrowRight" className="size-3.5 text-zinc-400" />}
                </a>
              </li>
            ))}
          </ol>
        </Card>
      </div>

      <PortfolioPanel {...portfolio} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat icon="globe" label="Sites" value={fmt(ov.sites)} hint={`${ov.autopilot_on} on Autopilot`} onClick={() => go('/sites')} />
        <Stat icon="target" label="Open opportunities" value={fmt(ov.opportunities_open)} hint="scored and ready" />
        <Stat icon="inbox" label="Awaiting you" value={fmt(awaiting)} hint={`incl. ${ov.manual_pending} manual task${ov.manual_pending === 1 ? '' : 's'}`} tone={ov.needs_review ? 'red' : ov.approvals_pending ? 'amber' : undefined} onClick={() => go('/inbox')} />
        <Stat icon="rocket" label="Live (30 days)" value={fmt(live)} hint={`${attempted} attempted · ${a.failed || 0} failed`} tone={live ? 'green' : undefined} />
        <Stat icon="link" label="Live backlinks" value={fmt(ov.backlinks_live)} hint="re-checked daily" />
        <Stat icon="coin" label="AI spend today" value={usd(ov.llm.spent_today)} hint={`of ${usd(ov.llm.budget)} budget`} tone={ov.llm.spent_today >= ov.llm.budget ? 'red' : undefined}>
          <Meter value={ov.llm.spent_today} max={ov.llm.budget} className="mt-2.5" />
        </Stat>
      </div>

      <div className="grid gap-6 lg:grid-cols-5">
        <Card title="Publications that went live" subtitle="Published or verified, per day, last 30 days" icon="chart" className="lg:col-span-3">
          <BarChart title="Live publications per day" data={days} label="Went live" caption="Counts only confirmed publications. Submissions awaiting confirmation are excluded." />
          <div className="mt-5 grid grid-cols-3 gap-3 border-t border-line pt-4">
            {[['Submitted, unconfirmed', a.submitted], ['Needs review', a.needs_review], ['Mentions (30 days)', ov.mentions_30d]].map(([k, v]) => (
              <div key={k} className="rounded-xl bg-zinc-50 px-3 py-2.5"><div className="tnum text-lg font-semibold text-zinc-900">{fmt(v || 0)}</div><div className="text-xs text-zinc-500">{k}</div></div>
            ))}
          </div>
        </Card>
        <Card title="Live activity" subtitle="Streaming from the execution log" icon="pulse" className="lg:col-span-2" actions={<a href="#/ops" className="text-xs font-medium text-accent-strong hover:underline">All logs</a>}>
          {ov.recent.length ? (
            <ul className="relative -my-1 max-h-[360px] overflow-y-auto pr-1 scroll-thin before:absolute before:bottom-3 before:left-[3.5px] before:top-3 before:w-px before:bg-line">
              {ov.recent.map((l) => <LogLine key={l.id} l={l} />)}
            </ul>
          ) : <p className="text-sm text-zinc-500">No activity yet. Add a site to get started.</p>}
        </Card>
      </div>

      {sites?.length > 0 && (
        <Card title="Your sites" subtitle="Status, pipeline and results at a glance" icon="globe" pad={false} actions={<a href="#/sites" className="text-xs font-medium text-accent-strong hover:underline">Manage</a>}>
          <ul className="grid gap-3 p-5 pt-2 sm:grid-cols-2 xl:grid-cols-3">
            {sites.slice(0, 6).map((s) => (
              <li key={s.id}>
                <a href={`#/sites/${s.id}`} className="group block rounded-xl border border-line p-4 transition hover:-translate-y-px hover:shadow-lift">
                  <div className="flex items-center gap-3">
                    <SiteAvatar domain={s.domain} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold text-zinc-900">{s.name || s.domain}</div>
                      <div className="truncate text-xs text-zinc-500">{s.domain}</div>
                    </div>
                    <StatusBadge status={s.status} />
                  </div>
                  <div className="mt-4 grid grid-cols-3 gap-2 text-center">
                    {[['Open', s.open_opportunities], ['Live', s.live_actions], ['Links', s.backlinks]].map(([k, v]) => (
                      <div key={k} className="rounded-lg bg-zinc-50 py-2"><div className="tnum text-sm font-semibold text-zinc-900">{fmt(v || 0)}</div><div className="text-[11px] text-zinc-500">{k}</div></div>
                    ))}
                  </div>
                  <div className="mt-3 flex items-center justify-between text-xs">
                    <span className={cx('flex items-center gap-1.5', s.autopilot ? 'text-green-700' : 'text-zinc-500')}><span className={cx('size-1.5 rounded-full', s.autopilot ? 'bg-green-700' : 'bg-zinc-400')} />{s.autopilot ? 'Autopilot on' : 'Autopilot off'}</span>
                    {s.autopilot && <span className="text-zinc-400">next {timeAgo(s.next_cycle_at)}</span>}
                  </div>
                </a>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

const AVATAR_HUES = ['from-indigo-500 to-violet-500', 'from-sky-500 to-indigo-500', 'from-emerald-500 to-teal-500', 'from-amber-500 to-orange-500', 'from-pink-500 to-rose-500', 'from-violet-500 to-fuchsia-500'];
export function SiteAvatar({ domain = '', className = 'size-9' }) {
  let h = 0;
  for (const c of domain) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return <span className={cx('flex shrink-0 items-center justify-center rounded-xl bg-gradient-to-br text-sm font-semibold uppercase text-white', AVATAR_HUES[h % AVATAR_HUES.length], className)} aria-hidden>{domain.replace(/^www\./, '').charAt(0) || '?'}</span>;
}
