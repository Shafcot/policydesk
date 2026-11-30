// Super Admin: the agency's phone numbers. Add numbers you already have, import them from Twilio or RingCentral,
// or buy new ones, and assign one to each user (their caller ID; calls to it ring them in the browser).
// A number is carried by Twilio or by RingCentral; the user's browser phone follows whichever carries their number.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useTeam } from '../lib/hooks';
import { useToast } from '../lib/toast';
import { Icon } from '../components/Icon';
import { Empty, Loading, Modal, PageHead, Pill } from '../components/ui';
import { BuySearch, prettyNumber, useNumbers, type PhoneNumber } from '../components/NumberPicker';
import { useRingCentralStatus } from '../components/RingCentralLink';

const err = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong');

export function Numbers() {
  const qc = useQueryClient();
  const toast = useToast();
  const nums = useNumbers();
  const team = useTeam();
  const [modal, setModal] = useState<'add' | 'buy' | null>(null);
  const [removing, setRemoving] = useState<PhoneNumber | null>(null);
  const [verifying, setVerifying] = useState<PhoneNumber | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ['numbers'] }); qc.invalidateQueries({ queryKey: ['users'] }); };
  const patch = useMutation({ mutationFn: (b: { id: string; userId?: string | null; label?: string | null }) => api(`/admin/numbers/${b.id}`, { method: 'PATCH', json: { userId: b.userId, label: b.label } }), onSuccess: (_r, b) => { refresh(); toast(b.userId === undefined ? 'Label saved' : b.userId ? 'Number assigned' : 'Number unassigned'); }, onError: (e) => toast(err(e), 'alert') });
  const rc = useRingCentralStatus();
  const syncRc = useMutation({ mutationFn: () => api<{ added: number; total: number; failed: number }>('/admin/numbers/sync-ringcentral', { method: 'POST' }), onSuccess: (r) => { refresh(); toast(r.added ? `Added ${r.added} RingCentral number${r.added === 1 ? '' : 's'}` : `All ${r.total} RingCentral numbers are already listed${r.failed ? ` (${r.failed} sign-in${r.failed === 1 ? '' : 's'} need reconnecting)` : ''}`); }, onError: (e) => toast(err(e), 'alert') });
  const syncGhl = useMutation({ mutationFn: () => api<{ added: number; assigned: number; total: number }>('/admin/numbers/sync-ghl', { method: 'POST' }), onSuccess: (r) => { refresh(); toast(r.added ? `Added ${r.added} GoHighLevel number${r.added === 1 ? '' : 's'}${r.assigned ? `, ${r.assigned} given to the matching user` : ''}` : `All ${r.total} GoHighLevel numbers are already listed`); }, onError: (e) => toast(err(e), 'alert') });
  const sync = useMutation({ mutationFn: () => api<{ added: number; total: number }>('/admin/numbers/sync', { method: 'POST' }), onSuccess: (r) => { refresh(); toast(r.added ? `Added ${r.added} number${r.added === 1 ? '' : 's'} from Twilio` : `All ${r.total} Twilio numbers are already listed`); }, onError: (e) => toast(err(e), 'alert') });
  if (!nums.data || !team.data) return <Loading />;
  const { numbers, twilio, ghl, defaultCallerId } = nums.data;
  const active = team.data.filter((u) => u.active !== false);
  return (
    <>
      <PageHead title="Phone numbers" sub="Each user calls from their own number, and calls to that number ring them in the browser. A user has one number at a time. Numbers can be on Twilio, RingCentral or GoHighLevel (texts through GoHighLevel)."
        actions={<>
          {rc.data?.enabled && <button className="btn" disabled={syncRc.isPending} onClick={() => syncRc.mutate()}><Icon name="download" className="sm" />{syncRc.isPending ? 'Importing…' : 'Import from RingCentral'}</button>}
          {ghl && <button className="btn" disabled={syncGhl.isPending} onClick={() => syncGhl.mutate()}><Icon name="download" className="sm" />{syncGhl.isPending ? 'Importing…' : 'Import from GoHighLevel'}</button>}
          {twilio && <button className="btn" disabled={sync.isPending} onClick={() => sync.mutate()}><Icon name="download" className="sm" />{sync.isPending ? 'Importing…' : 'Import from Twilio'}</button>}
          <button className="btn" onClick={() => setModal('add')}><Icon name="plus" className="sm" />Add a number</button>
          <button className="btn primary" onClick={() => setModal('buy')}><Icon name="phone" className="sm" />Buy a number</button>
        </>} />
      {!twilio && <p className="note-box">Twilio isn’t connected yet. You can still list numbers and assign them; buying and importing turn on once the Twilio keys are saved in <a href="/settings">Settings → Integrations</a>.</p>}
      <section className="panel">
        {!numbers.length ? <Empty>No numbers yet. Add a number the agency already has, or buy a new one.</Empty> : (
          <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Number</th><th>Label</th><th>Assigned to</th><th>Carrier</th><th /></tr></thead><tbody>
            {numbers.map((n) => (
              <tr key={n.id}>
                <td className="mono"><b>{prettyNumber(n.number)}</b></td>
                <td><input className="input" style={{ minWidth: 140 }} defaultValue={n.label ?? ''} placeholder="e.g. Sales line" aria-label={`Label for ${n.number}`} onBlur={(e) => e.target.value.trim() !== (n.label ?? '') && patch.mutate({ id: n.id, label: e.target.value.trim() || null })} /></td>
                <td><select className="input" style={{ minWidth: 180 }} value={n.userId ?? ''} onChange={(e) => patch.mutate({ id: n.id, userId: e.target.value || null })} aria-label={`Assign ${n.number}`}>
                  <option value="">Not assigned</option>
                  {active.map((u) => <option key={u.id} value={u.id}>{u.name}{u.twilioNumber && u.twilioNumber !== n.number ? ` (replaces ${prettyNumber(u.twilioNumber)})` : ''}</option>)}
                </select></td>
                <td>{n.provider === 'ringcentral' ? <Pill color="--accent">RingCentral</Pill> : n.provider === 'ghl' ? <Pill color="--accent">GoHighLevel</Pill> : n.twilioSid ? <Pill color="--ok">Twilio</Pill> : <Pill color="--s9">Not in Twilio</Pill>}
                  {n.provider !== 'twilio' && twilio && (n.callerIdVerified
                    ? <span className="help" style={{ display: 'block', marginTop: 4 }}><Icon name="check" className="sm" /> Caller ID for calls</span>
                    : <button className="btn sm" style={{ marginTop: 4 }} onClick={() => setVerifying(n)}>Verify for calling</button>)}</td>
                <td className="r"><button className="btn sm danger" onClick={() => setRemoving(n)}><Icon name="trash" className="sm" />Remove</button></td>
              </tr>
            ))}
          </tbody></table></div>
        )}
      </section>
      <p className="help" style={{ marginTop: 8 }}>Users without a number call from the default caller ID{defaultCallerId ? ` (${prettyNumber(defaultCallerId)})` : ' (set in Settings → Integrations → Twilio)'}.</p>
      <SpamProtection />
      {modal && <NumberModal mode={modal} onClose={() => setModal(null)} />}
      {removing && <RemoveModal n={removing} onClose={() => setRemoving(null)} />}
      {verifying && <VerifyCallerIdModal n={verifying} onClose={() => setVerifying(null)} />}
    </>
  );
}

