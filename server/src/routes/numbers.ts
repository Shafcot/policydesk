// Phone numbers: the agency's pool of numbers (added by hand, imported from Twilio, or bought through Twilio),
// each assignable to one user as their caller ID and inbound line. Plus the dial pad's number lookup.
import { Router } from 'express';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { liveCalls, phoneNumbers, users } from '../db/schema.js';
import { ah, badRequest, notFound } from '../lib/http.js';
import { requireAdmin, type AuthedRequest } from '../middleware/auth.js';
import { cfg, enabled } from '../integrations/settings.js';
import { GhlError, importGhlNumbers, matchUser } from '../integrations/ghl.js';
import { toE164 } from '../integrations/phone.js';
import { registerTrust, trustOverview } from '../integrations/trusthub.js';
import { twilioClient } from '../integrations/twilio.js';
import { verifiedCallerIds } from '../integrations/callflow.js';
import { insertReturning, updateReturning, rowsOf } from '../db/helpers.js';
import { leadByPhone } from '../integrations/callflow.js';

export const numbersRouter = Router();
type Exec = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

const twilioRest = () => !!(cfg.twilio().accountSid && cfg.twilio().authToken);
const E164 = z.string().transform((v, ctx) => { const n = toE164(v); if (!n || !/^\+[1-9]\d{7,14}$/.test(n)) { ctx.addIssue({ code: 'custom', message: 'Enter a valid phone number, e.g. +15125550100' }); return z.NEVER; } return n; });

/** Gives `numberId` to `userId` (or nobody). A user has one number; their previous one goes back to the pool. */
async function assign(x: Exec, agencyId: string, numberId: string, userId: string | null) {
  const n = await x.query.phoneNumbers.findFirst({ where: and(eq(phoneNumbers.id, numberId), eq(phoneNumbers.agencyId, agencyId)) });
  if (!n) throw notFound('Number not found');
  if (userId) {
    const u = await x.query.users.findFirst({ where: and(eq(users.id, userId), eq(users.agencyId, agencyId)) });
    if (!u) throw notFound('User not found');
    await x.update(phoneNumbers).set({ userId: null }).where(and(eq(phoneNumbers.userId, userId), ne(phoneNumbers.id, numberId)));
  }
  if (n.userId && n.userId !== userId) await x.update(users).set({ twilioNumber: null }).where(eq(users.id, n.userId));
  await x.update(phoneNumbers).set({ userId }).where(eq(phoneNumbers.id, numberId));
  if (userId) await x.update(users).set({ twilioNumber: n.number }).where(eq(users.id, userId));
}

