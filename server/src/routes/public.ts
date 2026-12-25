// Public booking page (SOW 3: "Booking link per agent – leads pick a free time slot"). No sign-in required.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { agencies, leads, users } from '../db/schema.js';
import { LINES, lineType } from '../domain.js';
import { DuplicateLeadError, createOnce } from '../services/dedupe.js';
import { ah, badRequest, notFound } from '../lib/http.js';
import { bookLead, freeSlots } from '../services/booking.js';
import { emitLead } from '../services/realtime.js';
import { insertReturning } from '../db/helpers.js';
import { getSettings } from '../services/rules.js';
import { createLead, validPhone } from './leads.js';
import { notes } from '../db/schema.js';

export const publicRouter = Router();
publicRouter.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false }));

async function agentBySlug(slug: string) {
  const u = await db.query.users.findFirst({ where: and(eq(users.bookingSlug, slug), eq(users.active, true)) });
  if (!u) throw notFound('This booking link is not valid');
  const agency = await db.query.agencies.findFirst({ where: eq(agencies.id, u.agencyId) });
  return { u, agency: agency!, st: await getSettings(u.agencyId) };
}


publicRouter.get('/book/:slug', ah(async (req, res) => {
  const { u, agency, st } = await agentBySlug(String(req.params.slug));
  res.json({ agent: u.name.split(' ')[0] + (u.name.includes(' ') ? ` ${u.name.split(' ').at(-1)![0]}.` : ''), agency: agency.name, brandName: agency.brandName, timezone: st.timezone, lines: LINES, days: await freeSlots(u, st.timezone) });
}));

publicRouter.post('/book/:slug', ah(async (req, res) => {
  const { u, st } = await agentBySlug(String(req.params.slug));
  const b = z.object({
    firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), phone: z.string().trim().max(40).refine(validPhone, 'Enter a 10-digit phone number'), email: z.string().email().or(z.literal('')).optional(),
    line: z.string().trim().min(1).max(40), slot: z.string().datetime(), note: z.string().max(500).optional(),
  }).parse(req.body);
  const slot = new Date(b.slot);
  const valid = (await freeSlots(u, st.timezone)).some((d) => d.slots.includes(slot.toISOString()));
  if (!valid) throw badRequest('That time was just taken. Please pick another slot.');
  // Match an existing lead (same phone or email) in this agency, otherwise create one owned by this agent.
  const { lead } = await createOnce(u.agencyId, b.phone, b.email, async () => (await insertReturning(db, leads, {
    agencyId: u.agencyId, firstName: b.firstName, lastName: b.lastName, phone: b.phone, email: b.email || null,
    line: b.line, type: lineType(b.line), source: 'Booking link', agentId: u.id,
  }))[0]);
  const result = await db.transaction(async (tx) => {
    const { when } = await bookLead(tx, { lead, agent: u, slot, tz: st.timezone, via: `through ${u.name}'s booking link`, note: b.note });
    return { lead, when };
  });
  emitLead(u.agencyId, result.lead.agentId, existingOrNew(result.lead.createdAt), { id: result.lead.id });
  res.status(201).json({ ok: true, when: result.when });
}));

const existingOrNew = (createdAt: Date) => (Date.now() - createdAt.getTime() < 10_000 ? 'lead:new' : 'lead:changed');

/** The agency shown on the public Privacy, Text messaging terms and Get a quote pages (single-agency installs: the first agency). */
async function publicAgency() {
  const a = (await db.select().from(agencies).orderBy(agencies.createdAt).limit(1))[0];
  if (!a) throw notFound('Not set up yet');
  const st = await getSettings(a.id);
  return { a, st, info: { name: st.business.legalName || a.name, brand: a.name, ...st.business, optOutKeywords: st.optOutKeywords, lines: LINES } };
}
publicRouter.get('/agency', ah(async (_req, res) => { res.json((await publicAgency()).info); }));

/** Get a quote form: creates a lead and records whether they agreed to texts (with the exact wording and time). */
export const SMS_CONSENT = 'I agree to receive text messages from {name} about my insurance quote and policy, including follow-ups and appointment reminders. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of purchase.';
publicRouter.post('/quote', ah(async (req, res) => {
  const { a, info } = await publicAgency();
  const b = z.object({
    firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), phone: z.string().trim().min(7).max(40),
    email: z.string().trim().email().or(z.literal('')).optional(), line: z.string().trim().min(1).max(40), smsConsent: z.boolean(), website: z.string().max(0).optional(),
  }).parse(req.body);
  if (b.phone.replace(/\D/g, '').length < 10) throw badRequest('Enter a 10-digit phone number');
  let lead;
  try {
    lead = await createLead(a.id, { firstName: b.firstName, lastName: b.lastName, phone: b.phone, email: b.email ?? '', line: b.line, source: 'Website Form', smsConsent: b.smsConsent });
  } catch (e) {
    if (!(e instanceof DuplicateLeadError)) throw e;
    // Already a lead: note the new request on it instead of making a second lead.
    lead = e.lead;
    await db.insert(notes).values({ leadId: lead.id, body: `Submitted the Get a quote form again (${b.line}) as ${b.firstName} ${b.lastName}${b.email ? ` · ${b.email}` : ''}.` });
  }
  const when = new Date().toISOString();
  await db.insert(notes).values({ leadId: lead.id, body: b.smsConsent
    ? `Agreed to receive text messages on the Get a quote form (${when}, from ${req.ip ?? 'unknown'}):\n"${SMS_CONSENT.replace('{name}', info.name)}"`
    : `Did NOT tick the text-message consent box on the Get a quote form (${when}). Call or email only until they agree to texts.` });
  res.status(201).json({ ok: true });
}));
