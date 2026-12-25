// Super Admin: users (invite / edit / remove), agency settings, lead sources, message templates.
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { aliasedTable, and, desc, eq, gte, isNotNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { agencies, customers, leads, leadSources, messages, teamEmails, templates, users } from '../db/schema.js';
import { BAD_REASONS, DEFAULT_SETTINGS, LINES } from '../domain.js';
import { toE164 } from '../integrations/phone.js';
import { env } from '../config.js';
import { ah, badRequest, forbidden, notFound } from '../lib/http.js';
import { checkHoursAndLimits } from '../lib/checks.js';
import { requireAdmin, type AuthedRequest } from '../middleware/auth.js';
import { getSettings, notify } from '../services/rules.js';
import { issueReset, publicUser } from './auth.js';
import { makeSlug } from '../lib/slug.js';
import { insertReturning, rowsOf, updateReturning } from '../db/helpers.js';
import { disconnect as rcDisconnect } from '../integrations/ringcentral.js';
import { sendTeamEmail } from '../services/mailer.js';

export const adminRouter = Router();

const Hours = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter a time like 08:30');
const Days = z.array(z.enum(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']));

/** Creates the user with an invite token. Emailing the link is wired in Milestone 3 (SendGrid); until then the admin copies it. */
adminRouter.post('/users/invite', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const b = z.object({
    name: z.string().min(1).max(120), email: z.string().email(), role: z.enum(['admin', 'agent']).default('agent'),
    lines: z.array(z.string().trim().min(1).max(40)).default([]), hoursStart: Hours.default('08:00'), hoursEnd: Hours.default('17:00'),
    minCallsPerDay: z.number().int().min(0).default(50), maxCallsPerDay: z.number().int().min(0).default(100),
  }).parse(req.body);
  checkHoursAndLimits(b);
  const email = b.email.toLowerCase().trim();
  const existing = await db.query.users.findFirst({ where: eq(users.email, email) });
  // A removed user is only switched off (their history is kept), so inviting the same email brings that user back
  // with a fresh invite link. The old password stops working; they set a new one from the link.
  if (existing && (existing.active || existing.agencyId !== req.user.agencyId)) throw badRequest('A user with that email already exists');
  const token = randomBytes(24).toString('hex');
  const [u] = existing
    ? await updateReturning(db, users, { ...b, email, active: true, inviteToken: token, passwordHash: null, resetToken: null, resetExpiresAt: null, status: 'offline' }, eq(users.id, existing.id))
    : await insertReturning(db, users, { ...b, email, agencyId: req.user.agencyId, inviteToken: token, status: 'offline', bookingSlug: makeSlug(b.name) });
  const inviteLink = `${env.CLIENT_ORIGIN}/accept-invite?token=${token}`;
  await sendTeamEmail(db, { agencyId: req.user.agencyId, to: email, subject: `${req.user.name} invited you to Bliss ERP`, body: `Hi ${b.name.split(' ')[0]},\n\n${req.user.name} invited you to join Bliss ERP. Set your password here:\n${inviteLink}` });
  res.status(201).json({ user: publicUser(u), inviteLink });
}));

adminRouter.patch('/users/:id', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({
    name: z.string().min(1).max(120).optional(), email: z.string().trim().toLowerCase().email().max(200).optional(), role: z.enum(['admin', 'agent']).optional(), lines: z.array(z.string().trim().min(1).max(40)).optional(),
    hoursStart: Hours.optional(), hoursEnd: Hours.optional(), daysOff: Days.optional(),
    minCallsPerDay: z.number().int().min(0).optional(), maxCallsPerDay: z.number().int().min(0).optional(), monthlyTarget: z.number().min(0).optional(),
    calendarEmail: z.string().email().or(z.literal('')).nullable().optional().transform((v) => (v === '' ? null : v)),
  }).parse(req.body);
  const id = String(req.params.id);
  // Anyone can update a teammate's lines, hours, call limits and target; roles and sign-in emails stay with the Super Admin.
  if (req.user.role !== 'admin' && (b.role !== undefined || b.email !== undefined)) throw forbidden('Only the Super Admin can change roles and sign-in emails');
  if (id === req.user.id && b.role === 'agent') throw badRequest('You cannot remove your own Super Admin role');
  if (b.email) {
    const taken = await db.query.users.findFirst({ where: eq(users.email, b.email) });
    if (taken && taken.id !== id) throw badRequest('Another user already signs in with that email');
  }
  const before = await db.query.users.findFirst({ where: and(eq(users.id, id), eq(users.agencyId, req.user.agencyId)) });
  if (!before) throw notFound('User not found');
  if (b.hoursStart !== undefined || b.hoursEnd !== undefined || b.minCallsPerDay !== undefined || b.maxCallsPerDay !== undefined) checkHoursAndLimits({ ...before, ...b });
  const [u] = await updateReturning(db, users, b, and(eq(users.id, id), eq(users.agencyId, req.user.agencyId)));
  if (!u) throw notFound('User not found');
  res.json(publicUser(u));
}));