/** Points a Twilio number's calls and texts at this CRM (best effort; needs a public address). */
async function connectToCrm(sid: string) {
  const base = cfg.publicApiUrl();
  if (!twilioRest() || !/^https:\/\//.test(base)) return false;
  const c = twilioClient();
  const ms = cfg.twilio().messagingServiceSid;
  await c.incomingPhoneNumbers(sid).update({ voiceUrl: `${base}/webhooks/twilio/inbound`, voiceMethod: 'POST', ...(ms ? {} : { smsUrl: `${base}/webhooks/twilio/sms`, smsMethod: 'POST' }) });
  if (ms) await c.messaging.v1.services(ms).phoneNumbers.create({ phoneNumberSid: sid }).catch((e: { code?: number }) => { if (e.code !== 21710 && e.code !== 21712) throw e; }); // already in the service
  return true;
}

/** Which active teammate a number's label names: the usual name match, else a first name only one teammate has ("Heather - Farmers Ins"). */
function ownerFromLabel<U extends { id: string; name: string }>(label: string, team: U[]) {
  const m = matchUser(label, team);
  if (m) return m;
  const first = label.trim().split(/[\s\-–,]+/)[0]?.toLowerCase();
  if (!first || first.length < 3) return null;
  const hits = team.filter((u) => u.name.trim().split(/\s+/)[0]?.toLowerCase() === first);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Numbers moved into the Twilio account (ported from RingCentral or GoHighLevel) that Bliss still lists as outside numbers:
 * switch them to Twilio, point their calls and texts at Bliss, and give each unassigned one to the teammate its label names.
 * Safe to run repeatedly; runs at startup and from "Sync from Twilio".
 */
export async function adoptTwilioNumbers(all?: { sid: string; phoneNumber: string }[]) {
  if (!twilioRest()) return { adopted: 0, assigned: 0 };
  const outside = await db.select().from(phoneNumbers).where(ne(phoneNumbers.provider, 'twilio'));
  const stale = await db.select().from(phoneNumbers).where(and(eq(phoneNumbers.provider, 'twilio'), sql`${phoneNumbers.twilioSid} is null`));
  const rows = [...outside, ...stale];
  if (!rows.length) return { adopted: 0, assigned: 0 };
  const inTwilio = new Map((all ?? await twilioClient().incomingPhoneNumbers.list({ limit: 500 })).map((p) => [p.phoneNumber, p.sid]));
  let adopted = 0, assigned = 0;
  for (const n of rows) {
    const sid = inTwilio.get(n.number);
    if (!sid) continue;
    await db.update(phoneNumbers).set({ provider: 'twilio', twilioSid: sid }).where(eq(phoneNumbers.id, n.id));
    await connectToCrm(sid).catch((e) => console.error('could not point number at Bliss', n.number, e instanceof Error ? e.message : e));
    adopted++;
    if (!n.userId && n.label) {
      const team = (await db.query.users.findMany({ where: and(eq(users.agencyId, n.agencyId), eq(users.active, true)) })).filter((u) => !u.twilioNumber);
      const owner = ownerFromLabel(n.label, team);
      if (owner) { await assign(db, n.agencyId, n.id, owner.id); assigned++; }
    }
  }
  if (adopted) console.log(`Moved ${adopted} numbers to Twilio (${assigned} assigned)`);
  return { adopted, assigned };
}

const list = async (agencyId: string) => {
  const rows = await db.select({ n: phoneNumbers, userName: users.name }).from(phoneNumbers).leftJoin(users, eq(phoneNumbers.userId, users.id)).where(eq(phoneNumbers.agencyId, agencyId)).orderBy(phoneNumbers.createdAt);
  // Numbers that live outside Twilio (GoHighLevel, RingCentral) can still be the caller ID once Twilio has verified them.
  const outside = rows.some(({ n }) => n.provider !== 'twilio');
  const verified = outside && twilioRest() ? await verifiedCallerIds().catch(() => new Set<string>()) : new Set<string>();
  return rows.map(({ n, userName }) => ({ ...n, userName, callerIdVerified: n.provider === 'twilio' ? !!n.twilioSid : verified.has(n.number) }));
};

numbersRouter.get('/admin/numbers', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  res.json({ numbers: await list(req.user.agencyId), twilio: twilioRest(), ghl: enabled.ghl(), defaultCallerId: cfg.twilio().callerId || null });
}));

/** Adds a number the agency already has (e.g. ported, or already in the Twilio account). */
numbersRouter.post('/admin/numbers', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ number: E164, label: z.string().max(80).optional(), userId: z.string().uuid().nullable().optional() }).parse(req.body);
  if (await db.query.phoneNumbers.findFirst({ where: eq(phoneNumbers.number, b.number) })) throw badRequest('That number is already in the list');
  let twilioSid: string | null = null, warning: string | undefined;
  if (twilioRest()) {
    const found = await twilioClient().incomingPhoneNumbers.list({ phoneNumber: b.number, limit: 1 }).catch(() => []);
    twilioSid = found[0]?.sid ?? null;
    if (twilioSid) await connectToCrm(twilioSid).catch((e) => { warning = `Added, but its call settings could not be updated: ${e.message}`; });
    else warning = enabled.ghl()
      ? 'Added as a GoHighLevel number: texts go through GoHighLevel. Calls to it keep ringing in GoHighLevel.'
      : 'This number is not in the connected Twilio account, so calls to it won’t reach the CRM until it is ported to Twilio.';
  }
  // A number that isn't in Twilio but GoHighLevel is connected: it's one of the GoHighLevel numbers.
  const provider = !twilioSid && enabled.ghl() ? 'ghl' : 'twilio';
  const row = await db.transaction(async (tx) => {
    const [n] = await insertReturning(tx, phoneNumbers, { agencyId: req.user.agencyId, number: b.number, label: b.label || null, twilioSid, provider });
    if (b.userId) await assign(tx, req.user.agencyId, n.id, b.userId);
    return n;
  });
  res.status(201).json({ id: row.id, warning });
}));

