import { useEffect, useState } from 'react';
import { api, useApi, go } from '../api.js';
import { Button, Card, Badge, Modal, Field, Input, Spinner, StatusBadge, PageHeader, Icon, timeAgo, useAction, useToast, cx } from '../components/ui.jsx';

const CATEGORIES = [
  ['llm', 'AI model', 'Analysis and content generation.', 'sparkles'],
  ['analytics', 'Measurement', 'Search and traffic data used to measure outcomes and attribute conversions.', 'chart'],
  ['publishing', 'Publishing', 'Official APIs the engine can publish through. Each action follows your approval mode in Settings.', 'rocket'],
  ['discovery', 'Discovery', 'Sources searched for promotion opportunities. Most work without credentials; keys raise rate limits.', 'search'],
  ['visibility', 'AI visibility', 'Additional assistants sampled when measuring whether AI answers mention or cite you.', 'eye'],
];

/** A monogram tile per connector, so the list scans by shape before reading. */
function ConnectorTile({ name, connected }) {
  const letters = name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  return (
    <span className={cx('relative flex size-10 shrink-0 items-center justify-center rounded-xl text-[13px] font-semibold ring-1 ring-inset', connected ? 'bg-accent-soft text-accent-strong ring-transparent' : 'bg-zinc-50 text-zinc-500 ring-line')}>
      {letters}
      {connected && <span className="absolute -bottom-0.5 -right-0.5 flex size-4 items-center justify-center rounded-full bg-success text-white ring-2 ring-surface"><Icon name="check" className="size-2.5" strokeWidth={3} /></span>}
    </span>
  );
}

function IntegrationForm({ def, existing, onClose, onSaved }) {
  const [values, setValues] = useState(() => {
    const v = {};
    for (const f of def.fields) v[f.key] = f.secret ? '' : (existing?.public?.[f.key] ?? f.default ?? (f.type === 'boolean' ? false : ''));
    return v;
  });
  const [label, setLabel] = useState(existing?.label || def.name);
  const [busy, run] = useAction();
  const save = async () => {
    const r = await run('s', () => api('/integrations', { method: 'POST', body: { id: existing?.id, connector: def.id, label, values } }));
    if (!r) return;
    const t = await run('t', () => api(`/integrations/${r.id}/test`, { method: 'POST' }));
    onSaved(r.id, t);
  };
  return (
    <Modal open onClose={onClose} title={`${existing ? 'Edit' : 'Connect'} ${def.name}`} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy === 's' || busy === 't'} onClick={save}>{def.oauth ? 'Save' : 'Save & test'}</Button></>}>
      <div className="space-y-4">
        <p className="text-sm text-zinc-600">{def.description}</p>
        <Field label="Label"><Input value={label} onChange={(e) => setLabel(e.target.value)} /></Field>
        {def.fields.map((f) => f.type === 'boolean' ? (
          <label key={f.key} className="flex items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-accent" checked={!!values[f.key]} onChange={(e) => setValues({ ...values, [f.key]: e.target.checked })} />{f.label}</label>
        ) : (
          <Field key={f.key} label={`${f.label}${f.required ? '' : ' (optional)'}`} help={[f.help, f.secret && existing?.secrets_set?.includes(f.key) ? 'Stored encrypted — leave blank to keep the current value.' : null, f.generate && !existing ? 'Leave blank to generate one.' : null].filter(Boolean).join(' ')}>
            <Input type={f.secret ? 'password' : f.type === 'url' ? 'url' : 'text'} autoComplete="off" placeholder={f.secret && existing?.secrets_set?.includes(f.key) ? '••••••••' : f.placeholder} value={values[f.key]} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} />
          </Field>
        ))}
        {def.docsUrl && <a href={def.docsUrl} target="_blank" rel="noreferrer" className="text-xs text-accent-strong hover:underline">API documentation ↗</a>}
      </div>
    </Modal>
  );
}

