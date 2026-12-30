// Call UI shared across pages: the floating call bar (stays on screen while browsing), the incoming-call banner,
// in-call controls, the transfer picker and the admin's live-calls list (listen in / whisper).
import { useState } from 'react';
import { Attachments } from './Attachments';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { LeadDetail } from '../lib/domain';
import { fdt } from '../lib/format';
import { Composer } from './Composer';
import { NewMessage } from '../pages/Inbox';
import { api } from '../lib/api';
import { useCalls, useTick, type ActiveCall } from '../lib/calls';
import { fullName } from '../lib/domain';
import { dur } from '../lib/format';
import { Icon } from './Icon';
import { Keypad } from './DialPad';
import { Modal, Pill } from './ui';

export const pretty = (n: string) => n.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');
export const callName = (a: Pick<ActiveCall, 'lead' | 'number'>) => (a.lead ? fullName(a.lead) : pretty(a.number));

export function stateText(a: ActiveCall) {
  if (a.handedOff) return 'Transferred. Log the result';
  if (a.transfer?.state === 'ringing') return `${a.transfer.mode === 'add' ? 'Adding' : a.transfer.mode === 'warm' ? 'Calling' : 'Transferring to'} ${a.transfer.label}…`;
  if (a.transfer?.state === 'joined') return a.transfer.mode === 'add' ? `Conference call with ${a.transfer.label}` : `On a 3-way call with ${a.transfer.label}`;
  return { ringing: a.direction === 'in' ? 'Connecting…' : 'Ringing…', connected: 'Connected', ended: 'Call ended', manual: 'Dial from your phone' }[a.state];
}

/**
 * Call buttons: Hold, Mute, Voicemail, Transfer, Dialpad, Add to call, Text, Email, End call (and transfer complete/cancel).
 * `bar` is the slim style used in the floating call bar; the dialer uses the regular buttons.
 */
export function CallControls({ compact, keysOpen, bar }: { compact?: boolean; keysOpen?: boolean; bar?: boolean }) {
  const c = useCalls();
  const a = c.active;
  const [keys, setKeys] = useState(!!keysOpen);
  const [xfer, setXfer] = useState<false | 'warm' | 'add'>(false);
  const [msg, setMsg] = useState<false | 'sms' | 'email'>(false);
  if (!a) return null;
  const live = a.live && a.state !== 'ended';
  // Connected, or sound is already coming from their side (phone menus often start before the call is "answered").
  const on = a.state === 'connected' || (live && !!a.answeredSound);
  const B = ({ icon, label, onClick, cls = '', pressed, title }: { icon: string; label: string; onClick: () => void; cls?: string; pressed?: boolean; title?: string }) => (
    <button className={`btn ${bar ? 'cbtn' : ''} ${cls} ${pressed ? 'on' : ''}`} onClick={onClick} aria-pressed={pressed} title={title}><Icon name={icon} className="sm" />{label}</button>
  );
  const msgBtns = <><B icon="msg" label="Text" onClick={() => setMsg('sms')} /><B icon="mail" label="Email" onClick={() => setMsg('email')} /></>;
  return (
    <>
      <div className={bar ? 'cb-btns' : 'row'}>
        {a.state === 'manual' && <><B icon="hang" label="End call" cls="danger" onClick={c.endManual} />{msgBtns}</>}
        {live && <>
          {on && <B icon="pause" label={c.held ? 'Resume' : 'Hold'} pressed={c.held} onClick={() => void c.toggleHold()} title="The customer hears music while on hold" />}
          <B icon={c.muted ? 'micoff' : 'mic'} label={c.muted ? 'Unmute' : 'Mute'} pressed={c.muted} onClick={c.toggleMute} />
          {on && !a.transfer && <B icon="voicemail" label="Voicemail" onClick={() => void c.dropVoicemail()} title="At their voicemail beep: leaves your recorded message, ends the call and logs Voicemail" />}
          {on && !a.transfer && <B icon="users" label="Transfer" onClick={() => setXfer('warm')} />}
          <B icon="grid" label="Dialpad" pressed={keys} onClick={() => setKeys(!keys)} />
          {on && !a.transfer && <B icon="userplus" label="Add to call" onClick={() => setXfer('add')} />}
          {msgBtns}
          {a.transfer?.state === 'joined' && a.transfer.mode === 'warm' && <button className="btn primary" onClick={c.completeTransfer}>Complete transfer</button>}
          {a.transfer && a.transfer.mode === 'warm' && <button className="btn ghost" onClick={c.cancelTransfer}>Cancel transfer</button>}
          {a.transfer && a.transfer.mode === 'add' && <button className="btn ghost" onClick={c.cancelTransfer}>{a.transfer.state === 'joined' ? `Remove ${a.transfer.label}` : 'Cancel'}</button>}
          <B icon="hang" label="End call" cls="danger" onClick={c.hangUp} />
        </>}
        {a.state === 'ended' && <>{!a.handedOff && <B icon="phone" label="Call again" onClick={c.redial} />}{msgBtns}</>}
      </div>
      {keys && live && (bar ? <div className="cb-keys"><Keypad compact onKey={c.sendDigits} /></div> : <Keypad compact={compact ?? true} onKey={c.sendDigits} />)}
      {xfer && <TransferModal initial={xfer} onClose={() => setXfer(false)} />}
      {msg && <CallMessage call={a} channel={msg} onClose={() => setMsg(false)} />}
    </>
  );
}