/** Adds every number in the Twilio account that isn't in the list yet, and points them at the CRM. */
numbersRouter.post('/admin/numbers/sync', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Connect Twilio in Settings → Integrations first.');
  const all = await twilioClient().incomingPhoneNumbers.list({ limit: 500 });
  const have = new Set((await db.select({ number: phoneNumbers.number }).from(phoneNumbers)).map((r) => r.number));
  let added = 0;
  for (const p of all) {
    if (have.has(p.phoneNumber)) continue;
    await db.insert(phoneNumbers).values({ agencyId: req.user.agencyId, number: p.phoneNumber, label: p.friendlyName && p.friendlyName !== p.phoneNumber ? p.friendlyName.slice(0, 80) : null, twilioSid: p.sid });
    await connectToCrm(p.sid).catch(() => undefined);
    added++;
  }
  const { adopted } = await adoptTwilioNumbers(all);
  res.json({ added: added + adopted, total: all.length });
}));

/** Adds the GoHighLevel sub-account's numbers (texts go through GoHighLevel) and gives each to the user it is named after. */
numbersRouter.post('/admin/numbers/sync-ghl', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!enabled.ghl()) throw badRequest('Connect GoHighLevel in Settings → Integrations first.');
  try { res.json(await importGhlNumbers(req.user.agencyId)); }
  catch (e) { throw badRequest(e instanceof GhlError ? e.message : String(e)); }
}));

/**
 * Lets a number that isn't in Twilio (GoHighLevel, RingCentral) be shown as caller ID on Bliss calls:
 * Twilio calls the number now and whoever answers types the code shown in Bliss.
 */
numbersRouter.post('/admin/numbers/:id/verify-caller-id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Connect Twilio in Settings → Integrations first.');
  const n = await db.query.phoneNumbers.findFirst({ where: and(eq(phoneNumbers.id, String(req.params.id)), eq(phoneNumbers.agencyId, req.user.agencyId)) });
  if (!n) throw notFound('Number not found');
  if ((await verifiedCallerIds(true)).has(n.number)) return res.json({ verified: true });
  try {
    // Numbers that forward through another phone system (e.g. GoHighLevel) answer the call before a person
    // picks up, so Twilio can wait up to 60 s before reading the prompt.
    const delay = Math.max(0, Math.min(60, Math.round(Number((req.body as { callDelay?: unknown } | undefined)?.callDelay) || 0)));
    const v = await twilioClient().validationRequests.create({ phoneNumber: n.number, friendlyName: (n.label || n.number).slice(0, 60), ...(delay ? { callDelay: delay } : {}) });
    res.json({ verified: false, code: v.validationCode });
  } catch (e) { throw badRequest(`Twilio couldn’t start the verification call: ${e instanceof Error ? e.message : String(e)}`); }
}));

/** Re-checks whether Twilio has finished verifying a caller ID. */
numbersRouter.get('/admin/numbers/:id/verify-caller-id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const n = await db.query.phoneNumbers.findFirst({ where: and(eq(phoneNumbers.id, String(req.params.id)), eq(phoneNumbers.agencyId, req.user.agencyId)) });
  if (!n) throw notFound('Number not found');
  res.json({ verified: twilioRest() ? (await verifiedCallerIds(true)).has(n.number) : false });
}));

