import { useEffect, useMemo, useRef, useState } from 'react';
import { api, connectEvents, disconnectEvents, useLive, useRoute, go } from './api.js';
import { Button, Spinner, Modal, Icon, Logo, Kbd, Tabs, cx, useToast, useTheme } from './components/ui.jsx';
import Login from './pages/Login.jsx';
import Overview from './pages/Overview.jsx';
import Sites from './pages/Sites.jsx';
import SiteDetail from './pages/SiteDetail.jsx';
import Inbox from './pages/Inbox.jsx';
import Integrations from './pages/Integrations.jsx';
import Settings from './pages/Settings.jsx';
import Operations from './pages/Operations.jsx';
import Results from './pages/Results.jsx';

// Five workspaces. Older paths (/integrations, /settings, /ops) stay valid deep links and
// open inside Growth Engine; `match` lists every first path segment a workspace owns.
const NAV = [
  { group: 'Workspaces', items: [
    { path: '', label: 'Command Center', icon: 'home', match: [''] },
    { path: 'sites', label: 'Assets', icon: 'globe', match: ['sites'] },
    { path: 'integrations', label: 'Growth Engine', icon: 'bolt', match: ['integrations', 'settings', 'ops'] },
    { path: 'inbox', label: 'Decisions', icon: 'inbox', badge: true, match: ['inbox'] },
    { path: 'results', label: 'Results', icon: 'chart', match: ['results'] },
  ] },
];
const ENGINE_TABS = [
  { id: 'integrations', label: 'Integrations' },
  { id: 'settings', label: 'Autopilot & limits' },
  { id: 'ops', label: 'Operations' },
];
const ALL_NAV = NAV.flatMap((g) => g.items);
const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** Growth Engine workspace: integrations, Autopilot settings and operations as tabs. */
function Engine({ tab, children }) {
  return (
    <div className="space-y-5">
      <Tabs tabs={ENGINE_TABS} active={tab} onChange={(t) => go(`/${t}`)} />
      {children}
    </div>
  );
}