/** Deactivates the user (history is kept) and moves their open leads back to intake. */
adminRouter.delete('/users/:id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const id = String(req.params.id);
  if (id === req.user.id) throw badRequest('You cannot remove yourself');
  const u = await db.query.users.findFirst({ where: and(eq(users.id, id), eq(users.agencyId, req.user.agencyId)) });
  if (!u) throw notFound('User not found');
  const moved = await db.transaction(async (tx) => {
    await tx.update(users).set({ active: false, status: 'offline', inviteToken: null }).where(eq(users.id, id));
    const r = await tx.select({ id: leads.id }).from(leads).where(eq(leads.agentId, id));
    await tx.update(leads).set({ agentId: null }).where(eq(leads.agentId, id));
    if (r.length) await notify(tx, { agencyId: u.agencyId, userId: null, kind: 'warn', text: `${u.name} was removed. ${r.length} leads moved to intake for reassignment.` });
    return r.length;
  });
  await rcDisconnect(id).catch((e) => console.warn('RingCentral disconnect failed', e)); // frees their RingCentral line
  res.json({ ok: true, leadsMovedToIntake: moved });
}));

/** Admin-triggered password reset: emails the user a link and returns it so the admin can share it directly. */
/** Emails the invite again (same link) to a user who hasn't set a password yet. */
adminRouter.post('/users/:id/resend-invite', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const u = await db.query.users.findFirst({ where: and(eq(users.id, String(req.params.id)), eq(users.agencyId, req.user.agencyId)) });
  if (!u || !u.active) throw notFound('User not found');
  if (!u.inviteToken || u.passwordHash) throw badRequest('This user has already accepted their invite');
  const inviteLink = `${env.CLIENT_ORIGIN}/accept-invite?token=${u.inviteToken}`;
  await sendTeamEmail(db, { agencyId: req.user.agencyId, to: u.email, subject: `${req.user.name} invited you to Bliss ERP`, body: `Hi ${u.name.split(' ')[0]},\n\n${req.user.name} invited you to join Bliss ERP. Set your password here:\n${inviteLink}` });
  res.json({ ok: true, inviteLink });
}));

adminRouter.post('/users/:id/reset', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const u = await db.query.users.findFirst({ where: and(eq(users.id, String(req.params.id)), eq(users.agencyId, req.user.agencyId)) });
  if (!u || !u.active) throw notFound('User not found');
  res.json({ resetLink: await issueReset(u.id) });
}));

/* ---------- settings ---------- */

adminRouter.get('/settings', ah<AuthedRequest>(async (req, res) => {
  const a = await db.query.agencies.findFirst({ where: eq(agencies.id, req.user.agencyId) });
  res.json({ agency: { name: a!.name, brandName: a!.brandName, brandColor: a!.brandColor, logoUrl: a!.logoUrl }, settings: await getSettings(req.user.agencyId) });
}));

