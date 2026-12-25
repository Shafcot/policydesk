// Dialer (speed dial, favorites), calendar and inbox endpoints.
import { createOnce } from '../services/dedupe.js';
import { Router } from 'express';
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { appointments, calls, favorites, leads, messages, notes, templates, users } from '../db/schema.js';
import { CARRIERS, lineType } from '../domain.js';
import { toE164 } from '../integrations/phone.js';
import { ah, badRequest, forbidden, notFound } from '../lib/http.js';
import { checkHoursAndLimits } from '../lib/checks.js';
import { isManager, requireAdmin, type AuthedRequest } from '../middleware/auth.js';
import { getSettings, notify } from '../services/rules.js';
import { fire, stopRuns } from '../services/automation.js';
import { queueMessage } from '../services/messaging.js';
import { insertReturning, updateReturning, rowsOf } from '../db/helpers.js';
import { getVisibleLead, viewScope } from '../services/scope.js';

export const workRouter = Router();

/* ---------- speed dial ---------- */

/** Top 20 most-called contacts for this user + their favorites (SOW 3). */
workRouter.get('/speed-dial', ah<AuthedRequest>(async (req, res) => {
  const counts = db.select({ leadId: calls.leadId, n: sql<number>`count(*)`.as('n') })
    .from(calls).where(eq(calls.userId, req.user.id)).groupBy(calls.leadId).as('counts');
  const top = await db.select({ lead: leads, n: counts.n }).from(counts).innerJoin(leads, eq(leads.id, counts.leadId))
    .where(viewScope(req.user)).orderBy(desc(counts.n)).limit(20);
  const favs = await db.select({ lead: leads }).from(favorites).innerJoin(leads, eq(leads.id, favorites.leadId))
    .where(and(eq(favorites.userId, req.user.id), viewScope(req.user)));
  const favIds = new Set(favs.map((f) => f.lead.id));
  const shape = (l: typeof leads.$inferSelect, n = 0) => ({ id: l.id, firstName: l.firstName, lastName: l.lastName, phone: l.phone, stage: l.stage, calls: n, favorite: favIds.has(l.id) });
  res.json({
    favorites: favs.map((f) => shape(f.lead, top.find((t) => t.lead.id === f.lead.id)?.n ?? 0)),
    top: top.filter((t) => !favIds.has(t.lead.id)).map((t) => shape(t.lead, t.n)),
  });
}));

workRouter.put('/favorites/:leadId', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.leadId));
  await db.insert(favorites).ignore().values({ userId: req.user.id, leadId: lead.id });
  res.json({ ok: true });
}));
workRouter.delete('/favorites/:leadId', ah<AuthedRequest>(async (req, res) => {
  await db.delete(favorites).where(and(eq(favorites.userId, req.user.id), eq(favorites.leadId, String(req.params.leadId))));
  res.json({ ok: true });
}));

/* ---------- calendar ---------- */

workRouter.get('/appointments', ah<AuthedRequest>(async (req, res) => {
  const q = z.object({ from: z.string().datetime(), to: z.string().datetime(), agent: z.string().uuid().optional() }).parse(req.query);
  const who = isManager(req.user) ? (q.agent ? [eq(appointments.userId, q.agent)] : []) : [eq(appointments.userId, req.user.id)];
  const rows = await db.select({ a: appointments, firstName: leads.firstName, lastName: leads.lastName, line: leads.line, agentName: users.name })
    .from(appointments).innerJoin(leads, eq(appointments.leadId, leads.id)).innerJoin(users, eq(appointments.userId, users.id))
    .where(and(eq(leads.agencyId, req.user.agencyId), gte(appointments.startsAt, new Date(q.from)), lt(appointments.startsAt, new Date(q.to)), ...who))
    .orderBy(asc(appointments.startsAt));
  res.json(rows.map((r) => ({ ...r.a, leadName: `${r.firstName} ${r.lastName}`, line: r.line, agentName: r.agentName })));
}));

