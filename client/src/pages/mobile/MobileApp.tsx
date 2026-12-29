import { useEffect, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, qs } from '../../lib/api';
import { useAuth, useMe } from '../../lib/auth';
import { CallProvider, useCalls, useTick } from '../../lib/calls';
import { BAD_REASONS, MAIN_RESULTS, QUOTE_RESULTS, STG, fullName, isBlockingBad, type AgentStatus, type Lead, type User } from '../../lib/domain';
import { dur, ftime, isToday } from '../../lib/format';
import { usePublicSettings, useTeam } from '../../lib/hooks';
import { useLiveUpdates } from '../../lib/live';
import { useOpenLead } from '../../lib/leadLink';
import { useToast } from '../../lib/toast';
import { enablePush, loadPushConfig, pushAvailable } from '../../lib/push';
import { Icon } from '../../components/Icon';
import { Avatar, StagePill } from '../../components/ui';
import { LeadDrawer } from '../../components/LeadDrawer';
import { CallControls, IncomingCall, callName, pretty, stateText } from '../../components/CallBar';
import { DialPad } from '../../components/DialPad';
import { WonModal } from '../../components/WonModal';
import { ApptModal, BookModal, type Appt } from '../Calendar';

/**
 * The phone app (bliss-erp.com/app): the same Bliss account and data, laid out for a phone and installable on the
 * home screen. Calls use the same browser phone as the desktop app (lib/calls.tsx).
 */
export function MobileApp() {
  useTeam();
  useLiveUpdates(true);
  useHomeScreenTags();
  return (
    <CallProvider>
      <div className="m-app">
        <MHeader />
        <main className="m-view">
          <Routes>
            <Route index element={<MHome />} />
            <Route path="leads" element={<MLeads />} />
            <Route path="dialer" element={<MDialer />} />
            <Route path="calendar" element={<MCalendar />} />
            <Route path="me" element={<MMe />} />
            <Route path="*" element={<Navigate to="/app" replace />} />
          </Routes>
        </main>
        <MiniCall />
        <MTabs />
        <LeadDrawer />
        <IncomingCall />
        <WonPrompt />
      </div>
    </CallProvider>
  );
}

/** Lets iPhone/Android "Add to Home Screen" open /app full screen with the Bliss icon. */
function useHomeScreenTags() {
  useEffect(() => {
    const added: HTMLElement[] = [];
    const add = (tag: string, attrs: Record<string, string>) => { const el = document.createElement(tag); Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v)); document.head.appendChild(el); added.push(el); };
    add('link', { rel: 'manifest', href: '/app.webmanifest' });
    add('meta', { name: 'apple-mobile-web-app-capable', content: 'yes' });
    add('meta', { name: 'mobile-web-app-capable', content: 'yes' });
    add('meta', { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' });
    add('meta', { name: 'apple-mobile-web-app-title', content: 'Bliss' });
    const prev = document.title; document.title = 'Bliss';
    return () => { added.forEach((el) => el.remove()); document.title = prev; };
  }, []);
}

const TITLES: Record<string, string> = { '/app': 'Home', '/app/leads': 'Leads', '/app/dialer': 'Dialer', '/app/calendar': 'Calendar', '/app/me': 'Account' };

function MHeader() {
  const { pathname } = useLocation();
  return (
    <header className="m-head">
      <img src="/brand/bliss-mark.png" alt="" className="m-logo" />
      <h1>{TITLES[pathname.replace(/\/$/, '')] ?? 'Bliss'}</h1>
      <StatusPicker />
    </header>
  );
}

