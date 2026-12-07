// Pages that work without signing in: forgot password, reset password, and the public booking page.
import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, tokenStore } from '../lib/api';

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr('');
    try { await api('/auth/forgot', { method: 'POST', json: { email } }); setSent(true); } catch (x) { setErr(x instanceof ApiError ? x.message : 'Could not send the email'); }
  };
  return (
    <div className="login-wrap"><form className="login-card panel" onSubmit={submit}>
      <div><h2>Reset your password</h2><p className="muted">We’ll email you a link to set a new password.</p></div>
      {sent ? <p>If an account exists for <b>{email}</b>, a reset link is on its way. It works for 1 hour.</p> : <>
        <div className="field"><label htmlFor="fp-email">Email</label><input id="fp-email" className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus /></div>
        {err && <p className="optout">{err}</p>}
        <button className="btn primary lg">Send reset link</button>
      </>}
      <a href="/" className="help">Back to sign in</a>
    </form></div>
  );
}

export function ResetPassword() {
  const token = new URLSearchParams(location.search).get('token') ?? '';
  const [pw, setPw] = useState(''); const [pw2, setPw2] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr('');
    if (pw.length < 8) return setErr('Use at least 8 characters.');
    if (pw !== pw2) return setErr('The two passwords don’t match.');
    setBusy(true);
    try { const r = await api<{ token: string }>('/auth/reset', { method: 'POST', json: { token, password: pw } }); tokenStore.set(r.token); location.assign('/'); }
    catch (x) { setErr(x instanceof ApiError ? x.message : 'Could not reset the password'); setBusy(false); }
  };
  return (
    <div className="login-wrap"><form className="login-card panel" onSubmit={submit}>
      <div><h2>Set a new password</h2></div>
      <div className="field"><label htmlFor="rp1">New password</label><input id="rp1" className="input" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} /></div>
      <div className="field"><label htmlFor="rp2">Confirm password</label><input id="rp2" className="input" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} /></div>
      {err && <p className="optout">{err}</p>}
      <button className="btn primary lg" disabled={busy || !token}>{busy ? 'Saving…' : 'Save and sign in'}</button>
    </form></div>
  );
}

type BookingInfo = { agent: string; agency: string; brandName: string; timezone: string; lines: string[]; days: { date: string; label: string; slots: string[] }[] };

/** Public booking page: a lead picks a free slot in the agent's calendar. */
export function BookingPage({ slug }: { slug: string }) {
  const [info, setInfo] = useState<BookingInfo | null>(null);
  const [error, setError] = useState('');
  const [day, setDay] = useState(0);
  const [slot, setSlot] = useState('');
  const [f, setF] = useState({ firstName: '', lastName: '', phone: '', email: '', line: 'Auto', note: '' });
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api<BookingInfo>(`/public/book/${encodeURIComponent(slug)}`).then(setInfo).catch((e) => setError(e instanceof ApiError ? e.message : 'This booking page could not be loaded'));
  useEffect(() => { load(); }, [slug]); // eslint-disable-line react-hooks/exhaustive-deps
  const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: info?.timezone });
  const submit = async (e: FormEvent) => {
    e.preventDefault(); if (!slot) return; setBusy(true); setError('');
    try { const r = await api<{ when: string }>(`/public/book/${encodeURIComponent(slug)}`, { method: 'POST', json: { ...f, slot } }); setDone(r.when); }
    catch (x) { setError(x instanceof ApiError ? x.message : 'Could not book'); setSlot(''); load(); }
    finally { setBusy(false); }
  };
  if (error && !info) return <div className="login-wrap"><div className="login-card panel"><h2>Booking unavailable</h2><p className="muted">{error}</p></div></div>;
  if (!info) return <div className="empty">Loading…</div>;
  if (done) return <div className="login-wrap"><div className="login-card panel"><h2>You’re booked</h2><p>{info.agent} from {info.agency} will call you on <b>{done}</b>.</p><p className="help">Times shown in {info.timezone.replace('_', ' ')}.</p></div></div>;
  const d = info.days[day];
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="login-wrap">
      <form className="panel booking" onSubmit={submit}>
        <div><div className="eyebrow">{info.agency}</div><h2>Book a call with {info.agent}</h2><p className="muted">30 minutes · times in {info.timezone.replace('_', ' ')}</p></div>
        {!info.days.length ? <p>No free times in the next two weeks. Please call the agency directly.</p> : <>
          <div className="chips">{info.days.map((x, i) => <button type="button" key={x.date} className={`chip ${i === day ? 'on' : ''}`} onClick={() => { setDay(i); setSlot(''); }}>{x.label}</button>)}</div>
          <div className="slots">{d.slots.map((s) => <button type="button" key={s} className={`chip ${slot === s ? 'on' : ''}`} onClick={() => setSlot(s)}>{time(s)}</button>)}</div>
          {slot && <div className="form-grid">
            <div className="field"><label htmlFor="b-first">First name</label><input id="b-first" className="input" required value={f.firstName} onChange={set('firstName')} /></div>
            <div className="field"><label htmlFor="b-last">Last name</label><input id="b-last" className="input" required value={f.lastName} onChange={set('lastName')} /></div>
            <div className="field"><label htmlFor="b-phone">Phone</label><input id="b-phone" className="input" type="tel" required minLength={7} value={f.phone} onChange={set('phone')} /></div>
            <div className="field"><label htmlFor="b-email">Email</label><input id="b-email" className="input" type="email" value={f.email} onChange={set('email')} /></div>
            <div className="field full"><label htmlFor="b-line">What do you want to insure?</label><select id="b-line" className="input" value={f.line} onChange={set('line')}>{info.lines.map((l) => <option key={l}>{l}</option>)}</select></div>
            <div className="field full"><label htmlFor="b-note">Anything we should know? (optional)</label><textarea id="b-note" className="input" value={f.note} onChange={set('note')} /></div>
          </div>}
          {error && <p className="optout">{error}</p>}
          <button className="btn primary lg" disabled={!slot || busy}>{slot ? `Book ${d.label}, ${time(slot)}` : 'Pick a time'}</button>
        </>}
      </form>
    </div>
  );
}

