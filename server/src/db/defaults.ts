// Starting content for a new agency: message templates, the default automations, campaigns and lead sources.
// Used by the demo seed and by bootstrap.ts (first production setup).
import { randomBytes } from 'node:crypto';
import type { DB } from './client.js';
import { campaigns, leadSources, templates } from './schema.js';
import { installDefaultAutomations, newLeadCadence, reContactFlow } from '../services/automation.js';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from './client.js';
import { agencies, automations } from './schema.js';

/** Templates used by the new-lead follow-up cadence (client spec). */
export const CADENCE_TEMPLATES: { channel: 'sms' | 'email'; name: string; subject?: string; body: string }[] = [
  { channel: 'sms', name: 'Follow-up text (1 hour)', body: 'Hi {first}, it’s {agent} with {agency}. I tried to reach you about your {line} quote. When’s a good time for a quick call? Or pick a time here: {booking}' },
  { channel: 'email', name: 'Follow-up email (day 1)', subject: 'Your {line} quote from {agency}', body: 'Hi {first},\n\nThanks for requesting a {line} quote. I tried calling but couldn’t reach you. Reply with a good time to talk, or book a time that suits you here: {booking}\n\n{agent}\n{agency}' },
  { channel: 'sms', name: 'Follow-up text (day 2)', body: 'Hi {first}, {agent} here from {agency}. Still happy to help with your {line} quote. It only takes about 5 minutes. Reply with a good time to call.' },
  { channel: 'email', name: 'Follow-up email (day 2)', subject: 'Quick question about your {line} quote', body: 'Hi {first},\n\nI’d love to get your {line} quote finished. Most people save time and money with a 5-minute call. Book a time here: {booking}\n\n{agent}\n{agency}' },
  { channel: 'sms', name: 'Follow-up text (every few days)', body: 'Hi {first}, it’s {agent} at {agency}. Want me to finish your {line} quote? Reply YES and I’ll call, or pick a time: {booking}' },
  { channel: 'email', name: 'Follow-up email (every few days)', subject: 'Still looking for {line} insurance?', body: 'Hi {first},\n\nJust checking in. If you’re still shopping for {line} insurance, I can compare a few carriers for you. Reply or book a time: {booking}\n\n{agent}\n{agency}' },
  { channel: 'sms', name: 'Monthly check-in text', body: 'Hi {first}, {agent} from {agency} here. Rates change often. Want a fresh {line} quote? {booking}' },
  { channel: 'email', name: 'Monthly check-in email', subject: 'A fresh look at your {line} insurance', body: 'Hi {first},\n\nRates change throughout the year. If you’d like, I can run a fresh {line} quote and see if we can lower what you pay. Book a time here: {booking}\n\n{agent}\n{agency}' },
];

/** [name, isVendor] */
export const DEFAULT_SOURCES = [['Facebook Ads', false], ['Google Ads', false], ['EverQuote', true], ['MediaAlpha', true], ['Website Form', false], ['Referral', false], ['Instagram', false]] as const;

type Exec = DB | Parameters<Parameters<DB['transaction']>[0]>[0];

