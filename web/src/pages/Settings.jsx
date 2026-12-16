import { useEffect, useState } from 'react';
import { api, useApi } from '../api.js';
import { Button, Card, Field, Input, Select, Spinner, PageHeader, Modal, useAction, useToast, CHANNEL_LABEL } from '../components/ui.jsx';

const MODELS = [
  ['claude-opus-5-5', 'Claude Opus 5.5 — best quality'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5 — balanced'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5 — fastest, cheapest'],
  ['claude-fable-5-2', 'Claude Fable 5.2 — most capable'],
];
const MODES = [
  ['approval', 'Require approval'],
  ['auto', 'Publish automatically'],
  ['manual', 'Never automate (manual task)'],
];
const AUTOPILOT_FIELDS = [
  ['base_interval_hours', 'Base cycle interval (hours)', 'Adapts between this and the maximum depending on results.'],
  ['max_interval_hours', 'Maximum interval (hours)'],
  ['min_score', 'Minimum opportunity score (0–100)', 'Opportunities below this are never acted on automatically.'],
  ['max_actions_per_cycle', 'Publishing actions per cycle'],
  ['max_manual_tasks_per_cycle', 'Manual tasks prepared per cycle'],
  ['pause_after_empty_cycles', 'Pause after N cycles with nothing to do'],
  ['pause_after_consecutive_failures', 'Pause after N consecutive failures'],
  ['reanalyze_after_days', 'Re-analyze the page every N days'],
  ['visibility_every_days', 'Measure AI visibility every N days (0 = off)', 'Off by default: a few samples per question are noise. aeo-optimization owns visibility work.'],
  ['max_pending_approvals', 'Waiting approvals per site', 'Autopilot stops preparing work for a site at this many.'],
  ['max_pending_manual', 'Waiting manual tasks per site'],
];

const num = (v) => (v === '' ? '' : Number(v));

function NumberField({ label, help, value, onChange, step = 1, min = 0, max }) {
  return (
    <Field label={label} help={help}>
      <Input type="number" step={step} min={min} max={max} value={value} onChange={(e) => onChange(num(e.target.value))} />
    </Field>
  );
}

function PasswordCard() {
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [busy, run] = useAction();
  const save = () => run('p', () => api('/auth/password', { method: 'POST', body: { current: cur, next } }).then(() => { setCur(''); setNext(''); }), 'Password changed — other sessions were signed out');
  return (
    <Card title="Admin password">
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Current password"><Input type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} /></Field>
        <Field label="New password" help="At least 10 characters."><Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></Field>
        <div className="flex items-end"><Button disabled={!cur || next.length < 10} loading={busy === 'p'} onClick={save}>Change password</Button></div>
      </div>
    </Card>
  );
}