/* ---------- Public Privacy, Text messaging terms and Get a quote pages (needed for carrier texting registration) ---------- */

type AgencyInfo = { name: string; brand: string; legalName: string; address: string; phone: string; email: string; website: string; optOutKeywords: string[]; lines: string[] };
function useAgencyInfo() {
  const [info, setInfo] = useState<AgencyInfo | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { api<AgencyInfo>('/public/agency').then(setInfo).catch(() => setError('This page could not be loaded. Please try again later.')); }, []);
  return { info, error };
}
const LEGAL_UPDATED = 'December 8, 2026';

function LegalShell({ title, info, error, children }: { title: string; info: AgencyInfo | null; error: string; children: (i: AgencyInfo) => React.ReactNode }) {
  useEffect(() => { document.title = info ? `${title} | ${info.name}` : title; }, [title, info]);
  return (
    <div className="legal-wrap"><article className="legal panel">
      {error ? <p>{error}</p> : !info ? <p className="muted">Loading…</p> : <>
        <p className="muted legal-org">{info.name}</p>
        <h1>{title}</h1>
        <p className="muted">Last updated {LEGAL_UPDATED}</p>
        {children(info)}
        <hr />
        <p className="muted legal-foot">{info.name}{info.address ? ` · ${info.address}` : ''}{info.phone ? ` · ${info.phone}` : ''}{info.email ? ` · ${info.email}` : ''}</p>
        <p className="legal-links"><a href="/get-a-quote">Get a quote</a> · <a href="/privacy">Privacy policy</a> · <a href="/sms-terms">Text messaging terms</a></p>
      </>}
    </article></div>
  );
}
const contact = (i: AgencyInfo) => [i.phone && `call ${i.phone}`, i.email && `email ${i.email}`, i.address && `write to ${i.address}`].filter(Boolean).join(', or ');

export function PrivacyPage() {
  const { info, error } = useAgencyInfo();
  return <LegalShell title="Privacy policy" info={info} error={error}>{(i) => <>
    <p>{i.name} (“we”, “us”) is an insurance agency. This policy explains what personal information we collect when you ask us for a quote, call us, text us or become a customer, and how we use it.</p>
    <h2>What we collect</h2>
    <p>Your name, phone number, email address, mailing address, and the details you give us to quote insurance (for example vehicles, drivers, property, current insurer and policy dates). We also keep records of our calls, texts and emails with you.</p>
    <h2>How we use it</h2>
    <p>To prepare and follow up on insurance quotes, service your policies, answer your questions, schedule appointments and send reminders. We share the details needed to quote or place coverage with the insurance companies we work with, and we use service providers (such as our phone and texting provider) only to run these services for us.</p>
    <h2>Text messaging and your mobile number</h2>
    <p><b>We do not sell, rent or share your mobile phone number or text-messaging consent with third parties or affiliates for their marketing or promotional purposes.</b> Information collected for text messaging is used only to send you the messages you agreed to. You can stop texts at any time by replying STOP. See our <a href="/sms-terms">Text messaging terms</a>.</p>
    <h2>How we protect it</h2>
    <p>Your information is kept in access-controlled systems available only to our staff who need it to serve you.</p>
    <h2>Your choices</h2>
    <p>You can ask us to update or delete your information, or to stop contacting you: {contact(i)}.</p>
    <h2>Changes</h2>
    <p>We may update this policy; the date above shows the latest version.</p>
  </>}</LegalShell>;
}