/** Text or email the person on the call without leaving it. Unknown numbers are saved as a lead when the message goes out. */
function CallMessage({ call, channel: initial, onClose }: { call: ActiveCall; channel: 'sms' | 'email'; onClose: () => void }) {
  const [channel, setChannel] = useState(initial);
  const leadId = call.lead?.id;
  const { data: l } = useQuery({ queryKey: ['lead', leadId], queryFn: () => api<LeadDetail>(`/leads/${leadId}`), enabled: !!leadId });
  if (!leadId) return <NewMessage initialTo={channel === 'sms' ? pretty(call.number) : ''} initialChannel={channel} onClose={onClose} onSent={onClose} />;
  const thread = (l?.messages ?? []).filter((m) => m.channel === channel).slice(-6);
  return (
    <Modal title={`${channel === 'sms' ? 'Text' : 'Email'} ${callName(call)}`} onClose={onClose}>
      <div className="seg" style={{ marginBottom: 10 }}>{(['sms', 'email'] as const).map((k) => <button key={k} className={channel === k ? 'on' : ''} onClick={() => setChannel(k)}>{k === 'sms' ? 'Text' : 'Email'}</button>)}</div>
      {!l ? <p className="muted">Loading…</p> : <>
        {thread.length > 0 && <div className="thread" style={{ maxHeight: 220, overflow: 'auto', marginBottom: 10 }}>
          {thread.map((m) => <div key={m.id} className={`bubble ${m.direction} ${channel === 'email' ? 'email' : ''}`}>{m.subject && <span className="subj">{m.subject}</span>}{m.body}<Attachments m={m} /><small>{fdt(m.createdAt)}</small></div>)}
        </div>}
        <Composer lead={l} channel={channel} />
      </>}
    </Modal>
  );
}