const SettingsPatch = z.object({
  assignRule: z.enum(['none', 'round_robin', 'availability', 'line']), skipOffline: z.boolean(), skipAtLimit: z.boolean(),
  attemptsDay1: z.number().int().min(1).max(20), attemptsPerDay: z.number().int().min(0).max(20), maxAttempts: z.number().int().min(1).max(50), retryHours: z.number().min(0).max(72), dialerDelaySec: z.number().int().min(0).max(300), voicemailDrop: z.string().max(600), hiddenFromReports: z.array(z.string().uuid()).max(200),
  requoteMonths: z.number().int().min(1).max(24), autoRequote: z.boolean(), autoRecycle: z.boolean(),
  teamTarget: z.number().min(0), teamTargetVisible: z.boolean(),
  businessDays: Days, businessOpen: Hours, businessClose: Hours, timezone: z.string().min(3),
  reviewLinks: z.object({ google: z.string().max(400), facebook: z.string().max(400), yelp: z.string().max(400) }),
  optOutKeywords: z.array(z.string().min(1).max(20)).min(1),
  customFields: z.array(z.object({ key: z.string().regex(/^[a-z0-9_]+$/).max(40), label: z.string().min(1).max(60), type: z.enum(['text', 'number', 'date']) })).max(30),
  reminderMinutes: z.number().int().min(0).max(1440),
  screeningQuestions: z.array(z.string().max(200)).max(6).transform((a) => a.map((q) => q.trim()).filter(Boolean)),
  agentTargetsVisible: z.boolean(),
  targetStartDay: z.number().int().min(1).max(28),
  carriers: z.array(z.string().trim().min(1).max(80)).max(200).transform((a) => [...new Set(a)]),
  customLines: z.array(z.object({ name: z.string().trim().min(1).max(40), type: z.enum(['personal', 'commercial']) })).max(50)
    .transform((a) => a.filter((x, i) => a.findIndex((y) => y.name.toLowerCase() === x.name.toLowerCase()) === i)),
  callScripts: z.record(z.string().max(40), z.object({
    opening: z.string().max(3000),
    objections: z.array(z.object({ q: z.string().trim().min(1).max(200), a: z.string().trim().min(1).max(2000) })).max(30),
  })),
  phoneMenu: z.object({
    enabled: z.boolean(),
    mainNumber: z.string().max(20).transform((v) => (v ? toE164(v) ?? '' : '')),
    greeting: z.string().max(500),
    options: z.array(z.object({ digit: z.string().regex(/^[0-9]$/), label: z.string().trim().min(1).max(60), userIds: z.array(z.string().uuid()).max(20) })).max(9)
      .refine((o) => new Set(o.map((x) => x.digit)).size === o.length, 'Each menu option needs its own key'),
    holdMessage: z.string().trim().max(300).optional(),
    allNumbers: z.boolean().optional(),
    defaultUserIds: z.array(z.string().uuid()).max(20),
    afterHoursMessage: z.string().max(500),
  }),
  business: z.object({ legalName: z.string().trim().max(160), address: z.string().trim().max(240), phone: z.string().trim().max(40), email: z.string().trim().max(160), website: z.string().trim().max(200) }),
  missedCallText: z.string().min(1).max(480),
  missedCallTextOn: z.boolean(),
  aiConversations: z.boolean(),
  aiMaxTurns: z.number().int().min(1).max(30),
}).partial();

adminRouter.patch('/settings', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ settings: SettingsPatch.optional(), agency: z.object({ name: z.string().min(1).max(160), brandName: z.string().min(1).max(80), brandColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable() }).partial().optional() }).parse(req.body);
  const current = await getSettings(req.user.agencyId);
  const open = b.settings?.businessOpen ?? current.businessOpen, close = b.settings?.businessClose ?? current.businessClose;
  if (b.settings && (b.settings.businessOpen || b.settings.businessClose) && open >= close) throw badRequest('Business hours must close after they open');
  await db.update(agencies).set({ ...(b.agency ?? {}), ...(b.settings ? { settings: { ...DEFAULT_SETTINGS, ...current, ...b.settings } } : {}) }).where(eq(agencies.id, req.user.agencyId));
  res.json({ settings: await getSettings(req.user.agencyId) });
}));

