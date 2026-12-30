import { useEffect, useState } from 'react';
import { Attachments } from './Attachments';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useMe } from '../lib/auth';
import { BAD, BAD_BUTTONS, NOT_A_LEAD_RESULTS, isBlockingBad, STAGES, STG, fullName, type CallResult, type LeadDetail, type Stage, MAIN_RESULTS, QUOTE_RESULTS, RES } from '../lib/domain';
import { ago, dur, fdate, fdateY, fdt, ftime, money, toLocalInput } from '../lib/format';
import { usePublicSettings, useTeam } from '../lib/hooks';
import { useToast } from '../lib/toast';
import { Icon } from './Icon';
import { QuickLinks } from './QuickLinks';
import { Avatar, Pill, ResultPill } from './ui';
import { WonModal } from './WonModal';
import { EditLeadModal } from './EditLeadModal';
import { useCalls } from '../lib/calls';
import { DeleteLeadsModal } from './DeleteLeads';
import { Composer } from './Composer';
import { DeleteEntry } from './DeleteEntry';
import { MsgTicks } from './MsgTicks';
import { BookModal } from '../pages/Calendar';
import { EditPolicyModal } from '../pages/Book';
import type { Policy } from '../lib/domain';

/** Address fields, kept on the lead with its custom fields. ZIP is shared with the ZIP code custom field. */
const ADDRESS = [
  { key: 'address', label: 'Street address', span: true },
  { key: 'city', label: 'City' },
  { key: 'state', label: 'State' },
  { key: 'zip', label: 'ZIP code' },
] as const;
const ADDRESS_KEYS = new Set<string>(ADDRESS.map((a) => a.key));


/** The lead page. Opens over any screen when the URL has ?lead=<id>, so a lead link can be shared. */
export function LeadDrawer() {
  const [params, setParams] = useSearchParams();
  const id = params.get('lead');
  const close = () => setParams((p) => { p.delete('lead'); return p; });
  useEffect(() => {
    if (!id) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  });
  if (!id) return null;
  return (
    <>
      <div className="overlay" onClick={close} />
      <aside className="drawer" role="dialog" aria-label="Lead"><DrawerBody id={id} onClose={close} /></aside>
    </>
  );
}

/** The full lead page shown inside the dialer during a call (the dialer has its own call button and result buttons). */
export function LeadInfo({ id }: { id: string }) {
  return <div className="lead-embed"><DrawerBody id={id} embedded /></div>;
}

