import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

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

// ---- icons (24px stroke paths; one consistent set)
export const ICONS = {
  home: 'M3 10.5 12 3l9 7.5M5 9v11h5v-6h4v6h5V9',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18',
  inbox: 'M3 13h5l1.5 2.5h5L16 13h5M5 5h14l2 8v6H3v-6z',
  plug: 'M9 7V3m6 4V3M7 7h10v4a5 5 0 0 1-10 0zM12 16v5',
  pulse: 'M3 12h4l3-8 4 16 3-8h4',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 0 1-4 0v-.1A1.7 1.7 0 0 0 7 19.4l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 13.7H3a2 2 0 0 1 0-4h.1A1.7 1.7 0 0 0 4.6 7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10.3 3V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  plus: 'M12 5v14M5 12h14',
  stop: 'M7 7h10v10H7z',
  play: 'M8 5v14l11-7z',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  menu: 'M4 6h16M4 12h16M4 18h16',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'M5 12.5 10 17 19 7',
  arrowRight: 'M5 12h14M13 6l6 6-6 6',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  sparkles: 'M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z',
  target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 12h.01',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  rocket: 'M5 15c-1.5 1.5-2 5-2 5s3.5-.5 5-2M9 15l-3-3c1-4 4.5-8 12-9-1 7.5-5 11-9 12zM14.5 9.5h.01',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  coin: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM15 9.5c-.5-1-1.6-1.5-3-1.5-1.7 0-3 .8-3 2s1.3 1.7 3 2 3 .8 3 2-1.3 2-3 2c-1.4 0-2.5-.5-3-1.5M12 6.5v11',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
  alert: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 16v-4M12 8h.01',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  user: 'M20 21a8 8 0 0 0-16 0M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10z',
  logout: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3',
  layers: 'M12 3 2 8l10 5 10-5zM2 13l10 5 10-5M2 18l10 5 10-5',
  edit: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
};

export function Icon({ name, d, className = 'size-4', strokeWidth = 1.8 }) {
  return (
    <svg className={cx('shrink-0', className)} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d || ICONS[name]} />
    </svg>
  );
}

export function Logo({ className = 'size-8' }) {
  return (
    <span className={cx('brand-gradient relative inline-flex shrink-0 items-center justify-center rounded-[10px] text-white shadow-[0_6px_16px_-6px_rgb(99_102_241/0.7)]', className)}>
      <svg viewBox="0 0 24 24" className="size-[58%]" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 16l5-5 4 4 7-7" />
        <path d="M15 8h5v5" />
      </svg>
    </span>
  );
}

export function Button({ variant = 'secondary', size = 'md', loading, className, children, ...props }) {
  const v = {
    primary: 'bg-accent text-white shadow-[0_1px_2px_rgb(0_0_0/0.1),inset_0_1px_0_rgb(255_255_255/0.12)] hover:brightness-110 active:brightness-95',
    secondary: 'bg-surface text-zinc-800 ring-1 ring-inset ring-zinc-200 shadow-card hover:bg-zinc-50 hover:ring-zinc-300',
    danger: 'bg-danger text-white shadow-[0_1px_2px_rgb(0_0_0/0.1),inset_0_1px_0_rgb(255_255_255/0.12)] hover:brightness-110',
    'danger-soft': 'bg-red-50 text-danger-strong ring-1 ring-inset ring-red-200 hover:brightness-95',
    ghost: 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900',
    success: 'bg-success text-white shadow-[0_1px_2px_rgb(0_0_0/0.1),inset_0_1px_0_rgb(255_255_255/0.12)] hover:brightness-110',
  }[variant];
  const s = { sm: 'h-7 px-2.5 text-xs rounded-md', md: 'h-9 px-3.5 text-sm rounded-lg', lg: 'h-11 px-5 text-sm rounded-lg' }[size];
  return (
    <button className={cx('inline-flex select-none items-center justify-center gap-1.5 font-medium transition-[background,box-shadow,filter,color] duration-150 disabled:cursor-not-allowed disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 focus-visible:ring-offset-1', v, s, className)} disabled={loading || props.disabled} {...props}>
      {loading && <Spinner className="size-3.5" />}
      {children}
    </button>
  );
}

export function Spinner({ className = 'size-5' }) {
  return <svg className={cx('animate-spin', className)} viewBox="0 0 24 24" fill="none" aria-label="Loading"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity=".2" strokeWidth="3" /><path d="M22 12a10 10 0 0 0-10-10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" /></svg>;
}