/* ---------- lead sources ---------- */

adminRouter.post('/lead-sources', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ name: z.string().min(1).max(80), costPerLead: z.number().min(0).default(0), isVendor: z.boolean().default(false) }).parse(req.body);
  const [s] = await insertReturning(db, leadSources, { ...b, agencyId: req.user.agencyId, webhookKey: randomBytes(16).toString('hex') });
  res.status(201).json(s);
}));
adminRouter.patch('/lead-sources/:id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ costPerLead: z.number().min(0).optional(), isVendor: z.boolean().optional(), hidden: z.boolean().optional() }).parse(req.body);
  const [s] = await updateReturning(db, leadSources, b, and(eq(leadSources.id, String(req.params.id)), eq(leadSources.agencyId, req.user.agencyId)));
  if (!s) throw notFound('Source not found');
  res.json(s);
}));

/** New webhook key for a vendor (the old address stops working). */
adminRouter.post('/lead-sources/:id/rotate-key', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const [s] = await updateReturning(db, leadSources, { webhookKey: randomBytes(16).toString('hex') }, and(eq(leadSources.id, String(req.params.id)), eq(leadSources.agencyId, req.user.agencyId)));
  if (!s) throw notFound('Source not found');
  res.json(s);
}));

/* ---------- templates ---------- */

const Tpl = z.object({ channel: z.enum(['sms', 'email']), name: z.string().min(1).max(80), subject: z.string().max(240).nullable().optional(), body: z.string().min(1).max(5000) });
adminRouter.post('/templates', ah<AuthedRequest>(async (req, res) => {
  const [t] = await insertReturning(db, templates, { ...Tpl.parse(req.body), agencyId: req.user.agencyId });
  res.status(201).json(t);
}));
adminRouter.patch('/templates/:id', ah<AuthedRequest>(async (req, res) => {
  const [t] = await updateReturning(db, templates, Tpl.partial().parse(req.body), and(eq(templates.id, String(req.params.id)), eq(templates.agencyId, req.user.agencyId)));
  if (!t) throw notFound('Template not found');
  res.json(t);
}));
adminRouter.delete('/templates/:id', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  await db.delete(templates).where(and(eq(templates.id, String(req.params.id)), eq(templates.agencyId, req.user.agencyId)));
  res.json({ ok: true });
}));


/* ---------- bad leads report (bad number / unreachable / Do Not Solicit / Do Not Call) ---------- */

/** What went out through each provider: counts, plus every text sent through GoHighLevel (who and what). */
/** The latest emails sent to team members (invites, password resets) and whether the email provider accepted them. */
adminRouter.get('/team-emails', ah<AuthedRequest>(async (req, res) => {
  const rows = await db.select({ to: teamEmails.to, subject: teamEmails.subject, status: teamEmails.status, error: teamEmails.error, createdAt: teamEmails.createdAt })
    .from(teamEmails).where(eq(teamEmails.agencyId, req.user.agencyId)).orderBy(desc(teamEmails.createdAt)).limit(40);
  res.json({ emails: rows });
}));

/* ---------- find and remove a word everywhere ---------- */

