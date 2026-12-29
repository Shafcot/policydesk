// Live calls (admin monitoring), transfers, voicemails and speed-dial contacts.
import { Router } from 'express';
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { calls, leads, liveCalls, speedDialContacts, users, voicemails } from '../db/schema.js';
import { ah, badRequest, forbidden, notFound } from '../lib/http.js';
import { isManager, type AuthedRequest } from '../middleware/auth.js';
import { cancelTransfer, completeTransfer, dropVoicemail, holdCustomer, sendCallDigits, startTransfer } from '../integrations/callflow.js';
import { toE164 } from '../integrations/phone.js';
import { signPath } from '../integrations/signed.js';
import { insertReturning } from '../db/helpers.js';
import { enabled } from '../integrations/settings.js';

export const callsRouter = Router();

/** Calls ringing or in progress right now (Super Admin: listen in / whisper). */
callsRouter.get('/calls/live', ah<AuthedRequest>(async (req, res) => {
  const rows = await db.select({ c: liveCalls, agentName: users.name, firstName: leads.firstName, lastName: leads.lastName })
    .from(liveCalls).leftJoin(users, eq(liveCalls.agentId, users.id)).leftJoin(leads, eq(liveCalls.leadId, leads.id))
    .where(and(eq(liveCalls.agencyId, req.user.agencyId), inArray(liveCalls.status, ['ringing', 'active']), gt(liveCalls.createdAt, new Date(Date.now() - 4 * 3600_000)))).orderBy(liveCalls.createdAt);
  res.json({ voice: enabled.voice(), calls: rows.map(({ c, agentName, firstName, lastName }) => ({
    id: c.id, direction: c.direction, status: c.status, agentId: c.agentId, agentName, leadId: c.leadId,
    leadName: firstName ? `${firstName} ${lastName}` : null, number: c.customerNumber, answeredAt: c.answeredAt, createdAt: c.createdAt,
    transfer: c.transfer ? { mode: c.transfer.mode, label: c.transfer.label, state: c.transfer.state } : null,
  })) });
}));

/** The state of the caller's own call, looked up by its live-call id or the browser leg's CallSid. The call screen
 *  asks this every second or two while a call is going, so it stays right even if a live update is missed. */
callsRouter.get('/calls/live/state', ah<AuthedRequest>(async (req, res) => {
  const q = z.object({ id: z.string().uuid().optional(), sid: z.string().max(64).optional() }).refine((x) => x.id || x.sid).parse(req.query);
  const c = await db.query.liveCalls.findFirst({ where: and(eq(liveCalls.agencyId, req.user.agencyId), q.id ? eq(liveCalls.id, q.id) : eq(liveCalls.agentCallSid, q.sid!)) });
  if (!c) return res.json(null);
  const handedOff = c.agentId !== req.user.id; // a transfer moved the call to someone else
  res.json({
    id: c.id, status: c.status, answeredAt: c.answeredAt, endReason: c.endReason, handedOff,
    agentCallSid: c.agentCallSid, transfer: c.transfer ? { mode: c.transfer.mode, label: c.transfer.label, state: c.transfer.state } : null,
  });
}));

const mine = async (req: AuthedRequest, id: string) => {
  const c = await db.query.liveCalls.findFirst({ where: and(eq(liveCalls.id, id), eq(liveCalls.agencyId, req.user.agencyId)) });
  if (!c || c.status === 'ended') throw notFound('This call has ended');
  if (c.agentId !== req.user.id && req.user.role !== 'admin') throw forbidden('This isn’t your call');
  return c;
};

/** Who an agent can transfer to: teammates (with status) and shared speed-dial contacts. */
callsRouter.get('/calls/transfer-targets', ah<AuthedRequest>(async (req, res) => {
  const team = await db.query.users.findMany({ where: and(eq(users.agencyId, req.user.agencyId), eq(users.active, true)) });
  const contacts = await db.query.speedDialContacts.findMany({ where: and(eq(speedDialContacts.agencyId, req.user.agencyId), or(eq(speedDialContacts.shared, true), eq(speedDialContacts.userId, req.user.id))) });
  res.json({
    users: team.filter((u) => u.id !== req.user.id && !u.inviteToken).map((u) => ({ id: u.id, name: u.name, role: u.role, status: u.status, care: u.care })),
    contacts: contacts.map((c) => ({ id: c.id, name: c.name, phone: c.phone })),
  });
}));