function DrawerBody({ id, onClose, embedded }: { id: string; onClose?: () => void; embedded?: boolean }) {
  const { me, isAdmin, isSuperAdmin } = useMe();
  const calls = useCalls();
  const qc = useQueryClient();
  const toast = useToast();
  const team = useTeam();
  const [tab, setTab] = useState<'calls' | 'sms' | 'email' | 'notes'>('calls');
  const [won, setWon] = useState(false);
  const [renewal, setRenewal] = useState(false);
  const [editing, setEditing] = useState(false);
  const [book, setBook] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editPolicy, setEditPolicy] = useState<Policy | null>(null);
  const settings = usePublicSettings();
  const { data: l, error, isLoading } = useQuery({ queryKey: ['lead', id], queryFn: () => api<LeadDetail>(`/leads/${id}`) });

  const refresh = () => { ['lead', 'leads', 'dashboard', 'queue'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); };
  const onErr = (e: unknown) => toast(e instanceof ApiError ? e.message : 'Something went wrong', 'alert');
  // The change shows at once; the server's answer then confirms it and the lists catch up in the background.
  const patch = useMutation({
    mutationFn: (body: object) => api<Partial<LeadDetail>>(`/leads/${id}`, { method: 'PATCH', json: body }),
    onMutate: (body: Record<string, unknown>) => {
      const before = qc.getQueryData<LeadDetail>(['lead', id]);
      if (before) qc.setQueryData<LeadDetail>(['lead', id], { ...before, ...body, ...('agentId' in body ? { agentName: (team.data ?? []).find((u) => u.id === body.agentId)?.name ?? null } : {}) } as LeadDetail);
      return { before };
    },
    onSuccess: (fresh) => { qc.setQueryData<LeadDetail>(['lead', id], (old) => (old ? { ...old, ...fresh, calls: old.calls, notes: old.notes, messages: old.messages, appointments: old.appointments, policies: old.policies, voicemails: old.voicemails } : old)); refresh(); },
    onError: (e, _b, ctx) => { if (ctx?.before) qc.setQueryData(['lead', id], ctx.before); onErr(e); },
  });
  const logCall = useMutation({
    mutationFn: (result: CallResult) => api<{ stage: Stage }>(`/leads/${id}/calls`, { method: 'POST', json: { result } }),
    onSuccess: (r, result) => { refresh(); if (result === 'sold') setWon(true); else if (result === 'current_customer') { setRenewal(true); setWon(true); toast('Marked as Current Customer · out of the Power Dialer'); } else toast(`Logged “${RES[result].n}” → ${STG[r.stage].n}`); },
    onError: onErr,
  });

  if (isLoading) return <div className="drawer-b"><p className="muted">Loading lead…</p></div>;
  if (error || !l) return <div className="drawer-b"><p>{error instanceof ApiError ? error.message : 'Could not load this lead.'}</p><button className="btn" onClick={onClose}>Close</button></div>;

  const flags = [!l.email && 'Missing email'].filter(Boolean) as string[];
  const sms = l.messages.filter((m) => m.channel === 'sms');
  const emails = l.messages.filter((m) => m.channel === 'email');

  return (
    <>
      <div className="drawer-h">
        <div className="row between" style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}>
          <div className="who"><Avatar name={fullName(l)} color={STG[l.stage].c} size="lg" />
            <div><h2>{fullName(l)}</h2><small className="muted">{l.company ? `${l.company} · ` : ''}{l.type === 'commercial' ? 'Commercial' : 'Personal'} · {l.line}</small></div></div>
          <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
            {isSuperAdmin && !embedded && <button className="icon-btn" onClick={() => setDeleting(true)} aria-label="Delete lead" title="Delete lead"><Icon name="trash" /></button>}
            {onClose && <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" /></button>}
          </div>
        </div>
        <div className={`owner-note ${l.lockedByName ? 'lock' : ''}`}>
          <Icon name={l.lockedByName ? 'lock' : 'users'} className="sm" />
          {l.lockedByName
            ? <span><b>{l.lockedByName}</b> is on a call with this lead right now. Calling is locked.</span>
            : <span>Owned by <b>{l.agentName ?? 'nobody yet'}</b> · last call {ago([l.lastAttemptAt, l.lastContactAt].filter(Boolean).sort().at(-1) ?? null)}{l.lastCallByName ? ` by ${l.lastCallByName}` : ''}{l.attempts ? ` (${l.attempts} call${l.attempts === 1 ? '' : 's'}${l.lastContactAt ? '' : ', not reached yet'})` : ''}. Anyone on the team can call this lead.</span>}
        </div>
        <div className="row">
          {!embedded && <button className="btn primary" disabled={!l.phone || !!l.lockedByName || isBlockingBad(l.badReason) || (!!calls.active && calls.active.state !== 'ended')} onClick={() => void calls.callLead(l)}><Icon name="phone" className="sm" />Call {l.phone}</button>}
          <button className="btn" onClick={() => setTab('sms')}><Icon name="msg" className="sm" />SMS</button>
          <button className="btn" onClick={() => setTab('email')}><Icon name="mail" className="sm" />Email</button>
          <button className="btn" onClick={() => setBook(true)}><Icon name="calendar" className="sm" />Book</button>
          {l.stage !== 'won' ? <button className="btn" onClick={() => setWon(true)}><Icon name="shield" className="sm" />Mark won</button>
            : <button className="btn" onClick={() => setWon(true)}><Icon name="plus" className="sm" />Add policy</button>}
          <button className="btn" onClick={() => setEditing(true)}><Icon name="edit" className="sm" />Edit</button>
          <QuickLinks lead={l} />
          {isSuperAdmin && !embedded && <button className="btn danger" onClick={() => setDeleting(true)}><Icon name="trash" className="sm" />Delete lead</button>}
        </div>
      </div>
      <div className="drawer-b">
        {l.badReason && <div className="optout bad-banner"><Icon name="flag" className="sm" />
          <span>Bad lead: <b>{BAD[l.badReason].n}</b>{l.badAt ? ` · ${fdateY(l.badAt)}` : ''}. {isBlockingBad(l.badReason) ? 'Calls, texts, emails and automations are blocked.' : 'Kept out of the dialer queue and automations.'}</span>
          {isAdmin && <button className="btn sm" onClick={() => patch.mutate({ badReason: null })}>Clear</button>}</div>}
        {l.optOut && !isBlockingBad(l.badReason) && <div className="optout"><Icon name="alert" className="sm" />Opted out (replied STOP). Removed from all SMS, email and automations.</div>}
        {l.aiStatus && !l.optOut && <div className="owner-note ai-note"><Icon name="bot" className="sm" />
          <span>{{ active: `The AI is texting ${l.firstName} (${l.aiTurns} ${l.aiTurns === 1 ? 'reply' : 'replies'}) and will try to book a call.`, booked: 'The AI booked a call with this lead.', handoff: 'The AI handed this conversation to the agent.', stopped: 'AI replies are off for this lead.' }[l.aiStatus]}</span>
          {(l.aiStatus === 'active'
            ? <button className="btn sm" onClick={() => patch.mutate({ aiStatus: 'stopped' })}>Take over</button>
            : <button className="btn sm ghost" onClick={() => patch.mutate({ aiStatus: null })}>Let the AI reply again</button>)}
        </div>}
        {flags.length > 0 && <div className="owner-note" style={{ color: 'var(--warn)' }}><Icon name="flag" className="sm" /><span>{flags.join(' · ')}</span></div>}

        {!embedded && <section className="panel"><div className="panel-h"><h3>Log call result</h3><small className="muted">Updates the stage automatically</small></div>
          <div className="panel-b"><div className="result-grid six">
            {MAIN_RESULTS.map((r) => (
              <button key={r.k} className="result-btn" style={{ ['--c' as string]: `var(${r.c})` }} disabled={logCall.isPending} onClick={() => logCall.mutate(r.k)}>{r.n}</button>
            ))}
          </div>
          <div className="row" style={{ marginTop: 6, gap: 6 }}><small className="muted">Quote stage:</small>{QUOTE_RESULTS.map((r) => <button key={r.k} className="btn sm ghost" disabled={logCall.isPending} onClick={() => logCall.mutate(r.k)}>{r.n}</button>)}</div>
          <div className="row" style={{ marginTop: 6, gap: 6 }}><small className="muted">Not a new lead:</small>{NOT_A_LEAD_RESULTS.map((r) => <button key={r.k} className={`btn sm ghost ${l.badReason === r.k ? 'on' : ''}`} title={BAD[r.k].hint} disabled={logCall.isPending} onClick={() => logCall.mutate(r.k)}>{r.n}</button>)}</div>
          <div className="row bad-row" style={{ marginTop: 6, gap: 6 }}><small className="muted">Bad lead:</small>{BAD_BUTTONS.map((r) => (
            <button key={r.k} className={`btn sm ghost ${l.badReason === r.k ? 'on' : ''}`} title={r.hint} disabled={patch.isPending || (!!l.badReason && !isAdmin)}
              onClick={() => { if (l.badReason !== r.k && (!isBlockingBad(r.k) || window.confirm(`Mark ${fullName(l)} as ${r.n}? Calls, texts and emails to this lead will be blocked.`))) patch.mutate({ badReason: r.k }, { onSuccess: () => toast(`Marked as ${r.n}`) }); }}>{r.n}</button>
          ))}</div>
          </div></section>}

        <section className="panel"><div className="panel-h"><h3>Details</h3></div><div className="panel-b"><div className="kv">
          <div><span>Stage</span>
            <select className="input" value={l.stage} onChange={(e) => { const v = e.target.value as Stage; if (v === 'won') setWon(true); else patch.mutate({ stage: v }); }}>
              {STAGES.map((s) => <option key={s.k} value={s.k}>{s.n}</option>)}
            </select></div>
          <div><span>Agent</span>
            <div className="row" style={{ gap: 6 }}>
              <select className="input" value={l.agentId ?? ''} onChange={(e) => patch.mutate({ agentId: e.target.value || null })} aria-label="Assigned agent">
                {(isSuperAdmin || !l.agentId) && <option value="" disabled={!isSuperAdmin}>Unassigned</option>}
                {(team.data ?? []).map((u) => <option key={u.id} value={u.id}>{u.name}{u.role === 'admin' ? ' (Super Admin)' : ''}</option>)}
              </select>
              {l.agentId !== me.id && <button className="btn sm" disabled={patch.isPending} onClick={() => patch.mutate({ agentId: me.id })}>Assign to me</button>}
            </div></div>
          <div><span>Phone</span><b>{l.phone}</b></div>
          <div><span>Email</span><b>{l.email || <span style={{ color: 'var(--warn)' }}>Missing</span>}</b></div>
          <div><span>Source</span><b>{l.source}</b></div>
          <div><span>Line · type</span><b>{l.line} · {l.type === 'commercial' ? 'Commercial' : 'Personal'}</b></div>
          <div><span>Received</span><b>{fdateY(l.createdAt)} {ftime(l.createdAt)}</b></div>
          <div><span>Call attempts</span><b className="num">{l.attempts}</b></div>
          <div><span>Follow-up</span>
            <input type="datetime-local" className="input" defaultValue={toLocalInput(l.followUpAt)} key={l.followUpAt ?? 'none'}
              onBlur={(e) => { const v = e.target.value; if (v !== toLocalInput(l.followUpAt)) patch.mutate({ followUpAt: v ? new Date(v).toISOString() : null }); }} /></div>
          <div><span>Quoted premium</span><b className="num">{l.quotePremium ? `${money(l.quotePremium)}/yr` : '—'}</b></div>
        </div></div></section>

        <section className="panel"><div className="panel-h"><h3>Location address</h3></div><div className="panel-b"><div className="kv">
          {ADDRESS.map((a) => (
            <div key={a.key} style={'span' in a ? { gridColumn: '1 / -1' } : undefined}><span>{a.label}</span>
              <input className="input" defaultValue={l.custom[a.key] ?? ''} key={`${l.id}:${a.key}:${l.custom[a.key] ?? ''}`} autoComplete="off"
                onBlur={(e) => { const v = e.target.value.trim(); if (v !== (l.custom[a.key] ?? '')) patch.mutate({ custom: { [a.key]: v } }); }} /></div>
          ))}
        </div></div></section>

        <section className="panel"><div className="panel-h"><h3>Custom fields</h3></div><div className="panel-b"><div className="kv">
          {(settings.data?.customFields ?? []).filter((cf) => !ADDRESS_KEYS.has(cf.key)).map((cf) => (
            <div key={cf.key}><span>{cf.label}</span>
              <input className="input" type={cf.type} key={`${l.id}:${cf.key}:${l.custom[cf.key] ?? ''}`} defaultValue={l.custom[cf.key] ?? ''} onBlur={(e) => { if (e.target.value !== (l.custom[cf.key] ?? '')) patch.mutate({ custom: { [cf.key]: e.target.value } }); }} /></div>
          ))}
        </div></div></section>

        <LeadAutomations leadId={l.id} onRemove={() => patch.mutate({ automation: null })} />

        <div className="grid g2">
          <section className="panel"><div className="panel-h"><h3>Appointments</h3></div><div className="panel-b"><div className="list">
            {l.appointments.slice(0, 4).map((a) => <div className="li" key={a.id}><div className="grow"><b>{a.type}</b><small>{fdt(a.startsAt)}</small></div>
              <Pill color={a.status === 'noshow' ? '--bad' : a.status === 'done' ? '--ok' : '--info'}>{{ scheduled: 'Upcoming', done: 'Done', noshow: 'No-show', cancelled: 'Cancelled' }[a.status]}</Pill></div>)}
            {!l.appointments.length && <p className="muted">None</p>}
          </div></div></section>
          <section className="panel"><div className="panel-h"><h3>Policies</h3></div><div className="panel-b"><div className="list">
            {l.policies.map((p) => <div className="li" key={p.id}><div className="grow"><b>{p.line} · {p.carrier}</b><small className="num">{p.policyNumber} · renews {fdate(p.renewalDate)}</small></div><b className="num">{money(p.premium)}</b><button className="btn sm" onClick={() => setEditPolicy(p)}><Icon name="edit" className="sm" />Edit</button></div>)}
            {!l.policies.length && <p className="muted">No policies yet</p>}
          </div></div></section>
        </div>

        <section className="panel">
          <div className="tabs" style={{ padding: '0 8px' }}>
            {([['calls', 'Calls', l.calls.length + (l.voicemails?.length ?? 0)], ['sms', 'SMS', sms.length], ['email', 'Email', emails.length], ['notes', 'Notes', l.notes.length]] as const).map(([k, n, c]) => (
              <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{n} <span className="muted">{c}</span></button>
            ))}
          </div>
          <div className="panel-b" style={{ paddingTop: 14 }}>
            {tab === 'calls' && (
              <div className="stack" style={{ gap: 10 }}>
                {[...l.calls.map((c) => ({ at: c.startedAt, c, v: null })), ...(l.voicemails ?? []).map((v) => ({ at: v.createdAt, c: null, v }))]
                  .sort((a, b) => +new Date(b.at) - +new Date(a.at)).map(({ c, v }) => v ? (
                  <div className="call-item" key={v.id}>
                    <div className="row between"><div className="row"><Pill color={RES.voicemail.c}>Voicemail received</Pill><small className="muted">{fdt(v.createdAt)} · {dur(v.durationSec)} · {v.userName ? `for ${v.userName}` : 'for the agency'}</small></div></div>
                    <VoicemailPlayer audio={v.audio} id={v.id} heard={!!v.heardAt} />
                  </div>
                ) : c && (
                  <div className="call-item" key={c.id}>
                    <div className="row between"><div className="row"><ResultPill result={c.result} /><small className="muted">{fdt(c.startedAt)} · {dur(c.durationSec)} · {c.userName ?? 'Unknown'}</small></div><small className="muted"><DeleteEntry path={`/calls/${c.id}`} what="call" leadId={l.id} /></small></div>
                    {c.recordingUrl ? <Recording callId={c.id} /> : <small className="faint">{!c.twilioSid ? 'Result logged without a Bliss call, so there’s no recording. Calls made with Call in Bliss are recorded.' : c.durationSec ? 'Recording is on its way…' : 'Nobody answered, so there’s nothing to record.'}</small>}
                    {c.transcriptStatus === 'pending' && <small className="muted">Transcribing…</small>}
                    {c.transcriptStatus === 'failed' && <small className="faint">The transcript couldn’t be made for this call.</small>}
                    {c.transcript && c.transcript.length > 0 && <details className="transcript"><summary>Transcript</summary><div className="transcript-lines">{c.transcript.map((t, i) => <p key={i} style={{ whiteSpace: 'pre-wrap' }}>{t.text}</p>)}</div></details>}
                    {c.summary && <div className="summary"><b><Icon name="bot" className="sm" /> Summary</b><p>{c.summary}</p></div>}
                    {c.notes && <p><small className="muted">Notes:</small> {c.notes}</p>}
                  </div>
                ))}
                {!l.calls.length && !l.voicemails?.length && <p className="muted">No calls yet.</p>}
              </div>
            )}
            {(tab === 'sms' || tab === 'email') && (
              <>
                <div className="thread">
                  {(tab === 'sms' ? sms : emails).map((m) => (
                    <div key={m.id} className={`bubble ${m.direction} ${tab === 'email' ? 'email' : ''}`}>
                      {m.subject && <span className="subj">{m.subject}</span>}{m.body}<Attachments m={m} /><small>{fdt(m.createdAt)}{m.automated ? ' · automation' : ''}<MsgTicks m={m} /><DeleteEntry sep path={`/messages/${m.id}`} what="message" leadId={l.id} /></small>
                    </div>
                  ))}
                  {!(tab === 'sms' ? sms : emails).length && <p className="muted">No messages yet.</p>}
                </div>
                <div style={{ marginTop: 12 }}><Composer lead={l} channel={tab} /></div>
              </>
            )}
            {tab === 'notes' && <Notes lead={l} />}
          </div>
        </section>
      </div>
      {won && <WonModal lead={l} renewal={renewal} onClose={() => { setWon(false); setRenewal(false); }} />}
      {editing && <EditLeadModal lead={l} onClose={() => setEditing(false)} />}
      {deleting && <DeleteLeadsModal ids={[l.id]} label={fullName(l)} onClose={() => setDeleting(false)} onDeleted={() => onClose?.()} />}
      {book && <BookModal leadId={l.id} onClose={() => setBook(false)} />}
      {editPolicy && <EditPolicyModal policy={editPolicy} onClose={() => setEditPolicy(null)} />}
    </>
  );
}