/** ⌘K / Ctrl+K: jump to any page or site, or run a common command, from the keyboard. */
function CommandPalette({ open, onClose, commands }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [sites, setSites] = useState([]);
  const input = useRef(null);
  useEffect(() => {
    if (!open) return;
    setQ('');
    setSel(0);
    api('/sites').then(setSites).catch(() => setSites([]));
    setTimeout(() => input.current?.focus(), 0);
  }, [open]);
  const items = useMemo(() => {
    const all = [
      ...ALL_NAV.map((n) => ({ id: `nav:${n.path}`, group: 'Go to', label: n.label, icon: n.icon, run: () => go(`/${n.path}`) })),
      ...sites.map((s) => ({ id: `site:${s.id}`, group: 'Sites', label: s.name || s.domain, hint: s.domain, icon: 'globe', run: () => go(`/sites/${s.id}`) })),
      ...commands,
    ];
    const t = q.trim().toLowerCase();
    return t ? all.filter((i) => `${i.label} ${i.hint || ''} ${i.group}`.toLowerCase().includes(t)) : all;
  }, [q, sites, commands]);
  if (!open) return null;
  const pick = (i) => {
    onClose();
    i?.run();
  };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSel((x) => Math.min(items.length - 1, x + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSel((x) => Math.max(0, x - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(items[sel]);
    } else if (e.key === 'Escape') onClose();
  };
  let lastGroup = null;
  return (
    <div className="anim-fade fixed inset-0 z-[70] flex items-start justify-center bg-zinc-950/45 p-4 pt-[12vh] backdrop-blur-[3px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Command palette" className="anim-pop w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-surface shadow-pop">
        <div className="flex items-center gap-3 border-b border-line px-4">
          <Icon name="search" className="size-4 text-zinc-400" />
          <input ref={input} value={q} onChange={(e) => { setQ(e.target.value); setSel(0); }} onKeyDown={onKey} placeholder="Search pages, sites and commands…" className="h-12 flex-1 bg-transparent text-sm text-zinc-900 outline-none placeholder:text-zinc-400" aria-label="Search" />
          <Kbd>Esc</Kbd>
        </div>
        <ul className="max-h-[50vh] overflow-y-auto p-2 scroll-thin" role="listbox">
          {!items.length && <li className="px-3 py-8 text-center text-sm text-zinc-500">No matches for “{q}”</li>}
          {items.map((i, idx) => {
            const head = i.group !== lastGroup;
            lastGroup = i.group;
            return (
              <li key={i.id}>
                {head && <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wider text-zinc-400">{i.group}</div>}
                <button role="option" aria-selected={idx === sel} onMouseEnter={() => setSel(idx)} onClick={() => pick(i)} className={cx('flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm', idx === sel ? 'bg-accent-soft text-accent-strong' : 'text-zinc-700')}>
                  <Icon name={i.icon} className="size-4 opacity-80" />
                  <span className="flex-1 truncate">{i.label}</span>
                  {i.hint && <span className="truncate text-xs text-zinc-400">{i.hint}</span>}
                  {idx === sel && <Icon name="arrowRight" className="size-3.5" />}
                </button>
              </li>
            );
          })}
        </ul>
        <div className="flex items-center gap-3 border-t border-line bg-surface-2 px-4 py-2 text-[11px] text-zinc-500">
          <span className="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> move</span>
          <span className="flex items-center gap-1"><Kbd>↵</Kbd> open</span>
        </div>
      </div>
    </div>
  );
}

function Shell({ children, route }) {
  const toast = useToast();
  const theme = useTheme();
  const [ov, setOv] = useState(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const [palette, setPalette] = useState(false);
  const path = route.parts.join('/');
  const load = () => api('/overview').then(setOv).catch(() => {});
  useEffect(() => {
    load();
  }, []);
  useLive(['action', 'kill_switch', 'job'], load, 1500);
  useEffect(() => {
    const on = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((x) => !x);
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
  useEffect(() => setMobileNav(false), [path]);
  const killed = ov?.kill_switch;
  const toggleKill = async (on) => {
    setBusy(true);
    try {
      await api('/kill-switch', { method: 'POST', body: { on } });
      toast(on ? 'Emergency stop activated — all processing halted' : 'Processing resumed', on ? 'error' : 'success');
      setConfirmStop(false);
      load();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const inboxCount = (ov?.approvals_pending || 0) + (ov?.manual_pending || 0) + (ov?.needs_review || 0);
  const current = route.parts[0] || '';
  const page = ALL_NAV.find((n) => n.match.includes(current));
  const spent = ov?.llm?.spent_today || 0;
  const budget = Number(ov?.llm?.budget || 0);
  const commands = [
    { id: 'cmd:add', group: 'Commands', label: 'Add sites', icon: 'plus', run: () => go('/sites?add=1') },
    { id: 'cmd:theme', group: 'Commands', label: theme.dark ? 'Switch to light theme' : 'Switch to dark theme', icon: theme.dark ? 'sun' : 'moon', run: theme.toggle },
    killed
      ? { id: 'cmd:resume', group: 'Commands', label: 'Resume processing', icon: 'play', run: () => toggleKill(false) }
      : { id: 'cmd:stop', group: 'Commands', label: 'Emergency stop…', icon: 'stop', run: () => setConfirmStop(true) },
  ];
  const running = ov?.queue?.running || 0;
  const status = killed ? ['bg-red-500', 'Stopped', 'emergency stop is on'] : running ? ['bg-emerald-400', 'Working', `${running} job${running === 1 ? '' : 's'} running`] : ['bg-emerald-400', 'Idle', 'waiting for scheduled work'];

  const sidebar = (
    <>
      <div className="flex items-center gap-3 px-4 pb-4 pt-5">
        <Logo className="size-9" />
        <div className="min-w-0">
          <div className="text-[15px] font-semibold tracking-[-0.01em] text-white">GrowthPilot</div>
          <div className="text-[11px] text-white/45">Autonomous growth engine</div>
        </div>
      </div>
      <div className="px-3 pb-2">
        <button onClick={() => setPalette(true)} className="flex w-full items-center gap-2 rounded-lg bg-white/[0.06] px-3 py-2 text-left text-[13px] text-white/55 ring-1 ring-inset ring-white/[0.06] transition hover:bg-white/[0.09] hover:text-white/85">
          <Icon name="search" className="size-3.5" />
          <span className="flex-1">Search or jump to…</span>
          <span className="rounded border border-white/10 px-1 text-[10px] text-white/45">{isMac ? '⌘K' : 'Ctrl K'}</span>
        </button>
      </div>
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-3 scroll-thin">
        {NAV.map((g) => (
          <div key={g.group}>
            <div className="px-3 pb-1.5 text-[10.5px] font-medium uppercase tracking-[0.08em] text-white/35">{g.group}</div>
            <div className="space-y-0.5">
              {g.items.map((n) => {
                const active = n.match.includes(current);
                return (
                  <a key={n.path} href={`#/${n.path}`} onClick={() => setMobileNav(false)} aria-current={active ? 'page' : undefined} className={cx('group relative flex items-center gap-3 rounded-lg px-3 py-2 text-[13.5px] font-medium transition', active ? 'bg-white/[0.08] text-white' : 'text-white/55 hover:bg-white/[0.04] hover:text-white')}>
                    {active && <span className="brand-gradient absolute inset-y-1.5 left-0 w-[3px] rounded-full" aria-hidden />}
                    <Icon name={n.icon} className={cx('size-[17px]', active ? 'text-white' : 'text-white/45 group-hover:text-white/70')} />
                    <span className="flex-1">{n.label}</span>
                    {n.badge && inboxCount > 0 && <span className="tnum rounded-full bg-amber-400 px-1.5 py-px text-[11px] font-semibold text-zinc-950">{inboxCount}</span>}
                  </a>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
      <div className="m-3 space-y-3 rounded-xl bg-white/[0.04] p-3.5 ring-1 ring-inset ring-white/[0.06]">
        <div className="flex items-center gap-2 text-xs">
          <span className={cx('size-2 shrink-0 rounded-full', status[0], !killed && running > 0 && 'live-dot text-emerald-400')} aria-hidden />
          <span className="font-medium text-white/85">{status[1]}</span>
          <span className="truncate text-white/45">· {status[2]}</span>
        </div>
        <div>
          <div className="mb-1.5 flex justify-between text-[11px]"><span className="text-white/45">AI spend today</span><span className="tnum text-white/70">${spent.toFixed(2)} / ${budget.toFixed(2)}</span></div>
          <div className="h-1 overflow-hidden rounded-full bg-white/10"><div className={cx('h-full rounded-full', budget && spent >= budget ? 'bg-red-500' : 'brand-gradient')} style={{ width: `${budget ? Math.min(100, (spent / budget) * 100) : 0}%` }} /></div>
        </div>
        <div className="flex justify-between text-[11px]"><span className="text-white/45">Queue</span><span className="tnum text-white/70">{ov?.queue?.queued || 0} queued · {running} running</span></div>
      </div>
      <div className="flex items-center justify-between border-t border-white/[0.06] px-4 py-3">
        <button className="flex items-center gap-2 text-xs text-white/45 transition hover:text-white/85" onClick={() => api('/auth/logout', { method: 'POST' }).then(() => window.location.reload())}><Icon name="logout" className="size-3.5" />Sign out</button>
        <button onClick={theme.toggle} className="rounded-md p-1.5 text-white/45 transition hover:bg-white/[0.06] hover:text-white/85" aria-label={theme.dark ? 'Switch to light theme' : 'Switch to dark theme'} title={theme.dark ? 'Light theme' : 'Dark theme'}><Icon name={theme.dark ? 'sun' : 'moon'} className="size-4" /></button>
      </div>
    </>
  );

  return (
    <div className="flex h-full">
      <aside className="hidden w-64 shrink-0 flex-col bg-sidebar md:flex">{sidebar}</aside>
      {mobileNav && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div className="anim-fade absolute inset-0 bg-zinc-950/50 backdrop-blur-[2px]" onClick={() => setMobileNav(false)} />
          <aside className="anim-in absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col bg-sidebar shadow-pop">{sidebar}</aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {killed && (
          <div className="flex flex-wrap items-center justify-between gap-3 bg-danger px-4 py-2.5 text-sm text-white md:px-8">
            <span className="flex items-center gap-2"><Icon name="stop" className="size-4" /><span><strong>Emergency stop is on.</strong> No jobs run and nothing is published until you resume.</span></span>
            <button className="rounded-lg bg-white/15 px-3 py-1.5 text-xs font-semibold ring-1 ring-inset ring-white/30 transition hover:bg-white/25 disabled:opacity-60" disabled={busy} onClick={() => toggleKill(false)}>{busy ? 'Resuming…' : 'Resume processing'}</button>
          </div>
        )}
        <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line bg-surface/80 px-4 backdrop-blur-md md:px-8">
          <div className="flex min-w-0 items-center gap-2">
            <button className="-ml-1 rounded-lg p-1.5 text-zinc-600 hover:bg-zinc-100 md:hidden" onClick={() => setMobileNav(true)} aria-label="Open menu"><Icon name="menu" className="size-5" /></button>
            <Logo className="size-6 md:hidden" />
            <nav className="flex min-w-0 items-center gap-1.5 text-sm" aria-label="Breadcrumb">
              <span className="hidden text-zinc-400 sm:inline">GrowthPilot</span>
              <Icon name="arrowRight" className="hidden size-3 text-zinc-300 sm:inline" />
              <span className="truncate font-medium text-zinc-800">{page?.label || 'Command Center'}</span>
            </nav>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {ov && !ov.llm_configured && (
              <a href="#/integrations" className="hidden items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-200 transition hover:brightness-95 lg:inline-flex" title="Posts and listings are drafted from your page's own facts; articles and replies need you or an AI provider">
                <span className="size-1.5 rounded-full bg-amber-600" />No AI · page-fact drafts
              </a>
            )}
            <button onClick={() => setPalette(true)} className="rounded-lg p-2 text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 md:hidden" aria-label="Search"><Icon name="search" className="size-4" /></button>
            <button onClick={theme.toggle} className="hidden rounded-lg p-2 text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 sm:inline-flex" aria-label={theme.dark ? 'Switch to light theme' : 'Switch to dark theme'}><Icon name={theme.dark ? 'sun' : 'moon'} className="size-4" /></button>
            {!killed && <Button variant="danger-soft" size="sm" className="whitespace-nowrap" onClick={() => setConfirmStop(true)}><Icon name="stop" className="size-3.5" /><span className="hidden sm:inline">Emergency stop</span><span className="sm:hidden">Stop</span></Button>}
          </div>
        </header>
        <main className="min-w-0 flex-1 overflow-y-auto px-4 pb-16 pt-6 md:px-8 md:pt-8 scroll-thin">
          <div key={path}>{children}</div>
        </main>
      </div>
      <CommandPalette open={palette} onClose={() => setPalette(false)} commands={commands} />
      <Modal open={confirmStop} onClose={() => setConfirmStop(false)} title="Activate emergency stop?" footer={<><Button onClick={() => setConfirmStop(false)}>Cancel</Button><Button variant="danger" loading={busy} onClick={() => toggleKill(true)}>Stop everything</Button></>}>
        <p className="text-sm leading-relaxed text-zinc-600">All background processing halts immediately: in-flight jobs are aborted, queued publications stay queued, and autopilot cycles pause. Any publication that was mid-request is marked <em>Needs review</em> so you can check for duplicates. You can resume at any time.</p>
      </Modal>
    </div>
  );
}

export default function App() {
  const route = useRoute();
  const [auth, setAuth] = useState(null);
  const check = () => api('/auth/status').then(setAuth).catch(() => setAuth({ authenticated: false, setup_required: false }));
  useEffect(() => {
    check();
    const on = () => setAuth((a) => ({ ...a, authenticated: false }));
    window.addEventListener('gp:unauthorized', on);
    return () => window.removeEventListener('gp:unauthorized', on);
  }, []);
  useEffect(() => {
    if (auth?.authenticated) connectEvents();
    else disconnectEvents();
  }, [auth?.authenticated]);
  if (!auth) return <div className="flex h-full items-center justify-center text-zinc-400"><Spinner /></div>;
  if (!auth.authenticated) return <Login setupRequired={auth.setup_required} tokenRequired={auth.setup_token_required} onDone={check} />;
  const [p0, p1, p2] = route.parts;
  let page;
  if (!p0) page = <Overview />;
  else if (p0 === 'sites' && p1) page = <SiteDetail id={Number(p1)} tab={p2 || 'overview'} />;
  else if (p0 === 'sites') page = <Sites openAdd={route.query.get('add') === '1'} />;
  else if (p0 === 'inbox') page = <Inbox />;
  else if (p0 === 'results') page = <Results />;
  else if (p0 === 'integrations') page = <Engine tab="integrations"><Integrations query={route.query} /></Engine>;
  else if (p0 === 'settings') page = <Engine tab="settings"><Settings /></Engine>;
  else if (p0 === 'ops') page = <Engine tab="ops"><Operations /></Engine>;
  else {
    go('/');
    page = null;
  }
  return <Shell route={route}>{page}</Shell>;
}
