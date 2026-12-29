import { useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { type Lead } from '../lib/domain';
import { useLookups, useTeam, useLines } from '../lib/hooks';
import { useToast } from '../lib/toast';
import { useOpenLead } from '../lib/leadLink';
import { Modal } from './ui';

type Initial = Partial<{ firstName: string; lastName: string; phone: string; email: string; company: string; line: string; source: string }>;
/** `assignToMe` keeps the lead with the person creating it (dial pad), instead of auto-assignment. */
export function NewLeadModal({ onClose, initial, assignToMe, fromInbound, onCreated, note }: { onClose: () => void; initial?: Initial; assignToMe?: boolean; fromInbound?: boolean; onCreated?: (l: Lead) => void; note?: string }) {
  const lines = useLines();
  const qc = useQueryClient();
  const toast = useToast();
  const openLead = useOpenLead();
  const lookups = useLookups();
  const team = useTeam();
  const [f, setF] = useState({ firstName: '', lastName: '', phone: '', email: '', company: '', line: 'Auto', source: '', agentId: '', ...initial });
  const [err, setErr] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = useMutation({
    mutationFn: () => api<Lead>('/leads', { method: 'POST', json: { ...f, source: f.source || 'Manual', ...(assignToMe && !f.agentId ? { assignToMe: true } : {}), ...(fromInbound ? { fromInbound: true } : {}) } }),
    onSuccess: (l) => {
      qc.invalidateQueries({ queryKey: ['leads'] }); qc.invalidateQueries({ queryKey: ['dashboard'] }); qc.invalidateQueries({ queryKey: ['notifications'] });
      toast(f.agentId ? `${l.firstName} ${l.lastName} added and assigned.` : assignToMe ? `${l.firstName} ${l.lastName} added to your leads.` : `${l.firstName} ${l.lastName} added${l.agentId ? ' and assigned' : '. No agent matched, so it is waiting in intake'}.`, 'users');
      if (onCreated) onCreated(l); else onClose();
    },
    onError: (e) => {
      // Already a lead (same phone or email): open that lead instead of making a second one.
      const dup = e instanceof ApiError && e.code?.startsWith('duplicate:') ? e.code.slice(10) : null;
      if (dup) { toast(e.message, 'users'); onClose(); openLead(dup); return; }
      setErr(e instanceof ApiError ? e.message : 'Could not create the lead');
    },
  });
  const submit = (e: FormEvent) => { e.preventDefault(); setErr(''); save.mutate(); };
  return (
    <Modal title="New lead" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" form="new-lead" disabled={save.isPending}>{save.isPending ? 'Creating…' : 'Create lead'}</button></>}>
      <form id="new-lead" onSubmit={submit} className="form-grid">
        <div className="field"><label htmlFor="nl-first">First name</label><input id="nl-first" className="input" required value={f.firstName} onChange={set('firstName')} autoFocus /></div>
        <div className="field"><label htmlFor="nl-last">Last name</label><input id="nl-last" className="input" required value={f.lastName} onChange={set('lastName')} /></div>
        <div className="field"><label htmlFor="nl-phone">Phone</label><input id="nl-phone" className="input" required minLength={7} value={f.phone} onChange={set('phone')} placeholder="(512) 555-0123" /></div>
        <div className="field"><label htmlFor="nl-email">Email</label><input id="nl-email" className="input" type="email" value={f.email} onChange={set('email')} /></div>
        <div className="field"><label htmlFor="nl-line">Line of insurance</label><select id="nl-line" className="input" value={f.line} onChange={set('line')}>{lines.map((l) => <option key={l}>{l}</option>)}</select></div>
        <div className="field"><label htmlFor="nl-source">Source</label><select id="nl-source" className="input" required value={f.source} onChange={set('source')}>
          <option value="" disabled>Choose a source…</option>
          {[...new Map((lookups.data?.sources ?? []).filter((s) => !s.hidden).map((s) => [s.name.toLowerCase(), s])).values()].sort((a, b) => a.name.localeCompare(b.name)).map((s) => <option key={s.id}>{s.name}</option>)}
        </select></div>
        <div className="field full"><label htmlFor="nl-agent">Assign to</label><select id="nl-agent" className="input" value={f.agentId} onChange={set('agentId')}>
          <option value="">{assignToMe ? 'Me' : 'Automatically (agency rule)'}</option>
          {(team.data ?? []).filter((u) => u.active !== false).sort((a, b) => a.name.localeCompare(b.name)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select></div>
        <div className="field full"><label htmlFor="nl-company">Company (commercial)</label><input id="nl-company" className="input" value={f.company} onChange={set('company')} /></div>
      </form>
      <p className="help">{f.agentId ? 'The lead goes straight to the person you picked.' : note ?? 'The lead lands in intake and auto-assigns by the agency’s rule.'}</p>
      {err && <p className="optout">{err}</p>}
    </Modal>
  );
}
