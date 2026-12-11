import { useCallback, useMemo, useRef, useState } from 'react';

// Reference palette (validated): categorical slots in fixed order, chart chrome inks.
export const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600'];
const INK = { primary: 'var(--chart-ink)', secondary: 'var(--chart-muted)', grid: 'var(--chart-grid)', axis: 'var(--chart-axis)', surface: 'var(--chart-surface)' };

function useWidth() {
  const [w, setW] = useState(600);
  const ro = useRef(null);
  // Callback ref: re-attaches when the plot element mounts after an empty state.
  const ref = useCallback((el) => {
    ro.current?.disconnect();
    if (el) {
      ro.current = new ResizeObserver(([e]) => setW(Math.max(240, Math.floor(e.contentRect.width))));
      ro.current.observe(el);
    }
  }, []);
  return [ref, w];
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}
const shortDate = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

function TableView({ rows, columns }) {
  return (
    <div className="max-h-64 overflow-auto scroll-thin">
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-surface text-zinc-500"><tr>{columns.map((c) => <th key={c} className="px-2 py-1 text-left font-medium">{c}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-line">{r.map((v, j) => <td key={j} className="tnum px-2 py-1">{v}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function ChartFrame({ title, caption, legend, table, children }) {
  const [showTable, setShowTable] = useState(false);
  return (
    <figure className="min-w-0">
      <div className="mb-2 flex items-start justify-between gap-2">
        <figcaption className="text-xs font-medium text-zinc-700">{title}</figcaption>
        <button className="text-[11px] text-zinc-500 underline-offset-2 hover:underline" onClick={() => setShowTable((x) => !x)}>{showTable ? 'Chart' : 'Table'}</button>
      </div>
      {legend}
      {showTable ? table : children}
      {caption && <p className="mt-1 text-[11px] text-zinc-500">{caption}</p>}
    </figure>
  );
}

/** Line chart (one y-scale) with crosshair tooltip; legend + end labels when ≥2 series. */
export function LineChart({ title, caption, series, height = 180, yFormat = (v) => v.toLocaleString() }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const dates = useMemo(() => [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))].sort(), [series]);
  const m = { l: 44, r: series.length > 1 ? 70 : 14, t: 8, b: 22 };
  const iw = width - m.l - m.r;
  const ih = height - m.t - m.b;
  const max = niceMax(Math.max(0, ...series.flatMap((s) => s.points.map((p) => p.y))));
  const x = (d) => m.l + (dates.length <= 1 ? iw / 2 : (dates.indexOf(d) / (dates.length - 1)) * iw);
  const y = (v) => m.t + ih - (v / max) * ih;
  const ticks = [0, max / 2, max];
  const xTicks = dates.length <= 6 ? dates : [dates[0], dates[Math.floor(dates.length / 2)], dates[dates.length - 1]];
  const onMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left - m.l;
    const i = Math.round((px / Math.max(1, iw)) * (dates.length - 1));
    setHover(dates[Math.max(0, Math.min(dates.length - 1, i))]);
  };
  const legend = series.length > 1 && (
    <div className="mb-1 flex flex-wrap gap-3 text-[11px] text-zinc-600">
      {series.map((s, i) => <span key={s.name} className="inline-flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 rounded" style={{ background: s.color || SERIES[i] }} />{s.name}</span>)}
    </div>
  );
  const table = <TableView columns={['Date', ...series.map((s) => s.name)]} rows={dates.map((d) => [d, ...series.map((s) => { const p = s.points.find((q) => q.x === d); return p ? yFormat(p.y) : '—'; })])} />;
  if (!dates.length) return <ChartFrame title={title} caption={caption}><div className="flex h-24 items-center justify-center text-xs text-zinc-400">No data yet</div></ChartFrame>;
  return (
    <ChartFrame title={title} caption={caption} legend={legend} table={table}>
      <div ref={ref} className="relative">
        <svg width={width} height={height} role="img" aria-label={title} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={m.l} x2={width - m.r} y1={y(t)} y2={y(t)} style={{ stroke: t === 0 ? INK.axis : INK.grid }} strokeWidth="1" />
              <text x={m.l - 6} y={y(t) + 3} textAnchor="end" fontSize="10" style={{ fill: INK.secondary }}>{yFormat(t)}</text>
            </g>
          ))}
          {xTicks.map((d) => <text key={d} x={x(d)} y={height - 6} textAnchor="middle" fontSize="10" style={{ fill: INK.secondary }}>{shortDate(d)}</text>)}
          {series.map((s, i) => {
            const color = s.color || SERIES[i];
            const pts = s.points.filter((p) => dates.includes(p.x)).sort((a, b) => a.x.localeCompare(b.x));
            const last = pts[pts.length - 1];
            return (
              <g key={s.name}>
                <path d={pts.map((p, j) => `${j ? 'L' : 'M'}${x(p.x)},${y(p.y)}`).join('')} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
                {pts.length === 1 && <circle cx={x(pts[0].x)} cy={y(pts[0].y)} r="4" fill={color} style={{ stroke: INK.surface }} strokeWidth="2" />}
                {series.length > 1 && last && <text x={x(last.x) + 6} y={y(last.y) + 3} fontSize="10" style={{ fill: INK.primary }}>{s.name}</text>}
              </g>
            );
          })}
          {hover && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={m.t} y2={m.t + ih} style={{ stroke: INK.axis }} strokeDasharray="3 3" />
              {series.map((s, i) => {
                const p = s.points.find((q) => q.x === hover);
                return p ? <circle key={s.name} cx={x(hover)} cy={y(p.y)} r="4" fill={s.color || SERIES[i]} style={{ stroke: INK.surface }} strokeWidth="2" /> : null;
              })}
            </g>
          )}
        </svg>
        {hover && (
          <div className="pointer-events-none absolute top-1 z-10 rounded-md bg-zinc-900 px-2.5 py-1.5 text-[11px] text-white shadow-lg" style={{ left: Math.min(x(hover) + 10, width - 150) }}>
            <div className="mb-0.5 font-medium">{shortDate(hover)}</div>
            {series.map((s, i) => {
              const p = s.points.find((q) => q.x === hover);
              return <div key={s.name} className="flex items-center gap-1.5"><span className="inline-block size-2 rounded-full" style={{ background: s.color || SERIES[i] }} />{s.name}: <span className="tnum font-semibold">{p ? yFormat(p.y) : '—'}</span></div>;
            })}
          </div>
        )}
      </div>
    </ChartFrame>
  );
}

