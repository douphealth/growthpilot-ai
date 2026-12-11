import { useState } from 'react';
import { api } from '../api.js';
import { Button, Field, Input } from '../components/ui.jsx';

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
    <div className="flex min-h-full items-center justify-center bg-[#111318] p-4">
      <form onSubmit={submit} className="w-full max-w-sm rounded-2xl bg-white p-7 shadow-2xl">
        <div className="mb-6 flex items-center gap-3">
          <img src="/favicon.svg" alt="" className="size-9" />
          <div>
            <h1 className="text-lg font-semibold">GrowthPilot AI</h1>
            <p className="text-xs text-zinc-500">{setupRequired ? 'Create the administrator password' : 'Sign in to your workspace'}</p>
          </div>
        </div>
        <div className="space-y-4">
          {setupRequired && tokenRequired && (
            <Field label="Setup token" help="The GP_SETUP_TOKEN secret set on this deployment. It proves you own it.">
              <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} required />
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
          {error && <p className="text-sm text-[#dc3c3d]">{error}</p>}
          <Button variant="primary" size="lg" className="w-full" loading={busy} type="submit">{setupRequired ? 'Create workspace' : 'Sign in'}</Button>
        </div>
      </form>
    </div>
  );
}
