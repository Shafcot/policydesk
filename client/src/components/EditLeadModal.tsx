// Edit a lead's basic details: name, phone, email, company, line, source and agent.
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { type Lead } from '../lib/domain';
import { useLookups, useTeam, useLines } from '../lib/hooks';
import { useToast } from '../lib/toast';
import { useMe } from '../lib/auth';
import { Modal } from './ui';

export function EditLeadModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const lines = useLines();
  const qc = useQueryClient();
  const toast = useToast();
  const lookups = useLookups();
  const team = useTeam();
  const { isSuperAdmin } = useMe();
  const unknown = lead.firstName === 'Unknown';
  const [f, setF] = useState({
    firstName: unknown ? '' : lead.firstName, lastName: lead.lastName === '-' ? '' : lead.lastName,
    phone: lead.phone ?? '', email: lead.email ?? '', company: lead.company ?? '', line: lead.line, source: lead.source, agentId: lead.agentId ?? '',
  });
  const [err, setErr] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = useMutation({
    mutationFn: () => api<Lead>(`/leads/${lead.id}`, { method: 'PATCH', json: { ...f, agentId: f.agentId || null } }),
    onSuccess: () => {
      ['leads', 'lead', 'queue', 'pipeline'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
      toast('Lead updated');
      onClose();
    },
    onError: (e) => setErr(e instanceof ApiError ? e.message : 'Could not save'),
  });
  const sources = [...new Set([f.source, ...(lookups.data?.sources ?? []).filter((s) => !s.hidden).map((s) => s.name)])].filter(Boolean).sort((a, b) => a.localeCompare(b));
  return (
    <Modal title="Edit lead" onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!f.firstName.trim() || save.isPending} onClick={() => save.mutate()}>Save changes</button></>}>
      <div className="form-grid">
        <div className="field"><label htmlFor="el-first">First name</label><input id="el-first" className="input" autoFocus={unknown} value={f.firstName} onChange={set('firstName')} /></div>
        <div className="field"><label htmlFor="el-last">Last name</label><input id="el-last" className="input" value={f.lastName} onChange={set('lastName')} /></div>
        <div className="field"><label htmlFor="el-phone">Phone</label><input id="el-phone" className="input" type="tel" value={f.phone} onChange={set('phone')} /></div>
        <div className="field"><label htmlFor="el-email">Email</label><input id="el-email" className="input" type="email" value={f.email} onChange={set('email')} /></div>
        <div className="field"><label htmlFor="el-line">Line of insurance</label><select id="el-line" className="input" value={f.line} onChange={set('line')}>{lines.map((x) => <option key={x}>{x}</option>)}</select></div>
        <div className="field"><label htmlFor="el-source">Source</label><select id="el-source" className="input" value={f.source} onChange={set('source')}>{sources.map((x) => <option key={x}>{x}</option>)}</select></div>
        <div className="field"><label htmlFor="el-agent">Agent</label><select id="el-agent" className="input" value={f.agentId} onChange={set('agentId')}>
          {(isSuperAdmin || !lead.agentId) && <option value="" disabled={!isSuperAdmin}>Unassigned</option>}
          {(team.data ?? []).filter((u) => u.active !== false || u.id === f.agentId).sort((a, b) => a.name.localeCompare(b.name)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select></div>
        <div className="field"><label htmlFor="el-company">Company (commercial)</label><input id="el-company" className="input" value={f.company} onChange={set('company')} /></div>
      </div>
      {err && <p className="err" role="alert">{err}</p>}
    </Modal>
  );
}