callsRouter.post('/calls/live/:id/transfer', ah<AuthedRequest>(async (req, res) => {
  const c = await mine(req, String(req.params.id));
  if (c.status !== 'active') throw badRequest('You can transfer once the call is connected');
  if (c.transfer) throw badRequest('A transfer is already in progress');
  const b = z.object({ mode: z.enum(['warm', 'blind', 'add']), userId: z.string().uuid().optional(), number: z.string().max(40).optional() }).refine((x) => x.userId || x.number, 'Pick who to transfer to').parse(req.body);
  if (b.number && !toE164(b.number)) throw badRequest('That phone number isn’t valid');
  try { const t = await startTransfer(c, req.user, b); res.json({ transfer: t.transfer }); }
  catch (e) { throw badRequest(e instanceof Error ? e.message : 'Transfer failed'); }
}));
callsRouter.post('/calls/live/:id/transfer/complete', ah<AuthedRequest>(async (req, res) => {
  const c = await mine(req, String(req.params.id));
  try { await completeTransfer(c); res.json({ ok: true }); } catch (e) { throw badRequest(e instanceof Error ? e.message : 'Could not complete the transfer'); }
}));
callsRouter.post('/calls/live/:id/transfer/cancel', ah<AuthedRequest>(async (req, res) => {
  await cancelTransfer(await mine(req, String(req.params.id)));
  res.json({ ok: true });
}));