/** Numbers available to buy (US/CA local), optionally by area code. */
numbersRouter.get('/admin/numbers/available', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Connect Twilio in Settings → Integrations to buy numbers.');
  const q = z.object({ areaCode: z.string().regex(/^\d{3}$/).optional(), contains: z.string().regex(/^[0-9*]{2,10}$/).optional(), country: z.enum(['US', 'CA']).default('US') }).parse(req.query);
  const found = await twilioClient().availablePhoneNumbers(q.country).local.list({ ...(q.areaCode ? { areaCode: Number(q.areaCode) } : {}), ...(q.contains ? { contains: q.contains } : {}), voiceEnabled: true, smsEnabled: true, limit: 20 });
  res.json(found.map((n) => ({ number: n.phoneNumber, friendly: n.friendlyName, locality: n.locality, region: n.region })));
}));

/** Buys a number in the Twilio account (billed by Twilio), connects it to the CRM and optionally assigns it. */
numbersRouter.post('/admin/numbers/buy', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Connect Twilio in Settings → Integrations to buy numbers.');
  const base = cfg.publicApiUrl();
  if (!/^https:\/\//.test(base)) throw badRequest('The app needs a public https:// address before buying numbers (Settings → Integrations → App address).');
  const b = z.object({ number: E164, label: z.string().max(80).optional(), userId: z.string().uuid().nullable().optional() }).parse(req.body);
  const bought = await twilioClient().incomingPhoneNumbers.create({ phoneNumber: b.number, friendlyName: b.label || undefined, voiceUrl: `${base}/webhooks/twilio/inbound`, voiceMethod: 'POST', ...(cfg.twilio().messagingServiceSid ? {} : { smsUrl: `${base}/webhooks/twilio/sms`, smsMethod: 'POST' }) });
  let warning: string | undefined;
  await connectToCrm(bought.sid).catch((e) => { warning = `Bought, but it could not be added to the Messaging Service: ${e.message}`; });
  const row = await db.transaction(async (tx) => {
    const [n] = await insertReturning(tx, phoneNumbers, { agencyId: req.user.agencyId, number: bought.phoneNumber, label: b.label || null, twilioSid: bought.sid });
    if (b.userId) await assign(tx, req.user.agencyId, n.id, b.userId);
    return n;
  });
  res.status(201).json({ id: row.id, number: row.number, warning });
}));

numbersRouter.patch('/admin/numbers/:id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ label: z.string().max(80).nullable().optional(), userId: z.string().uuid().nullable().optional() }).parse(req.body);
  const id = String(req.params.id);
  await db.transaction(async (tx) => {
    if (b.label !== undefined) {
      const [n] = await updateReturning(tx, phoneNumbers, { label: b.label || null }, and(eq(phoneNumbers.id, id), eq(phoneNumbers.agencyId, req.user.agencyId)));
      if (!n) throw notFound('Number not found');
    }
    if (b.userId !== undefined) await assign(tx, req.user.agencyId, id, b.userId);
  });
  res.json({ ok: true });
}));

/** Removes a number from the list. With ?release=true it is also released from Twilio (stops billing, can't be undone). */
numbersRouter.delete('/admin/numbers/:id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const n = await db.query.phoneNumbers.findFirst({ where: and(eq(phoneNumbers.id, String(req.params.id)), eq(phoneNumbers.agencyId, req.user.agencyId)) });
  if (!n) throw notFound('Number not found');
  if (req.query.release === 'true' && n.twilioSid) {
    if (!twilioRest()) throw badRequest('Twilio is not connected, so the number can’t be released.');
    await twilioClient().incomingPhoneNumbers(n.twilioSid).remove();
  }
  await db.transaction(async (tx) => {
    if (n.userId) await tx.update(users).set({ twilioNumber: null }).where(eq(users.id, n.userId));
    await tx.delete(phoneNumbers).where(eq(phoneNumbers.id, n.id));
  });
  res.json({ ok: true });
}));

/* ---------- Dial pad ---------- */