export function SmsTermsPage() {
  const { info, error } = useAgencyInfo();
  return <LegalShell title="Text messaging terms" info={info} error={error}>{(i) => <>
    <p><b>Program:</b> {i.name} sends text messages to people who ask us for an insurance quote or are our customers: quote follow-ups, answers to your questions, appointment confirmations and reminders, and policy and renewal reminders.</p>
    <p><b>How you join:</b> by ticking the text-message consent box on our <a href="/get-a-quote">Get a quote</a> form or a quote request form, by giving us your number and agreeing to texts when you speak with us, or by texting us first.</p>
    <p><b>Message frequency varies.</b> Message and data rates may apply.</p>
    <p><b>To stop:</b> reply <b>STOP</b> (or {i.optOutKeywords.filter((k) => k !== 'STOP').slice(0, 4).join(', ') || 'UNSUBSCRIBE'}) to any message. You’ll get one message confirming you’re unsubscribed and no more texts after that. <b>For help:</b> reply <b>HELP</b>{i.phone ? <>, or call us at {i.phone}</> : null}{i.email ? <> or email {i.email}</> : null}.</p>
    <p>Consent to receive texts is not a condition of buying any insurance. Carriers are not liable for delayed or undelivered messages.</p>
    <p>See our <a href="/privacy">Privacy policy</a>. We do not share your mobile number or consent with third parties for marketing.</p>
  </>}</LegalShell>;
}

export function QuotePage() {
  const { info, error } = useAgencyInfo();
  const [f, setF] = useState({ firstName: '', lastName: '', phone: '', email: '', line: 'Auto', smsConsent: false, website: '' });
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setErr(''); setBusy(true);
    try { await api('/public/quote', { method: 'POST', json: f }); setDone(true); } catch (x) { setErr(x instanceof ApiError ? x.message : 'Could not send your request'); } finally { setBusy(false); }
  };
  return <LegalShell title="Get an insurance quote" info={info} error={error}>{(i) => done
    ? <p>Thanks, {f.firstName}! We received your request and will contact you shortly.</p>
    : <form className="quote-form" onSubmit={submit}>
      <div className="form-grid">
        <div className="field"><label htmlFor="q-fn">First name</label><input id="q-fn" className="input" required value={f.firstName} onChange={set('firstName')} /></div>
        <div className="field"><label htmlFor="q-ln">Last name</label><input id="q-ln" className="input" required value={f.lastName} onChange={set('lastName')} /></div>
        <div className="field"><label htmlFor="q-ph">Mobile phone</label><input id="q-ph" className="input" type="tel" required value={f.phone} onChange={set('phone')} /></div>
        <div className="field"><label htmlFor="q-em">Email (optional)</label><input id="q-em" className="input" type="email" value={f.email} onChange={set('email')} /></div>
        <div className="field"><label htmlFor="q-line">Insurance you need</label><select id="q-line" className="input" value={f.line} onChange={set('line')}>{i.lines.map((l) => <option key={l}>{l}</option>)}</select></div>
      </div>
      <input tabIndex={-1} autoComplete="off" aria-hidden="true" className="hp" value={f.website} onChange={set('website')} />
      <label className="check consent"><input type="checkbox" checked={f.smsConsent} onChange={set('smsConsent')} />
        <span>I agree to receive text messages from {i.name} about my insurance quote and policy, including follow-ups and appointment reminders. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of purchase. See our <a href="/sms-terms">Text messaging terms</a> and <a href="/privacy">Privacy policy</a>.</span></label>
      {err && <p className="optout">{err}</p>}
      <button className="btn primary lg" disabled={busy}>{busy ? 'Sending…' : 'Request my quote'}</button>
    </form>}</LegalShell>;
}