export default function Settings() {
  const { data, loading, reload } = useApi('/settings', { live: [] });
  const [s, setS] = useState(null);
  const [busy, run] = useAction();
  const toast = useToast();
  const [confirm, setConfirm] = useState(null);
  useEffect(() => {
    if (data) setS(structuredClone(data));
  }, [data]);
  if (loading || !s) return <div className="flex justify-center py-20"><Spinner /></div>;
  const set = (path, value) => {
    setS((prev) => {
      const next = structuredClone(prev);
      const keys = path.split('.');
      let o = next;
      for (const k of keys.slice(0, -1)) o = o[k];
      o[keys.at(-1)] = value;
      return next;
    });
  };
  const changed = Object.keys(s).filter((k) => k !== 'kill_switch' && JSON.stringify(s[k]) !== JSON.stringify(data[k]));
  // Loosening a safety limit (auto-publishing, higher budgets or pace, coordination off) needs
  // the password again: the server says which changes, and the save is retried with it.
  const save = async (password) => {
    const patch = Object.fromEntries(changed.map((k) => [k, s[k]]));
    if (password) patch.confirm_password = password;
    const r = await run('save', async () => {
      try {
        return await api('/settings', { method: 'PUT', body: patch });
      } catch (err) {
        if (err.data?.needs_password && !password) {
          setConfirm({ changes: err.data.changes || [], password: '' });
          return undefined;
        }
        throw err;
      }
    });
    if (r) {
      toast('Settings saved', 'success');
      setConfirm(null);
      reload();
    }
  };
  const weightSum = Object.values(s.scoring.weights).reduce((a, b) => a + (Number(b) || 0), 0);
  const connectors = Object.keys(s.approval);
  return (
    <div className="mx-auto max-w-5xl space-y-6 pb-20">
      <PageHeader title="Settings" subtitle="Guardrails for every site. Changes apply from the next job." />

      <Card title="Approval & publishing" subtitle="How each connected platform is executed. 'Publish automatically' still passes every quality, compliance, rate-limit and budget check." pad={false}>
        <div className="overflow-x-auto scroll-thin"><table className="w-full min-w-[560px] text-sm">
          <thead className="border-b border-line bg-surface-2 text-left text-[11px] uppercase tracking-wider text-zinc-500"><tr><th className="px-5 py-2 font-medium">Connector</th><th className="px-3 py-2 font-medium">Mode</th><th className="px-3 py-2 font-medium">Max per hour</th><th className="px-3 py-2 font-medium">Max per day</th></tr></thead>
          <tbody className="divide-y divide-line">
            {connectors.map((c) => (
              <tr key={c}>
                <td className="px-5 py-2 font-medium">{CHANNEL_LABEL[c] || c}</td>
                <td className="px-3 py-2"><Select value={s.approval[c]} onChange={(e) => set(`approval.${c}`, e.target.value)} className="h-8 py-0">{MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></td>
                <td className="px-3 py-2"><Input type="number" min={0} className="h-8 w-24 py-0" value={s.rate_limits[c]?.per_hour ?? 0} onChange={(e) => set(`rate_limits.${c}`, { ...(s.rate_limits[c] || {}), per_hour: num(e.target.value) })} /></td>
                <td className="px-3 py-2"><Input type="number" min={0} className="h-8 w-24 py-0" value={s.rate_limits[c]?.per_day ?? 0} onChange={(e) => set(`rate_limits.${c}`, { ...(s.rate_limits[c] || {}), per_day: num(e.target.value) })} /></td>
              </tr>
            ))}
          </tbody>
        </table></div>
        <p className="border-t border-line px-5 py-3 text-xs text-zinc-500">Reddit, Hacker News, Product Hunt, directories, newsletters, journalists and other communities have no automation here: they are always prepared as manual tasks, because their rules or terms require a person to post.</p>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Budgets">
          <div className="grid gap-4 sm:grid-cols-2">
            <NumberField label="AI spend per day (USD)" step={0.5} value={s.budgets.llm_daily_usd} onChange={(v) => set('budgets.llm_daily_usd', v)} help="Generation and checks stop for the day when reached." />
            <NumberField label="Executed actions per day" value={s.budgets.max_actions_per_day} onChange={(v) => set('budgets.max_actions_per_day', v)} help="Across all sites and connectors." />
          </div>
        </Card>
        <Card title="AI model">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Model"><Select value={s.llm.model} onChange={(e) => set('llm.model', e.target.value)}>{MODELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
            <Field label="Effort" help="Higher effort reasons longer and costs more."><Select value={s.llm.effort} onChange={(e) => set('llm.effort', e.target.value)}>{['low', 'medium', 'high', 'xhigh', 'max'].map((v) => <option key={v} value={v}>{v}</option>)}</Select></Field>
          </div>
        </Card>
      </div>

      <Card title="Pace" subtitle="How often each site may touch the outside world: automated posts plus manual tasks you finish. Enforced when work is prepared, by Autopilot or by you, and again when it is sent.">
        <div className="grid gap-4 sm:grid-cols-3">
          <NumberField label="Touches per site per week" max={14} value={s.pacing.per_site_per_week} onChange={(v) => set('pacing.per_site_per_week', v)} help="Waiting approvals and tasks count too." />
          <NumberField label="Hours between a site's touches" max={336} value={s.pacing.min_hours_between} onChange={(v) => set('pacing.min_hours_between', v)} />
          <NumberField label="Touches per day, all sites" max={100} value={s.pacing.portfolio_per_day} onChange={(v) => set('pacing.portfolio_per_day', v)} />
        </div>
      </Card>

      <Card title="Value bar" subtitle="Autopilot prepares only work whose expected value per hour of your time reaches this, in the site's unit. An empty queue is an acceptable answer.">
        <div className="grid gap-4 sm:grid-cols-3">
          <NumberField label="Money per hour" step={0.5} value={s.value_bar.money} onChange={(v) => set('value_bar.money', v)} help="Sites with GA4 revenue or a value per key event." />
          <NumberField label="Key events per hour" step={0.05} value={s.value_bar.key_events} onChange={(v) => set('value_bar.key_events', v)} />
          <NumberField label="Sessions per hour" value={s.value_bar.sessions} onChange={(v) => set('value_bar.sessions', v)} help="Sites without conversion data." />
        </div>
      </Card>

      <Card title="Autopilot" subtitle="Applies to every site with Autopilot on">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {AUTOPILOT_FIELDS.map(([k, label, help]) => <NumberField key={k} label={label} help={help} value={s.autopilot[k]} onChange={(v) => set(`autopilot.${k}`, v)} />)}
          <NumberField label="Cooldown before reusing a destination (days)" value={s.same_target_cooldown_days} onChange={(v) => set('same_target_cooldown_days', v)} help="Prevents repeated posts to the same community or list." />
        </div>
      </Card>

      <Card title="Opportunity scoring" subtitle={`Factor weights (0–1). Current total ${weightSum.toFixed(2)} — scores are normalized, so only the proportions matter.`}>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Object.entries(s.scoring.weights).map(([k, v]) => <NumberField key={k} label={k.replace('_', ' ').replace(/^./, (c) => c.toUpperCase())} step={0.01} max={1} value={v} onChange={(x) => set(`scoring.weights.${k}`, x)} />)}
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-3">
          <NumberField label="Risk penalty" step={0.05} max={1} value={s.scoring.risk_penalty} onChange={(v) => set('scoring.risk_penalty', v)} help="How strongly compliance risk lowers a score." />
          <NumberField label="Block at risk ≥" step={0.05} max={1} value={s.scoring.block_risk} onChange={(v) => set('scoring.block_risk', v)} help="Opportunities at or above this risk are blocked." />
          <NumberField label="Minimum relevance" step={0.01} max={1} value={s.scoring.min_relevance} onChange={(v) => set('scoring.min_relevance', v)} help="Less relevant results are discarded at discovery." />
        </div>
      </Card>

      <Card title="Measurement and coordination">
        <div className="grid gap-4 sm:grid-cols-3">
          <NumberField label="Holdout share" step={0.05} max={0.5} value={s.experiments.holdout_share} onChange={(v) => set('experiments.holdout_share', v)} help="Share of pages Autopilot leaves alone so promotion's effect on search clicks can be measured. 0 turns the test off. Needs Search Console." />
          <NumberField label="Test window (days)" min={14} max={90} value={s.experiments.window_days} onChange={(v) => set('experiments.window_days', v)} help="Clicks compared over this many days before and after promotion." />
          <Field label="Publish IndexNow claims" help="Serves /coord/<domain>.json in the shared portfolio-coord/1 format so sibling engines can skip URLs GrowthPilot already sent. Public: lists the URLs and days only.">
            <label className="flex items-center gap-2 pt-2 text-sm"><input type="checkbox" className="size-4 accent-accent" checked={!!s.siblings.publish} onChange={(e) => set('siblings.publish', e.target.checked)} />Publish</label>
          </Field>
        </div>
      </Card>

      <Card title="AI visibility measurement">
        <div className="grid gap-4 sm:grid-cols-2">
          <NumberField label="Samples per prompt and provider" min={1} max={5} value={s.visibility.samples} onChange={(v) => set('visibility.samples', v)} help="AI answers vary; more samples give steadier rates at higher cost." />
          <Field label="Providers" help="Only providers with credentials are used.">
            <div className="flex flex-wrap gap-4 pt-2 text-sm">
              {['anthropic', 'openai', 'perplexity'].map((p) => (
                <label key={p} className="flex items-center gap-1.5 capitalize">
                  <input type="checkbox" className="size-4 accent-accent" checked={s.visibility.providers.includes(p)} onChange={(e) => set('visibility.providers', e.target.checked ? [...s.visibility.providers, p] : s.visibility.providers.filter((x) => x !== p))} />{p}
                </label>
              ))}
            </div>
          </Field>
        </div>
      </Card>

      <PasswordCard />

      {changed.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-zinc-200 bg-white/95 px-6 py-3 shadow-[0_-4px_12px_rgba(0,0,0,0.05)] backdrop-blur md:left-60">
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-3">
            <span className="text-sm text-zinc-600">Unsaved changes: {changed.join(', ')}</span>
            <div className="flex gap-2">
              <Button onClick={() => { setS(structuredClone(data)); toast('Changes discarded'); }}>Discard</Button>
              <Button variant="primary" loading={busy === 'save'} onClick={() => save()}>Save settings</Button>
            </div>
          </div>
        </div>
      )}

      <Modal open={Boolean(confirm)} onClose={() => setConfirm(null)} title="Confirm with your password"
        footer={<><Button onClick={() => setConfirm(null)}>Cancel</Button><Button variant="primary" loading={busy === 'save'} disabled={!confirm?.password} onClick={() => save(confirm.password)}>Confirm and save</Button></>}>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">These changes loosen a safety limit:</p>
        <ul className="my-3 list-disc space-y-1 pl-5 text-sm">{confirm?.changes.map((c) => <li key={c}>{c}</li>)}</ul>
        <Field label="Admin password">
          <Input type="password" autoFocus autoComplete="current-password" value={confirm?.password || ''}
            onChange={(e) => setConfirm((x) => ({ ...x, password: e.target.value }))}
            onKeyDown={(e) => { if (e.key === 'Enter' && confirm?.password) save(confirm.password); }} />
        </Field>
      </Modal>
    </div>
  );
}
