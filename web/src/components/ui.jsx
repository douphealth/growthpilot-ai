import { createContext, useCallback, useContext, useEffect, useState } from 'react';

export const cx = (...c) => c.filter(Boolean).join(' ');

export function timeAgo(ts) {
  if (!ts) return '—';
  const s = (Date.now() - Date.parse(ts)) / 1000;
  const fut = s < 0;
  const a = Math.abs(s);
  const v = a < 60 ? `${Math.round(a)}s` : a < 3600 ? `${Math.round(a / 60)}m` : a < 86400 ? `${Math.round(a / 3600)}h` : `${Math.round(a / 86400)}d`;
  return fut ? `in ${v}` : `${v} ago`;
}
export const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? '—' : Number(n).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
export const usd = (n) => `$${Number(n || 0).toFixed(2)}`;
export const pct = (n) => (n == null ? '—' : `${Math.round(n * 100)}%`);

export function Button({ variant = 'secondary', size = 'md', loading, className, children, ...props }) {
  const v = {
    primary: 'bg-[#257de0] text-white hover:bg-[#1b64be] shadow-sm',
    secondary: 'bg-white text-zinc-800 border border-zinc-300 hover:bg-zinc-50 shadow-sm',
    danger: 'bg-[#dc3c3d] text-white hover:bg-[#b92e2f] shadow-sm',
    ghost: 'text-zinc-600 hover:bg-zinc-100',
    success: 'bg-[#0f7d23] text-white hover:bg-[#0b6a1c] shadow-sm',
  }[variant];
  const s = { sm: 'h-7 px-2.5 text-xs', md: 'h-9 px-3.5 text-sm', lg: 'h-11 px-5 text-sm' }[size];
  return (
    <button className={cx('inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#257de0]/50', v, s, className)} disabled={loading || props.disabled} {...props}>
      {loading && <Spinner className="size-3.5" />}
      {children}
    </button>
  );
}

export function Spinner({ className = 'size-5' }) {
  return <svg className={cx('animate-spin', className)} viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity=".25" strokeWidth="4" /><path d="M22 12a10 10 0 0 0-10-10" stroke="currentColor" strokeWidth="4" strokeLinecap="round" /></svg>;
}