/** Single-series bar chart, rounded data-ends on the baseline, 2px gaps, per-bar tooltip. */
export function BarChart({ title, caption, data, height = 160, color = SERIES[0], yFormat = (v) => v.toLocaleString(), label = 'Value' }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const m = { l: 36, r: 8, t: 8, b: 22 };
  const iw = width - m.l - m.r;
  const ih = height - m.t - m.b;
  const max = niceMax(Math.max(0, ...data.map((d) => d.y)));
  const bw = data.length ? Math.min(28, iw / data.length - 2) : 0;
  const bx = (i) => m.l + (iw / Math.max(1, data.length)) * (i + 0.5) - bw / 2;
  const by = (v) => m.t + ih - (v / max) * ih;
  const table = <TableView columns={['Date', label]} rows={data.map((d) => [d.x, yFormat(d.y)])} />;
  if (!data.length) return <ChartFrame title={title} caption={caption}><div className="flex h-24 items-center justify-center text-xs text-zinc-400">No data yet</div></ChartFrame>;
  const xTicks = data.length <= 7 ? data.map((d) => d.x) : [data[0].x, data[Math.floor(data.length / 2)].x, data[data.length - 1].x];
  return (
    <ChartFrame title={title} caption={caption} table={table}>
      <div ref={ref} className="relative">
        <svg width={width} height={height} role="img" aria-label={title}>
          {[0, max / 2, max].map((t) => (
            <g key={t}>
              <line x1={m.l} x2={width - m.r} y1={by(t)} y2={by(t)} style={{ stroke: t === 0 ? INK.axis : INK.grid }} />
              <text x={m.l - 6} y={by(t) + 3} textAnchor="end" fontSize="10" style={{ fill: INK.secondary }}>{yFormat(t)}</text>
            </g>
          ))}
          {data.map((d, i) => {
            const h = Math.max(0, m.t + ih - by(d.y));
            const r = Math.min(4, bw / 2, h);
            const x0 = bx(i);
            const y0 = by(d.y);
            const path = h > 0 ? `M${x0},${m.t + ih} V${y0 + r} Q${x0},${y0} ${x0 + r},${y0} H${x0 + bw - r} Q${x0 + bw},${y0} ${x0 + bw},${y0 + r} V${m.t + ih} Z` : '';
            return (
              <g key={d.x} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                <rect x={x0 - 1} y={m.t} width={bw + 2} height={ih} fill="transparent" />
                {path && <path d={path} fill={color} opacity={hover == null || hover === i ? 1 : 0.55} />}
              </g>
            );
          })}
          {xTicks.map((t) => <text key={t} x={bx(data.findIndex((d) => d.x === t)) + bw / 2} y={height - 6} textAnchor="middle" fontSize="10" style={{ fill: INK.secondary }}>{shortDate(t)}</text>)}
        </svg>
        {hover != null && (
          <div className="pointer-events-none absolute top-1 z-10 rounded-md bg-zinc-900 px-2.5 py-1.5 text-[11px] text-white shadow-lg" style={{ left: Math.min(bx(hover) + bw + 6, width - 120) }}>
            <div className="font-medium">{shortDate(data[hover].x)}</div>
            <div>{label}: <span className="tnum font-semibold">{yFormat(data[hover].y)}</span></div>
          </div>
        )}
      </div>
    </ChartFrame>
  );
}
