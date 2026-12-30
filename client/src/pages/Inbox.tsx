import { useEffect, useRef, useState } from 'react';
import { Attachments } from '../components/Attachments';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useToast } from '../lib/toast';
import { Icon } from '../components/Icon';
import { useMe } from '../lib/auth';
import { STG, isBlockingBad, type LeadDetail, type Stage } from '../lib/domain';
import { useCalls } from '../lib/calls';
import { ago, fdt } from '../lib/format';
import { useOpenLead } from '../lib/leadLink';
import { Avatar, Empty, Loading, Modal, PageHead, StagePill } from '../components/ui';
import { Composer } from '../components/Composer';
import { DeleteEntry } from '../components/DeleteEntry';
import { MsgTicks } from '../components/MsgTicks';

type Conv = { leadId: string; name: string; stage: Stage; phone: string; email: string | null; optOut: boolean; lastAt: string; unread: number; sms: number; email_count: number; last: { channel: 'sms' | 'email'; direction: 'in' | 'out'; subject: string | null; body: string } | null };
type Filter = 'all' | 'sms' | 'email' | 'unread';

export function Inbox() {
  const { isAdmin } = useMe();
  const [f, setF] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [compose, setCompose] = useState(false);
  const { data, isLoading } = useQuery({ queryKey: ['inbox'], queryFn: () => api<Conv[]>('/inbox'), refetchInterval: 30_000 });
  const list = (data ?? []).filter((c) => (f === 'sms' ? c.sms > 0 : f === 'email' ? c.email_count > 0 : f === 'unread' ? c.unread > 0 : true) && (!q || c.name.toLowerCase().includes(q.toLowerCase())));
  const current = sel && list.find((c) => c.leadId === sel) ? sel : list[0]?.leadId ?? null;
  return (
    <>
      <PageHead title="Inbox" sub={isAdmin ? 'Every SMS and email conversation.' : 'SMS and email with your leads only.'}
        actions={<button className="btn primary" onClick={() => setCompose(true)}><Icon name="plus" className="sm" />New message</button>} />
      {compose && <NewMessage onClose={() => setCompose(false)} onSent={(id) => { setCompose(false); setF('all'); setQ(''); setSel(id); }} />}
      <section className="panel inbox">
        <div className="inbox-list">
          <div style={{ padding: 12, display: 'grid', gap: 8, borderBottom: '1px solid var(--line)' }}>
            <div className="seg">{(['all', 'sms', 'email', 'unread'] as Filter[]).map((k) => <button key={k} className={f === k ? 'on' : ''} onClick={() => setF(k)}>{{ all: 'All', sms: 'SMS', email: 'Email', unread: 'Unread' }[k]}</button>)}</div>
            <input className="input" placeholder="Search conversations" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search conversations" />
          </div>
          <div className="scroll">
            {isLoading && <Loading />}
            {list.map((c) => (
              <div key={c.leadId} className={`conv ${c.leadId === current ? 'on' : ''} ${c.unread ? 'unread' : ''}`} onClick={() => setSel(c.leadId)}>
                <Avatar name={c.name} color={STG[c.stage].c} />
                <div className="grow"><b><span>{c.name}</span><time>{ago(c.lastAt)}</time></b>
                  <p>{c.last?.channel === 'email' ? '✉ ' : ''}{c.last?.direction === 'out' ? 'You: ' : ''}{c.last?.channel === 'email' && c.last.subject ? c.last.subject : (c.last?.body || '📎 Attachment')}</p></div>
              </div>
            ))}
            {data && !list.length && <Empty>No conversations</Empty>}
          </div>
        </div>
        <div className="inbox-thread">{current ? <Thread leadId={current} filter={f} /> : <Empty>Select a conversation</Empty>}</div>
      </section>
    </>
  );
}