function StatusPicker() {
  const { me } = useMe();
  const { setUser } = useAuth();
  const toast = useToast();
  const status = useMutation({
    mutationFn: (s: AgentStatus | 'care') => api<User>('/users/me/status', { method: 'PATCH', json: s === 'care' ? { status: s } : { status: s, care: false } }),
    onSuccess: (u) => { setUser({ ...me, ...u }); toast(`Status: ${u.care && u.status !== 'offline' ? 'Customer care · no new leads' : { available: 'Available', oncall: 'On call', offline: 'Offline' }[u.status]}`); },
  });
  return (
    <label className="status-sel m-status"><span className={`dot ${me.status}`} />
      <select value={me.care && me.status === 'available' ? 'care' : me.status} onChange={(e) => status.mutate(e.target.value as AgentStatus | 'care')} aria-label="Status">
        <option value="available">Available</option><option value="care">Customer care</option><option value="oncall">On call</option><option value="offline">Offline</option>
      </select>
    </label>
  );
}

const TABS = [['/app', 'home', 'Home'], ['/app/leads', 'users', 'Leads'], ['/app/dialer', 'phone', 'Dialer'], ['/app/calendar', 'calendar', 'Calendar'], ['/app/me', 'sliders', 'Account']] as const;

function MTabs() {
  const c = useCalls();
  const { isCare } = useMe();
  const live = !!c.active && c.active.state !== 'ended';
  return (
    <nav className="m-tabs" aria-label="Sections">
      {TABS.filter(([to]) => !isCare || to !== '/app/leads').map(([to, icon, label]) => (
        <NavLink key={to} to={to} end={to === '/app'} className={({ isActive }) => (isActive ? 'on' : '')}>
          <span className="m-tab-ic"><Icon name={icon} />{to === '/app/dialer' && live && <i className="m-live" />}</span><span>{label}</span>
        </NavLink>
      ))}
    </nav>
  );
}

/** Thin bar above the tabs while a call is going and you're on another screen: tap to go back to the call. */
function MiniCall() {
  const c = useCalls();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const a = c.active;
  useTick(!!a && !a.endedAt && !!a.startedAt);
  if (!a || pathname.startsWith('/app/dialer')) return null;
  const ended = a.state === 'ended';
  return (
    <div className="m-mini" role="region" aria-label="Call in progress">
      <button className="m-mini-who" onClick={() => navigate('/app/dialer')}>
        <span className={`dot ${ended ? 'offline' : 'available'}`} />
        <span className="grow"><b>{callName(a)}</b><small>{ended || a.state === 'manual' ? 'Tap to log the result' : c.held ? 'On hold' : stateText(a)}</small></span>
        <span className="call-timer">{dur(c.elapsed())}</span>
      </button>
      {a.live && !ended && <button className="icon-btn danger" onClick={c.hangUp} aria-label="End call"><Icon name="hang" className="sm" /></button>}
    </div>
  );
}

function WonPrompt() {
  const c = useCalls();
  if (!c.won) return null;
  return <WonModal lead={c.won} onClose={c.clearWon} />;
}

/* ------------------------------------------------------------------ Home */

type Dash = { callsToday: number };

