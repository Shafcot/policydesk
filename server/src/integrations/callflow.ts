// Call engine. Every call runs as a Twilio conference ("room"), so an admin can listen in or whisper,
// and an agent can transfer it (warm: stay on the line; blind: drop off).
//
//   Outbound: agent's browser → /voice → agent joins the room → the customer is dialled into it.
//   Inbound:  caller → /inbound (phone menu on the main number) → caller waits in the room → the agent's browser rings.
//   Monitor:  admin's browser → /voice?monitor → joins muted (listen) or coaching the agent (whisper).
//   Transfer: a third leg (another agent's browser or any number) joins the room; the first agent leaves.
import { MENU_HOLD_MESSAGE } from '../domain.js';
import express, { Router } from 'express';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { callRecordings, leads, liveCalls, notes, phoneNumbers, users, voicemails } from '../db/schema.js';
import type { User } from '../db/schema.js';
import { ah } from '../lib/http.js';
import { assignmentPool, getSettings, notify } from '../services/rules.js';
import { emit } from '../services/realtime.js';
import { isBusinessTime } from '../services/hours.js';
import { agencyBooker, bookingUrl, queueMessage } from '../services/messaging.js';
import { attachRecording } from './delivery.js';
import { last10, toE164 } from './phone.js';
import { cfg } from './settings.js';
import { flagDeadNumber, isDeadNumber } from '../services/badleads.js';
import { createOnce } from '../services/dedupe.js';
import { insertReturning, rowsOf } from '../db/helpers.js';
import { requireTwilioSignature, twilioClient, voiceResponse } from './twilio.js';

export const callWebhooks = Router();
const form = express.urlencoded({ extended: false });
const base = () => cfg.publicApiUrl();
const hook = (path: string, id: string, extra = '') => `${base()}/webhooks/twilio/${path}?id=${id}${extra}`;
export const roomName = (id: string) => `pd-${id}`;
type Live = typeof liveCalls.$inferSelect;
type VR = ReturnType<typeof voiceResponse>;
const xml = (res: express.Response, vr: VR) => res.type('text/xml').send(vr.toString());

/** Adds <Dial><Conference> for this call's room. */
function joinRoom(vr: VR, id: string, o: { label: string; start?: boolean; wait?: boolean; muted?: boolean; coach?: string; record?: boolean }) {
  const dial = vr.dial();
  dial.conference({
    startConferenceOnEnter: o.start ?? true,
    endConferenceOnExit: false, // the engine decides when a call ends (transfers must survive an agent leaving)
    beep: 'false',
    waitUrl: o.wait ? `${base()}/webhooks/twilio/hold` : '',
    participantLabel: o.label,
    ...(o.muted ? { muted: true } : {}),
    ...(o.coach ? { coach: o.coach } : {}),
    ...(o.record === false ? {} : { record: 'record-from-start' as const, recordingStatusCallback: hook('conf-recording', id), recordingStatusCallbackEvent: ['completed' as const] }),
    statusCallback: hook('conf-events', id),
    statusCallbackEvent: ['start', 'end', 'join', 'leave'],
  }, roomName(id));
}

const live = (id: string) => db.query.liveCalls.findFirst({ where: eq(liveCalls.id, id) });
const patchLive = async (id: string, v: Partial<Live>): Promise<Live> => { await db.update(liveCalls).set(v).where(eq(liveCalls.id, id)); return (await db.query.liveCalls.findFirst({ where: eq(liveCalls.id, id) }))!; };
let verifiedCache: { at: number; set: Set<string> } | null = null;
/** Numbers Twilio lets us show as caller ID without owning them (Twilio Console → Verified Caller IDs). */
export async function verifiedCallerIds(fresh = false) {
  if (!fresh && verifiedCache) {
    // Older than 10 minutes: use it now and refresh in the background, so a dial never waits on this.
    if (Date.now() - verifiedCache.at > 10 * 60_000) { verifiedCache.at = Date.now(); void verifiedCallerIds(true).catch(() => undefined); }
    return verifiedCache.set;
  }
  const list = await twilioClient().outgoingCallerIds.list({ limit: 200 }).catch(() => []);
  verifiedCache = { at: Date.now(), set: new Set(list.map((x) => x.phoneNumber)) };
  return verifiedCache.set;
}
/** The agent's own number, unless it lives elsewhere (GoHighLevel, RingCentral) and Twilio hasn't verified it as a caller ID. */
async function callerIdFor(u: Pick<User, 'twilioNumber'> | null | undefined) {
  const own = u?.twilioNumber;
  if (!own) return cfg.twilio().callerId;
  const n = await db.query.phoneNumbers.findFirst({ where: eq(phoneNumbers.number, own) });
  if (!n || n.provider === 'twilio') return own;
  return (await verifiedCallerIds()).has(own) ? own : cfg.twilio().callerId;
}

/** Tells the agent's browser and the admins' live-calls view what changed. */
async function push(c: Live, state?: 'ringing' | 'connected' | 'ended', extra: Record<string, unknown> = {}) {
  const payload = { id: c.id, agentCallSid: c.agentCallSid, logCallSid: c.logCallSid, status: c.status, transfer: c.transfer, endReason: c.endReason, ...(state ? { state } : {}), ...extra };
  if (c.agentId) emit(c.agencyId, c.agentId, 'call:state', payload);
  emit(c.agencyId, null, 'calls:changed', { id: c.id });
}

/** On a call = no new calls routed to them. Back to available when the call ends (unless they changed it). */
async function setOnCall(userId: string | null | undefined, on: boolean) {
  if (!userId) return;
  const [res] = await db.update(users).set({ status: on ? 'oncall' : 'available' })
    .where(and(eq(users.id, userId), on ? sql`${users.status} <> 'offline'` : eq(users.status, 'oncall')));
  const u = res.affectedRows ? await db.query.users.findFirst({ where: eq(users.id, userId) }) : undefined;
  if (u) { emit(u.agencyId, u.id, 'me:status', { status: u.status }); emit(u.agencyId, null, 'users:changed', {}); }
}