function Notes({ lead }: { lead: LeadDetail }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const add = useMutation({
    mutationFn: () => api(`/leads/${lead.id}/notes`, { method: 'POST', json: { body: text } }),
    onSuccess: () => { setText(''); qc.invalidateQueries({ queryKey: ['lead', lead.id] }); },
  });
  return (
    <>
      <div className="composer">
        <textarea className="input" placeholder="Add a note…" value={text} onChange={(e) => setText(e.target.value)} aria-label="Note" />
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn primary sm" disabled={!text.trim() || add.isPending} onClick={() => add.mutate()}>Add note</button></div>
      </div>
      <div className="list" style={{ marginTop: 8 }}>
        {lead.notes.map((n) => <div className="li" key={n.id} style={{ alignItems: 'flex-start' }}><div className="grow"><small>{n.userName ?? 'System'} · {fdt(n.createdAt)}</small><p style={{ whiteSpace: 'pre-wrap' }}>{n.body}</p></div></div>)}
      </div>
    </>
  );
}

type LeadRun = { id: string; name: string; status: 'active' | 'completed' | 'stopped'; nextRunAt: string; stopReason: string | null; log: { at: string; text: string }[] };

function LeadAutomations({ leadId, onRemove }: { leadId: string; onRemove: () => void }) {
  const { data = [] } = useQuery({ queryKey: ['lead', leadId, 'runs'], queryFn: () => api<LeadRun[]>(`/leads/${leadId}/runs`) });
  const active = data.filter((r) => r.status === 'active');
  return (
    <section className="panel"><div className="panel-h"><h3>Automations</h3>{active.length > 0 && <button className="btn sm" onClick={onRemove}>Stop all</button>}</div>
      <div className="panel-b"><div className="list">
        {data.slice(0, 5).map((r) => (
          <div className="li" key={r.id}><Icon name="zap" className="sm" /><div className="grow"><b>{r.name}</b>
            <small>{r.status === 'active' ? `Next step ${fdt(r.nextRunAt)}` : r.status === 'completed' ? (r.stopReason ? `Ended: ${r.stopReason}` : 'Finished') : `Stopped: ${r.stopReason?.replace('_', ' ')}`} · {r.log.at(-1)?.text ?? ''}</small></div>
            <Pill color={r.status === 'active' ? '--info' : r.status === 'completed' ? '--ok' : '--s9'}>{r.status === 'active' ? 'In flow' : r.status === 'completed' ? 'Done' : 'Stopped'}</Pill></div>
        ))}
        {!data.length && <p className="muted">Not in any automation. Flows stop when the lead replies, books, or is won/lost.</p>}
      </div></div>
    </section>
  );
}