export function Skeleton({ className }) {
  return <div className={cx('skeleton rounded-md', className)} />;
}

/** Placeholder layout shown while a page's first data loads (instead of a lone spinner). */
export function PageSkeleton({ rows = 3 }) {
  return (
    <div className="mx-auto max-w-7xl space-y-6" aria-busy="true">
      <div className="space-y-2"><Skeleton className="h-7 w-48" /><Skeleton className="h-4 w-80 max-w-full" /></div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}</div>
      {Array.from({ length: rows }, (_, i) => <Skeleton key={i} className="h-40 rounded-2xl" />)}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions, eyebrow, children }) {
  return (
    <div className="anim-in flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
      <div className="min-w-0">
        {eyebrow && <div className="mb-1 text-xs font-medium text-zinc-500">{eyebrow}</div>}
        <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-900">{title}</h1>
        {subtitle && <p className="mt-1 max-w-2xl text-sm text-zinc-500">{subtitle}</p>}
        {children}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Card({ title, subtitle, actions, children, className, pad = true, icon }) {
  return (
    <section className={cx('anim-in min-w-0 rounded-2xl border border-line bg-surface shadow-card', className)}>
      {(title || actions) && (
        <header className="flex items-start justify-between gap-3 px-5 pb-1 pt-4">
          <div className="flex min-w-0 items-start gap-2.5">
            {icon && <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-strong"><Icon name={icon} className="size-4" /></span>}
            <div className="min-w-0">
              <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-zinc-900">{title}</h3>
              {subtitle && <p className="mt-0.5 text-xs text-zinc-500">{subtitle}</p>}
            </div>
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={pad ? 'p-5' : title || actions ? 'pt-3' : ''}>{children}</div>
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
const DOTS = { gray: 'bg-zinc-400', blue: 'bg-blue-700', green: 'bg-green-700', amber: 'bg-amber-600', red: 'bg-red-700', violet: 'bg-violet-700' };
export function Badge({ tone = 'gray', children, className, title, dot }) {
  return (
    <span title={title} className={cx('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset', TONES[tone] || TONES.gray, className)}>
      {dot && <span className={cx('size-1.5 rounded-full', DOTS[tone] || DOTS.gray)} aria-hidden />}
      {children}
    </span>
  );
}

const STATUS = {
  // actions
  pending_approval: ['amber', 'Awaiting approval'],
  approved: ['blue', 'Approved · queued'],
  running: ['blue', 'Running'],
  submitted: ['violet', 'Submitted (unconfirmed)'],
  published: ['green', 'Published'],
  verified: ['green', 'Verified live + link'],
  failed: ['red', 'Failed'],
  cancelled: ['gray', 'Cancelled'],
  manual_todo: ['amber', 'Manual task'],
  needs_review: ['red', 'Needs review'],
  // opportunities / content
  new: ['blue', 'New'],
  drafted: ['violet', 'Drafted'],
  queued: ['blue', 'Queued'],
  done: ['green', 'Done'],
  dismissed: ['gray', 'Dismissed'],
  blocked: ['red', 'Blocked'],
  draft: ['blue', 'Draft'],
  used: ['green', 'Used'],
  rejected: ['gray', 'Rejected'],
  expired: ['gray', 'Expired'],
  // sites / integrations / jobs
  ready: ['green', 'Ready'],
  pending: ['blue', 'Queued for analysis'],
  analyzing: ['blue', 'Analyzing'],
  error: ['red', 'Error'],
  ok: ['green', 'Connected'],
  unverified: ['amber', 'Not tested'],
  env: ['green', 'From environment'],
  dead: ['red', 'Dead'],
  live: ['green', 'Live'],
  missing: ['red', 'Missing'],
  wrong_target: ['amber', 'Wrong target'],
};
export function StatusBadge({ status, title }) {
  const [tone, label] = STATUS[status] || ['gray', String(status || '').replace(/_/g, ' ')];
  return <Badge tone={tone} title={title} dot>{label}</Badge>;
}

const STAT_ICON_TONE = { red: 'bg-red-50 text-red-700', amber: 'bg-amber-50 text-amber-700', green: 'bg-green-50 text-green-700', default: 'bg-accent-soft text-accent-strong' };
export function Stat({ label, value, hint, onClick, tone, icon, children }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick} className={cx('anim-in group relative flex min-w-0 flex-col rounded-2xl border border-line bg-surface p-4 text-left shadow-card transition', onClick && 'cursor-pointer hover:-translate-y-px hover:shadow-lift focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50')}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-zinc-500">{label}</span>
        {icon && <span className={cx('flex size-7 items-center justify-center rounded-lg', STAT_ICON_TONE[tone] || STAT_ICON_TONE.default)}><Icon name={icon} className="size-3.5" /></span>}
      </div>
      <div className={cx('tnum mt-2 text-[26px] font-semibold leading-none tracking-[-0.02em]', tone === 'red' ? 'text-danger' : tone === 'amber' ? 'text-amber-600' : 'text-zinc-900')}>{value}</div>
      {hint && <div className="mt-1.5 pr-4 text-xs text-zinc-500">{hint}</div>}
      {children}
      {onClick && <Icon name="arrowRight" className="absolute bottom-4 right-4 size-3.5 text-zinc-300 transition group-hover:translate-x-0.5 group-hover:text-zinc-500" />}
    </Tag>
  );
}

/** A thin progress meter, e.g. spend against budget. */
export function Meter({ value, max, tone, className }) {
  const p = max > 0 ? Math.min(1, value / max) : 0;
  const color = tone || (p >= 1 ? 'bg-danger' : p >= 0.8 ? 'bg-amber-600' : 'bg-accent');
  return <div className={cx('h-1.5 overflow-hidden rounded-full bg-zinc-100', className)} role="meter" aria-valuenow={value} aria-valuemin={0} aria-valuemax={max}><div className={cx('h-full rounded-full transition-[width] duration-500', color)} style={{ width: `${p * 100}%` }} /></div>;
}

export function Kbd({ children }) {
  return <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-zinc-200 bg-zinc-50 px-1 font-sans text-[10px] font-medium text-zinc-500">{children}</kbd>;
}

export function Modal({ open, onClose, title, children, footer, wide }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const on = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', on);
    const prev = document.activeElement;
    ref.current?.querySelector('input,textarea,select')?.focus();
    return () => {
      window.removeEventListener('keydown', on);
      prev?.focus?.();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="anim-fade fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-zinc-950/45 p-4 pt-[8vh] backdrop-blur-[3px]" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={title} className={cx('anim-pop w-full overflow-hidden rounded-2xl border border-line bg-surface shadow-pop', wide ? 'max-w-4xl' : 'max-w-lg')}>
        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          <h2 className="text-base font-semibold tracking-[-0.01em]">{title}</h2>
          <button onClick={onClose} className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" aria-label="Close"><Icon name="close" className="size-4" /></button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto px-5 pb-5 pt-2 scroll-thin">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-line bg-surface-2 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export function Tabs({ tabs, active, onChange }) {
  return (
    <div className="-mx-1 overflow-x-auto px-1 scroll-thin">
      <div role="tablist" className="inline-flex gap-0.5 rounded-xl bg-zinc-100 p-1">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={active === t.id} onClick={() => onChange(t.id)} className={cx('flex items-center whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-medium transition', active === t.id ? 'bg-surface text-zinc-900 shadow-card' : 'text-zinc-500 hover:text-zinc-800')}>
            {t.label}
            {t.count != null && t.count > 0 && <span className={cx('tnum ml-1.5 rounded-full px-1.5 text-[11px]', active === t.id ? 'bg-accent-soft text-accent-strong' : 'bg-zinc-200 text-zinc-600')}>{t.count}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Empty({ title, children, action, icon = 'sparkles' }) {
  return (
    <div className="anim-in grid-dots flex flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-300 px-6 py-12 text-center">
      <span className="mb-3 flex size-11 items-center justify-center rounded-2xl bg-surface text-accent shadow-card ring-1 ring-line"><Icon name={icon} className="size-5" /></span>
      <div className="text-sm font-semibold text-zinc-900">{title}</div>
      {children && <div className="mt-1 max-w-md text-sm text-zinc-500">{children}</div>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

/** Inline explanation box (tips, warnings, errors) with an icon. */
export function Callout({ tone = 'blue', title, children, action, className }) {
  const t = { blue: ['info', 'bg-blue-50 ring-blue-200 text-blue-900', 'text-blue-700'], amber: ['alert', 'bg-amber-50 ring-amber-200 text-amber-900', 'text-amber-700'], red: ['alert', 'bg-red-50 ring-red-200 text-red-800', 'text-red-700'], green: ['check', 'bg-green-50 ring-green-200 text-green-900', 'text-green-700'] }[tone];
  return (
    <div className={cx('flex flex-wrap items-start gap-3 rounded-xl p-3.5 text-sm ring-1 ring-inset', t[1], className)}>
      <Icon name={t[0]} className={cx('mt-0.5 size-4', t[2])} />
      <div className="min-w-0 flex-1">
        {title && <div className="font-semibold">{title}</div>}
        {children && <div className={cx(title && 'mt-0.5', 'opacity-90')}>{children}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export function Field({ label, help, children }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-zinc-700">{label}</span>
      {children}
      {help && <span className="mt-1.5 block text-xs text-zinc-500">{help}</span>}
    </label>
  );
}
const inputBase = 'rounded-lg border border-zinc-200 bg-surface px-3 py-2 text-sm text-zinc-900 shadow-card outline-none transition placeholder:text-zinc-400 hover:border-zinc-300 focus:border-accent focus:ring-3 focus:ring-accent/15 disabled:opacity-60';
// Full width unless the caller sets its own width (w-auto, w-24…); max-w-* still combines with full width.
const inputCls = (extra) => cx(/(^|\s)w-/.test(extra || '') ? null : 'w-full', inputBase, extra);
export const Input = (p) => <input {...p} className={inputCls(p.className)} />;
export const Textarea = (p) => <textarea {...p} className={inputCls(cx('font-[inherit]', p.className))} />;
export const Select = ({ children, ...p }) => <select {...p} className={inputCls(cx('pr-8', p.className))}>{children}</select>;

export function Toggle({ checked, onChange, label, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} className={cx('relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-50', checked ? 'bg-accent' : 'bg-zinc-300')}>
      <span className={cx('inline-block size-4 rounded-full bg-white shadow-[0_1px_3px_rgb(0_0_0/0.25)] transition-transform duration-200', checked ? 'translate-x-4.5' : 'translate-x-0.5')} />
    </button>
  );
}

export function ScoreBar({ score }) {
  const tone = score >= 70 ? 'var(--gp-success)' : score >= 50 ? 'var(--gp-accent)' : 'var(--color-zinc-400)';
  return (
    <div className="flex items-center gap-2" title={`Priority score ${Math.round(score)}/100`}>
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
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className="anim-pop pointer-events-auto flex items-start gap-2.5 rounded-xl border border-line bg-surface px-4 py-3 text-sm text-zinc-800 shadow-pop">
            <span className={cx('mt-0.5 flex size-4.5 shrink-0 items-center justify-center rounded-full text-white', t.tone === 'error' ? 'bg-danger' : t.tone === 'success' ? 'bg-success' : 'bg-accent')}>
              <Icon name={t.tone === 'error' ? 'close' : t.tone === 'success' ? 'check' : 'info'} className="size-3" strokeWidth={2.6} />
            </span>
            <span className="min-w-0 flex-1">{t.msg}</span>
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

// ---- theme: 'light' | 'dark' | 'system' (default), remembered in this browser
const THEME_KEY = 'gp-theme';
const readPref = () => {
  try {
    return localStorage.getItem(THEME_KEY) || 'system';
  } catch {
    return 'system';
  }
};
export function applyTheme(pref = readPref()) {
  const dark = pref === 'dark' || (pref === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', Boolean(dark));
  return Boolean(dark);
}
export function useTheme() {
  const [pref, setPref] = useState(readPref);
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    setDark(applyTheme(pref));
    if (pref !== 'system' || !window.matchMedia) return undefined;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = () => setDark(applyTheme('system'));
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [pref]);
  const set = (p) => {
    try {
      localStorage.setItem(THEME_KEY, p);
    } catch {
      /* private mode: keep it for this visit only */
    }
    setPref(p);
  };
  return { pref, dark, set, toggle: () => set(dark ? 'light' : 'dark') };
}

export const CHANNEL_LABEL = {
  hackernews: 'Hacker News', reddit: 'Reddit', github: 'GitHub', stackexchange: 'Stack Exchange', devto: 'DEV', hashnode: 'Hashnode',
  bluesky: 'Bluesky', mastodon: 'Mastodon', indexnow: 'IndexNow', directory: 'Directories', web: 'Web outreach', manual: 'Manual',
  pinterest: 'Pinterest', shorts: 'Short video', facebook: 'Facebook groups', quora: 'Quora',
};
export const KIND_LABEL = {
  discussion: 'Discussion reply', community: 'Community post', launch: 'Launch', link_submission: 'Link submission', listing: 'Listing',
  publish: 'Article', social: 'Social post', indexing: 'Indexing ping', resource_page: 'Resource page', newsletter: 'Newsletter', directory: 'Directory', editorial: 'Editorial', podcast: 'Podcast',
  pin: 'Pin', short: 'Short video script', group_post: 'Group post', answer: 'Answer',
};