/** What happens if this user dials `phone`: an existing lead they can call, someone else's lead (blocked), or a new number. */
numbersRouter.get('/dialpad/lookup', ah<AuthedRequest>(async (req, res) => {
  const { phone } = z.object({ phone: z.string().min(3).max(40) }).parse(req.query);
  const e164 = toE164(phone);
  if (!e164) return res.json({ valid: false });
  const lead = await leadByPhone(e164, req.user.agencyId);
  if (!lead) return res.json({ valid: true, number: e164, lead: null });
  res.json({ valid: true, number: e164, lead });
}));

/* ---------- Spam-likely protection ---------- */

/**
 * Number reputation: per number, outbound calls and answer rate (last 7 days) — a sudden drop in answers is the
 * usual sign a number is being labelled "Spam likely" — plus the Twilio caller-trust registrations that prevent it.
 */
numbersRouter.get('/admin/numbers/health', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const stats = await rowsOf<{ number: string; calls: number; answered: number; short: number; today: number }>(db, sql`
    select pn.number,
      count(lc.id) as calls,
      cast(coalesce(sum(case when lc.answered_at is not null then 1 else 0 end),0) as signed) as answered,
      cast(coalesce(sum(case when lc.answered_at is not null and timestampdiff(second, lc.answered_at, lc.ended_at) < 10 then 1 else 0 end),0) as signed) as short,
      cast(coalesce(sum(case when lc.created_at > now() - interval 1 day then 1 else 0 end),0) as signed) as today
    from phone_numbers pn
    left join live_calls lc on lc.agent_id = pn.user_id and lc.direction = 'out' and lc.created_at > now() - interval 7 day
    where pn.agency_id = ${req.user.agencyId}
    group by pn.number`);
  const numbers = stats.map((r) => {
    const rate = r.calls ? Math.round((r.answered / r.calls) * 100) : null;
    const flags: string[] = [];
    if (r.calls >= 30 && rate !== null && rate < 12) flags.push('Very few calls are answered. The number may be labelled “Spam likely”. Register it (below) and rest it for a few days, or swap in another number.');
    if (r.today > 150) flags.push('More than 150 calls today from one number. Carriers flag heavy use; spread calls across more numbers.');
    if (r.answered >= 10 && r.short / r.answered > 0.5) flags.push('Most answered calls end within 10 seconds, a pattern carriers treat as spam.');
    return { number: r.number, calls7d: r.calls, answered7d: r.answered, answerRate: rate, callsToday: r.today, status: flags.length ? 'warning' : 'ok', flags };
  });

  // Twilio Trust Hub registrations (business profile, SHAKEN/STIR, CNAM caller name, Voice Integrity).
  let trust: { item: string; status: string }[] | null = null;
  if (twilioRest()) {
    try {
      const c = twilioClient();
      const profiles = await c.trusthub.v1.customerProfiles.list({ limit: 20 });
      const products = await c.trusthub.v1.trustProducts.list({ limit: 50 });
      const find = (re: RegExp) => products.find((p) => re.test(`${p.friendlyName} ${p.policySid === 'RN7a97559effdf62d00f4298208492a5ea' ? 'shaken' : p.policySid === 'RNf3db3cd1fe25fcfd3c3ded065c8fea53' ? 'cnam' : p.policySid}`))?.status ?? 'not started';
      trust = [
        { item: 'Business profile (Trust Hub)', status: profiles[0]?.status ?? 'not started' },
        { item: 'SHAKEN/STIR (calls show as verified)', status: find(/shaken|stir/i) },
        { item: 'Caller name (CNAM)', status: find(/cnam/i) },
        { item: 'Voice Integrity (spam remediation)', status: find(/integrity/i) },
      ];
    } catch (e) { trust = [{ item: 'Trust Hub', status: `could not read: ${e instanceof Error ? e.message : e}` }]; }
  }
  // Where Twilio sends each number's incoming calls: Bliss (phone menu / agent's line) or somewhere else.
  let routing: { number: string; reachesBliss: boolean; voiceUrl: string | null }[] | null = null;
  if (twilioRest()) {
    try {
      const all = await twilioClient().incomingPhoneNumbers.list({ limit: 500 });
      const mine = new Set(stats.map((r) => r.number));
      routing = all.filter((p) => mine.has(p.phoneNumber)).map((p) => ({ number: p.phoneNumber, reachesBliss: /\/webhooks\/twilio\/inbound/.test(p.voiceUrl ?? ''), voiceUrl: p.voiceUrl || (p.voiceApplicationSid ? `app ${p.voiceApplicationSid}` : p.trunkSid ? `trunk ${p.trunkSid}` : null) }));
    } catch { routing = null; }
  }
  res.json({ numbers, trust, routing });
}));