/** Pick an agent, a saved contact or a number, then add them (everyone stays), warm (stay on, then hand over) or blind (drop off). */
export function TransferModal({ onClose, initial = 'warm' }: { onClose: () => void; initial?: 'warm' | 'blind' | 'add' }) {
  const c = useCalls();
  const [mode, setMode] = useState<'warm' | 'blind' | 'add'>(initial);
  const verb = mode === 'add' ? 'Add' : 'Transfer';
  const [number, setNumber] = useState('');
  const t = useQuery({ queryKey: ['transfer-targets'], queryFn: () => api<{ users: { id: string; name: string; role: string; status: string; care?: boolean }[]; contacts: { id: string; name: string; phone: string }[] }>('/calls/transfer-targets') });
  const go = async (target: { userId?: string; number?: string }) => { await c.transfer(mode, target); onClose(); };
  const order = { available: 0, oncall: 1, offline: 2 } as Record<string, number>;
  return (
    <Modal title={mode === 'add' ? 'Add to call' : 'Transfer call'} onClose={onClose}>
      <div className="choice2" role="radiogroup" aria-label="Transfer type" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
        <button role="radio" aria-checked={mode === 'add'} className={mode === 'add' ? 'on' : ''} onClick={() => setMode('add')}><b>Add to call</b><small>A conference: everyone stays on the line</small></button>
        <button role="radio" aria-checked={mode === 'warm'} className={mode === 'warm' ? 'on' : ''} onClick={() => setMode('warm')}><b>Warm</b><small>You stay on the line and introduce them</small></button>
        <button role="radio" aria-checked={mode === 'blind'} className={mode === 'blind' ? 'on' : ''} onClick={() => setMode('blind')}><b>Blind</b><small>Transfer and drop off right away</small></button>
      </div>
      <div className="eyebrow">Team</div>
      <div className="list">{(t.data?.users ?? []).slice().sort((x, y) => (order[x.status] ?? 3) - (order[y.status] ?? 3)).map((u) => (
        <div className="li" key={u.id}><span className={`dot ${u.status}`} /><div className="grow"><b>{u.name}</b><small>{u.role === 'admin' ? 'Super Admin' : 'Agent'} · {u.care && u.status === 'available' ? 'Customer care' : { available: 'Available', oncall: 'On a call', offline: 'Offline' }[u.status]}</small></div>
          <button className="btn sm" disabled={u.status === 'offline'} onClick={() => go({ userId: u.id })}>{verb}</button></div>
      ))}{t.data && !t.data.users.length && <p className="muted">No teammates yet.</p>}</div>
      {(t.data?.contacts.length ?? 0) > 0 && <><div className="eyebrow">Saved contacts</div><div className="list">{t.data!.contacts.map((x) => (
        <div className="li" key={x.id}><div className="grow"><b>{x.name}</b><small className="mono">{pretty(x.phone)}</small></div><button className="btn sm" onClick={() => go({ number: x.phone })}>{verb}</button></div>
      ))}</div></>}
      <div className="eyebrow">Any number</div>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (number.replace(/\D/g, '').length >= 10) void go({ number }); }}>
        <input className="input mono" style={{ flex: 1 }} inputMode="tel" placeholder="(512) 555-0100" value={number} onChange={(e) => setNumber(e.target.value)} aria-label="Phone number" />
        <button className="btn" disabled={number.replace(/\D/g, '').length < 10}>{verb}</button>
      </form>
    </Modal>
  );
}

const MIN_KEY = 'bliss.callbar.min';
/** Floating bar while a call is going and the agent is on another page (or the admin is listening in). It can be minimized, and closed once the call has ended. */
export function CallBar() {
  const c = useCalls();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const a = c.active;
  const [min, setMinState] = useState(() => { try { return localStorage.getItem(MIN_KEY) === '1'; } catch { return false; } });
  const setMin = (v: boolean) => { setMinState(v); try { localStorage.setItem(MIN_KEY, v ? '1' : '0'); } catch { /* private window */ } };
  useTick(!!a && !a.endedAt && !!a.startedAt);
  if (c.monitor) return (
    <div id="callbar"><div className="cb"><div className="row between">
      <div><b>{c.monitor.mode === 'whisper' ? 'Whispering to' : 'Listening to'} {c.monitor.label}</b><small style={{ display: 'block', opacity: 0.75 }}>{c.monitor.connected ? (c.monitor.mode === 'whisper' ? 'Only the agent can hear you' : 'You’re muted. Nobody can hear you') : 'Joining…'}</small></div>
      <button className="btn danger" onClick={c.stopListening}>Stop</button>
    </div></div></div>
  );
  if (!a || pathname === '/dialer') return null;
  const ended = a.state === 'ended';
  const live = a.live && !ended;
  const name = callName(a);
  const close = ended ? <button className="icon-btn cb-x" onClick={c.dismiss} aria-label="Close" title="Close"><Icon name="x" className="sm" /></button> : null;
  if (min) return (
    <div id="callbar" className="min" role="region" aria-label="Call in progress"><div className="cb cb-min">
      <span className={`dot ${ended ? 'offline' : 'available'}`} />
      <button className="cb-min-who" onClick={() => setMin(false)} title="Show call controls"><b>{name}</b><small>{ended ? 'Call ended' : c.held ? 'On hold' : stateText(a)}</small></button>
      <span className="call-timer">{dur(c.elapsed())}</span>
      {live && <button className="icon-btn cb-x" onClick={c.toggleMute} aria-label={c.muted ? 'Unmute' : 'Mute'} aria-pressed={c.muted}><Icon name={c.muted ? 'micoff' : 'mic'} className="sm" /></button>}
      {live && <button className="icon-btn cb-x danger" onClick={c.hangUp} aria-label="End call" title="End call"><Icon name="hang" className="sm" /></button>}
      {a.state === 'manual' && <button className="icon-btn cb-x danger" onClick={c.endManual} aria-label="End call"><Icon name="hang" className="sm" /></button>}
      <button className="icon-btn cb-x" onClick={() => setMin(false)} aria-label="Expand call controls" title="Expand"><Icon name="up" className="sm" /></button>
      {close}
    </div></div>
  );
  return (
    <div id="callbar" role="region" aria-label="Call in progress"><div className="cb cb-wide">
      <div className="cb-who">
        <small>{ended ? 'Call ended' : a.state === 'connected' ? (c.held ? 'On hold with' : 'Number connected to:') : stateText(a)}</small>
        <b title={pretty(a.number)}>{name}</b>
        {a.lead ? <small className="mono">{pretty(a.number)}</small> : a.transfer || a.handedOff ? <small>{stateText(a)}</small> : null}
      </div>
      <div className="cb-time">{a.state === 'connected' && a.live && <span className="rec">REC</span>}<span className="call-timer">{dur(c.elapsed())}</span></div>
      <CallControls bar />
      <div className="cb-end">
        {(ended || a.state === 'manual') && a.lead && <button className="btn cbtn primary" onClick={() => navigate('/dialer')}>Log result</button>}
        <button className="icon-btn cb-x" onClick={() => setMin(true)} aria-label="Minimize" title="Minimize"><Icon name="down" className="sm" /></button>
        {close}
      </div>
    </div></div>
  );
}

