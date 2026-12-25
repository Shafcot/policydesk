// Automations, campaigns and tasks.
import { Router } from 'express';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { automationRuns, automations, campaigns, customers, leads, tasks } from '../db/schema.js';
import { ACTIONS, LINES, LOGGABLE_RESULTS, CONDITIONS, STAGES, TRIGGERS } from '../domain.js';
import { env } from '../config.js';
import { ah, badRequest, notFound } from '../lib/http.js';
import { isAdmin, requireAdmin, type AuthedRequest } from '../middleware/auth.js';
import { audienceFor, sendBroadcast } from '../services/campaigns.js';
import { isBusinessTime, localParts, nextBusinessTime } from '../services/hours.js';
import { receiveReply } from '../services/inbound.js';
import { getSettings } from '../services/rules.js';
import { insertReturning, updateReturning } from '../db/helpers.js';
import { getVisibleLead } from '../services/scope.js';

export const growthRouter = Router();

/** Agents work with their own automations/campaigns (and see the agency's); the Super Admin works with all of them. */
const mineOr = (u: AuthedRequest['user'], col: typeof automations.ownerId | typeof campaigns.ownerId) => (isAdmin(u) ? undefined : or(isNull(col), eq(col, u.id)));
const canEdit = (u: AuthedRequest['user'], ownerId: string | null) => isAdmin(u) || ownerId === u.id;
const ownedBy = (u: AuthedRequest['user']) => (isAdmin(u) ? null : u.id);

/* ---------- automations (admin) ---------- */

const StepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('wait'), amount: z.number().int().min(0).max(1000), unit: z.enum(['minutes', 'hours', 'days', 'weeks', 'months']) }),
  z.object({ type: z.literal('condition'), condition: z.enum(CONDITIONS) }),
  z.object({ type: z.literal('action'), action: z.enum(ACTIONS), templateId: z.string().uuid().nullable().optional(), stage: z.enum(STAGES).optional(), text: z.string().max(300).optional() }),
]);
/** MM-DD that exists on a calendar (02-29 allowed). */
const MonthDay = z.string().regex(/^\d\d-\d\d$/).refine((v) => { const [m, d] = v.split('-').map(Number); return m >= 1 && m <= 12 && d >= 1 && d <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]; }, 'Enter a real date (MM-DD)');

const AutomationIn = z.object({
  name: z.string().min(1).max(120),
  active: z.boolean(),
  trigger: z.enum(TRIGGERS),
  triggerConfig: z.object({ stages: z.array(z.enum(STAGES)).optional(), results: z.array(z.enum(LOGGABLE_RESULTS)).optional(), daysBefore: z.array(z.number().int().min(0).max(365)).optional(), days: z.number().int().min(1).max(365).optional(), sources: z.array(z.string().min(1).max(80)).max(50).optional() }),
  steps: z.array(StepSchema).max(200),
  stopOnReply: z.boolean(), stopOnBooking: z.boolean(), stopOnWonLost: z.boolean(), businessHoursOnly: z.boolean(),
});

growthRouter.get('/automations', ah<AuthedRequest>(async (req, res) => {
  const list = await db.query.automations.findMany({ where: and(eq(automations.agencyId, req.user.agencyId), mineOr(req.user, automations.ownerId)), orderBy: [asc(automations.createdAt), asc(automations.name)] });
  const stats = list.length ? await db.select({
    id: automationRuns.automationId,
    active: sql<number>`cast(coalesce(sum(case when ${automationRuns.status} = 'active' then 1 else 0 end),0) as signed)`,
    completed: sql<number>`cast(coalesce(sum(case when ${automationRuns.status} = 'completed' then 1 else 0 end),0) as signed)`,
    stopped: sql<number>`cast(coalesce(sum(case when ${automationRuns.status} = 'stopped' then 1 else 0 end),0) as signed)`,
  }).from(automationRuns).where(inArray(automationRuns.automationId, list.map((a) => a.id))).groupBy(automationRuns.automationId) : [];
  res.json(list.map((a) => ({ ...a, mine: !!a.ownerId && a.ownerId === req.user.id, editable: canEdit(req.user, a.ownerId), stats: stats.find((s) => s.id === a.id) ?? { active: 0, completed: 0, stopped: 0 } })));
}));

growthRouter.post('/automations', ah<AuthedRequest>(async (req, res) => {
  const b = AutomationIn.parse(req.body);
  const [a] = await insertReturning(db, automations, { ...b, agencyId: req.user.agencyId, ownerId: ownedBy(req.user) });
  res.status(201).json(a);
}));