function Thread({ leadId, filter }: { leadId: string; filter: Filter }) {
  const qc = useQueryClient();
  const openLead = useOpenLead();
  const calls = useCalls();
  const { data: l } = useQuery({ queryKey: ['lead', leadId], queryFn: () => api<LeadDetail>(`/leads/${leadId}`) });
  const [ch, setCh] = useState<'sms' | 'email'>('sms');
  const read = useMutation({ mutationFn: () => api(`/leads/${leadId}/read`, { method: 'POST' }), onSuccess: () => qc.invalidateQueries({ queryKey: ['inbox'] }) });
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { read.mutate(); /* mark read on open */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadId]);
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; }, [l?.messages.length]);
  if (!l) return <Loading />;
  const channel = filter === 'sms' || filter === 'email' ? filter : ch;
  const msgs = l.messages.filter((m) => (filter === 'sms' || filter === 'email' ? m.channel === filter : true));
  return (
    <>
      <div className="th-h">
        <div className="who"><Avatar name={`${l.firstName} ${l.lastName}`} color={STG[l.stage].c} /><div><b>{l.firstName} {l.lastName}</b><small>{l.phone}{l.email ? ` · ${l.email}` : ''}{l.agentName ? ` · ${l.agentName}` : ''}</small></div></div>
        <div className="row"><StagePill stage={l.stage} />
          <button className="btn sm primary" disabled={!l.phone || !!l.lockedByName || isBlockingBad(l.badReason) || (!!calls.active && calls.active.state !== 'ended')}
            title={isBlockingBad(l.badReason) ? 'This number can’t be called' : l.lockedByName ? `On a call with ${l.lockedByName}` : `Call ${l.phone}`} onClick={() => void calls.callLead(l)}><Icon name="phone" className="sm" />Call</button>
          <button className="btn sm" onClick={() => openLead(l.id)}>Lead page</button></div>
      </div>
      <div className="scroll" ref={scroller}><div className="thread">
        {msgs.map((m) => (
          <div key={m.id} className={`bubble ${m.direction} ${m.channel === 'email' ? 'email' : ''}`}>
            {m.channel === 'email' && <span className="subj">✉ {m.subject}</span>}{m.body}<Attachments m={m} />
            <small>{m.channel.toUpperCase()} · {fdt(m.createdAt)}{m.automated ? ' · automation' : ''}<MsgTicks m={m} /><DeleteEntry sep path={`/messages/${m.id}`} what="message" leadId={leadId} /></small>
          </div>
        ))}
      </div></div>
      <div style={{ borderTop: '1px solid var(--line)', padding: 10, display: 'grid', gap: 8 }}>
        {filter === 'all' && !l.optOut && <div className="seg" style={{ justifySelf: 'start' }}>{(['sms', 'email'] as const).map((k) => <button key={k} className={ch === k ? 'on' : ''} onClick={() => setCh(k)}>{k === 'sms' ? 'SMS' : 'Email'}</button>)}</div>}
        <Composer lead={l} channel={channel} />
      </div>
    </>
  );
}

/** Text or email anyone: a phone number or email address that may not be a lead yet. */
export function NewMessage({ onClose, onSent, initialTo = '', initialChannel = 'sms' }: { onClose: () => void; onSent: (leadId: string) => void; initialTo?: string; initialChannel?: 'sms' | 'email' }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState({ channel: initialChannel, to: initialTo, firstName: '', lastName: '', subject: '', body: '' });
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }));
  const send = useMutation({
    mutationFn: () => api<{ leadId: string }>('/messages/direct', { method: 'POST', json: { ...f, firstName: f.firstName || undefined, lastName: f.lastName || undefined, subject: f.channel === 'email' ? f.subject : undefined } }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['inbox'] }); qc.invalidateQueries({ queryKey: ['lead', r.leadId] }); toast(f.channel === 'sms' ? 'Text sent' : 'Email sent'); onSent(r.leadId); },
    onError: (e) => toast(e instanceof ApiError ? e.message : 'Could not send', 'alert'),
  });
  const ok = f.to.trim().length > 2 && f.body.trim() && (f.channel === 'sms' || f.subject.trim());
  return (
    <Modal title="New message" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!ok || send.isPending} onClick={() => send.mutate()}>{send.isPending ? 'Sending…' : 'Send'}</button></>}>
      <div style={{ display: 'grid', gap: 12 }}>
        <div className="seg" style={{ justifySelf: 'start' }}>{(['sms', 'email'] as const).map((k) => <button key={k} className={f.channel === k ? 'on' : ''} onClick={() => set('channel', k)}>{k === 'sms' ? 'Text' : 'Email'}</button>)}</div>
        <div className="field"><label htmlFor="nm-to">{f.channel === 'sms' ? 'Phone number' : 'Email address'}</label>
          <input id="nm-to" className={`input ${f.channel === 'sms' ? 'mono' : ''}`} inputMode={f.channel === 'sms' ? 'tel' : 'email'} placeholder={f.channel === 'sms' ? '(651) 555-0100' : 'name@example.com'} value={f.to} onChange={(e) => set('to', e.target.value)} /></div>
        <div className="row" style={{ gap: 8 }}>
          <div className="field" style={{ flex: 1 }}><label htmlFor="nm-first">First name (optional)</label><input id="nm-first" className="input" value={f.firstName} onChange={(e) => set('firstName', e.target.value)} /></div>
          <div className="field" style={{ flex: 1 }}><label htmlFor="nm-last">Last name (optional)</label><input id="nm-last" className="input" value={f.lastName} onChange={(e) => set('lastName', e.target.value)} /></div>
        </div>
        {f.channel === 'email' && <div className="field"><label htmlFor="nm-subj">Subject</label><input id="nm-subj" className="input" value={f.subject} onChange={(e) => set('subject', e.target.value)} /></div>}
        <div className="field"><label htmlFor="nm-body">Message</label><textarea id="nm-body" className="input" rows={5} value={f.body} onChange={(e) => set('body', e.target.value)} /></div>
        <p className="help">If this person isn’t in Bliss yet, they’re saved as a lead assigned to you so their replies show up here. No automations are sent to them.</p>
      </div>
    </Modal>
  );
}