export async function installAgencyDefaults(x: Exec, agencyId: string, sourceCosts: Record<string, number> = {}) {
  await x.insert(templates).values([
    { agencyId, channel: 'sms', name: 'Welcome', body: 'Hi {first}, thanks for requesting a quote with {agency}! {agent} will call you shortly. Reply STOP to opt out.' },
    { agencyId, channel: 'sms', name: 'Missed you', body: 'Hi {first}, {agent} here from {agency}. Sorry I missed you! When is a good time to talk about your {line} quote?' },
    { agencyId, channel: 'sms', name: 'Booking link', body: 'Hi {first}, pick a time that works for you here: {booking}' },
    { agencyId, channel: 'sms', name: 'Quote ready', body: 'Good news {first}! Your {line} quote is ready. Can I give you a quick call?' },
    { agencyId, channel: 'sms', name: 'Rebook missed appointment', body: 'Hi {first}, we missed you today. Pick a new time that works for you here: {booking}' },
    { agencyId, channel: 'sms', name: 'Review request', body: 'Thanks for choosing {agency}, {first}! Would you leave us a quick review? Google: {google} · Facebook: {facebook} · Yelp: {yelp}' },
    { agencyId, channel: 'email', name: 'Welcome email', subject: 'Welcome to {agency}', body: 'Hi {first},\n\nThanks for reaching out about {line} coverage. {agent} will call you shortly, or you can book a time here: {booking}\n\n{agency}' },
    { agencyId, channel: 'email', name: 'Quote follow-up', subject: 'Your {line} quote', body: 'Hi {first},\n\nFollowing up on the {line} quote I sent. Happy to answer questions or adjust coverage.\n\n{agent}\n{agency}' },
    ...CADENCE_TEMPLATES.map((x) => ({ ...x, agencyId })),
    { agencyId, channel: 'email', name: 'Renewal review', subject: 'Time for your annual policy review', body: 'Hi {first},\n\nYour policy renews soon. Let\'s spend 15 minutes making sure your coverage still fits: {booking}\n\n{agent}' },
  ]);
  await installDefaultAutomations(x, agencyId);
  await x.insert(campaigns).values([
    { agencyId, kind: 'birthday', name: 'Birthday messages', channel: 'sms', body: 'Happy birthday, {first}! Wishing you a great year from all of us at {agency}.' },
    { agencyId, kind: 'holiday', name: 'Thanksgiving', holidayDate: '11-26', body: 'Happy Thanksgiving from all of us at {agency}!' },
    { agencyId, kind: 'holiday', name: 'Christmas', holidayDate: '12-25', body: 'Merry Christmas, {first}! Thank you for trusting {agency}.' },
    { agencyId, kind: 'holiday', name: "New Year's Day", holidayDate: '01-01', body: 'Happy New Year, {first}! Here’s to a safe and healthy year.' },
    { agencyId, kind: 'holiday', name: 'Independence Day', holidayDate: '07-04', active: false, body: 'Happy 4th of July from {agency}!' },
  ]);
  await x.insert(leadSources).values(DEFAULT_SOURCES.map(([name, isVendor]) => ({ agencyId, name, isVendor, costPerLead: sourceCosts[name] ?? 0, webhookKey: randomBytes(16).toString('hex') })));
}

/**
 * One-time upgrade for agencies created before the client feedback: adds the cadence templates, the
 * follow-up cadence and re-contact flows, and switches off the old "New-lead drip". Safe to run on every start.
 */
export async function upgradeAgencyDefaults() {
  for (const a of await db.select({ id: agencies.id }).from(agencies)) {
    const have = await db.query.automations.findFirst({ where: and(eq(automations.agencyId, a.id), eq(automations.name, 'New-lead follow-up cadence')) });
    if (have) {
      // An earlier upgrade added these switched off and never touched since: switch them on.
      if (!have.active && have.updatedAt.getTime() - have.createdAt.getTime() < 1000) {
        await db.update(automations).set({ active: true, updatedAt: new Date() })
          .where(and(eq(automations.agencyId, a.id), inArray(automations.name, ['New-lead follow-up cadence', 'Re-contact quiet leads']), eq(automations.active, false), sql`timestampdiff(microsecond, ${automations.createdAt}, ${automations.updatedAt}) < 1000000`));
      }
      continue;
    }
    await db.transaction(async (tx) => {
      const existing = new Set((await tx.query.templates.findMany({ where: eq(templates.agencyId, a.id) })).map((x) => x.name));
      const missing = CADENCE_TEMPLATES.filter((x) => !existing.has(x.name));
      if (missing.length) await tx.insert(templates).values(missing.map((x) => ({ ...x, agencyId: a.id })));
      const tpl = await tx.query.templates.findMany({ where: eq(templates.agencyId, a.id) });
      const t = (name: string) => tpl.find((x) => x.name === name)?.id ?? null;
      await tx.update(automations).set({ active: false }).where(and(eq(automations.agencyId, a.id), inArray(automations.name, ['New-lead drip'])));
      await tx.insert(automations).values([{ ...newLeadCadence(t), agencyId: a.id, active: true }, { ...reContactFlow(t), agencyId: a.id, active: true }]);
    });
    console.log(`Added the follow-up cadence to agency ${a.id}`);
  }
}

/**
 * One-time fix: call-backs and quote follow-ups used to be booked at 10:00 UTC (4 AM in Minnesota) because the server
 * runs on UTC. Upcoming ones are moved to 10:00 in the agency's own time zone, so reminders go out at the right time.
 */