function MHome() {
  const { me, isSuperAdmin } = useMe();
  const c = useCalls();
  const navigate = useNavigate();
  const dash = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dash>('/dashboard'), refetchInterval: 60_000 });
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  const day1 = new Date(day0); day1.setDate(day1.getDate() + 1);
  const appts = useQuery({ queryKey: ['appointments', 'today', day0.toISOString()], queryFn: () => api<Appt[]>(`/appointments${qs({ from: day0.toISOString(), to: day1.toISOString(), agent: isSuperAdmin ? '' : me.id })}`) });
  const [sel, setSel] = useState<Appt | null>(null);
  const today = (appts.data ?? []).filter((a) => a.status === 'scheduled' || a.status === 'done').sort((x, y) => x.startsAt.localeCompare(y.startsAt));
  const hour = new Date().getHours();
  return (
    <div className="m-stack">
      <section className="m-hero">
        <h2>Good {hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'}, {me.name.split(' ')[0]}</h2>
        <p>{me.care && me.status === 'available' ? 'You’re on Customer care: calls come to you, new leads don’t.' : me.status === 'available' ? 'You’re Available: calls and new leads come to you.' : me.status === 'offline' ? 'You’re Offline. Switch to Available at the top when you start working.' : 'You’re on a call.'}</p>
      </section>
      <div className="m-kpis">
        <div><b className="num">{dash.data?.callsToday ?? '–'}</b><small>Calls today</small></div>
        <div><b className="num">{c.queueTotal.toLocaleString()}</b><small>In your queue</small></div>
        <div><b className="num">{today.filter((a) => a.status === 'scheduled').length}</b><small>Appointments today</small></div>
      </div>
      {!me.care && <><button className="btn accent lg m-wide" onClick={() => { if (!c.auto) c.setAuto(true); navigate('/app/dialer'); }} disabled={!c.queue.length && !c.auto}>
        <Icon name="play" className="sm fill" />{c.auto ? 'Back to the dialer' : `Start dialing · ${c.queueTotal.toLocaleString()} in queue`}
      </button>
      <button className="btn lg m-wide" onClick={() => navigate('/app/leads')}><Icon name="search" className="sm" />Find a lead</button></>}
      <section className="panel">
        <div className="panel-h"><h3>Today’s appointments</h3><button className="btn sm ghost" onClick={() => navigate('/app/calendar')}>Calendar</button></div>
        <div className="m-list">
          {today.map((a) => (
            <button key={a.id} className="m-row" onClick={() => setSel(a)}>
              <span className="m-time">{ftime(a.startsAt)}</span>
              <span className="grow"><b>{a.leadName}</b><small>{a.type}{isSuperAdmin ? ` · ${a.agentName}` : ''}{a.status === 'done' ? ' · done' : ''}</small></span>
              <Icon name="right" className="sm muted" />
            </button>
          ))}
          {!today.length && <p className="muted m-empty">No appointments today.</p>}
        </div>
      </section>
      {sel && <ApptModal a={sel} onClose={() => setSel(null)} />}
    </div>
  );
}

/* ----------------------------------------------------------------- Leads */

function useDebounced<T>(v: T, ms: number) {
  const [d, setD] = useState(v);
  useEffect(() => { const t = setTimeout(() => setD(v), ms); return () => clearTimeout(t); }, [v, ms]);
  return d;
}