/** Loads the recording's permanent link, then plays it; the link can be copied and shared. */
/** A voicemail the lead left: same Play button as call recordings; playing it marks it heard in the Dialer list too. */
function VoicemailPlayer({ audio, id, heard }: { audio: string; id: string; heard: boolean }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const mark = () => { if (!heard) api(`/voicemails/${id}`, { method: 'PATCH' }).then(() => qc.invalidateQueries({ queryKey: ['voicemails'] })).catch(() => undefined); };
  if (!open) return <div className="row" style={{ gap: 6 }}><button className="btn sm" onClick={() => { setOpen(true); mark(); }}><Icon name="play" className="sm fill" />Play voicemail</button></div>;
  return <audio controls autoPlay src={audio} style={{ width: '100%' }} />;
}

function Recording({ callId }: { callId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState(false);
  const toast = useToast();
  const copy = async () => {
    try {
      const u = url ?? (await api<{ url: string }>(`/calls/${callId}/recording-url`)).url;
      await navigator.clipboard.writeText(new URL(u, window.location.origin).href);
      toast('Recording link copied');
    } catch { toast('Couldn’t copy the link', 'alert'); }
  };
  const copyBtn = <button className="btn sm ghost" onClick={() => void copy()}>Copy link</button>;
  if (!url) return <div className="row" style={{ gap: 6 }}><button className="btn sm" onClick={() => api<{ url: string }>(`/calls/${callId}/recording-url`).then((r) => setUrl(r.url)).catch(() => setErr(true))}><Icon name="play" className="sm fill" />{err ? 'Recording unavailable — retry' : 'Play recording'}</button>{copyBtn}</div>;
  return <div className="stack" style={{ gap: 4 }}><audio controls autoPlay src={url} style={{ width: '100%' }} onError={() => { setUrl(null); setErr(true); }} /><div>{copyBtn}</div></div>;
}
