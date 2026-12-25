import { useState } from 'react';
import { celebrateSale } from './Celebration';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { fullName, type Lead } from '../lib/domain';
import { useLookups, useTeam, useLines } from '../lib/hooks';
import { useMe } from '../lib/auth';
import { useToast } from '../lib/toast';
import { Modal } from './ui';

/** `renewal`: the lead was marked Current Customer. Recording the renewal is optional and credits the lead's assigned agent. */
export function WonModal({ lead, onClose, renewal = false }: { lead: Lead; onClose: () => void; renewal?: boolean }) {
  const lines = useLines();
  const qc = useQueryClient();
  const toast = useToast();
  const lookups = useLookups();
  const blank = (line: string, premium = '') => ({
    carrier: '', line, premium,
    policyNumber: `${lead.type === 'commercial' ? 'CP' : 'PL'}-${Math.floor(100000 + Math.random() * 899999)}`,
    effectiveDate: new Date().toISOString().slice(0, 10),
  });
  const [f, setF] = useState(() => blank(lead.line, String(lead.quotePremium ?? '')));
  const [err, setErr] = useState('');
  const { me } = useMe();
  const team = useTeam();
  // The sale counts for whoever made it: the person marking it won, unless they pick a teammate.
  const [soldBy, setSoldBy] = useState(renewal && lead.agentId ? lead.agentId : me.id);
  // Already a customer (or one policy saved here): further policies are added to the same customer, each its own sale.
  const [added, setAdded] = useState(lead.stage === 'won' ? 1 : 0);
  const save = useMutation({
    mutationFn: (_more: boolean) => api(`/leads/${lead.id}/won`, { method: 'POST', json: { ...f, carrier: f.carrier || lookups.data?.carriers[0], premium: Number(f.premium), soldById: soldBy } }),
    onSuccess: (_r, more) => {
      celebrateSale();
      ['leads', 'lead', 'dashboard', 'notifications', 'customers', 'customer', 'policies', 'sales'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
      toast(added ? `${f.line} policy added for ${fullName(lead)}. Sale recorded.` : `${fullName(lead)} is now a customer. Sale recorded and review request queued.`, 'dollar');
      setAdded((n) => n + 1);
      setErr('');
      if (more) setF(blank(lines.find((x) => x !== f.line) ?? f.line)); else onClose();
    },
    onError: (e) => setErr(e instanceof ApiError ? e.message : 'Could not save'),
  });
  return (
    <Modal title={added ? `Add another policy · ${fullName(lead)}` : renewal ? 'Current Customer · record the renewal sale' : 'Won · create customer & policy'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>{added ? 'Done' : renewal ? 'Skip, no sale now' : 'Cancel'}</button>
        <button className="btn" disabled={save.isPending || !Number(f.premium)} onClick={() => save.mutate(true)}>Save & add another policy</button>
        <button className="btn primary" disabled={save.isPending || !Number(f.premium)} onClick={() => save.mutate(false)}>{added ? 'Add policy' : 'Create customer & policy'}</button></>}>
      <p className="muted">{renewal && !added
        ? `${fullName(lead)} is out of the Power Dialer. If they renewed, record the policy here: the sale goes to the sales ledger for the agent the lead is assigned to.`
        : added
        ? `${fullName(lead)} is a customer${added > 1 ? ` with ${added} policies saved here` : ''}. This policy is added to them and counts as its own sale.`
        : `${fullName(lead)} becomes a customer with their full history. The sale is added to the ledger and a review request goes out. Selling more than one policy? Use “Save & add another policy”.`}</p>
      <div className="form-grid">
        <div className="field"><label htmlFor="w-by">Sold by</label><select id="w-by" className="input" value={soldBy} onChange={(e) => setSoldBy(e.target.value)}>{[...(team.data ?? [])].filter((u) => u.active !== false || u.id === me.id).sort((a, b) => a.name.localeCompare(b.name)).map((u) => <option key={u.id} value={u.id}>{u.name}{u.id === me.id ? ' (me)' : ''}</option>)}{!(team.data ?? []).some((u) => u.id === me.id) && <option value={me.id}>{me.name} (me)</option>}</select></div>
        <div className="field"><label htmlFor="w-carrier">Carrier</label><select id="w-carrier" className="input" value={f.carrier} onChange={(e) => setF({ ...f, carrier: e.target.value })}>{(lookups.data?.carriers ?? []).map((c) => <option key={c}>{c}</option>)}</select></div>
        <div className="field"><label htmlFor="w-line">Line</label><select id="w-line" className="input" value={f.line} onChange={(e) => setF({ ...f, line: e.target.value })}>{lines.map((l) => <option key={l}>{l}</option>)}</select></div>
        <div className="field"><label htmlFor="w-prem">Annual premium ($)</label><input id="w-prem" className="input num" type="number" min="1" value={f.premium} onChange={(e) => setF({ ...f, premium: e.target.value })} /></div>
        <div className="field"><label htmlFor="w-no">Policy number</label><input id="w-no" className="input mono" value={f.policyNumber} onChange={(e) => setF({ ...f, policyNumber: e.target.value })} /></div>
        <div className="field"><label htmlFor="w-eff">Effective date</label><input id="w-eff" className="input" type="date" value={f.effectiveDate} onChange={(e) => setF({ ...f, effectiveDate: e.target.value })} /></div>
      </div>
      {err && <p className="optout">{err}</p>}
    </Modal>
  );
}