function NumberModal({ mode, onClose }: { mode: 'add' | 'buy'; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const team = useTeam();
  const [number, setNumber] = useState('');
  const [label, setLabel] = useState('');
  const [userId, setUserId] = useState('');
  const save = useMutation({
    mutationFn: () => api<{ warning?: string; number?: string }>(mode === 'buy' ? '/admin/numbers/buy' : '/admin/numbers', { method: 'POST', json: { number, label: label || undefined, userId: userId || null } }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['numbers'] }); qc.invalidateQueries({ queryKey: ['users'] }); toast(r.warning ?? (mode === 'buy' ? `Bought ${prettyNumber(r.number ?? number)}` : 'Number added'), r.warning ? 'alert' : undefined); onClose(); },
    onError: (e) => toast(err(e), 'alert'),
  });
  return (
    <Modal title={mode === 'buy' ? 'Buy a new number' : 'Add a number the agency already has'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!number || save.isPending} onClick={() => save.mutate()}>{save.isPending ? 'Saving…' : mode === 'buy' ? 'Buy number' : 'Add number'}</button></>}>
      <div className="form-grid">
        {mode === 'add'
          ? <div className="field full"><label htmlFor="pn-num">Phone number</label><input id="pn-num" className="input mono" placeholder="(512) 555-0100 or +15125550100" value={number} onChange={(e) => setNumber(e.target.value)} autoFocus />
            <small className="help">If it’s in the connected Twilio account, its calls and texts are pointed at the CRM automatically. RingCentral numbers are added for you when each user connects their RingCentral line (account menu → Connect RingCentral).</small></div>
          : <div className="field full"><label>Find a number</label><BuySearch value={number} onPick={setNumber} /></div>}
        <div className="field"><label htmlFor="pn-label">Label (optional)</label><input id="pn-label" className="input" placeholder="e.g. Sales line" value={label} onChange={(e) => setLabel(e.target.value)} /></div>
        <div className="field"><label htmlFor="pn-user">Assign to</label><select id="pn-user" className="input" value={userId} onChange={(e) => setUserId(e.target.value)}><option value="">Nobody yet</option>{(team.data ?? []).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></div>
      </div>
    </Modal>
  );
}