export function Card({ title, subtitle, actions, children, className, pad = true }) {
  return (
    <section className={cx('rounded-xl border border-zinc-200 bg-white shadow-[0_1px_2px_rgba(0,0,0,0.04)]', className)}>
      {(title || actions) && (
        <header className="flex items-start justify-between gap-3 border-b border-zinc-100 px-5 py-3.5">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-zinc-900">{title}</h3>
            {subtitle && <p className="mt-0.5 text-xs text-zinc-500">{subtitle}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={pad ? 'p-5' : ''}>{children}</div>
    </section>
  );
}

const TONES = {
  gray: 'bg-zinc-100 text-zinc-700 ring-zinc-200',
  blue: 'bg-blue-50 text-blue-700 ring-blue-200',
  green: 'bg-green-50 text-green-800 ring-green-200',
  amber: 'bg-amber-50 text-amber-800 ring-amber-200',
  red: 'bg-red-50 text-red-700 ring-red-200',
  violet: 'bg-violet-50 text-violet-700 ring-violet-200',
};
export function Badge({ tone = 'gray', children, className, title }) {
  return <span title={title} className={cx('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset', TONES[tone], className)}>{children}</span>;
}

const STATUS = {
  // actions
  pending_approval: ['amber', 'Awaiting approval', '◷'],
  approved: ['blue', 'Approved · queued', '→'],
  running: ['blue', 'Running', '↻'],
  submitted: ['violet', 'Submitted (unconfirmed)', '↗'],
  published: ['green', 'Published', '✓'],
  verified: ['green', 'Verified live + link', '✓✓'],
  failed: ['red', 'Failed', '✕'],
  cancelled: ['gray', 'Cancelled', '–'],
  manual_todo: ['amber', 'Manual task', '✎'],
  needs_review: ['red', 'Needs review', '!'],
  // opportunities / content
  new: ['blue', 'New', ''],
  drafted: ['violet', 'Drafted', ''],
  queued: ['blue', 'Queued', ''],
  done: ['green', 'Done', '✓'],
  dismissed: ['gray', 'Dismissed', ''],
  blocked: ['red', 'Blocked', '!'],
  draft: ['blue', 'Draft', ''],
  used: ['green', 'Used', '✓'],
  rejected: ['gray', 'Rejected', ''],
  // sites / integrations / jobs
  ready: ['green', 'Ready', '✓'],
  analyzing: ['blue', 'Analyzing', '↻'],
  error: ['red', 'Error', '!'],
  ok: ['green', 'Connected', '✓'],
  unverified: ['amber', 'Not tested', '?'],
  env: ['green', 'From environment', '✓'],
  dead: ['red', 'Dead', '✕'],
  live: ['green', 'Live', '✓'],
  missing: ['red', 'Missing', '✕'],
};
export function StatusBadge({ status, title }) {
  const [tone, label, icon] = STATUS[status] || ['gray', status, ''];
  return <Badge tone={tone} title={title}>{icon && <span aria-hidden>{icon}</span>}{label}</Badge>;
}

export function Stat({ label, value, hint, onClick, tone }) {
  return (
    <button type="button" onClick={onClick} disabled={!onClick} className={cx('rounded-xl border border-zinc-200 bg-white p-4 text-left shadow-[0_1px_2px_rgba(0,0,0,0.04)]', onClick && 'hover:border-zinc-300 hover:shadow-sm cursor-pointer')}>
      <div className="text-xs font-medium text-zinc-500">{label}</div>
      <div className={cx('tnum mt-1 text-2xl font-semibold tracking-tight', tone === 'red' ? 'text-[#dc3c3d]' : tone === 'amber' ? 'text-amber-600' : 'text-zinc-900')}>{value}</div>
      {hint && <div className="mt-0.5 text-xs text-zinc-500">{hint}</div>}
    </button>
  );
}

export function Modal({ open, onClose, title, children, footer, wide }) {
  useEffect(() => {
    if (!open) return undefined;
    const on = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-zinc-950/40 p-4 pt-[8vh] backdrop-blur-[2px]" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div role="dialog" aria-modal="true" aria-label={title} className={cx('w-full rounded-xl bg-white shadow-2xl', wide ? 'max-w-4xl' : 'max-w-lg')}>
        <div className="flex items-center justify-between border-b border-zinc-100 px-5 py-3.5">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button onClick={onClose} className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" aria-label="Close">✕</button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto p-5 scroll-thin">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export function Tabs({ tabs, active, onChange }) {
  return (
    <div className="flex gap-1 overflow-x-auto border-b border-zinc-200 scroll-thin">
      {tabs.map((t) => (
        <button key={t.id} onClick={() => onChange(t.id)} className={cx('-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition', active === t.id ? 'border-[#257de0] text-[#1b64be]' : 'border-transparent text-zinc-500 hover:text-zinc-800')}>
          {t.label}
          {t.count != null && <span className="ml-1.5 rounded-full bg-zinc-100 px-1.5 text-[11px] text-zinc-600">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Empty({ title, children, action }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-zinc-300 px-6 py-10 text-center">
      <div className="text-sm font-medium text-zinc-800">{title}</div>
      {children && <div className="mt-1 max-w-md text-sm text-zinc-500">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Field({ label, help, children }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-zinc-700">{label}</span>
      {children}
      {help && <span className="mt-1 block text-xs text-zinc-500">{help}</span>}
    </label>
  );
}
const inputBase = 'rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm shadow-sm outline-none transition focus:border-[#257de0] focus:ring-2 focus:ring-[#257de0]/20';
// Full width unless the caller sets its own width (w-auto, w-24…); max-w-* still combines with full width.
const inputCls = (extra) => cx(/(^|\s)w-/.test(extra || '') ? null : 'w-full', inputBase, extra);
export const Input = (p) => <input {...p} className={inputCls(p.className)} />;
export const Textarea = (p) => <textarea {...p} className={inputCls(cx('font-[inherit]', p.className))} />;
export const Select = ({ children, ...p }) => <select {...p} className={inputCls(cx('pr-8', p.className))}>{children}</select>;

export function Toggle({ checked, onChange, label, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} className={cx('relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition disabled:opacity-50', checked ? 'bg-[#257de0]' : 'bg-zinc-300')}>
      <span className={cx('inline-block size-4 rounded-full bg-white shadow transition', checked ? 'translate-x-4.5' : 'translate-x-0.5')} />
    </button>
  );
}

export function ScoreBar({ score }) {
  const tone = score >= 70 ? '#0f7d23' : score >= 50 ? '#257de0' : '#a1a1aa';
  return (
    <div className="flex items-center gap-2" title={`Priority score ${score}/100`}>
      <div className="h-1.5 w-14 overflow-hidden rounded-full bg-zinc-100"><div className="h-full rounded-full" style={{ width: `${score}%`, background: tone }} /></div>
      <span className="tnum w-6 text-xs font-semibold text-zinc-700">{Math.round(score)}</span>
    </div>
  );
}

// ---- toasts
const ToastCtx = createContext(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const push = useCallback((msg, tone = 'info') => {
    const id = Math.random();
    setItems((x) => [...x, { id, msg, tone }]);
    setTimeout(() => setItems((x) => x.filter((i) => i.id !== id)), tone === 'error' ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-80 flex-col gap-2" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={cx('pointer-events-auto rounded-lg px-4 py-3 text-sm shadow-lg ring-1', t.tone === 'error' ? 'bg-red-50 text-red-800 ring-red-200' : t.tone === 'success' ? 'bg-green-50 text-green-900 ring-green-200' : 'bg-zinc-900 text-white ring-zinc-800')}>
            {t.msg}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/** Wraps an async action with loading state + toast feedback. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  const run = useCallback(async (key, fn, success) => {
    setBusy(key);
    try {
      const r = await fn();
      if (success) toast(success, 'success');
      return r;
    } catch (err) {
      toast(err.message, 'error');
      return undefined;
    } finally {
      setBusy(null);
    }
  }, [toast]);
  return [busy, run];
}

export const CHANNEL_LABEL = {
  hackernews: 'Hacker News', reddit: 'Reddit', github: 'GitHub', stackexchange: 'Stack Exchange', devto: 'DEV', hashnode: 'Hashnode',
  bluesky: 'Bluesky', mastodon: 'Mastodon', indexnow: 'IndexNow', directory: 'Directories', web: 'Web outreach', manual: 'Manual',
};
export const KIND_LABEL = {
  discussion: 'Discussion reply', community: 'Community post', launch: 'Launch', link_submission: 'Link submission', listing: 'Listing',
  publish: 'Article', social: 'Social post', indexing: 'Indexing ping', resource_page: 'Resource page', newsletter: 'Newsletter', directory: 'Directory', editorial: 'Editorial', podcast: 'Podcast',
};
