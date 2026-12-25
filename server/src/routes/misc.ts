import { Router } from 'express';
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { customers, leads, leadSources, notes, notifications, policies, sales, users } from '../db/schema.js';
import { sendTeamEmail } from '../services/mailer.js';
import { env } from '../config.js';
import { gte } from 'drizzle-orm';
import { CARRIERS, LINES, agencyLines, orderCarriers } from '../domain.js';
import { getSettings } from '../services/rules.js';
import { ah, badRequest } from '../lib/http.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { notify, runAutoMoves, setStage } from '../services/rules.js';
import { fire } from '../services/automation.js';
import { insertReturning } from '../db/helpers.js';
import { getVisibleLead } from '../services/scope.js';

export const notificationsRouter = Router();

const mine = (r: AuthedRequest) => and(
  eq(notifications.agencyId, r.user.agencyId),
  r.user.role === 'admin' ? or(isNull(notifications.userId), eq(notifications.userId, r.user.id)) : eq(notifications.userId, r.user.id),
);

notificationsRouter.get('/', ah<AuthedRequest>(async (req, res) => {
  res.json(await db.select().from(notifications).where(mine(req)).orderBy(desc(notifications.createdAt)).limit(30));
}));
notificationsRouter.post('/read-all', ah<AuthedRequest>(async (req, res) => {
  await db.update(notifications).set({ readAt: new Date() }).where(and(mine(req), isNull(notifications.readAt)));
  res.json({ ok: true });
}));

export const wonRouter = Router();

/** Won → create customer + policy + sale, queue a review request (SOW 6). */
wonRouter.post('/:id/won', ah<AuthedRequest>(async (req, res) => {
  const lead = await getVisibleLead(req.user, String(req.params.id));
  const body = z.object({
    carrier: z.string().min(1).max(80),
    line: z.string().trim().min(1).max(40),
    premium: z.number().positive().max(10_000_000, 'Premium looks too large'),
    policyNumber: z.string().min(1).max(60),
    effectiveDate: z.string().date(),
    /** Who made the sale; defaults to the person marking it won. The sale and commission credit go to them. */
    soldById: z.string().uuid().optional(),
  }).parse(req.body);
  let seller = { id: req.user.id, name: req.user.name };
  if (body.soldById && body.soldById !== req.user.id) {
    const u = await db.query.users.findFirst({ where: and(eq(users.id, body.soldById), eq(users.agencyId, req.user.agencyId)) });
    if (!u) throw badRequest('That teammate wasn’t found');
    seller = { id: u.id, name: u.name };
  }
  // A won lead can take more policies (e.g. Home after Auto): each is added to the same customer and counts as its own sale.
  const another = lead.stage === 'won';
  const effective = new Date(`${body.effectiveDate}T12:00:00`);
  const renewal = new Date(effective); renewal.setFullYear(renewal.getFullYear() + 1);
  const result = await db.transaction(async (tx) => {
    let cust = await tx.query.customers.findFirst({ where: eq(customers.leadId, lead.id) });
    if (!cust) {
      [cust] = await insertReturning(tx, customers, {
        agencyId: lead.agencyId, leadId: lead.id, agentId: seller.id, name: `${lead.firstName} ${lead.lastName}`,
        company: lead.company, phone: lead.phone, email: lead.email, type: lead.type, dob: lead.custom.dob ?? null, source: lead.source,
      });
    }
    const [policy] = await insertReturning(tx, policies, {
      customerId: cust.id, agentId: seller.id, policyNumber: body.policyNumber, carrier: body.carrier, line: body.line,
      premium: body.premium, effectiveDate: effective, renewalDate: renewal,
    });
    await tx.insert(sales).values({
      agencyId: lead.agencyId, customerId: cust.id, policyId: policy.id, agentId: seller.id, carrier: body.carrier,
      line: body.line, source: lead.source, premium: body.premium, soldAt: new Date(),
    });
    // An unassigned lead becomes the seller's.
    if (!lead.agentId) await tx.update(leads).set({ agentId: seller.id }).where(eq(leads.id, lead.id));
    if (another) await tx.insert(notes).values({ leadId: lead.id, userId: req.user.id, body: `Another policy added: ${body.line} with ${body.carrier}, $${body.premium.toLocaleString('en-US')}/yr (policy ${body.policyNumber})` });
    else await setStage(tx, lead, 'won', { id: req.user.id, name: req.user.name }, 'policy created');
    // The review request and other "won" automations run once, on the first policy.
    if (!another) await fire(tx, 'policy_won', { agencyId: lead.agencyId, leadId: lead.id, customerId: cust.id, policyId: policy.id });
    await notify(tx, { agencyId: lead.agencyId, userId: null, kind: 'sale', text: `Sale: ${cust.name} · ${body.line} · $${body.premium.toLocaleString('en-US')}`, leadId: lead.id });
    return { customer: cust, policy };
  });
  res.status(201).json(result);
  void announceSale(lead.agencyId, seller.id, req.user.name, { line: body.line, carrier: body.carrier, premium: body.premium, customer: result.customer.name })
    .catch((e) => console.error('sale email failed', e));
}));

/** Every sale is emailed to the whole team (everyone active), so the office can celebrate it. */
async function announceSale(agencyId: string, agentId: string, fallbackName: string, s: { line: string; carrier: string; premium: number; customer: string }) {
  const agent = await db.query.users.findFirst({ where: eq(users.id, agentId) });
  const who = agent?.name ?? fallbackName;
  const team = await db.query.users.findMany({ where: and(eq(users.agencyId, agencyId), eq(users.active, true)) });
  const premium = `$${Math.round(s.premium).toLocaleString('en-US')}`;
  const subject = `🎉 New sale: ${who} sold ${s.line} · ${premium}`;
  const body = `Congratulations ${who}!\n\n${who} just closed a new ${s.line} policy with ${s.carrier} for ${s.customer}.\nAnnual premium: ${premium}\n\nGreat work, team!\n\nOpen Bliss: ${env.CLIENT_ORIGIN}`;
  for (const u of team) await sendTeamEmail(db, { agencyId, to: u.email, subject, body });
}



export const metaRouter = Router();
metaRouter.get('/lookups', ah<AuthedRequest>(async (req, res) => {
  const sources = await db.select().from(leadSources).where(eq(leadSources.agencyId, req.user.agencyId));
  // Webhook keys are secrets: only admins see them.
  const st = await getSettings(req.user.agencyId);
  res.json({ sources: sources.map((x) => (req.user.role === 'admin' ? x : { ...x, webhookKey: null })), carriers: orderCarriers(st.carriers.length ? st.carriers : CARRIERS), lines: agencyLines(st.customLines), customLines: st.customLines ?? [] });
}));
metaRouter.post('/auto-moves', ah<AuthedRequest>(async (req, res) => {
  res.json({ moved: await runAutoMoves(req.user.agencyId) });
}));

/** The newest sale in the agency (last 10 minutes), so every screen can show a short celebration. */
metaRouter.get('/latest-sale', ah<AuthedRequest>(async (req, res) => {
  const [s] = await db.select({ id: sales.id, line: sales.line, premium: sales.premium, soldAt: sales.soldAt, agentName: users.name })
    .from(sales).leftJoin(users, eq(sales.agentId, users.id))
    .where(and(eq(sales.agencyId, req.user.agencyId), gte(sales.soldAt, new Date(Date.now() - 10 * 60e3))))
    .orderBy(desc(sales.soldAt)).limit(1);
  res.json(s ?? null);
}));
