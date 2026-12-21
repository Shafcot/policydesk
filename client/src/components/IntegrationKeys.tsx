// Settings → Integrations: provider API keys entered in the app (stored encrypted on the server), connection tests,
// and lead-vendor addresses.
import { useState } from 'react';
import type React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useLookups } from '../lib/hooks';
import { useToast } from '../lib/toast';
import { Icon } from './Icon';
import { Loading, Pill } from './ui';

type Field = { key: string; label: string; secret?: boolean; multiline?: boolean; hint?: string; placeholder?: string; source: 'app' | 'env' | null; value: string | null; preview: string | null };
type Group = { id: string; name: string; about: string; connected: boolean; fields: Field[] };
type Keys = { publicApiUrl: string; groups: Group[] };
const err = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong');

export function ApiKeys() {
  const keys = useQuery({ queryKey: ['integration-keys'], queryFn: () => api<Keys>('/admin/integrations/keys') });
  const [open, setOpen] = useState<string | null>(null);
  if (!keys.data) return <Loading />;
  return (
    <div className="keygroups">
      {keys.data.groups.map((g) => <KeyGroup key={g.id} g={g} open={open === g.id} onToggle={() => setOpen(open === g.id ? null : g.id)} />)}
    </div>
  );
}

function KeyGroup({ g, open, onToggle }: { g: Group; open: boolean; onToggle: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const changed = Object.keys(draft).length > 0;
  const refresh = () => { qc.invalidateQueries({ queryKey: ['integration-keys'] }); qc.invalidateQueries({ queryKey: ['integrations'] }); };
  const save = useMutation({
    mutationFn: (values: Record<string, string | null>) => api('/admin/integrations/keys', { method: 'PUT', json: { values } }),
    onSuccess: (_r, v) => { setDraft({}); refresh(); toast(Object.values(v).every((x) => x === null) ? 'Removed' : 'Saved'); },
    onError: (e) => toast(err(e), 'alert'),
  });
  const test = useMutation({ mutationFn: () => api<{ ok: boolean; message: string }>(`/admin/integrations/test/${g.id}`, { method: 'POST' }), onSuccess: setResult, onError: (e) => setResult({ ok: false, message: err(e) }) });
  const setup = useMutation({
    mutationFn: () => api<{ message: string }>('/admin/integrations/twilio/setup', { method: 'POST' }),
    onSuccess: (r) => { refresh(); setResult({ ok: true, message: r.message }); },
    onError: (e) => setResult({ ok: false, message: err(e) }),
  });
  const saved = g.fields.filter((f) => f.source === 'app');
  return (
    <section className={`keygroup ${open ? 'open' : ''}`}>
      <button className="keygroup-h" onClick={onToggle} aria-expanded={open}>
        <b>{g.name}</b>
        {g.connected ? <Pill color="--ok">Connected</Pill> : <Pill color="--s9">Not connected</Pill>}
        <Icon name="left" className="sm chev" />
      </button>
      {open && <div className="keygroup-b">
        <p className="help">{g.about}</p>
        <div className="form-grid">
          {g.fields.map((f) => {
            const id = `k-${f.key}`;
            const ph = f.secret && f.preview ? `Saved ${f.preview}. Type to replace` : f.placeholder ?? '';
            const val = draft[f.key] ?? (f.secret ? '' : f.value ?? '');
            const on = (v: string) => setDraft((d) => { const n = { ...d }; if (v === (f.secret ? '' : f.value ?? '')) delete n[f.key]; else n[f.key] = v; return n; });
            return (
              <div className={`field ${f.multiline ? 'full' : ''}`} key={f.key}>
                <label htmlFor={id}>{f.label}{f.source === 'env' && <small className="muted"> · set on the server</small>}</label>
                {f.multiline
                  ? <textarea id={id} className="input mono" rows={4} value={val} placeholder={ph} onChange={(e) => on(e.target.value)} spellCheck={false} />
                  : <input id={id} name={`k-${f.key}`} className="input mono" type="text"
                      // Masked with CSS rather than type="password", so browsers never offer saved sign-in passwords here.
                      style={f.secret ? ({ WebkitTextSecurity: 'disc' } as React.CSSProperties) : undefined}
                      autoComplete="off" data-lpignore="true" data-1p-ignore="true" data-form-type="other"
                      value={val} placeholder={ph} onChange={(e) => on(e.target.value)} spellCheck={false} />}
                {f.hint && <small className="help">{f.hint}</small>}
              </div>
            );
          })}
        </div>
        {g.id === 'gdrive' && <DriveBackup mode="keys" />}
        {result && <p className={result.ok ? 'ok-note' : 'optout'} role="status">{result.message}</p>}
        <div className="row">
          <button className="btn primary" disabled={!changed || save.isPending} onClick={() => save.mutate(draft)}>{save.isPending ? 'Saving…' : 'Save'}</button>
          {g.id !== 'general' && g.id !== 'google' && <button className="btn" disabled={test.isPending || changed} onClick={() => test.mutate()}>{test.isPending ? 'Testing…' : 'Test connection'}</button>}
          {g.id === 'twilio' && <button className="btn" disabled={setup.isPending || changed} onClick={() => setup.mutate()} title="Creates the API key and TwiML App in your Twilio account">{setup.isPending ? 'Setting up…' : 'Set up calling'}</button>}
          {changed && <button className="btn ghost" onClick={() => setDraft({})}>Discard changes</button>}
          {saved.length > 0 && !changed && <button className="btn ghost danger" onClick={() => { if (confirm(`Remove the keys saved for ${g.name}?`)) save.mutate(Object.fromEntries(saved.map((f) => [f.key, null]))); }}>Remove saved keys</button>}
        </div>
      </div>}
    </section>
  );
}

type DriveStatus = { appReady: boolean; connected: boolean; email: string | null; keep: number; redirectUri: string; running: boolean; last: { at: string; ok: boolean; message: string; bytes?: number } | null };

/**
 * Google Drive backups. mode "tab" (Settings → Backups): the simple card the agency uses, sign in with a Google account
 * like a phone backup. mode "keys" (Settings → Integrations): the one-time Google app keys' redirect address and status.
 */
export function DriveBackup({ mode }: { mode: 'tab' | 'keys' }) {
  const qc = useQueryClient();
  const toast = useToast();
  const st = useQuery({ queryKey: ['drive-backup'], queryFn: () => api<DriveStatus>('/admin/backups/drive'), refetchInterval: (q) => (q.state.data?.running ? 4000 : false) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['drive-backup'] }); qc.invalidateQueries({ queryKey: ['integration-keys'] }); };
  const connect = useMutation({
    mutationFn: () => api<{ url: string }>('/admin/backups/drive/connect', { method: 'POST' }),
    onSuccess: ({ url }) => {
      const w = window.open(url, 'gdrive', 'width=520,height=680');
      if (!w) { window.location.href = url; return; }
      const done = (e: MessageEvent) => { if (e.origin === location.origin && e.data?.type === 'gdrive-connected') { window.removeEventListener('message', done); refresh(); if (e.data.ok) toast('Google Drive connected'); } };
      window.addEventListener('message', done);
      const t = setInterval(() => { if (w.closed) { clearInterval(t); window.removeEventListener('message', done); refresh(); } }, 1000);
    },
    onError: (e) => toast(err(e), 'alert'),
  });
  const run = useMutation({ mutationFn: () => api('/admin/backups/drive/run', { method: 'POST' }), onSuccess: () => { toast('Backup started. This takes a minute or two.'); refresh(); }, onError: (e) => toast(err(e), 'alert') });
  const off = useMutation({ mutationFn: () => api('/admin/backups/drive', { method: 'DELETE' }), onSuccess: () => { refresh(); toast('Google Drive disconnected. Backups already in the Drive stay there.'); }, onError: (e) => toast(err(e), 'alert') });
  const copy = (t: string) => navigator.clipboard.writeText(t).then(() => toast('Copied'), () => toast(t, 'copy'));
  const d = st.data;
  if (!d) return null;
  const redirect = d.redirectUri.startsWith('/') ? `${location.origin}${d.redirectUri}` : d.redirectUri;
  const mb = (b?: number) => (b ? ` (${(b / 1048576).toFixed(1)} MB)` : '');
  const status = d.running ? 'A backup is running now…' : d.last ? `Last backup: ${new Date(d.last.at).toLocaleString()}: ${d.last.ok ? `saved${mb(d.last.bytes)}` : d.last.message}` : '';
  if (mode === 'keys') return (
    <div className="field full">
      <label>Redirect address for the Google OAuth client</label>
      <div className="row"><span className="mono grow" style={{ wordBreak: 'break-all' }}>{redirect}</span>
        <button className="icon-btn sm" onClick={() => copy(redirect)} aria-label="Copy redirect address" title="Copy address"><Icon name="copy" className="sm" /></button></div>
      <p className="help" role="status">{d.connected ? <>Backing up to <b>{d.email ?? 'the connected Google Drive'}</b>. {status}</> : d.appReady ? 'Keys saved. The Google account is connected from Settings → Backups.' : 'Once these keys are saved, the Google account is connected from Settings → Backups.'}</p>
    </div>
  );
  return (
    <>
      {d.connected
        ? <p className="ok-note" role="status">Backing up every night to the “Bliss ERP backups” folder in <b>{d.email ?? 'your Google Drive'}</b>. The newest {d.keep} backups are kept.</p>
        : <p className="help">Sign in with a Google account and Bliss saves a full copy of all its data to that account’s Google Drive every night, in a folder called “Bliss ERP backups”. Bliss can only see the backups it saves there, nothing else in the Drive.</p>}
      {!d.appReady && <p className="help">Google Drive backup will be available here once it has been switched on for this account.</p>}
      {status && <p className={d.last && !d.last.ok && !d.running ? 'optout' : 'help'} role="status">{status}</p>}
      <div className="row">
        {!d.connected && <button className="btn primary" disabled={!d.appReady || connect.isPending} onClick={() => connect.mutate()}>{connect.isPending ? 'Opening Google…' : 'Connect Google Drive'}</button>}
        {d.connected && <button className="btn primary" disabled={d.running || run.isPending} onClick={() => run.mutate()}>{d.running || run.isPending ? 'Backing up…' : 'Back up now'}</button>}
        {d.connected && <button className="btn" disabled={connect.isPending} onClick={() => connect.mutate()}>Change Google account</button>}
        {d.connected && <button className="btn ghost danger" disabled={off.isPending} onClick={() => { if (confirm('Stop backing up to this Google Drive? Backups already saved there stay.')) off.mutate(); }}>Disconnect</button>}
      </div>
    </>
  );
}