export default function Integrations({ query }) {
  const { data, loading, reload } = useApi('/integrations', { live: [] });
  const [editing, setEditing] = useState(null);
  const [busy, run] = useAction();
  const toast = useToast();
  useEffect(() => {
    const o = query.get('oauth');
    if (o) {
      toast(query.get('msg') || (o === 'ok' ? 'Connected' : 'Connection failed'), o === 'ok' ? 'success' : 'error');
      go('/integrations');
    }
  }, [query.get('oauth')]);
  if (loading && !data) return <div className="flex justify-center py-20"><Spinner /></div>;
  const byConnector = {};
  for (const c of data.configured) (byConnector[c.connector] ||= []).push(c);
  const test = async (c) => {
    const r = await run(`t${c.id}`, () => api(`/integrations/${c.id}/test`, { method: 'POST' }));
    if (r) toast(r.ok ? `Connection OK${r.detail ? ` — ${typeof r.detail === 'string' ? r.detail : JSON.stringify(r.detail)}` : ''}` : `Test failed: ${r.detail}`, r.ok ? 'success' : 'error');
    reload();
  };
  const oauth = async (c) => {
    const r = await run(`o${c.id}`, () => api(`/integrations/${c.id}/oauth`, { method: 'POST' }));
    if (r?.url) window.location.href = r.url;
  };
  const onSaved = async (iid, t) => {
    const def = data.catalog.find((d) => d.id === editing.def.id);
    setEditing(null);
    await reload();
    if (def.oauth) {
      toast('Saved — now authorize access with Google');
      oauth({ id: iid });
    } else if (t) toast(t.ok ? 'Connected and verified' : `Saved, but the test failed: ${t.detail}`, t.ok ? 'success' : 'error');
  };
  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader title="Integrations" subtitle="Credentials are encrypted at rest (AES-256-GCM) and never sent back to the browser. Only official APIs are used." />
      {CATEGORIES.map(([cat, title, help, icon]) => {
        const defs = data.catalog.filter((d) => d.category === cat);
        if (!defs.length) return null;
        return (
          <Card key={cat} title={title} subtitle={help} icon={icon} pad={false}>
            <ul className="divide-y divide-line">
              {defs.map((def) => {
                const rows = byConnector[def.id] || [];
                return (
                  <li key={def.id} className="px-5 py-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <ConnectorTile name={def.name} connected={rows.some((c) => ['ok', 'env'].includes(c.status)) || Boolean(data.env[def.id])} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 font-medium text-zinc-900">
                          {def.name}
                          {def.publishes && <Badge tone="blue">publishes</Badge>}
                          {data.env[def.id] && <Badge tone="green" title="Configured with an environment variable">env</Badge>}
                        </div>
                        <p className="mt-0.5 text-sm text-zinc-500">{def.description}</p>
                      </div>
                      <Button size="sm" variant={rows.length ? 'secondary' : 'primary'} onClick={() => setEditing({ def })}>{rows.length ? 'Add another' : <><Icon name="plus" className="size-3.5" />Connect</>}</Button>
                    </div>
                    {def.oauth && <p className="ml-[52px] mt-2 text-xs text-zinc-500">Authorized redirect URI to register: <code className="break-all rounded bg-zinc-100 px-1">{data.google_redirect_uri}</code></p>}
                    {rows.length > 0 && (
                      <ul className="mt-3 space-y-2">
                        {rows.map((c) => (
                          <li key={c.id} className="ml-[52px] flex flex-wrap items-center gap-2 rounded-xl bg-zinc-50 px-3 py-2 text-sm ring-1 ring-inset ring-line">
                            <StatusBadge status={c.status} />
                            <span className="font-medium">{c.label}</span>
                            {Object.entries(c.public).filter(([, v]) => v && typeof v !== 'boolean').map(([k, v]) => <span key={k} className="text-xs text-zinc-500">{String(v)}</span>)}
                            <span className="text-xs text-zinc-400">checked {timeAgo(c.last_checked_at)}</span>
                            {c.last_error && <span className="w-full text-xs text-danger-strong">{c.last_error}</span>}
                            <span className="ml-auto flex gap-1">
                              {def.oauth && <Button size="sm" variant="primary" loading={busy === `o${c.id}`} onClick={() => oauth(c)}>{c.secrets_set.includes('refreshToken') ? 'Reconnect' : 'Authorize'}</Button>}
                              <Button size="sm" loading={busy === `t${c.id}`} onClick={() => test(c)}>Test</Button>
                              <Button size="sm" variant="ghost" onClick={() => setEditing({ def, existing: c })}>Edit</Button>
                              <Button size="sm" variant="ghost" loading={busy === `d${c.id}`} onClick={() => window.confirm(`Remove ${c.label}? Its stored credentials are deleted.`) && run(`d${c.id}`, () => api(`/integrations/${c.id}`, { method: 'DELETE' }).then(reload), 'Removed')}>Remove</Button>
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          </Card>
        );
      })}
      {editing && <IntegrationForm def={editing.def} existing={editing.existing} onClose={() => setEditing(null)} onSaved={onSaved} />}
    </div>
  );
}