async function endRoom(c: Live, reason: string) {
  if (c.status === 'ended') return;
  const ended = await patchLive(c.id, { status: 'ended', endedAt: new Date(), endReason: c.endReason ?? reason, transfer: null });
  // End the room, then any leg still ringing or connected (a customer still ringing isn't in the room yet).
  if (c.conferenceSid) await twilioClient().conferences(c.conferenceSid).update({ status: 'completed' }).catch((e) => console.warn('ending conference failed', e?.message));
  for (const sid of [c.agentCallSid, c.customerCallSid, c.transfer?.callSid]) {
    if (!sid || sid === 'dialing') continue;
    await twilioClient().calls(sid).update({ status: 'completed' }).catch(() => twilioClient().calls(sid).update({ status: 'canceled' })).catch(() => undefined);
  }
  await setOnCall(c.agentId, false);
  if (c.transfer?.userId) await setOnCall(c.transfer.userId, false);
  // The call is over: nobody is on the phone with this lead any more, whether or not a result gets logged.
  if (c.leadId) await releaseLock(c.leadId);
  await push(ended, 'ended');
}

/** Frees a lead for calling unless another call with it is still ringing or connected. */
export async function releaseLock(leadId: string) {
  await db.execute(sql`update leads set locked_by_id = null, locked_at = null where id = ${leadId} and locked_by_id is not null
    and not exists (select 1 from live_calls lc where lc.lead_id = ${leadId} and lc.status in ('ringing', 'active'))`);
}

/** Outbound calls where the customer was never dialled (the browser joined, then the dial-out never happened): after
 *  1 minute they are not real calls. Close them, hang up the agent's leg if it is still open, and free the lead. */
export async function endPhantomCalls() {
  const rows = await db.select().from(liveCalls).where(and(eq(liveCalls.direction, 'out'), eq(liveCalls.status, 'ringing'), or(isNull(liveCalls.customerCallSid), eq(liveCalls.customerCallSid, DIALING)), sql`${liveCalls.createdAt} < now() - interval 1 minute`));
  for (const c of rows) {
    const done = await patchLive(c.id, { status: 'ended', endedAt: new Date(), endReason: 'stale' });
    if (c.agentCallSid && cfg.twilio().accountSid) await twilioClient().calls(c.agentCallSid).update({ status: 'completed' }).catch(() => undefined);
    if (c.leadId) await releaseLock(c.leadId);
    await push(done, 'ended').catch(() => undefined);
  }
  return rows.length;
}

/* ---------------- Dialling the customer (outbound) ---------------- */

const DIALING = 'dialing';

/**
 * Dials the customer into an outbound call's room, exactly once: whichever trigger gets here first claims the call
 * (Twilio's "agent joined" notice, the timers set when the call starts, or the dial watch).
 */
async function dialCustomer(id: string, why: string) {
  const r = await db.update(liveCalls).set({ customerCallSid: DIALING })
    .where(and(eq(liveCalls.id, id), eq(liveCalls.direction, 'out'), eq(liveCalls.status, 'ringing'), isNull(liveCalls.customerCallSid)));
  if (!((r as unknown as [{ affectedRows?: number }])[0]?.affectedRows)) return false;
  const c = (await live(id))!;
  const agent = c.agentId ? await db.query.users.findFirst({ where: eq(users.id, c.agentId) }) : null;
  try {
    const call = await twilioClient().calls.create({
      to: c.customerNumber, from: await callerIdFor(agent), timeout: 60, // long enough to reach the customer's voicemail
      url: hook('customer-join', c.id), statusCallback: hook('customer-status', c.id), statusCallbackEvent: ['ringing', 'answered', 'completed'],
    });
    const now = await patchLive(c.id, { customerCallSid: call.sid });
    // The agent hung up while the dial was going out: don't leave the customer's phone ringing with nobody there.
    if (now.status === 'ended') { await twilioClient().calls(call.sid).update({ status: 'completed' }).catch(() => undefined); return true; }
    if (why !== 'call start' && why !== 'agent joined') console.warn(`call ${c.id}: customer dialled by ${why} (Twilio's join notice didn't arrive in time)`);
  } catch (e) {
    console.error('dialing customer failed', e);
    await endRoom({ ...c, customerCallSid: null }, 'failed');
  }
  return true;
}

/** Backup: the agent's leg is connected but the customer hasn't been dialled yet → dial now. The agent's leg is gone → stop the call. */
async function ensureCustomerDialed(id: string) {
  const c = await live(id);
  if (!c || c.direction !== 'out' || c.status !== 'ringing' || !c.agentCallSid) return;
  const st = await twilioClient().calls(c.agentCallSid).fetch().then((x) => x.status).catch(() => null);
  if (st === 'in-progress') { if (!c.customerCallSid) await dialCustomer(c.id, 'dial watch'); }
  else if (st && ['completed', 'canceled', 'failed', 'busy', 'no-answer'].includes(st)) await endRoom(c, 'completed'); // the agent hung up before it rang
}

/** Checks a new outbound call a few times in its first seconds (the dial watch keeps checking after that). */
function watchNewCall(id: string) {
  for (const ms of [3000, 6000, 10000]) setTimeout(() => { ensureCustomerDialed(id).catch((e) => console.warn('dial check failed', e?.message)); }, ms).unref();
}

/** Every few seconds: outbound calls waiting on the customer leg (all app processes; the claim makes it once). */
export function startDialWatch(everyMs = 3000) {
  let busy = false;
  const run = async () => {
    if (busy || !cfg.twilio().accountSid) return;
    busy = true;
    try {
      const rows = await db.select({ id: liveCalls.id }).from(liveCalls).where(and(eq(liveCalls.direction, 'out'), eq(liveCalls.status, 'ringing'), isNull(liveCalls.customerCallSid), sql`${liveCalls.createdAt} > now() - interval 2 minute`, sql`${liveCalls.createdAt} < now() - interval 3 second`)).limit(50);
      for (const r of rows) await ensureCustomerDialed(r.id).catch((e) => console.warn('dial check failed', e?.message));
    } catch (e) { console.warn('dial watch failed', (e as Error)?.message); } finally { busy = false; }
  };
  return setInterval(run, everyMs);
}

/** Locks left behind by calls that ended without a result (Bliss closed, page reloaded): released after 10 minutes. */
export async function releaseStaleLocks() {
  await db.execute(sql`update leads set locked_by_id = null, locked_at = null where locked_by_id is not null
    and (locked_at is null or locked_at < now() - interval 10 minute)
    and not exists (select 1 from live_calls lc where lc.lead_id = leads.id and lc.status in ('ringing', 'active'))`);
}