/** Switches an automation on or off without re-sending its flow. Runs in progress wait while it's off. */
growthRouter.patch('/automations/:id', ah<AuthedRequest>(async (req, res) => {
  const { active } = z.object({ active: z.boolean() }).parse(req.body);
  const [a] = await updateReturning(db, automations, { active, updatedAt: new Date() }, and(eq(automations.id, String(req.params.id)), eq(automations.agencyId, req.user.agencyId), ...(isAdmin(req.user) ? [] : [eq(automations.ownerId, req.user.id)])));
  if (!a) throw notFound('Automation not found');
  // Off means off: take everyone out now, so switching it back on can't release a backlog.
  if (!active) await db.update(automationRuns).set({ status: 'stopped', stopReason: 'Automation switched off', updatedAt: new Date() }).where(and(eq(automationRuns.automationId, a.id), eq(automationRuns.status, 'active')));
  res.json(a);
}));

growthRouter.put('/automations/:id', ah<AuthedRequest>(async (req, res) => {
  const b = AutomationIn.parse(req.body);
  const [a] = await updateReturning(db, automations, { ...b, updatedAt: new Date() }, and(eq(automations.id, String(req.params.id)), eq(automations.agencyId, req.user.agencyId), ...(isAdmin(req.user) ? [] : [eq(automations.ownerId, req.user.id)])));
  if (!a) throw notFound('Automation not found');
  // Runs already past the end of a shortened flow finish on their next tick.
  res.json(a);
}));

growthRouter.delete('/automations/:id', ah<AuthedRequest>(async (req, res) => {
  await db.delete(automations).where(and(eq(automations.id, String(req.params.id)), eq(automations.agencyId, req.user.agencyId), ...(isAdmin(req.user) ? [] : [eq(automations.ownerId, req.user.id)])));
  res.json({ ok: true });
}));

growthRouter.get('/automations/:id/runs', ah<AuthedRequest>(async (req, res) => {
  const a = await db.query.automations.findFirst({ where: and(eq(automations.id, String(req.params.id)), eq(automations.agencyId, req.user.agencyId), mineOr(req.user, automations.ownerId)) });
  if (!a) throw notFound('Automation not found');
  const rows = await db.select({ r: automationRuns, first: leads.firstName, last: leads.lastName, customer: customers.name })
    .from(automationRuns).leftJoin(leads, eq(automationRuns.leadId, leads.id)).leftJoin(customers, eq(automationRuns.customerId, customers.id))
    .where(eq(automationRuns.automationId, a.id)).orderBy(desc(automationRuns.updatedAt)).limit(50);
  res.json(rows.map(({ r, first, last, customer }) => ({ ...r, contact: first ? `${first} ${last}` : customer ?? '—' })));
}));

/** Lead page: the flows this lead is in. */
growthRouter.get('/leads/:id/runs', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.id));
  const rows = await db.select({ r: automationRuns, name: automations.name }).from(automationRuns).innerJoin(automations, eq(automationRuns.automationId, automations.id))
    .where(eq(automationRuns.leadId, lead.id)).orderBy(desc(automationRuns.createdAt)).limit(20);
  res.json(rows.map(({ r, name }) => ({ id: r.id, name, status: r.status, stepIndex: r.stepIndex, nextRunAt: r.nextRunAt, stopReason: r.stopReason, log: r.log })));
}));

/* ---------- tasks ---------- */

growthRouter.get('/tasks', ah<AuthedRequest>(async (req, res) => {
  const mine = req.user.role === 'admin' ? or(eq(tasks.userId, req.user.id), isNull(tasks.userId)) : eq(tasks.userId, req.user.id);
  const rows = await db.select({ t: tasks, first: leads.firstName, last: leads.lastName, customer: customers.name }).from(tasks)
    .leftJoin(leads, eq(tasks.leadId, leads.id)).leftJoin(customers, eq(tasks.customerId, customers.id))
    .where(and(eq(tasks.agencyId, req.user.agencyId), mine, isNull(tasks.doneAt))).orderBy(asc(tasks.dueAt)).limit(50);
  res.json(rows.map(({ t, first, last, customer }) => ({ ...t, contact: first ? `${first} ${last}` : customer })));
}));
growthRouter.patch('/tasks/:id', ah<AuthedRequest>(async (req, res) => {
  const { done } = z.object({ done: z.boolean() }).parse(req.body);
  const mine = req.user.role === 'admin' ? or(eq(tasks.userId, req.user.id), isNull(tasks.userId)) : eq(tasks.userId, req.user.id);
  const [t] = await updateReturning(db, tasks, { doneAt: done ? new Date() : null }, and(eq(tasks.id, String(req.params.id)), eq(tasks.agencyId, req.user.agencyId), mine));
  if (!t) throw notFound('Task not found');
  res.json(t);
}));

/* ---------- campaigns (admin) ---------- */

