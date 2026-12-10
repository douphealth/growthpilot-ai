import { useEffect, useState } from 'react';
import { api, connectEvents, disconnectEvents, useLive, useRoute, go } from './api.js';
import { Button, Spinner, Modal, cx, useToast } from './components/ui.jsx';
import Login from './pages/Login.jsx';
import Overview from './pages/Overview.jsx';
import Sites from './pages/Sites.jsx';
import SiteDetail from './pages/SiteDetail.jsx';
import Inbox from './pages/Inbox.jsx';
import Integrations from './pages/Integrations.jsx';
import Settings from './pages/Settings.jsx';
import Operations from './pages/Operations.jsx';

const NAV = [
  { path: '', label: 'Overview', icon: 'M3 12l9-9 9 9M5 10v10h14V10' },
  { path: 'sites', label: 'Sites', icon: 'M3 5h18v14H3zM3 9h18' },
  { path: 'inbox', label: 'Inbox', icon: 'M4 4h16v12H15l-3 3-3-3H4z', badge: true },
  { path: 'integrations', label: 'Integrations', icon: 'M8 7V3m8 4V3M6 7h12v4a6 6 0 0 1-12 0zM12 17v4' },
  { path: 'ops', label: 'Operations', icon: 'M4 6h16M4 12h10M4 18h7' },
  { path: 'settings', label: 'Settings', icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 0 1-4 0v-.1A1.7 1.7 0 0 0 7 19.4l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 13.7H3a2 2 0 0 1 0-4h.1A1.7 1.7 0 0 0 4.6 7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10.3 3V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9' },
];

function Icon({ d, className = 'size-4' }) {
  return <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;
}

function Shell({ children, route }) {
  const toast = useToast();
  const [ov, setOv] = useState(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const load = () => api('/overview').then(setOv).catch(() => {});
  useEffect(() => {
    load();
  }, []);
  useLive(['action', 'kill_switch', 'job'], load, 1500);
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
  return (
    <div className="flex h-full">
      <aside className={cx('fixed inset-y-0 left-0 z-40 w-60 shrink-0 flex-col bg-[#111318] text-zinc-300 md:static md:flex', mobileNav ? 'flex' : 'hidden')}>
        <div className="flex items-center gap-2.5 px-5 py-5">
          <img src="/favicon.svg" alt="" className="size-7" />
          <div>
            <div className="text-sm font-semibold text-white">GrowthPilot AI</div>
            <div className="text-[11px] text-zinc-500">Promotion & growth engine</div>
          </div>
        </div>
        <nav className="flex-1 space-y-0.5 px-3">
          {NAV.map((n) => (
            <a key={n.path} href={`#/${n.path}`} onClick={() => setMobileNav(false)} className={cx('flex items-center gap-2.5 rounded-md px-3 py-2 text-sm transition', current === n.path ? 'bg-white/10 text-white' : 'hover:bg-white/5 hover:text-white')}>
              <Icon d={n.icon} />
              <span className="flex-1">{n.label}</span>
              {n.badge && inboxCount > 0 && <span className="rounded-full bg-amber-400 px-1.5 text-[11px] font-semibold text-zinc-900">{inboxCount}</span>}
            </a>
          ))}
        </nav>
        <div className="space-y-2 border-t border-white/10 p-4 text-[11px] text-zinc-500">
          <div className="flex justify-between"><span>LLM spend today</span><span className="tnum text-zinc-300">${(ov?.llm?.spent_today || 0).toFixed(2)} / ${ov?.llm?.budget ?? '—'}</span></div>
          <div className="flex justify-between"><span>Queue</span><span className="tnum text-zinc-300">{ov?.queue?.queued || 0} queued · {ov?.queue?.running || 0} running</span></div>
          <button className="text-zinc-500 hover:text-zinc-300" onClick={() => api('/auth/logout', { method: 'POST' }).then(() => window.location.reload())}>Sign out</button>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        {killed && (
          <div className="flex items-center justify-between gap-3 bg-[#dc3c3d] px-6 py-2 text-sm text-white">
            <span><strong>Emergency stop is active.</strong> No jobs run and nothing is published until you resume.</span>
            <Button size="sm" variant="secondary" loading={busy} onClick={() => toggleKill(false)}>Resume processing</Button>
          </div>
        )}
        <header className="flex items-center justify-between gap-3 border-b border-zinc-200 bg-white px-4 py-3 md:px-8">
          <button className="rounded p-1.5 text-zinc-600 hover:bg-zinc-100 md:hidden" onClick={() => setMobileNav((x) => !x)} aria-label="Menu"><Icon d="M4 6h16M4 12h16M4 18h16" className="size-5" /></button>
          <div className="min-w-0 flex-1 text-xs text-zinc-500">
            {ov && !ov.llm_configured && <span className="inline-block rounded bg-amber-50 px-2 py-1 text-amber-800 ring-1 ring-amber-200"><span className="hidden sm:inline">Anthropic not configured — analysis falls back to heuristics and AI writing is off. </span><span className="sm:hidden">AI writing off · </span><a className="underline" href="#/integrations">Add key</a></span>}
          </div>
          {!killed && <Button variant="danger" size="sm" className="shrink-0 whitespace-nowrap" onClick={() => setConfirmStop(true)}><Icon d="M6 6h12v12H6z" className="size-3.5" />Emergency stop</Button>}
        </header>
        <main className="min-w-0 flex-1 overflow-y-auto px-4 py-6 md:px-8 scroll-thin">{children}</main>
      </div>
      <Modal open={confirmStop} onClose={() => setConfirmStop(false)} title="Activate emergency stop?" footer={<><Button onClick={() => setConfirmStop(false)}>Cancel</Button><Button variant="danger" loading={busy} onClick={() => toggleKill(true)}>Stop everything</Button></>}>
        <p className="text-sm text-zinc-600">All background processing halts immediately: in-flight jobs are aborted, queued publications stay queued, and autopilot cycles pause. Any publication that was mid-request is marked <em>Needs review</em> so you can check for duplicates. You can resume at any time.</p>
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
  else if (p0 === 'sites') page = <Sites />;
  else if (p0 === 'inbox') page = <Inbox />;
  else if (p0 === 'integrations') page = <Integrations query={route.query} />;
  else if (p0 === 'settings') page = <Settings />;
  else if (p0 === 'ops') page = <Operations />;
  else {
    go('/');
    page = null;
  }
  return <Shell route={route}>{page}</Shell>;
}