/** Looks for Bliss numbers that aren't in the connected Twilio account in its sub-accounts (read-only). */
numbersRouter.get('/admin/numbers/elsewhere', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Twilio is not connected');
  const c = twilioClient();
  const main = cfg.twilio().accountSid!;
  const mine = new Set((await c.incomingPhoneNumbers.list({ limit: 500 })).map((p) => p.phoneNumber));
  const bliss = await db.select({ number: phoneNumbers.number }).from(phoneNumbers).where(eq(phoneNumbers.agencyId, req.user.agencyId));
  const userNums = (await db.select({ number: users.twilioNumber }).from(users).where(eq(users.agencyId, req.user.agencyId))).map((u) => u.number).filter((x): x is string => !!x);
  const missing = [...new Set([...bliss.map((b) => b.number), ...userNums])].filter((n) => !mine.has(n));
  const accounts = await c.api.v2010.accounts.list({ limit: 100 }).catch(() => []);
  const found: { number: string; accountSid: string; accountName: string; sid: string }[] = [];
  for (const a of accounts.filter((x) => x.sid !== main)) {
    const nums = await c.api.v2010.accounts(a.sid).incomingPhoneNumbers.list({ limit: 500 }).catch(() => []);
    for (const n of nums) if (missing.includes(n.phoneNumber)) found.push({ number: n.phoneNumber, accountSid: a.sid, accountName: a.friendlyName, sid: n.sid });
  }
  res.json({ missing, subaccounts: accounts.filter((x) => x.sid !== main).map((a) => ({ sid: a.sid, name: a.friendlyName, status: a.status })), found });
}));

/** Moves a number from a sub-account into the connected (main) Twilio account. */
numbersRouter.post('/admin/numbers/elsewhere/move', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Twilio is not connected');
  const b = z.object({ accountSid: z.string().regex(/^AC[0-9a-f]{32}$/), sid: z.string().regex(/^PN[0-9a-f]{32}$/) }).parse(req.body);
  const c = twilioClient();
  const main = cfg.twilio().accountSid!;
  const moved = await c.api.v2010.accounts(b.accountSid).incomingPhoneNumbers(b.sid).update({ accountSid: main });
  await db.update(phoneNumbers).set({ twilioSid: moved.sid }).where(and(eq(phoneNumbers.agencyId, req.user.agencyId), eq(phoneNumbers.number, moved.phoneNumber)));
  res.json({ ok: true, number: moved.phoneNumber, sid: moved.sid });
}));