// '' = no filter. Anything else must be a real stage/line/type, so a typo can't widen the audience to everyone.
const anyOr = <T extends readonly [string, ...string[]]>(vals: T) => z.enum(vals).or(z.literal('')).optional();
const Audience = z.object({ stage: anyOr(STAGES), line: z.string().trim().max(40).optional(), type: anyOr(['personal', 'commercial'] as const), includeCustomers: z.boolean().optional() });

growthRouter.get('/campaigns', ah<AuthedRequest>(async (req, res) => {
  const st = await getSettings(req.user.agencyId);
  const md = localParts(new Date(), st.timezone).md;
  const list = (await db.query.campaigns.findMany({ where: and(eq(campaigns.agencyId, req.user.agencyId), mineOr(req.user, campaigns.ownerId)), orderBy: desc(campaigns.createdAt) }))
    .map((c) => ({ ...c, mine: !!c.ownerId && c.ownerId === req.user.id, editable: canEdit(req.user, c.ownerId) }));
  const bdays = await db.select({ id: customers.id, name: customers.name }).from(customers).where(and(eq(customers.agencyId, req.user.agencyId), sql`right(${customers.dob}, 5) = ${md}`));
  res.json({ campaigns: list, birthdaysToday: bdays });
}));

growthRouter.post('/campaigns/audience', ah<AuthedRequest>(async (req, res) => {
  const a = await audienceFor(req.user.agencyId, Audience.parse(req.body), ownedBy(req.user));
  res.json({ recipients: a.recipients.length, excluded: a.excluded });
}));

growthRouter.post('/campaigns/broadcast', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ name: z.string().min(1).max(120), channel: z.enum(['sms', 'email']), subject: z.string().max(240).optional(), body: z.string().min(1).max(5000), audience: Audience, sendAt: z.string().datetime().optional() }).parse(req.body);
  if (b.channel === 'email' && !b.subject?.trim()) throw badRequest('Add a subject for the email');
  const st = await getSettings(req.user.agencyId);
  const want = b.sendAt ? new Date(b.sendAt) : new Date();
  const when = nextBusinessTime(want, st); // broadcasts only go out during business hours
  const [c] = await insertReturning(db, campaigns, { agencyId: req.user.agencyId, ownerId: ownedBy(req.user), kind: 'broadcast', name: b.name, channel: b.channel, subject: b.subject ?? null, body: b.body, audience: b.audience, scheduledFor: when });
  if (when <= new Date() && isBusinessTime(new Date(), st)) {
    const r = await sendBroadcast(c.id);
    return res.status(201).json({ ...c, sentAt: new Date(), recipients: r?.sent ?? 0, excluded: r?.excluded ?? 0 });
  }
  res.status(201).json(c);
}));

growthRouter.post('/campaigns/holiday', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ name: z.string().min(1).max(120), holidayDate: MonthDay, body: z.string().min(1).max(1000), channel: z.enum(['sms', 'email']).default('sms') }).parse(req.body);
  const [c] = await insertReturning(db, campaigns, { ...b, agencyId: req.user.agencyId, ownerId: ownedBy(req.user), kind: 'holiday' });
  res.status(201).json(c);
}));

growthRouter.patch('/campaigns/:id', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ active: z.boolean().optional(), body: z.string().min(1).max(5000).optional(), subject: z.string().max(240).nullable().optional(), name: z.string().min(1).max(120).optional(), holidayDate: MonthDay.optional(), channel: z.enum(['sms', 'email']).optional() }).parse(req.body);
  const c = await db.query.campaigns.findFirst({ where: and(eq(campaigns.id, String(req.params.id)), eq(campaigns.agencyId, req.user.agencyId)) });
  if (!c || !canEdit(req.user, c.ownerId)) throw notFound('Campaign not found');
  if (c.kind === 'broadcast' && c.sentAt) throw badRequest('This broadcast was already sent');
  const [u] = await updateReturning(db, campaigns, b, eq(campaigns.id, c.id));
  res.json(u);
}));

growthRouter.delete('/campaigns/:id', ah<AuthedRequest>(async (req, res) => {
  await db.delete(campaigns).where(and(eq(campaigns.id, String(req.params.id)), eq(campaigns.agencyId, req.user.agencyId), ...(isAdmin(req.user) ? [] : [eq(campaigns.ownerId, req.user.id)]), or(isNull(campaigns.sentAt), sql`${campaigns.kind} <> 'broadcast'`)));
  res.json({ ok: true });
}));

/* ---------- development helper ---------- */

/** Simulates a lead replying (SMS/email) until provider webhooks exist in Milestone 3. Disabled in production. */
growthRouter.post('/dev/inbound', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (env.NODE_ENV === 'production') throw notFound();
  const b = z.object({ leadId: z.string().uuid(), channel: z.enum(['sms', 'email']).default('sms'), body: z.string().min(1).max(2000) }).parse(req.body);
  await getVisibleLead(req.user, b.leadId);
  res.json(await receiveReply(b.leadId, b.channel, b.body));
}));