function MLeads() {
  const { me } = useMe();
  const c = useCalls();
  const openLead = useOpenLead();
  const [q, setQ] = useState('');
  const [mine, setMine] = useState(false);
  const term = useDebounced(q.trim(), 300);
  const leads = useQuery({ queryKey: ['leads', 'm', term, mine], queryFn: () => api<Lead[]>(`/leads${qs({ q: term, agent: mine ? me.id : '', limit: 40, page: 1 })}`) });
  const busy = !!c.active && c.active.state !== 'ended';
  return (
    <div className="m-stack">
      <div className="m-search"><Icon name="search" className="sm" />
        <input className="input" type="search" inputMode="search" placeholder="Name, phone or email" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search leads" />
      </div>
      <div className="seg m-seg"><button className={!mine ? 'on' : ''} onClick={() => setMine(false)}>All leads</button><button className={mine ? 'on' : ''} onClick={() => setMine(true)}>My leads</button></div>
      <div className="m-list m-cards">
        {(leads.data ?? []).map((l) => (
          <div key={l.id} className="m-lead">
            <button className="m-lead-main" onClick={() => openLead(l.id)}>
              <Avatar name={fullName(l)} color={STG[l.stage].c} />
              <span className="grow"><b>{fullName(l)}</b><small className="mono">{l.phone || 'No phone'}</small><small>{l.source} · {l.line}</small></span>
              <StagePill stage={l.stage} />
            </button>
            {l.phone && !isBlockingBad(l.badReason) && <button className="icon-btn m-call" disabled={busy} onClick={() => void c.callLead(l)} aria-label={`Call ${fullName(l)}`}><Icon name="phone" className="sm" /></button>}
          </div>
        ))}
        {leads.isLoading && <p className="muted m-empty">Loading…</p>}
        {leads.data && !leads.data.length && <p className="muted m-empty">{term ? `No leads match “${term}”.` : 'No leads yet.'}</p>}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- Dialer */

const LABEL = { new: 'New lead', callback: 'Call-back', followup: 'Follow-up', retry: 'Retry' };

function MDialer() {
  const { me } = useMe();
  const c = useCalls();
  const openLead = useOpenLead();
  const settings = usePublicSettings();
  const dash = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dash>('/dashboard') });
  const [pad, setPad] = useState(false);
  const [padErr, setPadErr] = useState('');
  const [padBusy, setPadBusy] = useState(false);
  const a = c.active;
  useTick(!!a && !a.endedAt && !!a.startedAt);
  const lead = a?.lead ?? null;
  const dial = async (n: string) => { setPadBusy(true); setPadErr(''); const e = await c.callNumber(n); setPadBusy(false); if (e) setPadErr(e); else setPad(false); };

  if (pad && !a) return (
    <div className="m-stack">
      <div className="row between"><h3>Dial pad</h3><button className="btn sm ghost" onClick={() => setPad(false)}>Back</button></div>
      <DialPad onCall={(n) => void dial(n)} onCallLead={(l) => { setPad(false); void c.callLead(l); }} busy={padBusy} error={padErr} callingFrom={me.twilioNumber} />
    </div>
  );

  return (
    <div className="m-stack">
      {!a ? (
        <section className="panel m-dial-idle">
          <div className="ring"><Icon name="phone" /></div>
          {me.care ? <><h2>Customer care</h2><p className="muted">Incoming calls ring here. Use the dial pad to call a customer.</p></> : <>
          <h2>{c.auto ? (c.nextIn != null ? `Next call in ${c.nextIn}s` : 'Loading next lead…') : 'Power dialer'}</h2>
          <p className="muted">Bliss calls your queue one lead after another. After each call, tap what happened and the next call starts on its own.</p>
          {c.auto
            ? <div className="m-btns">{c.nextIn != null && <button className="btn accent lg" onClick={c.callNextNow}><Icon name="phone" className="sm" />Call now</button>}<button className="btn lg" onClick={() => c.setAuto(false)}><Icon name="pause" className="sm" />Pause</button></div>
            : <button className="btn accent lg m-wide" disabled={!c.queue.length} onClick={() => c.setAuto(true)}><Icon name="play" className="sm fill" />Start dialing · {c.queueTotal.toLocaleString()} in queue</button>}
          </>}
          <button className="btn m-wide" onClick={() => { setPadErr(''); setPad(true); }}><Icon name="grid" className="sm" />Dial pad</button>
          <small className="muted">{dash.data?.callsToday ?? 0} {(dash.data?.callsToday ?? 0) === 1 ? 'call' : 'calls'} today · goal {me.minCallsPerDay}–{me.maxCallsPerDay}</small>
          {c.voiceReady && <small className="help">Calling from {me.twilioNumber ? pretty(me.twilioNumber) : 'the agency’s main number'}</small>}
        </section>
      ) : (
        <section className="panel m-callcard">
          <div className="m-call-who">
            {lead ? <Avatar name={fullName(lead)} color={STG[lead.stage].c} size="lg" /> : <div className="ring sm"><Icon name="phone" /></div>}
            <div className="grow"><h2>{callName(a)}</h2><small className="muted">{lead ? `${lead.line} · ${lead.source}` : a.direction === 'in' ? 'Incoming call · not a lead yet' : 'Not a lead yet'}</small></div>
          </div>
          <div className="row between">
            {a.state === 'manual'
              ? <div className="call-state connected"><span className="pulse" />Dial <a className="mono" href={`tel:${a.number}`}>{pretty(a.number)}</a></div>
              : <div className={`call-state ${a.state === 'connected' ? 'connected' : ''}`}>{a.state !== 'ended' && <span className="pulse" />}{stateText(a)}</div>}
            <span className="call-timer">{dur(c.elapsed())}</span>
          </div>
          <div className="m-controls"><CallControls compact /></div>
          {lead ? <>
            <div className="field"><label htmlFor="m-note">Call notes</label><textarea id="m-note" className="input" rows={2} value={c.note} onChange={(e) => c.setNote(e.target.value)} placeholder="Saved to the lead with the call" /></div>
            <div className="lbl-sm">What happened?{c.auto ? ' The next call starts after you tap.' : ''}</div>
            <div className="m-results">{MAIN_RESULTS.map((r) => <button key={r.k} className="result-btn" style={{ ['--c' as string]: `var(${r.c})` }} onClick={() => void c.logResult(r.k)}>{r.n}</button>)}</div>
            <div className="m-chips"><small className="muted">Quote:</small>{QUOTE_RESULTS.map((r) => <button key={r.k} className="btn sm ghost" onClick={() => void c.logResult(r.k)}>{r.n}</button>)}</div>
            <div className="m-chips"><small className="muted">Bad lead:</small>{BAD_REASONS.map((r) => (
              <button key={r.k} className="btn sm ghost" onClick={() => { if (!isBlockingBad(r.k) || window.confirm(`Mark ${fullName(lead)} as ${r.n}? Calls, texts and emails to this lead will be blocked.`)) void c.logResult(isBlockingBad(r.k) ? 'lost' : 'no_answer', r.k); }}>{r.n}</button>
            ))}</div>
            <div className="m-btns">
              <button className="btn" onClick={() => openLead(lead.id)}><Icon name="file" className="sm" />Lead details</button>
              {c.auto && <button className="btn ghost" onClick={() => c.setAuto(false)}><Icon name="pause" className="sm" />Pause after this call</button>}
            </div>
          </> : (a.state === 'ended' || a.state === 'manual') && <div className="m-btns"><button className="btn ghost" onClick={c.dismiss}>Done</button></div>}
        </section>
      )}
      <section className="panel">
        <div className="panel-h"><h3>Up next</h3><div className="seg"><button className={c.queueMine ? 'on' : ''} onClick={() => c.setQueueMine(true)}>Mine</button><button className={!c.queueMine ? 'on' : ''} onClick={() => c.setQueueMine(false)}>Team</button></div></div>
        <div className="m-list">
          {c.queue.slice(0, 25).map(({ lead: l, bucket }) => (
            <div key={l.id} className="m-lead">
              <button className="m-lead-main" onClick={() => openLead(l.id)}>
                <span className="grow"><b>{fullName(l)}</b><small>{LABEL[bucket]} · {l.source}</small></span>
              </button>
              <button className="icon-btn m-call" disabled={!!a && a.state !== 'ended'} onClick={() => void c.callLead(l)} aria-label={`Call ${fullName(l)}`}><Icon name="phone" className="sm" /></button>
            </div>
          ))}
          {!c.queue.length && <p className="muted m-empty">Nobody to call right now.</p>}
        </div>
        {settings.data && <p className="help" style={{ padding: '0 14px 12px' }}>Order: new leads, then call-backs, then follow-ups, then retries.</p>}
      </section>
    </div>
  );
}