/** Each lead vendor / website form gets its own address and key. */
export function LeadVendors({ origin }: { origin: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const lookups = useLookups();
  const [name, setName] = useState('');
  const [cost, setCost] = useState('');
  const refresh = () => qc.invalidateQueries({ queryKey: ['lookups'] });
  const add = useMutation({ mutationFn: () => api('/admin/lead-sources', { method: 'POST', json: { name: name.trim(), costPerLead: Number(cost) || 0, isVendor: true } }), onSuccess: () => { setName(''); setCost(''); refresh(); toast('Vendor added. Send them its address below.'); }, onError: (e) => toast(err(e), 'alert') });
  const rotate = useMutation({ mutationFn: (id: string) => api(`/admin/lead-sources/${id}/rotate-key`, { method: 'POST' }), onSuccess: () => { refresh(); toast('New address created. The old one no longer works.'); }, onError: (e) => toast(err(e), 'alert') });
  const copy = (t: string) => navigator.clipboard.writeText(t).then(() => toast('Copied'), () => toast(t, 'copy'));
  return (
    <>
      <p className="help">Give each vendor (EverQuote, MediaAlpha, SmartFinancial, a website form…) its own address. They send each lead as JSON or form data with <span className="mono">first_name, last_name</span> (or <span className="mono">full_name</span>), <span className="mono">phone, email, zip, insurance_type</span>. Leads are tagged with the vendor, duplicates by phone are ignored, and new leads auto-assign.</p>
      <div className="list">{(lookups.data?.sources ?? []).filter((x) => x.webhookKey).map((x) => { const url = `${origin}/webhooks/leads/${x.webhookKey}`; return (
        <div className="li" key={x.id}><div className="grow"><b>{x.name}</b><small className="mono" style={{ wordBreak: 'break-all' }}>{url}</small></div>
          <button className="icon-btn sm" onClick={() => copy(url)} aria-label={`Copy ${x.name} address`} title="Copy address"><Icon name="copy" className="sm" /></button>
          <button className="btn sm ghost" onClick={() => { if (confirm(`Create a new address for ${x.name}? The current one stops working.`)) rotate.mutate(x.id); }}>New address</button></div>
      ); })}</div>
      <div className="row"><input className="input" style={{ flex: 2, minWidth: 160 }} placeholder="Vendor name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Vendor name" />
        <input className="input num" style={{ width: 130 }} type="number" min={0} placeholder="Cost per lead $" value={cost} onChange={(e) => setCost(e.target.value)} aria-label="Cost per lead" />
        <button className="btn" disabled={!name.trim() || add.isPending} onClick={() => add.mutate()}><Icon name="plus" className="sm" />Add vendor</button></div>
    </>
  );
}