workRouter.post('/appointments', ah<AuthedRequest>(async (req, res) => {
  const body = z.object({ leadId: z.string().uuid(), startsAt: z.string().datetime(), type: z.string().min(1).max(40), durationMin: z.number().int().min(5).max(480).default(30), remindCustomer: z.boolean().default(false) }).parse(req.body);
  const lead = await getVisibleLead(req.user, body.leadId);
  const userId = lead.agentId ?? req.user.id;
  const [a] = await insertReturning(db, appointments, { leadId: lead.id, userId, startsAt: new Date(body.startsAt), type: body.type, durationMin: body.durationMin, remindCustomer: body.remindCustomer });
  if (body.type === 'Call-back') await db.update(leads).set({ callbackRequested: true, followUpAt: new Date(body.startsAt), updatedAt: new Date() }).where(eq(leads.id, lead.id));
  await stopRuns(db, lead.id, 'booking'); // booking stops automations set to stop on booking (SOW 4)
  await notify(db, { agencyId: lead.agencyId, userId, kind: 'book', text: `Appointment booked: ${lead.firstName} ${lead.lastName} · ${body.type}`, leadId: lead.id });
  res.status(201).json(a);
}));

workRouter.patch('/appointments/:id', ah<AuthedRequest>(async (req, res) => {
  // Status (done / no-show / cancelled) and edits: new time, type, length or agent.
  const b = z.object({
    status: z.enum(['done', 'noshow', 'cancelled', 'scheduled']).optional(),
    startsAt: z.string().datetime().optional(), type: z.string().trim().min(1).max(40).optional(),
    durationMin: z.number().int().min(5).max(480).optional(), userId: z.string().uuid().optional(), remindCustomer: z.boolean().optional(),
  }).parse(req.body);
  const appt = await db.query.appointments.findFirst({ where: eq(appointments.id, String(req.params.id)) });
  if (!appt) throw notFound('Appointment not found');
  const lead = await getVisibleLead(req.user, appt.leadId);
  if (!isManager(req.user) && appt.userId !== req.user.id) throw forbidden();
  if (b.userId && b.userId !== appt.userId) {
    const u = await db.query.users.findFirst({ where: and(eq(users.id, b.userId), eq(users.agencyId, req.user.agencyId), eq(users.active, true)) });
    if (!u) throw badRequest('That teammate wasn’t found');
  }
  const moved = b.startsAt && new Date(b.startsAt).getTime() !== appt.startsAt.getTime();
  const status = b.status;
  await db.update(appointments).set({
    ...(status ? { status } : {}), ...(b.type ? { type: b.type } : {}), ...(b.durationMin ? { durationMin: b.durationMin } : {}), ...(b.userId ? { userId: b.userId } : {}), ...(b.remindCustomer !== undefined ? { remindCustomer: b.remindCustomer } : {}),
    // A new time gets its own reminder.
    ...(moved ? { startsAt: new Date(b.startsAt!), remindedAt: null } : {}), updatedAt: new Date(),
  }).where(eq(appointments.id, appt.id));
  // A call-back's time is also the lead's follow-up time.
  if ((b.type ?? appt.type) === 'Call-back' && (moved || b.type === 'Call-back') && status !== 'cancelled') await db.update(leads).set({ followUpAt: new Date(b.startsAt ?? appt.startsAt), updatedAt: new Date() }).where(eq(leads.id, lead.id));
  if (status === 'noshow') {
    // SOW 6 missed appointment: the "Missed appointment" automation texts the lead to rebook and alerts agent + admin.
    const started = await fire(db, 'missed_appointment', { agencyId: lead.agencyId, leadId: lead.id });
    if (!started.length) await notify(db, { agencyId: lead.agencyId, userId: appt.userId, kind: 'bad', text: `Missed appointment: ${lead.firstName} ${lead.lastName}`, leadId: lead.id });
  }
  res.json({ ok: true });
}));

/** Agents set their own working hours and days off. */
workRouter.patch('/users/me/hours', ah<AuthedRequest>(async (req, res) => {
  const T = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter a time like 08:30');
  const body = z.object({ hoursStart: T.optional(), hoursEnd: T.optional(), daysOff: z.array(z.enum(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])).optional() }).parse(req.body);
  checkHoursAndLimits({ hoursStart: body.hoursStart ?? req.user.hoursStart, hoursEnd: body.hoursEnd ?? req.user.hoursEnd });
  const [u] = await updateReturning(db, users, body, eq(users.id, req.user.id));
  res.json({ hoursStart: u.hoursStart, hoursEnd: u.hoursEnd, daysOff: u.daysOff });
}));