/** Read-only call diagnosis: Twilio's own record of each leg of recent outbound calls (who hung up, SIP codes, timings). */
numbersRouter.get('/admin/calls/diagnose', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Twilio is not connected');
  const f = z.object({ ids: z.string().max(4000) }).parse(req.query);
  const ids = f.ids.split(',').filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 40);
  const c = twilioClient();
  const rows = ids.length ? await db.select().from(liveCalls).where(and(eq(liveCalls.agencyId, req.user.agencyId), inArray(liveCalls.id, ids))) : [];
  const leg = async (sid: string | null) => {
    if (!sid || !/^CA/.test(sid)) return null;
    const call = await c.calls(sid).fetch().then((x) => ({ status: x.status, start: x.startTime, end: x.endTime, duration: x.duration, answeredBy: x.answeredBy, from: x.from, to: x.to })).catch((e) => ({ error: String(e?.message ?? e) }));
    const sum = await c.insights.v1.calls(sid).summary().fetch().then((x) => ({ callState: x.callState, disconnectedBy: x.properties?.disconnected_by, lastSip: x.properties?.last_sip_response_num, pdd: x.properties?.pdd_ms, queueTime: x.properties?.queue_time, answeredBy: x.answeredBy, tags: x.tags, sdk: x.sdkEdge ? { warnings: x.sdkEdge?.metrics?.inbound?.tags ?? null, disconnect: x.sdkEdge?.properties?.disconnected_by ?? null } : null, carrier: x.carrierEdge?.properties ?? null })).catch((e) => ({ error: String(e?.message ?? e).slice(0, 120) }));
    return { call, sum };
  };
  const out = [];
  for (const r of rows) out.push({ id: r.id, createdAt: r.createdAt, answeredAt: r.answeredAt, endedAt: r.endedAt, endReason: r.endReason, agent: await leg(r.agentCallSid), customer: await leg(r.customerCallSid) });
  res.json(out);
}));

/** Trust Hub: what's registered, read-only. */
numbersRouter.get('/admin/trust', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Twilio is not connected');
  const sids = (await db.select({ sid: phoneNumbers.twilioSid }).from(phoneNumbers).where(eq(phoneNumbers.agencyId, req.user.agencyId))).map((r) => r.sid).filter((x): x is string => !!x);
  const mine = new Set((await twilioClient().incomingPhoneNumbers.list({ limit: 500 })).map((p) => p.sid));
  res.json(await trustOverview(sids.filter((s) => mine.has(s))));
}));

/** Trust Hub: prepare (and with submit=true, send for review) SHAKEN/STIR or CNAM for the agency's Twilio numbers. */
numbersRouter.post('/admin/trust/:kind', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!twilioRest()) throw badRequest('Twilio is not connected');
  const kind = z.enum(['shaken', 'cnam']).parse(req.params.kind);
  const body = z.object({ submit: z.boolean().default(false), displayName: z.string().max(15).optional() }).parse(req.body ?? {});
  const sids = (await db.select({ sid: phoneNumbers.twilioSid }).from(phoneNumbers).where(eq(phoneNumbers.agencyId, req.user.agencyId))).map((r) => r.sid).filter((x): x is string => !!x);
  const mine = new Set((await twilioClient().incomingPhoneNumbers.list({ limit: 500 })).map((p) => p.sid));
  try {
    res.json(await registerTrust(kind, sids.filter((s) => mine.has(s)), body));
  } catch (e) { throw badRequest(e instanceof Error ? e.message : String(e)); }
}));

/** Points one number's incoming calls at Bliss (phone menu / agent line). Texts are left as they are. */
numbersRouter.post('/admin/numbers/:id/route-calls', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const n = await db.query.phoneNumbers.findFirst({ where: and(eq(phoneNumbers.id, String(req.params.id)), eq(phoneNumbers.agencyId, req.user.agencyId)) });
  if (!n) throw notFound('Number not found');
  if (!twilioRest() || !n.twilioSid) throw badRequest('This number is not in the connected Twilio account');
  const base = cfg.publicApiUrl();
  if (!/^https:\/\//.test(base)) throw badRequest('Bliss needs its public https address to receive calls');
  const before = await twilioClient().incomingPhoneNumbers(n.twilioSid).fetch();
  await twilioClient().incomingPhoneNumbers(n.twilioSid).update({ voiceUrl: `${base}/webhooks/twilio/inbound`, voiceMethod: 'POST', ...(before.voiceApplicationSid ? { voiceApplicationSid: '' } : {}) });
  console.log(`calls for ${n.number} now go to Bliss (was ${before.voiceUrl || before.voiceApplicationSid || 'not set'})`);
  res.json({ ok: true, was: before.voiceUrl || (before.voiceApplicationSid ? `app ${before.voiceApplicationSid}` : null) });
}));
