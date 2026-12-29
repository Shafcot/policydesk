import { Router } from 'express';
import { and, lt, lte, asc, desc, eq, gte, inArray, isNotNull, isNull, like, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { appointments, calls, customers, leads, liveCalls, messages, notes, policies, users, voicemails } from '../db/schema.js';
import { signPath } from '../integrations/signed.js';
import { BAD_REASONS, LOGGABLE_RESULTS, STAGES, agencyLines, lineType } from '../domain.js';
import { markBad } from '../services/badleads.js';
import { ah, badRequest, forbidden, HttpError } from '../lib/http.js';
import { isAdmin, isManager, requireAdmin, type AuthedRequest } from '../middleware/auth.js';
import { assertCanCall, getViewableLead, getVisibleLead, viewScope } from '../services/scope.js';
import { DuplicateLeadError, createOnce } from '../services/dedupe.js';
import { assignmentPool, getSettings, notify, pickAgent, recordCall, setStage } from '../services/rules.js';
import { fire, stopRuns } from '../services/automation.js';
import { emitLead } from '../services/realtime.js';
import { insertReturning } from '../db/helpers.js';
import { attachRecording } from '../integrations/delivery.js';
import { localAt } from '../services/hours.js';

export const leadsRouter = Router();

const ListQuery = z.object({
  q: z.string().optional(),
  stage: z.enum(STAGES).optional(),
  source: z.string().optional(),
  agent: z.string().optional(), // user id or "none"
  line: z.string().optional(),
  type: z.enum(['personal', 'commercial']).optional(),
  days: z.coerce.number().int().positive().optional(),
  /** Received between (ISO date-times); either end optional. */
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  intake: z.coerce.boolean().optional(),
  /** Bad-lead filter: one reason, 'any' (all bad leads) or 'none' (hide bad leads). */
  bad: z.enum([...BAD_REASONS, 'any', 'none']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  /** 1-based page of `limit` rows, newest first. */
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
});

/** The list filters as SQL, shared by the list and its total so the two always agree. */
function listWhere(f: z.infer<typeof ListQuery>, user: AuthedRequest['user']) {
  const where: SQL[] = [viewScope(user)];
  if (f.q) {
    const pattern = `%${f.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // Case-insensitive through MySQL's default collation.
    where.push(or(like(leads.firstName, pattern), like(leads.lastName, pattern), like(leads.phone, pattern), like(leads.email, pattern), like(leads.company, pattern),
      sql`concat(${leads.firstName}, ' ', ${leads.lastName}) like ${pattern}`,
      // Phone typed any way ("651 347", "(651) 347-3213", "6513473213") matches however the number is stored.
      ...(/^[\d\s()+.\-]+$/.test(f.q.trim()) && f.q.replace(/\D/g, '').length >= 3 ? [sql`regexp_replace(${leads.phone}, '[^0-9]', '') like ${`%${f.q.replace(/\D/g, '')}%`}`] : []))!);
  }
  if (f.stage) where.push(eq(leads.stage, f.stage));
  if (f.source) where.push(eq(leads.source, f.source));
  if (f.agent) where.push(f.agent === 'none' ? isNull(leads.agentId) : eq(leads.agentId, f.agent));
  if (f.line) where.push(eq(leads.line, f.line));
  if (f.type) where.push(eq(leads.type, f.type));
  if (f.days) where.push(gte(leads.createdAt, new Date(Date.now() - f.days * 864e5)));
  if (f.from) where.push(gte(leads.createdAt, new Date(f.from)));
  if (f.to) where.push(lt(leads.createdAt, new Date(f.to)));
  if (f.bad === 'any') where.push(isNotNull(leads.badReason));
  else if (f.bad === 'none') where.push(isNull(leads.badReason));
  else if (f.bad) where.push(eq(leads.badReason, f.bad));
  if (f.intake) where.push(eq(leads.stage, 'new'), or(isNull(leads.agentId), gte(leads.createdAt, new Date(Date.now() - 3 * 864e5)))!);
  return and(...where);
}

/** How many leads match the list filters (the list itself shows at most `limit`). */
leadsRouter.get('/count', ah<AuthedRequest>(async (req, res) => {
  const f = ListQuery.parse(req.query);
  const [r] = await db.select({ n: sql<number>`count(*)` }).from(leads).where(listWhere(f, req.user));
  res.json({ total: Number(r?.n ?? 0) });
}));

leadsRouter.get('/', ah<AuthedRequest>(async (req, res) => {
  if (req.user.care) throw forbidden('Customer care works with customers, not the leads list');
  const f = ListQuery.parse(req.query);
  const rows = await db.select().from(leads).where(listWhere(f, req.user)).orderBy(desc(leads.createdAt), desc(leads.id)).limit(f.limit).offset((f.page - 1) * f.limit);

  // Flag possible duplicates (same phone appears more than once in the agency).
  const phones = [...new Set(rows.map((r) => r.phone).filter(Boolean))];
  const dupRows = phones.length
    ? await db.select({ phone: leads.phone, n: sql<number>`count(*)` }).from(leads)
      .where(and(eq(leads.agencyId, req.user.agencyId), inArray(leads.phone, phones))).groupBy(leads.phone)
    : [];
  const dup = new Set(dupRows.filter((d) => d.n > 1).map((d) => d.phone));
  res.json(rows.map((r) => ({ ...r, flags: [...(!r.phone ? ['missing_phone'] : []), ...(!r.email ? ['missing_email'] : []), ...(r.phone && dup.has(r.phone) ? ['duplicate'] : [])] })));
}));

/** A real phone number: only phone characters, at least 10 digits. */
export const validPhone = (v: string) => /^[\d\s()+.\-]+$/.test(v) && v.replace(/\D/g, '').length >= 10;

const NewLead = z.object({
  firstName: z.string().trim().min(1, 'Enter a first name').max(80),
  lastName: z.string().trim().min(1, 'Enter a last name').max(80),
  phone: z.string().trim().max(40).refine(validPhone, 'Enter a full phone number with area code'),
  email: z.string().email().optional().or(z.literal('')),
  company: z.string().max(160).optional(),
  line: z.string().trim().min(1).max(40),
  source: z.string().min(1).max(80),
  /** Dial pad: the person who just called this number keeps the lead instead of auto-assignment. */
  assignToMe: z.boolean().optional(),
  /** Saved from an inbound call the agent just had: kept out of the Power Dialer. */
  fromInbound: z.boolean().optional(),
  /** Add Lead form: assign to this teammate instead of the agency's auto-assignment rule. */
  agentId: z.string().uuid().optional().or(z.literal('')),
});

/** Manual lead entry. Webhook intake (Facebook, Google, vendors) will reuse createLead() in Milestone 3. */
leadsRouter.post('/', ah<AuthedRequest>(async (req, res) => {
  const body = NewLead.parse(req.body);
  let owner = body.assignToMe ? { id: req.user.id, name: req.user.name } : undefined;
  if (body.agentId) {
    const u = await db.query.users.findFirst({ where: and(eq(users.id, body.agentId), eq(users.agencyId, req.user.agencyId), eq(users.active, true)) });
    if (!u) throw badRequest('That teammate wasn’t found');
    owner = { id: u.id, name: u.name };
  }
  try {
    const lead = await createLead(req.user.agencyId, body, owner);
    res.status(201).json(lead);
  } catch (e) {
    if (!(e instanceof DuplicateLeadError)) throw e;
    const who = e.lead.agentId ? (await db.query.users.findFirst({ where: eq(users.id, e.lead.agentId) }))?.name : null;
    res.status(409).json({ error: `${e.lead.firstName} ${e.lead.lastName === '-' ? '' : e.lead.lastName}`.trim() + ` is already a lead${who ? ` (assigned to ${who})` : ''}. Opening it instead.`, code: `duplicate:${e.lead.id}`, leadId: e.lead.id });
  }
}));

/** `quiet`: an old lead brought in late (e.g. recovered from Facebook): no automations, texts or alerts, and it keeps its real arrival time. */
/** Creates the lead, or throws DuplicateLeadError with the existing lead when this person is already one (same phone or email). */
export async function createLead(agencyId: string, body: z.infer<typeof NewLead> & { smsConsent?: boolean }, owner?: { id: string; name: string }, quiet?: { createdAt: Date }) {
  const r = await createOnce(agencyId, body.phone, body.email, () => insertNewLead(agencyId, body, owner, quiet));
  if (!r.created) throw new DuplicateLeadError(r.lead);
  return r.lead;
}

async function insertNewLead(agencyId: string, body: z.infer<typeof NewLead> & { smsConsent?: boolean }, owner?: { id: string; name: string }, quiet?: { createdAt: Date }) {
  // Every new lead gets an agent: the agency's rule, else (nobody matches right now, e.g. everyone offline) the next in turn.
  const agent = owner ?? await pickAgent({ agencyId, line: body.line }) ?? (await assignmentPool({ agencyId, line: body.line }, db, { bulk: true }))[0] ?? null;
  const [lead] = await insertReturning(db, leads, {
    ...(quiet ? { createdAt: quiet.createdAt, automation: null } : {}),
    agencyId, firstName: body.firstName, lastName: body.lastName, phone: body.phone, email: body.email || null,
    company: body.company || null, line: body.line, type: lineType(body.line, (await getSettings(agencyId)).customLines), source: body.source,
    agentId: agent?.id ?? null, ...(quiet ? {} : { automation: 'New-lead drip' }), ...(body.smsConsent !== undefined ? { smsConsent: body.smsConsent } : {}),
    ...(body.fromInbound ? { fromInbound: true } : {}),
  });
  await db.insert(notes).values({ leadId: lead.id, body: `Lead received from ${body.source}. Requested ${body.line} quote.` });
  const name = `${lead.firstName} ${lead.lastName}`;
  if (quiet) return lead;
  await fire(db, 'new_lead', { agencyId, leadId: lead.id });
  emitLead(agencyId, lead.agentId, 'lead:new', { id: lead.id, name, source: lead.source });
  if (agent) await notify(db, { agencyId, userId: agent.id, kind: 'lead', text: `New lead assigned to ${agent.name}: ${name}`, leadId: lead.id });
  else if ((await getSettings(agencyId)).assignRule === 'none') await notify(db, { agencyId, userId: null, kind: 'lead', text: `New lead ${name} (${lead.source}) is unassigned. Open it and click Assign to me to take it.`, leadId: lead.id });
  else await notify(db, { agencyId, userId: null, kind: 'warn', text: `No agent matched ${name}. Lead is waiting in intake.`, leadId: lead.id });
  return lead;
}

leadsRouter.get('/:id', ah<AuthedRequest>(async (req, res) => {
  const lead = await getViewableLead(req.user, String(req.params.id));
  const [callRows, noteRows, msgRows, apptRows, cust, vmRows] = await Promise.all([
    db.select({ c: calls, userName: users.name }).from(calls).leftJoin(users, eq(calls.userId, users.id)).where(eq(calls.leadId, lead.id)).orderBy(desc(calls.startedAt)),
    db.select({ n: notes, userName: users.name }).from(notes).leftJoin(users, eq(notes.userId, users.id)).where(eq(notes.leadId, lead.id)).orderBy(desc(notes.createdAt)),
    db.select().from(messages).where(eq(messages.leadId, lead.id)).orderBy(asc(messages.createdAt)),
    db.select().from(appointments).where(eq(appointments.leadId, lead.id)).orderBy(desc(appointments.startsAt)),
    db.query.customers.findFirst({ where: eq(customers.leadId, lead.id) })
      .then(async (c) => (c ? { ...c, policies: await db.select().from(policies).where(eq(policies.customerId, c.id)) } : undefined)),
    // Voicemails the lead left (also shown in the Dialer's voicemail list).
    db.select({ v: voicemails, userName: users.name }).from(voicemails).leftJoin(users, eq(voicemails.userId, users.id))
      .where(and(eq(voicemails.agencyId, lead.agencyId), eq(voicemails.leadId, lead.id))).orderBy(desc(voicemails.createdAt)),
  ]);
  const people = await db.query.users.findMany({ where: inArray(users.id, [lead.agentId, lead.lastCallById, lead.lockedById].filter(Boolean) as string[]) });
  const nameOf = (id: string | null) => people.find((p) => p.id === id)?.name ?? null;
  res.json({
    ...lead,
    agentName: nameOf(lead.agentId),
    lastCallByName: nameOf(lead.lastCallById),
    lockedByName: lead.lockedById && lead.lockedById !== req.user.id ? nameOf(lead.lockedById) : null,
    calls: callRows.map((r) => ({ ...r.c, userName: r.userName })),
    notes: noteRows.map((r) => ({ ...r.n, userName: r.userName })),
    messages: msgRows,
    appointments: apptRows,
    policies: cust?.policies ?? [],
    voicemails: vmRows.map(({ v, userName }) => ({ id: v.id, createdAt: v.createdAt, durationSec: v.durationSec, fromNumber: v.fromNumber, heardAt: v.heardAt, userName, audio: signPath(`/media/voicemails/${v.id}`, 0) })),
  });
}));

const Patch = z.object({
  stage: z.enum(STAGES).optional(),
  agentId: z.string().uuid().nullable().optional(),
  followUpAt: z.string().datetime().nullable().optional(),
  custom: z.record(z.string()).optional(),
  email: z.string().email().or(z.literal('')).optional(),
  /** Edit lead: basic details. */
  firstName: z.string().trim().min(1).max(80).optional(),
  lastName: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(40).optional(),
  company: z.string().trim().max(160).optional(),
  line: z.string().trim().min(1).max(40).optional(),
  source: z.string().trim().min(1).max(80).optional(),
  automation: z.string().nullable().optional(),
  /** Take over from the AI ('stopped') or hand back to it (null = AI may answer again). */
  aiStatus: z.enum(['stopped']).nullable().optional(),
  /** Mark as a bad lead, or null to clear. */
  badReason: z.enum(BAD_REASONS).nullable().optional(),
});

leadsRouter.patch('/:id', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.id));
  const body = Patch.parse(req.body);
  if (body.stage === 'won') throw badRequest('Use “Mark won” to create the customer and policy');
  // Only the Super Admin can take a lead off its agent; agents can only hand it to someone.
  if (body.agentId === null && lead.agentId && !isAdmin(req.user)) throw forbidden('Only the Super Admin can unassign a lead. Assign it to a teammate instead.');
  await db.transaction(async (tx) => {
    const set: Partial<typeof leads.$inferInsert> = { updatedAt: new Date() };
    if (body.agentId !== undefined) set.agentId = body.agentId;
    if (body.followUpAt !== undefined) set.followUpAt = body.followUpAt ? new Date(body.followUpAt) : null;
    if (body.custom) set.custom = { ...lead.custom, ...body.custom };
    if (body.email !== undefined) set.email = body.email || null;
    if (body.firstName !== undefined) set.firstName = body.firstName;
    if (body.lastName !== undefined) set.lastName = body.lastName || '-';
    if (body.phone !== undefined) {
      if (body.phone && body.phone.replace(/\D/g, '').length < 10) throw badRequest('Enter a full phone number with area code');
      set.phone = body.phone;
    }
    if (body.company !== undefined) set.company = body.company || null;
    if (body.line !== undefined) { set.line = body.line; set.type = lineType(body.line, (await getSettings(req.user.agencyId)).customLines); }
    if (body.source !== undefined) set.source = body.source;
    if (body.aiStatus !== undefined) { set.aiStatus = body.aiStatus; if (body.aiStatus === null) set.aiTurns = 0; }
    await tx.update(leads).set(set).where(eq(leads.id, lead.id));
    // Keep a record of who assigned the lead to whom.
    if (body.agentId !== undefined && body.agentId !== lead.agentId) {
      const to = body.agentId ? (await tx.query.users.findFirst({ where: eq(users.id, body.agentId) }))?.name ?? 'a teammate' : null;
      await tx.insert(notes).values({ leadId: lead.id, userId: req.user.id, body: to ? (body.agentId === req.user.id ? `${req.user.name} assigned this lead to themselves.` : `${req.user.name} assigned this lead to ${to}.`) : `${req.user.name} unassigned this lead.` });
    }
    if (body.automation === null) await stopRuns(tx, lead.id, 'manual');
    if (body.badReason !== undefined) {
      if (body.badReason === null && lead.badReason && !isManager(req.user)) throw forbidden('Only the Super Admin can clear a bad-lead flag');
      await markBad(tx, { ...lead, ...set } as typeof lead, body.badReason, { id: req.user.id, name: req.user.name });
    }
    if (body.stage) await setStage(tx, lead, body.stage, { id: req.user.id, name: req.user.name });
    if (body.agentId && body.agentId !== lead.agentId) {
      const a = await tx.query.users.findFirst({ where: eq(users.id, body.agentId) });
      if (!a || a.agencyId !== req.user.agencyId) throw badRequest('That agent is not in your agency');
      await notify(tx, { agencyId: lead.agencyId, userId: a.id, kind: 'lead', text: `Lead assigned to you: ${lead.firstName} ${lead.lastName}`, leadId: lead.id });
    }
  });
  const fresh = await getVisibleLead(req.user, lead.id);
  emitLead(fresh.agencyId, fresh.agentId, 'lead:changed', { id: fresh.id });
  res.json(fresh);
}));

/** Super Admin: permanently deletes leads with their calls, notes, messages, appointments, tasks and automation runs.
 *  Customers and policies created from a won lead are kept (they just lose the link to the lead). */
leadsRouter.post('/delete', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) }).parse(req.body);
  const scope = and(inArray(leads.id, ids), eq(leads.agencyId, req.user.agencyId));
  const gone = await db.select({ id: leads.id, agentId: leads.agentId }).from(leads).where(scope);
  await db.delete(leads).where(scope);
  for (const l of gone) emitLead(req.user.agencyId, l.agentId, 'lead:deleted', { id: l.id });
  res.json({ deleted: gone.length });
}));

leadsRouter.post('/bulk', ah<AuthedRequest>(async (req, res) => {
  const body = z.object({ ids: z.array(z.string().uuid()).min(1).max(500), agentId: z.string().uuid().optional(), stage: z.enum(STAGES).optional(), badReason: z.enum(BAD_REASONS).nullable().optional() }).parse(req.body);
  if (body.stage === 'won') throw badRequest('Won leads need a policy; mark them won one at a time');
  if (body.agentId) {
    const a = await db.query.users.findFirst({ where: and(eq(users.id, body.agentId), eq(users.agencyId, req.user.agencyId), eq(users.active, true)) });
    if (!a) throw badRequest('That teammate wasn’t found');
  }
  const rows = await db.query.leads.findMany({ where: and(inArray(leads.id, body.ids), eq(leads.agencyId, req.user.agencyId)) });
  await db.transaction(async (tx) => {
    if (body.agentId) {
      await tx.update(leads).set({ agentId: body.agentId, updatedAt: new Date() }).where(inArray(leads.id, rows.map((r) => r.id)));
      await notify(tx, { agencyId: req.user.agencyId, userId: body.agentId, kind: 'lead', text: `${rows.length} leads were assigned to you` });
    }
    if (body.stage) for (const l of rows) await setStage(tx, l, body.stage, { id: req.user.id, name: req.user.name });
    if (body.badReason !== undefined) for (const l of rows) await markBad(tx, l, body.badReason, { id: req.user.id, name: req.user.name });
  });
  res.json({ updated: rows.length });
}));

leadsRouter.post('/:id/calls', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.id));
  assertCanCall(req.user, lead);
  const body = z.object({ result: z.enum(LOGGABLE_RESULTS), durationSec: z.number().int().min(0).max(36000).optional(), notes: z.string().max(5000).optional(), callSid: z.string().regex(/^CA[0-9a-f]{32}$/).optional(), liveCallId: z.string().uuid().optional(), rcSessionId: z.string().regex(/^s-[0-9a-z]{6,60}$/i).optional() }).parse(req.body);
  // RingCentral browser calls: the recording is matched later from the RingCentral call history by this session id.
  if (body.rcSessionId && !body.callSid && !body.liveCallId) body.callSid = `rc:${body.rcSessionId}`;
  // A browser call: the recording is filed under the call's first leg, whoever ends up logging it.
  if (body.liveCallId) {
    const lc = await db.query.liveCalls.findFirst({ where: and(eq(liveCalls.id, body.liveCallId), eq(liveCalls.agencyId, req.user.agencyId)) });
    if (lc?.logCallSid) body.callSid = lc.logCallSid;
    if (lc && !lc.leadId) await db.update(liveCalls).set({ leadId: lead.id }).where(eq(liveCalls.id, lc.id));
  }
  // Result logged on the lead page (no call id): tie it to this lead's latest Bliss call from the last hour that has no
  // result yet, so its recording and length are kept.
  if (!body.callSid && !body.liveCallId) {
    const recent = await db.select().from(liveCalls).where(and(eq(liveCalls.agencyId, req.user.agencyId), eq(liveCalls.leadId, lead.id), isNotNull(liveCalls.logCallSid), gte(liveCalls.createdAt, new Date(Date.now() - 3600e3))))
      .orderBy(desc(liveCalls.createdAt)).limit(3);
    for (const lc of recent) {
      if (await db.query.calls.findFirst({ where: eq(calls.twilioSid, lc.logCallSid!) })) continue;
      body.callSid = lc.logCallSid!;
      if (!body.durationSec && lc.answeredAt) body.durationSec = Math.max(0, Math.round(((lc.endedAt ?? new Date()).getTime() - lc.answeredAt.getTime()) / 1000));
      break;
    }
  }
  const updated = await recordCall(lead, req.user, body);
  if (body.callSid) await attachRecording(body.callSid); // the recording may have arrived first
  res.status(201).json(updated);
}));

/** Lock a lead while a call is live so nobody else dials it. Released when the call result is logged. */
leadsRouter.post('/:id/lock', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.id));
  assertCanCall(req.user, lead);
  // The Power Dialer never calls a bad lead, even one marked bad after this screen loaded its queue. Calling it by hand is fine.
  if (req.body?.auto === true && lead.badReason) throw new HttpError(409, 'Skipped: this lead was marked as a bad lead', 'bad_lead');
  await db.update(leads).set({ lockedById: req.user.id, lockedAt: new Date() }).where(eq(leads.id, lead.id));
  res.json({ ok: true });
}));

leadsRouter.post('/:id/notes', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.id));
  const { body } = z.object({ body: z.string().min(1).max(5000) }).parse(req.body);
  const [n] = await insertReturning(db, notes, { leadId: lead.id, userId: req.user.id, body });
  res.status(201).json({ ...n, userName: req.user.name });
}));

/**
 * Queue for the power dialer, in SOW order: new → call-backs due → follow-ups due today → no-answer retries.
 * The database picks and sorts each group and sends the counts plus the next leads in each (not the whole book:
 * every open Bliss screen refreshes this every 30 seconds). `?v=2` returns { counts, total, items }.
 */
const QUEUE_PER_BUCKET = 50;
leadsRouter.get('/queue/mine', ah<AuthedRequest>(async (req, res) => {
  // Customer care has no Power Dialer.
  if (req.user.care) return req.query.v === '2' ? res.json({ counts: { new: 0, callback: 0, followup: 0, retry: 0 }, total: 0, items: [] }) : res.json([]);
  const st = await getSettings(req.user.agencyId);
  const eod = new Date(localAt(st.timezone, 1, 0, 0).getTime() - 1); // end of today, agency time
  const now = Date.now();
  // Everyone dials the whole agency's leads (old ones included). `?mine=1` limits it to the user's own.
  const mine = req.query.mine === '1' || req.query.mine === 'true';
  const me = req.user.id, recent = new Date(now - 15 * 60e3);
  const retryBefore = new Date(now - st.retryHours * 3600e3);
  // Skip leads someone is on a call with, or that anyone (the user included) called in the last 15 minutes, and
  // booked leads (an upcoming appointment; they come back if it's cancelled, a no-show, or once its time comes).
  const base = and(viewScope(req.user), ...(mine ? [eq(leads.agentId, me)] : []), isNull(leads.badReason), sql`${leads.phone} <> ''`,
    // People who called in (missed callers, or callers saved as a lead after talking) never go in the Power Dialer.
    eq(leads.fromInbound, false), sql`${leads.source} <> 'Inbound call'`,
    or(isNull(leads.lockedById), eq(leads.lockedById, me)), or(isNull(leads.lastAttemptAt), lt(leads.lastAttemptAt, recent)),
    sql`not exists (select 1 from ${appointments} ap where ap.lead_id = ${leads.id} and ap.status = 'scheduled' and ap.starts_at > now())`);
  // Within each group: the user's own leads first, then unassigned ones, then teammates'.
  const rank = sql`case when ${leads.agentId} = ${me} then 0 when ${leads.agentId} is null then 1 else 2 end`;
  const buckets = [
    ['new', and(eq(leads.stage, 'new'), lt(leads.attempts, st.attemptsDay1)), [rank, desc(leads.createdAt)]],
    ['callback', and(eq(leads.stage, 'followup'), eq(leads.callbackRequested, true), isNotNull(leads.followUpAt), lte(leads.followUpAt, eod)), [rank, asc(leads.followUpAt)]],
    ['followup', and(inArray(leads.stage, ['followup', 'ready', 'quoted', 'requote']), eq(leads.callbackRequested, false), isNotNull(leads.followUpAt), lte(leads.followUpAt, eod)), [rank, asc(leads.followUpAt)]],
    ['retry', and(eq(leads.stage, 'attempted'), lt(leads.attempts, st.maxAttempts), or(isNull(leads.lastAttemptAt), lt(leads.lastAttemptAt, retryBefore))), [rank, sql`coalesce(${leads.lastAttemptAt}, '1970-01-01')`]],
  ] as const;
  const per = Math.min(1000, Math.max(1, Number(req.query.limit) || QUEUE_PER_BUCKET));
  const found = await Promise.all(buckets.map(async ([bucket, where, order]) => {
    const w = and(base, where);
    const [[{ n }], rows] = await Promise.all([
      db.select({ n: sql<number>`count(*)` }).from(leads).where(w),
      db.select().from(leads).where(w).orderBy(...order).limit(per),
    ]);
    return { bucket, n: Number(n), rows };
  }));
  const items = found.flatMap((b) => b.rows.map((lead) => ({ bucket: b.bucket, lead })));
  if (req.query.v === '2') {
    const counts = Object.fromEntries(found.map((b) => [b.bucket, b.n])) as Record<(typeof buckets)[number][0], number>;
    return res.json({ counts, total: found.reduce((t, b) => t + b.n, 0), items });
  }
  res.json(items);
}));

/**
 * Spreadsheet import (SOW 7: leads from the old CRM / vendors). Rows are mapped to these fields in the browser.
 * Duplicates (same phone as an existing lead) are skipped and reported. Imported leads don't start automations unless asked.
 */
leadsRouter.post('/import', ah<AuthedRequest>(async (req, res) => {
  // Cells longer than a field allows are cut to fit rather than rejecting the whole file.
  const cut = (n: number) => z.preprocess((v) => (v == null ? undefined : String(v)), z.string().optional()).transform((v) => v?.slice(0, n));
  const Row = z.object({
    firstName: cut(80), lastName: cut(80), name: cut(160),
    phone: cut(40), email: cut(200), company: cut(160),
    line: cut(40), source: cut(80), stage: cut(40),
    agentEmail: cut(200), notes: cut(5000), createdAt: cut(40),
    address: cut(200), city: cut(100), state: cut(40), zip: cut(20),
  });
  const b = z.object({ rows: z.array(Row).min(1).max(10000), defaultSource: cut(80).transform((v) => v?.trim() || 'Spreadsheet import'), autoAssign: z.boolean().default(true), runAutomations: z.boolean().default(false),
    /** Row number of this batch's first row in the file, when a big file is sent in parts (for the skipped-rows report). */
    offset: z.number().int().min(0).default(0),
    /** Keep rows that have no phone number (e.g. email-only leads from an old CRM). They can't be called until a number is added. */
    allowNoPhone: z.boolean().default(false),
    /** A row whose lead is already in Bliss fills in that lead's empty details (address, city, state, ZIP, email, company). Nothing filled in is overwritten. */
    fillExisting: z.boolean().default(false) }).parse(req.body);
  const team = await db.query.users.findMany({ where: eq(users.agencyId, req.user.agencyId) });
  const importLines = agencyLines((await getSettings(req.user.agencyId)).customLines);
  const existing = b.fillExisting
    ? await db.select({ id: leads.id, phone: leads.phone, email: leads.email, company: leads.company, custom: leads.custom }).from(leads).where(eq(leads.agencyId, req.user.agencyId))
    : (await db.select({ phone: leads.phone, email: leads.email }).from(leads).where(eq(leads.agencyId, req.user.agencyId))).map((l) => ({ ...l, id: '', company: null as string | null, custom: {} as Record<string, string> }));
  // Leads already in Bliss, by the last 10 digits of their phone (the first one wins if a number is on more than one lead).
  const byPhone = new Map<string, (typeof existing)[number]>();
  if (b.fillExisting) for (const l of existing) { const k = l.phone.replace(/\D/g, '').slice(-10); if (k.length >= 7 && !byPhone.has(k)) byPhone.set(k, l); }
  const fills = new Map<string, Partial<typeof leads.$inferInsert>>();
  const seen = new Set(existing.map((l) => l.phone.replace(/\D/g, '').slice(-10)).filter((k) => k.length >= 7));
  const seenEmail = new Set(existing.map((l) => (l.email ?? '').trim().toLowerCase()).filter(Boolean));
  const stageByName = new Map(STAGES.map((k) => [k, k] as const));
  Object.entries({ 'new': 'new', 'contact attempted': 'attempted', 'needs follow-up': 'followup', 'follow up': 'followup', 'ready to quote': 'ready', 'quoted': 'quoted', 'won': 'won', 'sold': 'won', 'lost': 'lost', 'ready for re-quote': 'requote', 'recycled': 'recycled' } as const)
    .forEach(([k, v]) => stageByName.set(k as never, v));
  let duplicates = 0; const skipped: { row: number; reason: string }[] = [];
  const pools = new Map<string, { id: string }[]>(); const turns = new Map<string, { i: number }>();
  // Validate and map every row first, then write in bulk (large migrations send thousands of rows).
  const ready: { lead: typeof leads.$inferInsert; note: string }[] = [];
  for (const [i, r] of b.rows.entries()) {
    const rowNo = i + 2 + b.offset; // header is row 1
    const [first, ...rest] = (r.name ?? '').trim().split(/\s+/);
    const firstName = (r.firstName || first || '').trim(), lastName = (r.lastName || rest.join(' ') || '').trim();
    const phone = (r.phone ?? '').trim();
    const hasPhone = phone.replace(/\D/g, '').length >= 7;
    if (!firstName || (!hasPhone && !b.allowNoPhone)) { skipped.push({ row: rowNo, reason: 'Missing name or phone' }); continue; }
    const email = (r.email ?? '').trim().toLowerCase();
    if (hasPhone) {
      const key = phone.replace(/\D/g, '').slice(-10);
      const had = byPhone.get(key);
      if (had && !fills.has(had.id)) {
        // Already in Bliss: fill in only what the lead is missing.
        const set: Partial<typeof leads.$inferInsert> = {};
        const custom: Record<string, string> = {};
        for (const k of ['address', 'city', 'state', 'zip'] as const) { const v = (r[k] ?? '').trim(); if (v && !(had.custom?.[k] ?? '').trim()) custom[k] = v; }
        if (Object.keys(custom).length) set.custom = { ...(had.custom ?? {}), ...custom };
        const em = (r.email ?? '').trim();
        if (em && !(had.email ?? '').trim()) set.email = em;
        const co = (r.company ?? '').trim();
        if (co && !(had.company ?? '').trim()) set.company = co;
        if (Object.keys(set).length) fills.set(had.id, set);
      }
      if (seen.has(key)) { duplicates++; continue; }
      seen.add(key);
    } else if (email) {
      // No phone: the email is the only way to spot a duplicate.
      if (seenEmail.has(email)) { duplicates++; continue; }
    }
    if (email) seenEmail.add(email);
    const line = importLines.find((l) => l.toLowerCase() === (r.line ?? '').trim().toLowerCase()) ?? 'Auto';
    const stage = stageByName.get((r.stage ?? '').trim().toLowerCase() as never) ?? 'new';
    let agentId = team.find((u) => u.email.toLowerCase() === (r.agentEmail ?? '').trim().toLowerCase())?.id ?? null;
    // Every lead gets an agent: the file's agent email, else the agency's rule (e.g. round robin), taking turns across the whole file.
    if (!agentId) {
      // One turn order per group of agents: with round robin every line shares it; with "line" each line has its own.
      const pool = pools.get(line) ?? await assignmentPool({ agencyId: req.user.agencyId, line }, db, { bulk: true });
      pools.set(line, pool);
      const key = pool.map((u) => u.id).join(',');
      const turn = turns.get(key) ?? { i: 0 };
      turns.set(key, turn);
      agentId = pool.length ? pool[turn.i++ % pool.length].id : null;
    }
    const custom: Record<string, string> = {};
    for (const k of ['address', 'city', 'state', 'zip'] as const) { const v = (r[k] ?? '').trim(); if (v) custom[k] = v; }
    const created = r.createdAt && !Number.isNaN(Date.parse(r.createdAt)) ? new Date(r.createdAt) : new Date();
    ready.push({
      lead: {
        agencyId: req.user.agencyId, firstName: firstName.slice(0, 80), lastName: (lastName || '-').slice(0, 80), phone: hasPhone ? phone : '', email: r.email?.trim() || null,
        company: r.company?.trim() || null, line, type: lineType(line), source: r.source?.trim() || b.defaultSource, stage, agentId, createdAt: created, stageChangedAt: created,
        ...(Object.keys(custom).length ? { custom } : {}),
      },
      note: `Imported from ${b.defaultSource}.${r.notes ? `\n\n${r.notes}` : ''}`,
    });
  }
  for (let i = 0; i < ready.length; i += 500) {
    const part = ready.slice(i, i + 500);
    await db.transaction(async (tx) => {
      const ids = await insertReturning(tx, leads, part.map((p) => p.lead));
      await tx.insert(notes).values(ids.map((x, j) => ({ leadId: x.id, body: part[j].note })));
      if (b.runAutomations) for (const x of ids) await fire(tx, 'new_lead', { agencyId: req.user.agencyId, leadId: x.id });
    });
  }
  for (const [id, set] of fills) await db.update(leads).set(set).where(and(eq(leads.id, id), eq(leads.agencyId, req.user.agencyId)));
  const imported = ready.length;
  if (imported) await notify(db, { agencyId: req.user.agencyId, userId: null, kind: 'lead', text: `${imported} leads imported from a spreadsheet` });
  res.json({ imported, duplicates, updated: fills.size, skipped: skipped.slice(0, 200) });
}));

/**
 * Adds notes to leads that are already in Bliss, matched by their exact phone number (data migrations, e.g. the
 * call/note history from the old CRM after its leads were imported). Unmatched items are counted, not created.
 */
leadsRouter.post('/notes/bulk', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ items: z.array(z.object({ phone: z.string().min(1).max(40), body: z.string().min(1).max(30000) })).min(1).max(2000) }).parse(req.body);
  const phones = [...new Set(b.items.map((i) => i.phone.trim()))];
  const found = await db.select({ id: leads.id, phone: leads.phone, createdAt: leads.createdAt }).from(leads)
    .where(and(eq(leads.agencyId, req.user.agencyId), inArray(leads.phone, phones))).orderBy(desc(leads.createdAt));
  const byPhone = new Map<string, string>();
  for (const l of found) if (!byPhone.has(l.phone)) byPhone.set(l.phone, l.id); // newest lead wins
  const rows = b.items.flatMap((i) => { const leadId = byPhone.get(i.phone.trim()); return leadId ? [{ leadId, body: i.body }] : []; });
  for (let i = 0; i < rows.length; i += 500) await db.insert(notes).values(rows.slice(i, i + 500));
  res.json({ added: rows.length, unmatched: b.items.length - rows.length });
}));