/** The customer picked up (from whichever Twilio notice arrives first): mark the call connected. */
async function markAnswered(c: Live) {
  if (c.status !== 'ringing' || c.direction !== 'out') return;
  await push(await patchLive(c.id, { status: 'active', answeredAt: c.answeredAt ?? new Date() }), 'connected');
}

export async function leadByPhone(phone: string, agencyId?: string) {
  const d = last10(phone);
  if (d.length < 10) return null;
  // The usual ways a number is written can use the phone index; only an unusual format needs the pass over every lead below.
  const [a, b, e] = [d.slice(0, 3), d.slice(3, 6), d.slice(6)];
  const usual = [d, `1${d}`, `+1${d}`, `(${a}) ${b}-${e}`, `(${a})${b}-${e}`, `${a}-${b}-${e}`, `${a}.${b}.${e}`, `${a} ${b} ${e}`, `+1 (${a}) ${b}-${e}`, `+1 ${a}-${b}-${e}`, `1-${a}-${b}-${e}`, `+1-${a}-${b}-${e}`];
  const [quick] = await db.select().from(leads).where(and(inArray(leads.phone, usual), ...(agencyId ? [eq(leads.agencyId, agencyId)] : []))).orderBy(sql`${leads.updatedAt} desc`).limit(1);
  if (quick) return quick;
  const [l] = await db.select().from(leads).where(and(sql`right(regexp_replace(${leads.phone}, '[^0-9]', ''), 10) = ${d}`, ...(agencyId ? [eq(leads.agencyId, agencyId)] : []))).orderBy(sql`${leads.updatedAt} desc`).limit(1);
  return l ?? null;
}

/* ---------------- Outbound + monitoring (TwiML App voice URL) ---------------- */

callWebhooks.post('/voice', form, requireTwilioSignature, ah(async (req, res) => {
  const vr = voiceResponse();
  const refuse = (msg: string) => { vr.say(msg); vr.hangup(); xml(res, vr); };
  const user = await db.query.users.findFirst({ where: eq(users.id, String(req.body.From ?? '').replace(/^client:/, '')) });
  if (!user?.active) return refuse('Your account cannot make calls.');
  const agentSid = String(req.body.CallSid ?? '');

  // Admin listening in (muted) or whispering to the agent (only the agent hears).
  if (req.body.monitor) {
    const c = await live(String(req.body.monitor));
    if (!c || c.agencyId !== user.agencyId || c.status === 'ended') return refuse('That call has ended.');
    const whisper = req.body.mode === 'whisper' && c.agentCallSid;
    joinRoom(vr, c.id, { label: 'monitor', start: false, muted: !whisper, coach: whisper ? c.agentCallSid! : undefined, record: false });
    return xml(res, vr);
  }

  // Dial pad: a typed number. If it belongs to a lead, the same ownership rules apply as calling the lead.
  let lead = req.body.leadId ? await db.query.leads.findFirst({ where: eq(leads.id, String(req.body.leadId)) }) : null;
  const typed = !req.body.leadId && req.body.to ? toE164(String(req.body.to)) : null;
  if (!req.body.leadId && !typed) return refuse('That phone number is not valid.');
  if (typed) lead = await leadByPhone(typed, user.agencyId);
  if (lead) {
    const allowed = lead.agencyId === user.agencyId && (!lead.lockedById || lead.lockedById === user.id);
    if (!allowed) return refuse('You can’t call this lead. It belongs to another agent or is on another call.');
  }
  const to = typed ?? toE164(lead?.phone);
  if (!to) return refuse('This lead has no valid phone number.');
  // The attempt shows on the lead (Last contact) as soon as it is dialled, even if no result gets logged.
  if (lead) await db.update(leads).set({ lockedById: user.id, lockedAt: new Date(), lastAttemptAt: new Date(), lastCallById: user.id }).where(eq(leads.id, lead.id));
  const [c] = await insertReturning(db, liveCalls, { agencyId: user.agencyId, direction: 'out', agentId: user.id, agentCallSid: agentSid, logCallSid: agentSid, customerNumber: to, leadId: lead?.id ?? null });
  joinRoom(vr, c.id, { label: 'agent' });
  xml(res, vr);
  watchNewCall(c.id);
  // Dial right away instead of waiting for Twilio's "agent joined" notice (that notice and the watch are the backups):
  // the agent is in the room well before a phone can ring and be answered.
  const dial = dialCustomer(c.id, 'call start').catch((e) => console.error('dialing customer failed', e));
  await setOnCall(user.id, true);
  await push(c, 'ringing');
  await dial;
}));

/** The customer answered an outbound call: optional recording notice, then into the room. */
callWebhooks.post('/customer-join', form, requireTwilioSignature, ah(async (req, res) => {
  const vr = voiceResponse();
  const id = String(req.query.id);
  const c = await live(id);
  if (c) await markAnswered(c); // this runs the moment they answer, even if the "answered" status notice is late or lost
  if (cfg.twilio().recordingNotice) vr.say(cfg.twilio().recordingNotice);
  joinRoom(vr, id, { label: 'customer' });
  xml(res, vr);
}));