/* ---------- inbox ---------- */

/** max(created_at) can come back as a bare 'YYYY-MM-DD hh:mm:ss' string (MariaDB). Stored times are UTC, so say so. */
const utcIso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === 'string' && /^\d{4}-\d\d-\d\d \d/.test(v) ? new Date(`${v.replace(' ', 'T')}Z`).toISOString() : v);

workRouter.get('/inbox', ah<AuthedRequest>(async (req, res) => {
  const last = db.select({
    leadId: messages.leadId,
    lastAt: sql<string>`max(${messages.createdAt})`.as('last_at'),
    unread: sql<number>`cast(coalesce(sum(case when ${messages.direction} = 'in' and ${messages.readAt} is null then 1 else 0 end),0) as signed)`.as('unread'),
    sms: sql<number>`cast(coalesce(sum(case when ${messages.channel} = 'sms' then 1 else 0 end),0) as signed)`.as('sms_n'),
    email: sql<number>`cast(coalesce(sum(case when ${messages.channel} = 'email' then 1 else 0 end),0) as signed)`.as('email_n'),
  }).from(messages).groupBy(messages.leadId).as('last');
  const rows = await db.select({ lead: leads, lastAt: last.lastAt, unread: last.unread, sms: last.sms, email: last.email })
    .from(last).innerJoin(leads, eq(leads.id, last.leadId)).where(viewScope(req.user)).orderBy(desc(last.lastAt)).limit(200);
  const ids = rows.map((r) => r.lead.id);
  const latest = ids.length
    // Newest message per lead (window function: MySQL 8 / MariaDB 10.2+).
    ? await rowsOf<{ leadId: string; channel: 'sms' | 'email'; direction: 'in' | 'out'; subject: string | null; body: string }>(db, sql`
        select lead_id as leadId, channel, direction, subject, body from (
          select m.*, row_number() over (partition by m.lead_id order by m.created_at desc) as rn
          from messages m where m.lead_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
        ) x where x.rn = 1`)
    : [];
  const byLead = new Map(latest.map((m) => [m.leadId, m]));
  res.json(rows.map((r) => ({
    leadId: r.lead.id, name: `${r.lead.firstName} ${r.lead.lastName}`, stage: r.lead.stage, phone: r.lead.phone, email: r.lead.email, optOut: r.lead.optOut,
    lastAt: utcIso(r.lastAt), unread: r.unread, sms: r.sms, email_count: r.email, last: byLead.get(r.lead.id) ?? null,
  })));
}));

workRouter.post('/leads/:id/read', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.id));
  await db.update(messages).set({ readAt: new Date() }).where(and(eq(messages.leadId, lead.id), eq(messages.direction, 'in'), isNull(messages.readAt)));
  res.json({ ok: true });
}));

/** Deletes one text or email from a conversation (Super Admin). */
workRouter.delete('/messages/:id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const m = await db.query.messages.findFirst({ where: eq(messages.id, String(req.params.id)) });
  if (!m) throw notFound('Message not found');
  if (m.leadId) await getVisibleLead(req.user, m.leadId);
  else if (req.user.role !== 'admin') throw forbidden('Only the Super Admin can delete this message');
  await db.delete(messages).where(eq(messages.id, m.id));
  res.json({ ok: true });
}));

/** Deletes one call entry from a lead's history (Super Admin). */
workRouter.delete('/calls/:id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const c = await db.query.calls.findFirst({ where: eq(calls.id, String(req.params.id)) });
  if (!c) throw notFound('Call not found');
  await getVisibleLead(req.user, c.leadId);
  await db.delete(calls).where(eq(calls.id, c.id));
  res.json({ ok: true });
}));

/** Text or email someone who isn't in Bliss yet (or find them if they are). New people are saved as a lead owned by the
 *  sender so replies land in the same conversation. No automations run for them. */