/** Twilio rings the number and whoever answers types the code; then Bliss calls can show it as caller ID. */
function VerifyCallerIdModal({ n, onClose }: { n: PhoneNumber; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [code, setCode] = useState<string | null>(null);
  const start = useMutation({
    mutationFn: () => api<{ verified: boolean; code?: string }>(`/admin/numbers/${n.id}/verify-caller-id`, { method: 'POST' }),
    onSuccess: (r) => { if (r.verified) { toast('Already verified'); qc.invalidateQueries({ queryKey: ['numbers'] }); onClose(); } else setCode(r.code ?? null); },
    onError: (e) => toast(err(e), 'alert'),
  });
  const check = useMutation({
    mutationFn: () => api<{ verified: boolean }>(`/admin/numbers/${n.id}/verify-caller-id`),
    onSuccess: (r) => { if (r.verified) { toast(`${prettyNumber(n.number)} can now be the caller ID`); qc.invalidateQueries({ queryKey: ['numbers'] }); onClose(); } else toast('Not verified yet. Make sure the code was entered on the call.', 'alert'); },
    onError: (e) => toast(err(e), 'alert'),
  });
  return (
    <Modal title={`Verify ${prettyNumber(n.number)} for calling`} onClose={onClose}
      footer={code
        ? <><button className="btn" onClick={() => start.mutate()} disabled={start.isPending}>Call again</button><button className="btn primary" disabled={check.isPending} onClick={() => check.mutate()}>{check.isPending ? 'Checking…' : 'I entered the code'}</button></>
        : <><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={start.isPending} onClick={() => start.mutate()}>{start.isPending ? 'Calling…' : 'Call it now'}</button></>}>
      {!code
        ? <p>Twilio will phone {prettyNumber(n.number)}{n.provider === 'ghl' ? ' (it rings in GoHighLevel)' : ''}. Have someone ready to answer and type the 6-digit code Bliss shows next. After that, Bliss calls from {n.userName ?? 'this number'} show this number as caller ID.</p>
        : <><p>Twilio is calling {prettyNumber(n.number)} now. Answer it and type this code on the keypad:</p>
          <p style={{ fontSize: 34, fontWeight: 700, letterSpacing: 6, textAlign: 'center', margin: '12px 0' }} className="mono">{code}</p>
          <p className="help">Then click “I entered the code”. Missed the call? Click “Call again”.</p></>}
    </Modal>
  );
}

function RemoveModal({ n, onClose }: { n: PhoneNumber; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [release, setRelease] = useState(false);
  const del = useMutation({
    mutationFn: () => api(`/admin/numbers/${n.id}${release ? '?release=true' : ''}`, { method: 'DELETE' }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['numbers'] }); qc.invalidateQueries({ queryKey: ['users'] }); toast(release ? 'Number released from Twilio' : 'Number removed from the list'); onClose(); },
    onError: (e) => toast(err(e), 'alert'),
  });
  return (
    <Modal title={`Remove ${prettyNumber(n.number)}?`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary danger-fill" disabled={del.isPending} onClick={() => del.mutate()}>{release ? 'Release number' : 'Remove from list'}</button></>}>
      <p>{n.userName ? `${n.userName} will call from the default caller ID until you give them another number.` : 'It’s not assigned to anyone.'}</p>
      {n.twilioSid && n.provider === 'twilio' && <label className="check"><input type="checkbox" checked={release} onChange={(e) => setRelease(e.target.checked)} />Also release it from Twilio (stops the monthly charge; the number can’t be recovered)</label>}
    </Modal>
  );
}

type Health = { numbers: { number: string; calls7d: number; answered7d: number; answerRate: number | null; callsToday: number; status: 'ok' | 'warning'; flags: string[] }[]; trust: { item: string; status: string }[] | null };
const trustColor = (st: string) => (/approved|compliant|verified|twilio-approved/i.test(st) ? '--ok' : /pending|review|draft|in-review/i.test(st) ? '--warn' : '--s9');

/** Spam-likely protection: register numbers with the carriers' caller-trust programs and watch each number's answer rate. */
function SpamProtection() {
  const h = useQuery({ queryKey: ['numbers-health'], queryFn: () => api<Health>('/admin/numbers/health'), refetchInterval: 5 * 60_000 });
  if (!h.data) return null;
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-h"><h2>Spam-likely protection</h2></div>
      <div className="panel-b stack">
        <p className="help">Carriers label numbers “Spam likely” when they aren’t registered or when they make many short or unanswered calls. Register every number below, then watch the answer rate. A sudden drop usually means a label.</p>
        <div className="grid g2">
          <div>
            <div className="lbl-sm">1. Caller registration (Twilio Trust Hub)</div>
            {h.data.trust ? <div className="list">{h.data.trust.map((t) => <div className="li" key={t.item}><div className="grow"><b>{t.item}</b></div><Pill color={trustColor(t.status)}>{t.status.replace(/-/g, ' ')}</Pill></div>)}</div>
              : <p className="muted">Shows once Twilio is connected.</p>}
            <p className="help" style={{ marginTop: 8 }}>In the Twilio Console → Trust Hub: create the business profile, then add SHAKEN/STIR, CNAM (shows the agency name) and Voice Integrity, and assign all numbers.</p>
          </div>
          <div>
            <div className="lbl-sm">2. Free carrier registry</div>
            <p>Register every number at <a href="https://www.freecallerregistry.com" target="_blank" rel="noreferrer">freecallerregistry.com</a>. It covers AT&amp;T (Hiya), T-Mobile (First Orion) and Verizon (TNS) in one form, at no cost.</p>
            <p className="help">Re-register when you add numbers. Spread heavy dialing across several numbers, and keep each agent on their own local number.</p>
          </div>
        </div>
        <div className="lbl-sm">3. Number health (last 7 days)</div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Number</th><th className="r">Calls</th><th className="r">Answered</th><th className="r">Answer rate</th><th className="r">Today</th><th>Status</th></tr></thead><tbody>
          {h.data.numbers.map((n) => (
            <tr key={n.number}><td className="mono">{prettyNumber(n.number)}</td><td className="r num">{n.calls7d}</td><td className="r num">{n.answered7d}</td><td className="r num">{n.answerRate === null ? '—' : `${n.answerRate}%`}</td><td className="r num">{n.callsToday}</td>
              <td>{n.status === 'ok' ? <Pill color="--ok">Healthy</Pill> : <div><Pill color="--warn">Check</Pill>{n.flags.map((f) => <small className="help" key={f} style={{ display: 'block', marginTop: 4, maxWidth: 380 }}>{f}</small>)}</div>}</td></tr>
          ))}
          {!h.data.numbers.length && <tr><td colSpan={6} className="empty">Add numbers to see their health.</td></tr>}
        </tbody></table></div>
      </div>
    </section>
  );
}