/* -------------------------------------------------------------- Calendar */

function MCalendar() {
  const { me, isSuperAdmin } = useMe();
  const [who, setWho] = useState<'me' | 'all'>(isSuperAdmin ? 'all' : 'me');
  const [sel, setSel] = useState<Appt | null>(null);
  const [book, setBook] = useState(false);
  const from = new Date(); from.setHours(0, 0, 0, 0);
  const to = new Date(from); to.setDate(to.getDate() + 14);
  const { data = [], isLoading } = useQuery({ queryKey: ['appointments', 'm', from.toISOString(), who], queryFn: () => api<Appt[]>(`/appointments${qs({ from: from.toISOString(), to: to.toISOString(), agent: who === 'me' ? me.id : '' })}`) });
  const list = data.filter((a) => a.status !== 'cancelled').sort((x, y) => x.startsAt.localeCompare(y.startsAt));
  const days = new Map<string, Appt[]>();
  list.forEach((a) => { const k = new Date(a.startsAt).toDateString(); days.set(k, [...(days.get(k) ?? []), a]); });
  return (
    <div className="m-stack">
      <div className="row between">
        {isSuperAdmin ? <div className="seg"><button className={who === 'me' ? 'on' : ''} onClick={() => setWho('me')}>Mine</button><button className={who === 'all' ? 'on' : ''} onClick={() => setWho('all')}>Everyone</button></div> : <small className="muted">Next 2 weeks</small>}
        <button className="btn primary" onClick={() => setBook(true)}><Icon name="plus" className="sm" />Book</button>
      </div>
      {[...days.entries()].map(([k, items]) => {
        const d = new Date(k);
        return (
          <section className="panel" key={k}>
            <div className="panel-h"><h3>{isToday(d.toISOString()) ? 'Today' : d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</h3><small className="muted">{items.length}</small></div>
            <div className="m-list">
              {items.map((a) => (
                <button key={a.id} className="m-row" onClick={() => setSel(a)}>
                  <span className="m-time">{ftime(a.startsAt)}</span>
                  <span className="grow"><b>{a.leadName}</b><small>{a.type}{who === 'all' ? ` · ${a.agentName}` : ''}{a.status === 'done' ? ' · done' : a.status === 'noshow' ? ' · no-show' : ''}</small></span>
                  <Icon name="right" className="sm muted" />
                </button>
              ))}
            </div>
          </section>
        );
      })}
      {!isLoading && !list.length && <p className="muted m-empty">Nothing booked in the next two weeks.</p>}
      {sel && <ApptModal a={sel} onClose={() => setSel(null)} />}
      {book && <BookModal onClose={() => setBook(false)} />}
    </div>
  );
}

/* --------------------------------------------------------------- Account */

function MMe() {
  const { me, isSuperAdmin } = useMe();
  const { logout } = useAuth();
  const toast = useToast();
  const [pushOk, setPushOk] = useState(false);
  useEffect(() => { loadPushConfig().then(() => setPushOk(pushAvailable())); }, []);
  const standalone = typeof window !== 'undefined' && (window.matchMedia?.('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone);
  return (
    <div className="m-stack">
      <section className="panel"><div className="panel-b m-me">
        <Avatar name={me.name} color="--accent" size="lg" />
        <div><b>{me.name}</b><small className="muted">{me.email}</small><small className="muted">{isSuperAdmin ? 'Super Admin' : 'Agent'}{me.twilioNumber ? ` · ${pretty(me.twilioNumber)}` : ''}</small></div>
      </div></section>
      {pushOk && <button className="btn lg m-wide" onClick={async () => { const r = await enablePush().catch(() => 'unavailable' as const); toast({ enabled: 'Notifications are on for this phone', denied: 'Notifications are blocked in this phone’s settings', unavailable: 'Notifications are not available on this phone' }[r], 'bell'); }}><Icon name="bell" className="sm" />Turn on notifications</button>}
      {!standalone && <section className="panel"><div className="panel-b">
        <b>Add Bliss to your home screen</b>
        <p className="muted" style={{ margin: '6px 0 0' }}>On iPhone: tap the Share button in Safari, then “Add to Home Screen”. On Android: tap the ⋮ menu in Chrome, then “Add to Home screen”.</p>
      </div></section>}
      <a className="btn lg m-wide" href="/">Open full Bliss</a>
      <button className="btn danger lg m-wide" onClick={logout}><Icon name="left" className="sm" />Sign out</button>
    </div>
  );
}