workRouter.post('/messages/direct', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({
    channel: z.enum(['sms', 'email']), to: z.string().trim().min(3).max(200),
    firstName: z.string().trim().max(80).optional(), lastName: z.string().trim().max(80).optional(),
    subject: z.string().max(240).optional(), body: z.string().min(1).max(5000),
  }).parse(req.body);
  const phone = b.channel === 'sms' ? toE164(b.to) : null;
  const email = b.channel === 'email' ? b.to.toLowerCase() : null;
  if (b.channel === 'sms' && !phone) throw badRequest('Enter a valid phone number');
  if (b.channel === 'email' && !z.string().email().safeParse(email).success) throw badRequest('Enter a valid email address');
  if (b.channel === 'email' && !b.subject?.trim()) throw badRequest('Add a subject');
  const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '').slice(-10);
  const pool = await db.select().from(leads).where(and(eq(leads.agencyId, req.user.agencyId),
    phone ? sql`${leads.phone} like ${`%${digits(phone).slice(-4)}`}` : eq(leads.email, email!)));
  let lead = pool.find((l) => (phone ? digits(l.phone) === digits(phone) : (l.email ?? '').toLowerCase() === email));
  if (!lead) {
    const name = [b.firstName, b.lastName].filter(Boolean).join(' ');
    ({ lead } = await createOnce(req.user.agencyId, phone, email, async () => {
      const [made] = await insertReturning(db, leads, {
        agencyId: req.user.agencyId, firstName: b.firstName || (phone ?? email!).slice(0, 80), lastName: b.lastName || '-',
        phone: phone ?? '', email, line: 'Auto', type: lineType('Auto'), source: 'Direct message', agentId: req.user.id,
      });
      await db.insert(notes).values({ leadId: made.id, userId: req.user.id, body: `Added when ${req.user.name} sent ${name || 'them'} a${b.channel === 'sms' ? ' text' : 'n email'}.` });
      return made;
    }));
  }
  if (lead.optOut) throw badRequest('This person opted out. Messages are blocked.');
  if (b.channel === 'sms' && lead.smsConsent === false) throw badRequest('This person didn’t agree to texts on the quote form. Call or email them instead.');
  if (b.channel === 'email' && !lead.email) [lead] = await updateReturning(db, leads, { email }, eq(leads.id, lead.id));
  const m = await queueMessage(db, { kind: 'lead', id: lead.id }, { channel: b.channel, subject: b.subject, body: b.body, userId: req.user.id });
  if (!m) throw badRequest('This person cannot receive that message');
  res.status(201).json({ leadId: lead.id, message: m });
}));

/** Send SMS/email. Stored as "queued" until Twilio/SendGrid are connected in Milestone 3. */
workRouter.post('/leads/:id/messages', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.id));
  const body = z.object({ channel: z.enum(['sms', 'email']), subject: z.string().max(240).optional(), body: z.string().min(1).max(5000) }).parse(req.body);
  if (lead.optOut) throw badRequest('This lead opted out. Messages are blocked.');
  if (body.channel === 'email' && !lead.email) throw badRequest('This lead has no email address');
  if (body.channel === 'sms' && lead.smsConsent === false) throw badRequest('This person didn’t agree to texts on the quote form. Call or email them instead.');
  const m = await queueMessage(db, { kind: 'lead', id: lead.id }, { channel: body.channel, subject: body.subject, body: body.body, userId: req.user.id });
  if (!m) throw badRequest('This lead cannot receive that message');
  res.status(201).json(m);
}));

workRouter.get('/templates', ah<AuthedRequest>(async (req, res) => {
  res.json(await db.select().from(templates).where(eq(templates.agencyId, req.user.agencyId)).orderBy(asc(templates.channel), asc(templates.name)));
}));

/** Settings the calendar and dialer need (non-sensitive subset visible to agents). */
workRouter.get('/settings/public', ah<AuthedRequest>(async (req, res) => {
  const st = await getSettings(req.user.agencyId);
  res.json({ dialerDelaySec: st.dialerDelaySec ?? 20, attemptsDay1: st.attemptsDay1, attemptsPerDay: st.attemptsPerDay, maxAttempts: st.maxAttempts, retryHours: st.retryHours, reminderMinutes: st.reminderMinutes, customFields: st.customFields, teamTargetVisible: st.teamTargetVisible, agentTargetsVisible: st.agentTargetsVisible, targetStartDay: st.targetStartDay, businessOpen: st.businessOpen, businessClose: st.businessClose, businessDays: st.businessDays, callScripts: st.callScripts, carriers: st.carriers.length ? st.carriers : [...CARRIERS] });
}));