/** Outbound customer leg progress: ringing → answered → ended. */
callWebhooks.post('/customer-status', form, requireTwilioSignature, ah(async (req, res) => {
  const c = await live(String(req.query.id));
  if (!c || c.status === 'ended') return res.sendStatus(204);
  const st = String(req.body.CallStatus ?? '');
  if (st === 'ringing') await push(c, 'ringing');
  else if (st === 'in-progress') await markAnswered(c);
  else if (['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(st)) {
    await endRoom(c, c.answeredAt ? 'completed' : st);
    // The carrier says the number doesn't exist / isn't in service → Bad number.
    if (st === 'failed' && c.leadId && isDeadNumber(req.body)) await flagDeadNumber(c.leadId);
  }
  res.sendStatus(204);
}));

/* ---------------- Conference events ---------------- */

callWebhooks.post('/conf-events', form, requireTwilioSignature, ah(async (req, res) => {
  const c = await live(String(req.query.id));
  if (!c) return res.sendStatus(204);
  const ev = String(req.body.StatusCallbackEvent ?? '');
  const sid = String(req.body.CallSid ?? '');
  if (ev === 'conference-start' || (!c.conferenceSid && req.body.ConferenceSid)) await patchLive(c.id, { conferenceSid: String(req.body.ConferenceSid) });
  const fresh = (await live(c.id))!;
  // Agent is in the room: dial the customer into it (the dial watch below is the backup if this notice is late or lost).
  if (ev === 'participant-join' && fresh.direction === 'out' && sid === fresh.agentCallSid) await dialCustomer(fresh.id, 'agent joined');
  if (ev === 'participant-join' && fresh.direction === 'out' && sid && sid === fresh.customerCallSid) await markAnswered(fresh);
  if (ev === 'participant-leave' && fresh.status !== 'ended') {
    const handoff = fresh.transfer && (fresh.transfer.mode === 'blind' || fresh.transfer.state === 'handoff');
    if (sid === fresh.customerCallSid) {
      // Out of the room for a moment while keypad tones play; a real hang-up is reported by their call status.
      if (fresh.digitsAt && Date.now() - fresh.digitsAt.getTime() < digitsMs(20) + 10_000 && await legInProgress(sid)) return res.sendStatus(204);
      if (fresh.direction === 'in' && fresh.status === 'ringing') await missed(fresh, 'abandoned'); // hung up while waiting
      else await endRoom(fresh, 'completed');
    } else if (sid === fresh.agentCallSid && !handoff) await endRoom(fresh, 'completed');
    else if (fresh.transfer?.callSid === sid && fresh.transfer.state !== 'handoff') {
      await push(await patchLive(fresh.id, { transfer: null }), undefined, { transferEnded: true });
    }
  }
  if (ev === 'conference-end') await endRoom(fresh, 'completed');
  res.sendStatus(204);
}));

/** Conference recording → stored under the call the result is logged with. */
callWebhooks.post('/conf-recording', form, requireTwilioSignature, ah(async (req, res) => {
  const c = await live(String(req.query.id));
  if (c?.logCallSid && req.body.RecordingUrl) {
    await db.insert(callRecordings).values({ callSid: c.logCallSid, recordingSid: String(req.body.RecordingSid ?? ''), url: String(req.body.RecordingUrl), durationSec: Number(req.body.RecordingDuration ?? 0) }).onDuplicateKeyUpdate({ set: { callSid: sql`call_sid` } });
    await attachRecording(c.logCallSid);
  }
  res.sendStatus(204);
}));

/** What a caller hears while their call is connected or transferred. */
callWebhooks.post('/hold', form, requireTwilioSignature, (_req, res) => {
  const vr = voiceResponse();
  vr.say('Please hold while we connect your call.');
  vr.play({ loop: 0 }, 'http://com.twilio.sounds.music.s3.amazonaws.com/MARKOVICHAMP-Borghestral.mp3');
  xml(res, vr);
});

/* ---------------- Inbound + phone menu ---------------- */

/** Phone number voice URL. The main number plays the phone menu; an agent's own number rings that agent. */
callWebhooks.post('/inbound', form, requireTwilioSignature, ah(async (req, res) => {
  const vr = voiceResponse();
  const from = toE164(String(req.body.From ?? '')) ?? String(req.body.From ?? '');
  const to = toE164(String(req.body.To ?? '')) ?? String(req.body.To ?? '');
  const num = await db.query.phoneNumbers.findFirst({ where: eq(phoneNumbers.number, to) });
  const agencyId = num?.agencyId ?? (await db.query.users.findFirst({ where: eq(users.twilioNumber, to) }))?.agencyId ?? (await defaultAgency());
  if (!agencyId) { vr.say('This number is not in service.'); return xml(res, vr); }
  const st = await getSettings(agencyId);
  const agencyName = await agencyLabel(agencyId);
  const menu = st.phoneMenu;
  // The menu answers the main number, or every Bliss number when "use it on every number" is on.
  const onBlissNumber = !!num || !!(await db.query.users.findFirst({ where: eq(users.twilioNumber, to) }));
  const isMain = menu.enabled && ((menu.allNumbers && onBlissNumber) || (!!menu.mainNumber && toE164(menu.mainNumber) === to));
  const lead = await leadByPhone(from, agencyId);
  const sid = String(req.body.CallSid ?? '');

  if (isMain) {
    // After hours: the after-hours message, then straight to voicemail.
    if (!isBusinessTime(new Date(), st)) {
      vr.say(fill(menu.afterHoursMessage, agencyName));
      return voicemailTwiml(vr, { agencyId, userId: lead?.agentId ?? null, from, callSid: sid, afterHours: true }), xml(res, vr);
    }
    // Greeting, the options, then the hold line; the caller then has 5 seconds to press a key before going to a representative.
    const g = vr.gather({ numDigits: 1, timeout: 5, action: `${base()}/webhooks/twilio/menu?agency=${agencyId}`, method: 'POST' });
    const hold = (menu.holdMessage ?? MENU_HOLD_MESSAGE).trim();
    g.say([fill(menu.greeting, agencyName), ...menu.options.filter((o) => o.digit && o.label).map((o) => `For ${o.label}, press ${o.digit}.`), ...(hold ? [fill(hold, agencyName)] : [])].join(' '));
    vr.redirect({ method: 'POST' }, `${base()}/webhooks/twilio/menu?agency=${agencyId}&none=1`);
    return xml(res, vr);
  }
  // Direct line: the number's user, else the lead's owner.
  const ownerId = num?.userId ?? (await db.query.users.findFirst({ where: and(eq(users.twilioNumber, to), eq(users.active, true)) }))?.id ?? lead?.agentId ?? null;
  // A number nobody owns (e.g. a shared office line) rings every available agent instead of going straight to voicemail.
  await route(vr, { agencyId, candidates: ownerId ? [ownerId] : [], anyAgent: !ownerId, from, callSid: sid, leadId: lead?.id ?? null, label: ownerId ? 'direct line' : (num?.label || 'office line') });
  xml(res, vr);
}));

/** Phone menu choice → the option's people (first available rings). No choice → default people or any available agent. */
callWebhooks.post('/menu', form, requireTwilioSignature, ah(async (req, res) => {
  const vr = voiceResponse();
  const agencyId = String(req.query.agency);
  const st = await getSettings(agencyId);
  const digit = req.query.none ? '' : String(req.body.Digits ?? '');
  const opt = st.phoneMenu.options.find((o) => o.digit === digit);
  const from = toE164(String(req.body.From ?? '')) ?? String(req.body.From ?? '');
  const lead = await leadByPhone(from, agencyId);
  const candidates = opt ? opt.userIds : st.phoneMenu.defaultUserIds;
  // A known lead with no choice goes to their own agent first.
  const ordered = !opt && lead?.agentId ? [lead.agentId, ...candidates.filter((x) => x !== lead.agentId)] : candidates;
  await route(vr, { agencyId, candidates: ordered, anyAgent: !opt && !candidates.length, from, callSid: String(req.body.CallSid ?? ''), leadId: lead?.id ?? null, label: opt?.label ?? 'main line' });
  xml(res, vr);
}));

/** Rings the first available person (in the browser) while the caller waits in the room; nobody free → voicemail. */
async function route(vr: VR, r: { agencyId: string; candidates: string[]; anyAgent?: boolean; from: string; callSid: string; leadId: string | null; label: string }) {
  let pool = r.candidates.length
    ? await db.query.users.findMany({ where: and(inArray(users.id, r.candidates), eq(users.agencyId, r.agencyId), eq(users.active, true)) })
    : r.anyAgent ? await db.query.users.findMany({ where: and(eq(users.agencyId, r.agencyId), eq(users.active, true), eq(users.role, 'agent')) }) : [];
  pool = pool.filter((u) => !u.inviteToken);
  const order = new Map(r.candidates.map((id, i) => [id, i]));
  pool.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
  // Everyone available on this line rings at once; the first to answer gets the call.
  const ringing = pool.filter((u) => u.status === 'available').slice(0, 10);
  const agent = ringing[0];
  const voicemailFor = agent?.id ?? r.candidates[0] ?? null;
  if (!agent || !cfg.twilio().accountSid) {
    vr.say('Sorry, nobody is available to take your call right now.');
    return voicemailTwiml(vr, { agencyId: r.agencyId, userId: voicemailFor, from: r.from, callSid: r.callSid });
  }
  const [c] = await insertReturning(db, liveCalls, { agencyId: r.agencyId, direction: 'in', agentId: agent.id, customerCallSid: r.callSid, customerNumber: r.from, leadId: r.leadId });
  const legs: { userId: string; sid: string }[] = [];
  for (const u of ringing) {
    try {
      const leg = await twilioClient().calls.create({
        to: `client:${u.id}`, from: r.from, timeout: RING_SECONDS,
        url: hook('agent-join', c.id, `&agent=${u.id}`), statusCallback: hook('agent-status', c.id, `&agent=${u.id}`), statusCallbackEvent: ['answered', 'completed'],
      });
      legs.push({ userId: u.id, sid: leg.sid });
    } catch (e) { console.error('ringing agent failed', u.id, e); }
  }
  if (!legs.length) {
    await patchLive(c.id, { status: 'ended', endedAt: new Date(), endReason: 'failed' });
    vr.say('Sorry, we could not connect your call.');
    return voicemailTwiml(vr, { agencyId: r.agencyId, userId: agent.id, from: r.from, callSid: r.callSid });
  }
  const withLeg = await patchLive(c.id, { agentId: legs[0].userId, agentCallSid: legs[0].sid, logCallSid: legs[0].sid, ringLegs: legs });
  for (const l of legs) await incoming(withLeg, l.userId, r.label, undefined, l.sid);
  // Backstop: if nobody has answered once every phone has stopped ringing, the caller goes to voicemail.
  if (legs.length > 1) setTimeout(() => { missedByAll(c.id).catch((e) => console.error('voicemail backstop failed', e)); }, (RING_SECONDS + 5) * 1000).unref?.();
  joinRoom(vr, c.id, { label: 'customer', start: false, wait: true });
}

const RING_SECONDS = 20;
/** Who a voicemail is for when several people rang: the first person rung (the line's owner when it's a direct line). */
const r0 = (c: Live) => c.ringLegs?.[0]?.userId ?? c.agentId;

/** Nobody answered: end the call record once (whichever check gets here first) and send the caller to voicemail. */
async function missedByAll(id: string, voicemailFor?: string | null) {
  const r = await db.update(liveCalls).set({ status: 'ended', endedAt: new Date(), endReason: 'missed' }).where(and(eq(liveCalls.id, id), eq(liveCalls.status, 'ringing')));
  if (!((r as unknown as [{ affectedRows?: number }])[0]?.affectedRows)) return;
  const c = (await live(id))!;
  for (const l of c.ringLegs ?? []) await twilioClient().calls(l.sid).update({ status: 'canceled' }).catch(() => undefined);
  if (c.customerCallSid) await twilioClient().calls(c.customerCallSid).update({ url: hook('vm', c.id, voicemailFor ? `&agent=${voicemailFor}` : ''), method: 'POST' }).catch((e) => console.warn('voicemail redirect failed', e));
  await push(c, 'ended');
}

/** Tells the ringing agent's browser who is calling, so the call bar can show the lead. */
async function incoming(c: Live, userId: string, label: string, transferFrom?: string, legSid?: string) {
  const lead = c.leadId ? await db.query.leads.findFirst({ where: eq(leads.id, c.leadId) }) : null;
  emit(c.agencyId, userId, 'call:incoming', { id: c.id, callSid: legSid ?? (c.transfer?.userId === userId ? c.transfer.callSid : c.agentCallSid), number: c.customerNumber, leadId: lead?.id ?? null, leadName: lead ? `${lead.firstName} ${lead.lastName}` : null, label, transferFrom: transferFrom ?? null });
  emit(c.agencyId, null, 'calls:changed', { id: c.id });
}

/** The agent answered an inbound call: into the room; the caller stops waiting. */
callWebhooks.post('/agent-join', form, requireTwilioSignature, ah(async (req, res) => {
  const vr = voiceResponse();
  const c = await live(String(req.query.id));
  if (!c || c.status === 'ended') { vr.hangup(); return xml(res, vr); }
  const legSid = String(req.body.CallSid ?? '');
  const agentId = req.query.agent ? String(req.query.agent) : null;
  if (c.ringLegs && c.ringLegs.length > 1 && agentId) {
    // Several phones rang: the first to answer claims the call, the rest stop ringing.
    const r = await db.update(liveCalls).set({ agentId, agentCallSid: legSid, logCallSid: legSid, status: 'active', answeredAt: new Date() })
      .where(and(eq(liveCalls.id, c.id), eq(liveCalls.status, 'ringing')));
    if (!((r as unknown as [{ affectedRows?: number }])[0]?.affectedRows)) { vr.hangup(); return xml(res, vr); }
    for (const l of c.ringLegs) if (l.sid !== legSid) await twilioClient().calls(l.sid).update({ status: 'canceled' }).catch(() => undefined);
    await setOnCall(agentId, true);
    await push((await live(c.id))!, 'connected');
  }
  joinRoom(vr, c.id, { label: 'agent' });
  xml(res, vr);
}));

callWebhooks.post('/agent-status', form, requireTwilioSignature, ah(async (req, res) => {
  let c = await live(String(req.query.id));
  if (!c || c.status === 'ended') return res.sendStatus(204);
  const st = String(req.body.CallStatus ?? '');
  const legSid = String(req.body.CallSid ?? '');
  // One phone can fail instantly (e.g. an agent whose browser phone is offline) while the other phones are still
  // being rung and before the list of ringing phones is saved. Wait for that list instead of treating this phone
  // as the only one, which used to end the call while everyone else's phone kept ringing.
  if (!c.ringLegs?.some((l) => l.sid === legSid)) {
    for (let i = 0; i < 20 && c && c.status !== 'ended' && !c.ringLegs?.some((l) => l.sid === legSid); i++) { await new Promise((r) => setTimeout(r, 250)); c = await live(c.id); }
    if (!c || c.status === 'ended') return res.sendStatus(204);
  }
  if (c.ringLegs && c.ringLegs.length > 1) {
    // Ringing several phones: answering is handled when the call is picked up; a phone that stops ringing only
    // matters if every other phone has stopped too.
    if (c.status === 'ringing' && ['busy', 'no-answer', 'failed', 'canceled', 'completed'].includes(st)) {
      const others = c.ringLegs.filter((l) => l.sid !== legSid);
      const states = await Promise.all(others.map((l) => twilioClient().calls(l.sid).fetch().then((x: { status?: string }) => x.status ?? 'unknown').catch(() => 'unknown')));
      if (states.every((x) => ['busy', 'no-answer', 'failed', 'canceled', 'completed'].includes(x))) await missedByAll(c.id, r0(c));
    }
    return res.sendStatus(204);
  }
  if (st === 'in-progress') { await setOnCall(c.agentId, true); await push(await patchLive(c.id, { status: 'active', answeredAt: new Date() }), 'connected'); }
  else if (c.status === 'ringing' && ['busy', 'no-answer', 'failed', 'canceled', 'completed'].includes(st)) {
    // Not answered: the caller leaves a voicemail for that agent.
    await patchLive(c.id, { status: 'ended', endedAt: new Date(), endReason: 'missed' });
    for (const l of c.ringLegs ?? []) if (l.sid !== legSid) await twilioClient().calls(l.sid).update({ status: 'canceled' }).catch(() => undefined);
    if (c.customerCallSid) await twilioClient().calls(c.customerCallSid).update({ url: hook('vm', c.id), method: 'POST' }).catch((e) => console.warn('voicemail redirect failed', e));
    await push((await live(c.id))!, 'ended');
  }
  res.sendStatus(204);
}));

/** Voicemail prompt for a call nobody answered. */
callWebhooks.post('/vm', form, requireTwilioSignature, ah(async (req, res) => {
  const vr = voiceResponse();
  const c = await live(String(req.query.id));
  if (!c) { vr.hangup(); return xml(res, vr); }
  const userId = req.query.agent ? String(req.query.agent) : c.agentId;
  vr.say('Sorry we missed you.');
  voicemailTwiml(vr, { agencyId: c.agencyId, userId, from: c.customerNumber, callSid: c.customerCallSid ?? '' });
  xml(res, vr);
}));

function voicemailTwiml(vr: VR, v: { agencyId: string; userId: string | null; from: string; callSid: string; afterHours?: boolean }) {
  if (!v.afterHours) vr.say('Please leave a message after the tone.');
  vr.record({ maxLength: 120, playBeep: true, recordingStatusCallback: `${base()}/webhooks/twilio/voicemail?agency=${v.agencyId}&agent=${v.userId ?? ''}&from=${encodeURIComponent(v.from)}`, recordingStatusCallbackEvent: ['completed'] });
  // The missed-call text goes out now (whether or not they leave a message).
  setImmediate(() => { missedText(v.agencyId, v.userId, v.from).catch((e) => console.error('missed-call text failed', e)); });
}

async function missed(c: Live, reason: string) {
  await patchLive(c.id, { status: 'ended', endedAt: new Date(), endReason: reason });
  if (c.agentCallSid) await twilioClient().calls(c.agentCallSid).update({ status: 'canceled' }).catch(() => undefined);
  await push((await live(c.id))!, 'ended');
  await notify(db, { agencyId: c.agencyId, userId: c.agentId, kind: 'call', text: `Missed call from ${c.customerNumber}`, leadId: c.leadId });
  await missedText(c.agencyId, c.agentId, c.customerNumber);
}

/** Missed / after-hours callers get a text with the booking link (once per 12 hours per number). */
export async function missedText(agencyId: string, userId: string | null, from: string) {
  const st = await getSettings(agencyId);
  if (!st.missedCallTextOn || last10(from).length < 10) return null;
  const agent = userId ? await db.query.users.findFirst({ where: eq(users.id, userId) }) : null;
  let lead = await leadByPhone(from, agencyId);
  if (lead?.optOut) return null;
  if (!lead) {
    // Unknown caller → a lead, so the text, any reply and the voicemail live in one place. Created once even when the
    // missed call and its voicemail arrive together (both come here).
    // The agent they were trying to reach, else the next agent in the round robin (same turn order as other new leads).
    ({ lead } = await createOnce(agencyId, from, null, async () => {
      const owner = agent?.role === 'agent' ? agent : (await assignmentPool({ agencyId, line: 'Auto' }, db, { bulk: true }))[0] ?? null;
      const [made] = await insertReturning(db, leads, { agencyId, firstName: 'Caller', lastName: from.slice(-4), phone: from, line: 'Auto', type: 'personal', source: 'Inbound call', agentId: owner?.id ?? null, fromInbound: true });
      await db.insert(notes).values({ leadId: made.id, body: `Created from a missed call from ${from}. Update the name after you speak with them.${owner && owner !== agent ? ` Assigned to ${owner.name} (round robin).` : ''}` });
      return made;
    }));
    if (lead.optOut) return null;
  }
  const recent = await rowsOf(db, sql`select 1 from messages where lead_id = ${lead.id} and direction = 'out' and channel = 'sms' and automated = true and body like ${'%/book/%'} and created_at > now() - interval 12 hour limit 1`);
  if (recent.length) return null;
  const owner = agent ?? (lead.agentId ? await db.query.users.findFirst({ where: eq(users.id, lead.agentId) }) : null)
    ?? (await agencyBooker(db, agencyId));
  const body = fill(st.missedCallText, await agencyLabel(agencyId)).replaceAll('{booking}', bookingUrl(owner?.bookingSlug));
  return queueMessage(db, { kind: 'lead', id: lead.id }, { channel: 'sms', body, automated: true });
}

/** Voicemail recorded → saved for the agent it was meant for (or the agency) and they're notified. */
callWebhooks.post('/voicemail', form, requireTwilioSignature, ah(async (req, res) => {
  const from = String(req.query.from ?? req.body.From ?? '');
  const agencyId = String(req.query.agency || '') || (await defaultAgency());
  if (!agencyId || !req.body.RecordingUrl) return res.sendStatus(204);
  const userId = req.query.agent ? String(req.query.agent) : null;
  const lead = await leadByPhone(from, agencyId);
  const [vm] = await insertReturning(db, voicemails, { agencyId, userId: userId || lead?.agentId || null, leadId: lead?.id ?? null, fromNumber: from.slice(0, 20), recordingUrl: String(req.body.RecordingUrl), durationSec: Number(req.body.RecordingDuration ?? 0) });
  await notify(db, { agencyId, userId: vm.userId, kind: 'call', text: `New voicemail from ${lead ? `${lead.firstName} ${lead.lastName}` : from} (${vm.durationSec}s)`, leadId: lead?.id ?? null });
  emit(agencyId, vm.userId, 'voicemail:new', { id: vm.id });
  res.sendStatus(204);
}));

/* ---------------- Transfers (called from the API) ---------------- */

/** Starts a transfer: rings another agent's browser or any number into the room. Blind = the agent drops off now. */
/** Brings a third person onto the call: warm/blind transfers hand it over; 'add' makes a conference where everyone stays. */
export async function startTransfer(c: Live, by: User, t: { mode: 'warm' | 'blind' | 'add'; userId?: string; number?: string }) {
  const target = t.userId ? await db.query.users.findFirst({ where: and(eq(users.id, t.userId), eq(users.agencyId, c.agencyId), eq(users.active, true)) }) : null;
  if (t.userId && !target) throw new Error('That user can’t take calls');
  const number = t.number ? toE164(t.number) : null;
  if (!target && !number) throw new Error('Pick an agent or enter a valid number');
  const leg = await twilioClient().calls.create({
    to: target ? `client:${target.id}` : number!, from: target ? c.customerNumber : await callerIdFor(by), timeout: 25,
    url: hook('transfer-join', c.id), statusCallback: hook('transfer-status', c.id), statusCallbackEvent: ['answered', 'completed'],
  });
  const label = target?.name ?? number!;
  const withT = await patchLive(c.id, { transfer: { mode: t.mode, callSid: leg.sid, userId: target?.id ?? null, number, label, state: 'ringing' } });
  if (target) await incoming(withT, target.id, 'transfer', by.name);
  if (t.mode === 'add' && c.leadId) await db.insert(notes).values({ leadId: c.leadId, userId: by.id, body: `${by.name} added ${label} to the call.` });
  if (t.mode === 'blind') {
    if (c.conferenceSid) await twilioClient().conferences(c.conferenceSid).update({ announceUrl: `${base()}/webhooks/twilio/transfer-announce` }).catch(() => undefined);
    if (c.agentCallSid) await twilioClient().calls(c.agentCallSid).update({ status: 'completed' }).catch(() => undefined);
    await setOnCall(c.agentId, false);
  }
  await push(withT);
  return withT;
}

/** Warm transfer: the first agent leaves, the target keeps the call. */
export async function completeTransfer(c: Live) {
  if (!c.transfer || c.transfer.state !== 'joined') throw new Error('The other person hasn’t joined yet');
  await patchLive(c.id, { transfer: { ...c.transfer, state: 'handoff' } });
  if (c.agentCallSid) await twilioClient().calls(c.agentCallSid).update({ status: 'completed' }).catch(() => undefined);
  await handOver((await live(c.id))!);
}

export async function cancelTransfer(c: Live) {
  if (c.transfer?.callSid) await twilioClient().calls(c.transfer.callSid).update({ status: 'completed' }).catch(() => undefined);
  await push(await patchLive(c.id, { transfer: null }), undefined, { transferEnded: true });
}

/** How long a run of key presses takes to play. */
const digitsMs = (n: number) => n * 400 + 500;
/** Is this phone leg still connected? When Twilio can't say, assume yes: a real hang-up is also reported by the leg's own status. */
const legInProgress = (sid: string) => twilioClient().calls(sid).fetch().then((x: { status?: string }) => x.status === 'in-progress').catch(() => true);

/**
 * Keypad presses for phone menus ("press 1 for…"). A conference doesn't pass key presses on, and tones played into it as
 * sound are ignored by many phone systems. So the customer's leg steps out of the room, Twilio sends real key presses on
 * it, and it comes straight back.
 */
export async function sendCallDigits(c: Live, digits: string) {
  const sid = c.customerCallSid;
  if (!sid || sid === DIALING) throw new Error('The keypad works once the call is connected');
  const vr = voiceResponse();
  vr.play({ digits });
  joinRoom(vr, c.id, { label: 'customer' });
  await patchLive(c.id, { digitsAt: new Date() });
  try { await twilioClient().calls(sid).update({ twiml: vr.toString() }); }
  catch (e) { await patchLive(c.id, { digitsAt: null }); console.warn('sending keys failed', (e as Error)?.message); throw new Error('The keys couldn’t be sent. The keypad works once they have answered'); }
}

/** Puts the customer on hold (they hear music) or takes them off it. */
export async function holdCustomer(c: Live, hold: boolean) {
  if (!c.conferenceSid || !c.customerCallSid) throw new Error('The call isn’t connected yet');
  await twilioClient().conferences(c.conferenceSid).participants(c.customerCallSid)
    .update(hold ? { hold: true, holdUrl: `${base()}/webhooks/twilio/hold-music`, holdMethod: 'POST' } : { hold: false });
}

/** Default message left by "Voicemail" on the call bar. {first} {agent} {agency} {number} are filled in. */
export const VOICEMAIL_DROP_DEFAULT = 'Hi {first}, this is {agent} with {agency}, returning your request for an insurance quote. Please give me a call back at {number}. Thank you, and have a great day!';

/**
 * Voicemail drop: the agent hears the beep, presses Voicemail and moves on. The customer's line plays the agency's
 * message to their voicemail and hangs up; the agent's side of the call ends right away.
 */
export async function dropVoicemail(c: Live) {
  if (!c.customerCallSid || c.status !== 'active') throw new Error('Press Voicemail once their voicemail picks up');
  const sid = c.customerCallSid;
  // Detach the customer leg first, so it leaving the room doesn't hang it up.
  const fresh = await patchLive(c.id, { customerCallSid: null, endReason: 'voicemail_drop' });
  await twilioClient().calls(sid).update({ url: hook('vm-drop', c.id), method: 'POST' });
  await endRoom(fresh, 'voicemail_drop');
}

callWebhooks.post('/vm-drop', form, requireTwilioSignature, ah(async (req, res) => {
  const vr = voiceResponse();
  const c = await live(String(req.query.id));
  if (!c) { vr.hangup(); return xml(res, vr); }
  const st = await getSettings(c.agencyId);
  const agent = c.agentId ? await db.query.users.findFirst({ where: eq(users.id, c.agentId) }) : null;
  const lead = c.leadId ? await db.query.leads.findFirst({ where: eq(leads.id, c.leadId) }) : null;
  const callback = await callerIdFor(agent);
  const d = callback.replace(/\D/g, '').slice(-10);
  const spoken = [d.slice(0, 3), d.slice(3, 6), d.slice(6)].map((g) => g.split('').join(' ')).join(', ');
  const msg = (st.voicemailDrop || VOICEMAIL_DROP_DEFAULT)
    .replaceAll('{first}', lead?.firstName ?? 'there')
    .replaceAll('{agent}', agent?.name.split(' ')[0] ?? 'your agent')
    .replaceAll('{agency}', (await agencyLabel(c.agencyId)).replace(/,?\s*(inc|llc)\.?$/i, ''))
    .replaceAll('{number}', spoken);
  vr.pause({ length: 1 });
  vr.say({ voice: 'Polly.Joanna' }, msg);
  vr.hangup();
  xml(res, vr);
}));

/** Music while the agent has the customer on hold. */
callWebhooks.post('/hold-music', form, requireTwilioSignature, (_req, res) => {
  const vr = voiceResponse();
  vr.play({ loop: 0 }, 'http://com.twilio.sounds.music.s3.amazonaws.com/MARKOVICHAMP-Borghestral.mp3');
  xml(res, vr);
});

/** The target now owns the call (and the lead, when it's another agent). */
async function handOver(c: Live) {
  const t = c.transfer!;
  const prev = c.agentId;
  await setOnCall(prev, false);
  if (prev) emit(c.agencyId, prev, 'call:state', { id: c.id, state: 'ended', handedOff: true, agentCallSid: c.agentCallSid });
  const next = await patchLive(c.id, { agentId: t.userId ?? null, agentCallSid: t.callSid ?? null, transfer: null });
  if (t.userId) {
    await setOnCall(t.userId, true);
    if (c.leadId) {
      await db.update(leads).set({ agentId: t.userId, lockedById: t.userId, lockedAt: new Date(), updatedAt: new Date() }).where(eq(leads.id, c.leadId));
      await db.insert(notes).values({ leadId: c.leadId, userId: prev, body: `Call transferred to ${t.label} (${t.mode}). The lead is now theirs.` });
    }
  } else if (c.leadId) await db.insert(notes).values({ leadId: c.leadId, userId: prev, body: `Call transferred to ${t.label} (${t.mode}).` });
  await push(next, 'connected');
}

callWebhooks.post('/transfer-join', form, requireTwilioSignature, ah(async (req, res) => {
  const vr = voiceResponse();
  const c = await live(String(req.query.id));
  if (!c || c.status === 'ended') { vr.say('This call has ended.'); vr.hangup(); return xml(res, vr); }
  joinRoom(vr, c.id, { label: 'transfer' });
  xml(res, vr);
}));

callWebhooks.post('/transfer-announce', form, requireTwilioSignature, (_req, res) => {
  const vr = voiceResponse(); vr.say('Please hold while I transfer your call.'); xml(res, vr);
});

callWebhooks.post('/transfer-status', form, requireTwilioSignature, ah(async (req, res) => {
  const c = await live(String(req.query.id));
  if (!c?.transfer || c.status === 'ended' || req.body.CallSid !== c.transfer.callSid) return res.sendStatus(204);
  const st = String(req.body.CallStatus ?? '');
  if (st === 'in-progress') {
    const joined = await patchLive(c.id, { transfer: { ...c.transfer, state: 'joined' } });
    if (joined.transfer?.userId) await setOnCall(joined.transfer.userId, true);
    if (c.transfer.mode === 'blind') await handOver(joined); else await push(joined);
  } else if (c.transfer.state === 'joined' && st === 'completed' && c.transfer.mode !== 'blind') {
    if (c.transfer.userId) await setOnCall(c.transfer.userId, false);
    await push(await patchLive(c.id, { transfer: null }), undefined, { transferEnded: true });
  } else if (c.transfer.state === 'ringing' && ['busy', 'no-answer', 'failed', 'canceled', 'completed'].includes(st)) {
    if (c.transfer.mode === 'blind') {
      // Nobody picked up and the first agent already left: voicemail for the target agent, or a polite goodbye.
      if (c.customerCallSid) await twilioClient().calls(c.customerCallSid).update({ url: hook('vm', c.id, c.transfer.userId ? `&agent=${c.transfer.userId}` : ''), method: 'POST' }).catch(() => undefined);
      await patchLive(c.id, { status: 'ended', endedAt: new Date(), endReason: 'transfer_failed', transfer: null });
      await push((await live(c.id))!, 'ended');
    } else await push(await patchLive(c.id, { transfer: { ...c.transfer, state: 'failed' } }), undefined, { transferFailed: st });
  }
  res.sendStatus(204);
}));

/* ---------------- helpers ---------------- */

async function defaultAgency() {
  const a = cfg.defaultAgencyId();
  if (a) return a;
  const r = await rowsOf<{ id: string }>(db, sql`select id from agencies order by created_at limit 1`);
  return r[0]?.id ?? null;
}
async function agencyLabel(agencyId: string) {
  const r = await rowsOf<{ name: string }>(db, sql`select name from agencies where id = ${agencyId}`);
  return r[0]?.name ?? 'our agency';
}
const fill = (t: string, agency: string) => t.replaceAll('{agency}', agency);