type Hit = { table: string; column: string; rows: number; sample: string[] };
/** Every text column in the database that contains `q` (case-insensitive). */
async function findText(q: string, regex = false): Promise<Hit[]> {
  const cols = await rowsOf<{ t: string; c: string }>(db, sql`select table_name as t, column_name as c from information_schema.columns
    where table_schema = database() and data_type in ('varchar','text','mediumtext','longtext','json','char','tinytext')`);
  const like = `%${q.toLowerCase()}%`;
  const hits: Hit[] = [];
  for (const { t, c } of cols) {
    const match = regex ? sql`cast(${sql.identifier(c)} as char) regexp ${q}` : sql`lower(cast(${sql.identifier(c)} as char)) like ${like}`;
    const rows = await rowsOf<{ v: string }>(db, sql`select cast(${sql.identifier(c)} as char) as v from ${sql.identifier(t)} where ${match} limit 200`);
    if (rows.length) hits.push({ table: t, column: c, rows: rows.length, sample: rows.slice(0, 3).map((r) => String(r.v).slice(0, 160)) });
  }
  return hits;
}
adminRouter.get('/text-search', ah<AuthedRequest>(async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 4) throw badRequest('Search for at least 4 letters');
  res.json({ hits: await findText(q, req.query.regex === 'true') });
}));
/** Deletes messages, notes, notifications and team emails that contain `q`. Anything else is only reported. */
adminRouter.post('/text-purge', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const { q, regex } = z.object({ q: z.string().trim().min(4), regex: z.boolean().default(false) }).parse(req.body);
  const like = `%${q.toLowerCase()}%`;
  if (regex) {
    // Messages only: a pattern such as a link with nothing after it.
    const r = await db.execute(sql`delete from messages where body regexp ${q} or coalesce(subject,'') regexp ${q}`);
    return res.json({ deleted: { messages: (r as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0 }, remaining: (await findText(q, true)).filter((h) => h.table === 'messages') });
  }
  const deleted: Record<string, number> = {};
  const del = async (name: string, query: SQL) => { const r = await db.execute(query); deleted[name] = (r as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0; };
  await del('messages', sql`delete from messages where lower(body) like ${like} or lower(coalesce(subject,'')) like ${like}`);
  await del('notes', sql`delete from notes where lower(body) like ${like}`);
  await del('team_emails', sql`delete from team_emails where lower(body) like ${like} or lower(subject) like ${like}`);
  await del('notifications', sql`delete from notifications where lower(cast(text as char)) like ${like}`).catch(() => { deleted.notifications = -1; });
  // Removed (inactive) users are kept for history; give them a neutral email instead.
  const r = await db.execute(sql`update users set email = concat('removed-', left(id, 8), '@bliss-erp.com') where active = false and lower(email) like ${like}`);
  deleted.removedUserEmails = (r as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0;
  res.json({ deleted, remaining: await findText(q) });
}));

adminRouter.get('/messages/summary', ah<AuthedRequest>(async (req, res) => {
  const ag = req.user.agencyId;
  const scope = sql`(${leads.agencyId} = ${ag} or ${customers.agencyId} = ${ag})`;
  const counts = await db.select({ channel: messages.channel, status: messages.status, automated: messages.automated, n: sql<number>`count(*)` })
    .from(messages).leftJoin(leads, eq(messages.leadId, leads.id)).leftJoin(customers, eq(messages.customerId, customers.id))
    .where(and(eq(messages.direction, 'out'), scope)).groupBy(messages.channel, messages.status, messages.automated);
  const ghl = await db.select({ id: messages.id, body: messages.body, automated: messages.automated, createdAt: messages.createdAt, leadId: messages.leadId, first: leads.firstName, last: leads.lastName, phone: leads.phone, cust: customers.name, custPhone: customers.phone })
    .from(messages).leftJoin(leads, eq(messages.leadId, leads.id)).leftJoin(customers, eq(messages.customerId, customers.id))
    .where(and(eq(messages.direction, 'out'), sql`${messages.providerId} like 'ghl:%'`, scope)).orderBy(messages.createdAt).limit(5000);
  res.json({
    counts: counts.map((c) => ({ ...c, n: Number(c.n) })),
    ghlSent: ghl.length,
    ghl: ghl.map((m) => ({ leadId: m.leadId, name: m.first ? `${m.first} ${m.last}` : m.cust, phone: m.phone ?? m.custPhone, automated: m.automated, createdAt: m.createdAt, body: m.body.slice(0, 160) })),
  });
}));

/** Cancels every text and email still waiting in the outbox (nothing is sent). */
adminRouter.post('/messages/cancel-queued', ah<AuthedRequest>(async (req, res) => {
  const ag = req.user.agencyId;
  const r = await db.update(messages).set({ status: 'failed', error: 'Cancelled by the Super Admin before sending.' })
    .where(and(eq(messages.direction, 'out'), sql`${messages.status} in ('queued','sending')`,
      sql`(${messages.leadId} in (select id from leads where agency_id = ${ag}) or ${messages.customerId} in (select id from customers where agency_id = ${ag}))`));
  res.json({ cancelled: (r as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0 });
}));

adminRouter.get('/bad-leads', ah<AuthedRequest>(async (req, res) => {
  const f = z.object({
    days: z.coerce.number().int().min(1).max(3650).optional(), // flagged within the last N days; none = all time
    reason: z.enum(BAD_REASONS).optional(),
    source: z.string().max(80).optional(),
  }).parse(req.query);
  const where: SQL[] = [eq(leads.agencyId, req.user.agencyId), isNotNull(leads.badReason)];
  if (f.days) where.push(gte(leads.badAt, new Date(Date.now() - f.days * 864e5)));
  if (f.source) where.push(eq(leads.source, f.source));
  const base = and(...where);
  const listWhere = f.reason ? and(base, eq(leads.badReason, f.reason)) : base;
  const owner = aliasedTable(users, 'owner');
  const marker = aliasedTable(users, 'marker');
  const n = sql<number>`count(*)`;
  const [byReason, bySource, byAgent, totals, rows] = await Promise.all([
    db.select({ reason: leads.badReason, n }).from(leads).where(base).groupBy(leads.badReason),
    db.select({ source: leads.source, reason: leads.badReason, n }).from(leads).where(base).groupBy(leads.source, leads.badReason),
    db.select({ agentId: leads.agentId, agentName: owner.name, reason: leads.badReason, n }).from(leads).leftJoin(owner, eq(leads.agentId, owner.id)).where(base).groupBy(leads.agentId, owner.name, leads.badReason),
    // Share of all leads per source, so admins can see which vendor sends the most bad leads.
    db.select({ source: leads.source, n }).from(leads).where(and(eq(leads.agencyId, req.user.agencyId), ...(f.days ? [gte(leads.createdAt, new Date(Date.now() - f.days * 864e5))] : []))).groupBy(leads.source),
    db.select({
      id: leads.id, firstName: leads.firstName, lastName: leads.lastName, phone: leads.phone, email: leads.email, source: leads.source,
      stage: leads.stage, attempts: leads.attempts, badReason: leads.badReason, badAt: leads.badAt, createdAt: leads.createdAt,
      agentName: owner.name, markedBy: marker.name,
    }).from(leads).leftJoin(owner, eq(leads.agentId, owner.id)).leftJoin(marker, eq(leads.badById, marker.id))
      .where(listWhere).orderBy(desc(leads.badAt)).limit(2000),
  ]);
  const pivot = <K extends string>(list: { reason: string | null; n: number }[], key: (r: never) => K) => {
    const m = new Map<K, Record<string, number>>();
    for (const r of list) { const k = key(r as never); const o = m.get(k) ?? {}; o[r.reason!] = (o[r.reason!] ?? 0) + r.n; m.set(k, o); }
    return m;
  };
  const srcMap = pivot(bySource, (r: { source: string }) => r.source);
  const agentMap = pivot(byAgent, (r: { agentId: string | null }) => r.agentId ?? 'none');
  const agentNames = new Map(byAgent.map((r) => [r.agentId ?? 'none', r.agentName ?? 'Unassigned']));
  const totalBySource = new Map(totals.map((t) => [t.source, t.n]));
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  res.json({
    counts: Object.fromEntries(BAD_REASONS.map((r) => [r, byReason.find((x) => x.reason === r)?.n ?? 0])),
    total: byReason.reduce((a, b) => a + b.n, 0),
    bySource: [...srcMap].map(([source, c]) => ({ source, counts: c, bad: sum(c), leads: totalBySource.get(source) ?? sum(c) })).sort((a, b) => b.bad - a.bad),
    byAgent: [...agentMap].map(([agentId, c]) => ({ agentId: agentId === 'none' ? null : agentId, agentName: agentNames.get(agentId)!, counts: c, bad: sum(c) })).sort((a, b) => b.bad - a.bad),
    leads: rows,
  });
}));