/** Banner for a call ringing in the browser (inbound or transferred). */
export function IncomingCall() {
  const c = useCalls();
  if (!c.incoming) return null;
  const i = c.incoming.info;
  return (
    <div className="reminder" role="alertdialog" aria-label="Incoming call">
      <span className="eyebrow" style={{ color: 'var(--accent)' }}><Icon name="phone" className="sm" /> {i?.transferFrom ? `Transfer from ${i.transferFrom}` : `Incoming call${i?.label && i.label !== 'direct line' ? ` · ${i.label}` : ''}`}</span>
      <h3>{i?.leadName ?? pretty(i?.number ?? c.incoming.from)}</h3>
      {i?.leadName && <small className="muted mono">{pretty(i.number)}</small>}
      <div className="row"><button className="btn primary" onClick={() => void c.answer()}><Icon name="phone" className="sm" />Answer</button><button className="btn danger" onClick={c.decline}>Decline</button></div>
    </div>
  );
}

type LiveRow = { id: string; direction: 'in' | 'out'; status: string; agentName: string | null; leadName: string | null; number: string; answeredAt: string | null; createdAt: string; transfer: { mode: string; label: string; state: string } | null };

/** Super Admin: calls in progress, with listen-in and whisper. */
export function LiveCalls() {
  const c = useCalls();
  const q = useQuery({ queryKey: ['live-calls'], queryFn: () => api<{ voice: boolean; calls: LiveRow[] }>('/calls/live'), refetchInterval: 15_000 });
  useTick(true);
  const rows = q.data?.calls ?? [];
  return (
    <section className="panel">
      <div className="panel-h"><h2>Live calls</h2><Pill color={rows.length ? '--ok' : '--s9'}>{rows.length} now</Pill></div>
      {!q.data?.voice ? <div className="empty">Listen-in turns on when Twilio calling is connected.</div> : !rows.length ? <div className="empty">Nobody is on a call right now.</div> : (
        <div className="list">{rows.map((r) => {
          const label = `${r.agentName ?? 'agent'}’s call`;
          const secs = r.answeredAt ? (Date.now() - new Date(r.answeredAt).getTime()) / 1000 : 0;
          const on = c.monitor?.liveCallId === r.id;
          return (
            <div className="li" key={r.id}>
              <span className={`dot ${r.status === 'active' ? 'oncall' : 'available'}`} />
              <div className="grow"><b>{r.agentName ?? 'Unassigned'} {r.direction === 'in' ? '←' : '→'} {r.leadName ?? pretty(r.number)}</b>
                <small>{r.status === 'active' ? `Talking ${dur(secs)}` : 'Ringing'}{r.transfer ? ` · transferring to ${r.transfer.label}` : ''}</small></div>
              {r.status === 'active' && (on
                ? <button className="btn sm danger" onClick={c.stopListening}>Stop</button>
                : <>
                  <button className="btn sm" onClick={() => void c.listen(r.id, 'listen', label)}>Listen</button>
                  <button className="btn sm ghost" onClick={() => void c.listen(r.id, 'whisper', label)} title="Talk to the agent only; the customer can’t hear you">Whisper</button>
                </>)}
            </div>
          );
        })}</div>
      )}
    </section>
  );
}
