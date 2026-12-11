import { useState } from 'react';
import { api } from '../api.js';
import { Button, Field, Input, Logo, Icon } from '../components/ui.jsx';

const POINTS = [
  ['target', 'Finds the communities, lists and publications where your audience already is'],
  ['sparkles', 'Prepares platform-native drafts that must pass anti-spam quality checks'],
  ['check', 'Publishes only through official APIs, and only what your approval rules allow'],
  ['chart', 'Verifies every link and learns from real Search Console and GA4 results'],
];

export default function Login({ setupRequired, tokenRequired, onDone }) {
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (setupRequired && password !== confirm) return setError('Passwords do not match');
    setBusy(true);
    try {
      await api(setupRequired ? '/auth/setup' : '/auth/login', { method: 'POST', body: setupRequired ? { password, setup_token: token || undefined } : { password } });
      onDone();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid min-h-full lg:grid-cols-2">
      <div className="relative hidden overflow-hidden bg-sidebar p-12 text-white lg:flex lg:flex-col">
        <div className="pointer-events-none absolute -left-32 -top-32 size-[520px] rounded-full bg-indigo-600/30 blur-[120px]" aria-hidden />
        <div className="pointer-events-none absolute -bottom-40 right-0 size-[420px] rounded-full bg-fuchsia-600/20 blur-[120px]" aria-hidden />
        <div className="relative flex items-center gap-3">
          <Logo className="size-10" />
          <div>
            <div className="text-lg font-semibold tracking-[-0.01em]">GrowthPilot</div>
            <div className="text-xs text-white/50">Autonomous growth engine</div>
          </div>
        </div>
        <div className="relative my-auto max-w-md">
          <h2 className="text-4xl font-semibold leading-[1.1] tracking-[-0.03em]">Grow on autopilot, <span className="brand-text">without the spam.</span></h2>
          <p className="mt-4 text-[15px] leading-relaxed text-white/60">Submit a URL. GrowthPilot discovers where it belongs, prepares genuinely useful promotion, and measures what actually brings visitors.</p>
          <ul className="mt-8 space-y-4">
            {POINTS.map(([icon, text]) => (
              <li key={text} className="flex items-start gap-3 text-sm text-white/75">
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-white/[0.07] ring-1 ring-inset ring-white/10"><Icon name={icon} className="size-3.5 text-white" /></span>
                {text}
              </li>
            ))}
          </ul>
        </div>
        <div className="relative text-xs text-white/35">Self-hosted · your data stays in your workspace</div>
      </div>
      <div className="flex items-center justify-center bg-bg p-6">
        <form onSubmit={submit} className="anim-in w-full max-w-sm">
          <div className="mb-8 flex items-center gap-3 lg:hidden">
            <Logo className="size-10" />
            <div className="text-lg font-semibold">GrowthPilot</div>
          </div>
          <h1 className="text-2xl font-semibold tracking-[-0.02em] text-zinc-900">{setupRequired ? 'Create your workspace' : 'Welcome back'}</h1>
          <p className="mt-1.5 text-sm text-zinc-500">{setupRequired ? 'Choose the administrator password for this deployment.' : 'Sign in to continue to your workspace.'}</p>
          <div className="mt-7 space-y-4">
            {setupRequired && tokenRequired && (
              <Field label="Setup token" help="The GP_SETUP_TOKEN secret set on this deployment. It proves you own it.">
                <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} required autoFocus />
              </Field>
            )}
            <Field label="Password" help={setupRequired ? 'At least 10 characters. Stored as a salted scrypt hash.' : undefined}>
              <Input type="password" autoFocus={!tokenRequired} autoComplete={setupRequired ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={setupRequired ? 10 : 1} />
            </Field>
            {setupRequired && (
              <Field label="Confirm password">
                <Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
              </Field>
            )}
            {error && <p className="flex items-center gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-inset ring-red-200" role="alert"><Icon name="alert" className="size-4" />{error}</p>}
            <Button variant="primary" size="lg" className="w-full" loading={busy} type="submit">{setupRequired ? 'Create workspace' : 'Sign in'}<Icon name="arrowRight" className="size-4" /></Button>
          </div>
        </form>
      </div>
    </div>
  );
}