callsRouter.post('/calls/live/:id/hold', ah<AuthedRequest>(async (req, res) => {
  const c = await mine(req, String(req.params.id));
  const { hold } = z.object({ hold: z.boolean() }).parse(req.body);
  try { await holdCustomer(c, hold); res.json({ hold }); } catch (e) { throw badRequest(e instanceof Error ? e.message : 'Could not change hold'); }
}));
/** Keypad presses during a call (phone menus), played into the customer's side of the call. */
callsRouter.post('/calls/live/:id/digits', ah<AuthedRequest>(async (req, res) => {
  const c = await mine(req, String(req.params.id));
  const { digits } = z.object({ digits: z.string().regex(/^[0-9*#]{1,20}$/) }).parse(req.body);
  try { await sendCallDigits(c, digits); res.json({ ok: true }); } catch (e) { throw badRequest(e instanceof Error ? e.message : 'Could not send the keys'); }
}));
callsRouter.post('/calls/live/:id/voicemail', ah<AuthedRequest>(async (req, res) => {
  const c = await mine(req, String(req.params.id));
  try { await dropVoicemail(c); res.json({ ok: true }); } catch (e) { throw badRequest(e instanceof Error ? e.message : 'Could not leave the voicemail'); }
}));

/* ---------- missed calls ---------- */

/** Incoming calls nobody answered in the last 30 days, newest first, with whether anyone has called the number back since. */
callsRouter.get('/calls/missed', ah<AuthedRequest>(async (req, res) => {
  const since = new Date(Date.now() - 30 * 864e5);
  const rows = await db.select({ c: liveCalls, firstName: leads.firstName, lastName: leads.lastName, userName: users.name }).from(liveCalls)
    .leftJoin(leads, eq(liveCalls.leadId, leads.id)).leftJoin(users, eq(liveCalls.agentId, users.id))
    .where(and(eq(liveCalls.agencyId, req.user.agencyId), eq(liveCalls.direction, 'in'), eq(liveCalls.status, 'ended'), isNull(liveCalls.answeredAt), gte(liveCalls.createdAt, since)))
    .orderBy(desc(liveCalls.createdAt)).limit(100);
  const backs = rows.length ? await db.select({ n: liveCalls.customerNumber, at: liveCalls.createdAt }).from(liveCalls)
    .where(and(eq(liveCalls.agencyId, req.user.agencyId), eq(liveCalls.direction, 'out'), gte(liveCalls.createdAt, since), inArray(liveCalls.customerNumber, [...new Set(rows.map((r) => r.c.customerNumber))]))) : [];
  res.json(rows.map(({ c, firstName, lastName, userName }) => ({
    id: c.id, fromNumber: c.customerNumber, leadId: c.leadId, leadName: firstName ? `${firstName} ${lastName}`.trim() : null,
    userName, reason: c.endReason, at: c.createdAt,
    calledBack: backs.some((b) => b.n === c.customerNumber && b.at > c.createdAt),
  })));
}));

/* ---------- call log ---------- */

/**
 * Every Bliss call (inbound and outbound), newest first, 50 a page. Search by customer name or phone number,
 * filter by agent, direction and whether it was answered. The result logged for the call is shown when there is one.
 */
callsRouter.get('/calls/log', ah<AuthedRequest>(async (req, res) => {
  const f = z.object({
    q: z.string().max(120).optional(), agent: z.string().uuid().optional(),
    type: z.enum(['in_answered', 'in_missed', 'out_answered', 'out_unanswered']).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
  }).parse(req.query);
  const where = [eq(liveCalls.agencyId, req.user.agencyId), or(eq(liveCalls.status, 'ended'), lt(liveCalls.createdAt, new Date(Date.now() - 4 * 3600e3)))];
  if (f.agent) where.push(eq(liveCalls.agentId, f.agent));
  if (f.type) {
    const [dir, kind] = f.type.split('_');
    where.push(eq(liveCalls.direction, dir), kind === 'answered' ? isNotNull(liveCalls.answeredAt) : isNull(liveCalls.answeredAt));
  }
  const q = f.q?.trim();
  if (q) {
    const digits = q.replace(/\D/g, '');
    const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
    const nameHit = and(...words.map((w) => sql`lower(concat_ws(' ', ${leads.firstName}, ${leads.lastName})) like ${`%${w}%`}`));
    where.push(digits.length >= 3 ? or(sql`${liveCalls.customerNumber} like ${`%${digits.slice(-10)}%`}`, nameHit)! : nameHit!);
  }
  const PER = 50;
  const w = and(...where);
  const [[{ n }], rows] = await Promise.all([
    db.select({ n: sql<number>`count(*)` }).from(liveCalls).leftJoin(leads, eq(liveCalls.leadId, leads.id)).where(w),
    db.select({ c: liveCalls, firstName: leads.firstName, lastName: leads.lastName, agentName: users.name }).from(liveCalls)
      .leftJoin(leads, eq(liveCalls.leadId, leads.id)).leftJoin(users, eq(liveCalls.agentId, users.id))
      .where(w).orderBy(desc(liveCalls.createdAt)).limit(PER).offset((f.page - 1) * PER),
  ]);
  const sids = [...new Set(rows.map((r) => r.c.logCallSid).filter((x): x is string => !!x))];
  const logged = sids.length ? await db.select({ sid: calls.twilioSid, result: calls.result }).from(calls).where(inArray(calls.twilioSid, sids)) : [];
  const resultOf = new Map(logged.map((r) => [r.sid, r.result]));
  res.json({
    total: Number(n), page: f.page, perPage: PER,
    rows: rows.map(({ c, firstName, lastName, agentName }) => ({
      id: c.id, at: c.createdAt, direction: c.direction, number: c.customerNumber, leadId: c.leadId,
      leadName: firstName ? `${firstName} ${lastName ?? ''}`.trim() : null, agentId: c.agentId, agentName,
      answered: !!c.answeredAt,
      durationSec: c.answeredAt ? Math.max(0, Math.round(((c.endedAt ?? c.answeredAt).getTime() - c.answeredAt.getTime()) / 1000)) : 0,
      reason: c.endReason, result: c.logCallSid ? resultOf.get(c.logCallSid) ?? null : null,
    })),
  });
}));

/* ---------- voicemails ---------- */

callsRouter.get('/voicemails', ah<AuthedRequest>(async (req, res) => {
  const scope = isManager(req.user) ? or(eq(voicemails.userId, req.user.id), isNull(voicemails.userId), eq(voicemails.agencyId, req.user.agencyId)) : eq(voicemails.userId, req.user.id);
  const rows = await db.select({ v: voicemails, firstName: leads.firstName, lastName: leads.lastName, userName: users.name }).from(voicemails)
    .leftJoin(leads, eq(voicemails.leadId, leads.id)).leftJoin(users, eq(voicemails.userId, users.id))
    .where(and(eq(voicemails.agencyId, req.user.agencyId), scope)).orderBy(desc(voicemails.createdAt)).limit(50);
  res.json(rows.map(({ v, firstName, lastName, userName }) => ({ ...v, recordingUrl: undefined, leadName: firstName ? `${firstName} ${lastName}` : null, userName, audio: signPath(`/media/voicemails/${v.id}`, 0) })));
}));
callsRouter.patch('/voicemails/:id', ah<AuthedRequest>(async (req, res) => {
  const v = await db.query.voicemails.findFirst({ where: and(eq(voicemails.id, String(req.params.id)), eq(voicemails.agencyId, req.user.agencyId)) });
  if (!v) throw notFound('Voicemail not found');
  await db.update(voicemails).set({ heardAt: new Date() }).where(eq(voicemails.id, v.id));
  res.json({ ok: true });
}));

/* ---------- speed-dial contacts (carrier lines etc.) ---------- */

callsRouter.get('/speed-dial/contacts', ah<AuthedRequest>(async (req, res) => {
  res.json(await db.query.speedDialContacts.findMany({ where: and(eq(speedDialContacts.agencyId, req.user.agencyId), or(eq(speedDialContacts.shared, true), eq(speedDialContacts.userId, req.user.id))), orderBy: speedDialContacts.name }));
}));
callsRouter.post('/speed-dial/contacts', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ name: z.string().min(1).max(120), phone: z.string().min(3).max(40), note: z.string().max(200).optional(), shared: z.boolean().default(false) }).parse(req.body);
  const phone = toE164(b.phone);
  if (!phone) throw badRequest('Enter a valid phone number');
  const [c] = await insertReturning(db, speedDialContacts, { agencyId: req.user.agencyId, userId: req.user.id, name: b.name, phone, note: b.note || null, shared: b.shared });
  res.status(201).json(c);
}));
callsRouter.delete('/speed-dial/contacts/:id', ah<AuthedRequest>(async (req, res) => {
  const c = await db.query.speedDialContacts.findFirst({ where: and(eq(speedDialContacts.id, String(req.params.id)), eq(speedDialContacts.agencyId, req.user.agencyId)) });
  if (!c) throw notFound('Contact not found');
  if (c.userId !== req.user.id && req.user.role !== 'admin') throw forbidden('You can only remove your own contacts');
  await db.delete(speedDialContacts).where(eq(speedDialContacts.id, c.id));
  res.json({ ok: true });
}));