export async function fixUtcMorningBookings() {
  const { appointments, leads } = await import('./schema.js');
  const { getSettings } = await import('../services/rules.js');
  const { zonedToUtc } = await import('../services/hours.js');
  for (const a of await db.select({ id: agencies.id, settings: agencies.settings }).from(agencies)) {
    if ((a.settings as Record<string, unknown> | null)?.fixedUtcMorningBookings) continue;
    const tz = (await getSettings(a.id)).timezone;
    const at10 = (d: Date) => zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 10, 0, tz);
    const bad = (d: Date | null) => !!d && d.getTime() > Date.now() && d.getUTCHours() === 10 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
    let n = 0;
    const appts = await db.select({ id: appointments.id, startsAt: appointments.startsAt }).from(appointments)
      .innerJoin(leads, eq(appointments.leadId, leads.id)).where(and(eq(leads.agencyId, a.id), inArray(appointments.type, ['Call-back'])));
    for (const x of appts) if (bad(x.startsAt)) { await db.update(appointments).set({ startsAt: at10(x.startsAt) }).where(eq(appointments.id, x.id)); n++; }
    const ls = await db.select({ id: leads.id, f: leads.followUpAt }).from(leads).where(and(eq(leads.agencyId, a.id), sql`${leads.followUpAt} > now()`));
    for (const x of ls) if (bad(x.f)) { await db.update(leads).set({ followUpAt: at10(x.f!) }).where(eq(leads.id, x.id)); n++; }
    const cur = await getSettings(a.id);
    await db.update(agencies).set({ settings: { ...cur, fixedUtcMorningBookings: true } as typeof cur }).where(eq(agencies.id, a.id));
    if (n) console.log(`Moved ${n} call-backs/follow-ups from 4 AM to 10 AM local for agency ${a.id}`);
  }
}

/** One-time: fills "Current carrier" on existing leads from the vendor form answers saved in their notes. */
export async function backfillCurrentCarrier() {
  const { leads, notes } = await import('./schema.js');
  for (const a of await db.select({ id: agencies.id, settings: agencies.settings }).from(agencies)) {
    if ((a.settings as Record<string, unknown> | null)?.backfilledCarrier) continue;
    const rows = await db.select({ id: leads.id, custom: leads.custom, body: notes.body }).from(notes).innerJoin(leads, eq(notes.leadId, leads.id))
      .where(and(eq(leads.agencyId, a.id), sql`${notes.body} like 'Form answers from%'`));
    let n = 0;
    for (const r of rows) {
      if (r.custom?.carrier) continue;
      const m = r.body.match(/^(?:current_?insurer|current_?carrier|current_insurance_company|current_insurance_carrier|insurance_company|current_company|insurer): *(.+)$/im);
      const v = m?.[1].trim();
      if (!v || /^(true|false|yes|no|\d+)$/i.test(v) || v.length > 80) continue;
      await db.update(leads).set({ custom: { ...(r.custom ?? {}), carrier: v } }).where(eq(leads.id, r.id));
      n++;
    }
    const { getSettings } = await import('../services/rules.js');
    const cur = await getSettings(a.id);
    await db.update(agencies).set({ settings: { ...cur, backfilledCarrier: true } as typeof cur }).where(eq(agencies.id, a.id));
    if (n) console.log(`Filled Current carrier on ${n} leads for agency ${a.id}`);
  }
}

/** One-time: clears the "Bad number" flags Bliss set by itself from carrier responses (agents' own flags stay). */
export async function clearSystemBadNumbers() {
  const { leads, notes } = await import('./schema.js');
  for (const a of await db.select({ id: agencies.id, settings: agencies.settings }).from(agencies)) {
    if ((a.settings as Record<string, unknown> | null)?.clearedSystemBadNumbers) continue;
    const rows = await db.select({ id: leads.id }).from(leads).where(and(eq(leads.agencyId, a.id), eq(leads.badReason, 'bad_number'), isNull(leads.badById)));
    for (const r of rows) {
      const auto = await db.query.notes.findFirst({ where: and(eq(notes.leadId, r.id), sql`${notes.body} = 'System marked this lead as Bad number.'`) });
      if (!auto) continue; // flagged some other way: leave it
      await db.update(leads).set({ badReason: null, badAt: null, updatedAt: new Date() }).where(eq(leads.id, r.id));
      await db.insert(notes).values({ leadId: r.id, userId: null, body: 'Bad number flag removed: it was set automatically from a carrier response, not by an agent. The lead is back in the dialer.' });
    }
    const { getSettings } = await import('../services/rules.js');
    const cur = await getSettings(a.id);
    await db.update(agencies).set({ settings: { ...cur, clearedSystemBadNumbers: true } as typeof cur }).where(eq(agencies.id, a.id));
    if (rows.length) console.log(`Cleared automatic Bad number flags for agency ${a.id}`);
  }
}
