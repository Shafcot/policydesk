// Book of business: customers, policies, renewals, import, sales ledger, targets, reports.
import { Router } from 'express';
import { and, asc, desc, eq, gt, gte, like, lt, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { agencies, calls, customers, leads, leadSources, policies, sales, users } from '../db/schema.js';
import { LINES, lineType, META_SOURCE, NOT_REACHED, PERSONAL_LINES } from '../domain.js';
import { enabled } from '../integrations/settings.js';
import { ah, badRequest, notFound } from '../lib/http.js';
import { isManager, type AuthedRequest } from '../middleware/auth.js';
import { getSettings } from '../services/rules.js';
import { insertReturning } from '../db/helpers.js';
import { targetPeriod, zonedToUtc } from '../services/hours.js';
import { salesTeam } from '../services/scope.js';

/** ROI counts the agency's 10% of sales revenue (its commission), not the full premium. */
const ROI_SHARE = 0.1;

export const bookRouter = Router();

const custScope = (r: AuthedRequest): SQL => isManager(r.user)
  ? eq(customers.agencyId, r.user.agencyId)
  : and(eq(customers.agencyId, r.user.agencyId), eq(customers.agentId, r.user.id))!;
const saleScope = (r: AuthedRequest): SQL => isManager(r.user)
  ? eq(sales.agencyId, r.user.agencyId)
  : and(eq(sales.agencyId, r.user.agencyId), eq(sales.agentId, r.user.id))!;

/* ---------- customers & policies ---------- */

bookRouter.get('/customers', ah<AuthedRequest>(async (req, res) => {
  const { q } = z.object({ q: z.string().optional() }).parse(req.query);
  const where = [custScope(req)];
  // MySQL's default collation is case-insensitive, so LIKE matches regardless of case.
  if (q) { const pat = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`; where.push(or(like(customers.name, pat), like(customers.phone, pat), like(customers.company, pat))!); }
  const rows = await db.select({
    c: customers, agentName: users.name,
    policyCount: sql<number>`(select count(*) from policies p where p.customer_id = ${customers.id})`,
    premium: sql<number>`(select cast(coalesce(sum(p.premium),0) as double) from policies p where p.customer_id = ${customers.id})`,
  }).from(customers).leftJoin(users, eq(customers.agentId, users.id)).where(and(...where)).orderBy(desc(customers.createdAt)).limit(500);
  res.json(rows.map((r) => ({ ...r.c, agentName: r.agentName, policyCount: r.policyCount, premium: Number(r.premium) })));
}));

bookRouter.get('/customers/:id', ah<AuthedRequest>(async (req, res) => {
  // Loaded in two queries: nested relation loading needs LATERAL joins, which MariaDB doesn't have.
  const base = await db.query.customers.findFirst({ where: and(eq(customers.id, String(req.params.id)), custScope(req)) });
  if (!base) throw notFound('Customer not found');
  const c = { ...base, policies: await db.select().from(policies).where(eq(policies.customerId, base.id)) };
  const agent = c.agentId ? await db.query.users.findFirst({ where: eq(users.id, c.agentId) }) : null;
  let history = null;
  if (c.leadId) {
    const [h] = await db.select({
      calls: sql<number>`(select count(*) from calls where lead_id = ${c.leadId})`,
      messages: sql<number>`(select count(*) from messages where lead_id = ${c.leadId})`,
      notes: sql<number>`(select count(*) from notes where lead_id = ${c.leadId})`,
    }).from(agencies).limit(1);
    history = h;
  }
  res.json({ ...c, agentName: agent?.name ?? null, history });
}));

const PolicyIn = z.object({ carrier: z.string().min(1), line: z.string().trim().min(1).max(40), premium: z.number().positive().max(10_000_000, 'Premium looks too large'), policyNumber: z.string().min(1), effectiveDate: z.string().date() });

bookRouter.post('/customers/:id/policies', ah<AuthedRequest>(async (req, res) => {
  const c = await db.query.customers.findFirst({ where: and(eq(customers.id, String(req.params.id)), custScope(req)) });
  if (!c) throw notFound('Customer not found');
  const b = PolicyIn.parse(req.body);
  const eff = new Date(`${b.effectiveDate}T12:00:00`); const ren = new Date(eff); ren.setFullYear(ren.getFullYear() + 1);
  const p = await db.transaction(async (tx) => {
    const [p] = await insertReturning(tx, policies, { customerId: c.id, agentId: c.agentId, policyNumber: b.policyNumber, carrier: b.carrier, line: b.line, premium: b.premium, effectiveDate: eff, renewalDate: ren });
    await tx.insert(sales).values({ agencyId: c.agencyId, customerId: c.id, policyId: p.id, agentId: c.agentId, carrier: b.carrier, line: b.line, source: c.source, premium: b.premium, soldAt: new Date() });
    return p;
  });
  res.status(201).json(p);
}));

/** Edits a policy. Carrier, line and premium changes also update its sale in the ledger. */
bookRouter.patch('/policies/:id', ah<AuthedRequest>(async (req, res) => {
  const b = z.object({
    carrier: z.string().min(1).max(80).optional(), line: z.string().trim().min(1).max(40).optional(), premium: z.number().positive().max(10_000_000, 'Premium looks too large').optional(),
    policyNumber: z.string().min(1).max(60).optional(), effectiveDate: z.string().date().optional(), renewalDate: z.string().date().optional(),
    status: z.enum(['active', 'cancelled', 'lapsed']).optional(),
  }).parse(req.body);
  const [row] = await db.select({ p: policies }).from(policies).innerJoin(customers, eq(policies.customerId, customers.id))
    .where(and(eq(policies.id, String(req.params.id)), custScope(req))).limit(1);
  if (!row) throw notFound('Policy not found');
  const day = (d: string) => new Date(`${d}T12:00:00`);
  const set: Partial<typeof policies.$inferInsert> = {
    ...(b.carrier ? { carrier: b.carrier } : {}), ...(b.line ? { line: b.line } : {}), ...(b.premium ? { premium: b.premium } : {}),
    ...(b.policyNumber ? { policyNumber: b.policyNumber } : {}), ...(b.status ? { status: b.status } : {}),
    ...(b.effectiveDate ? { effectiveDate: day(b.effectiveDate) } : {}), ...(b.renewalDate ? { renewalDate: day(b.renewalDate) } : {}),
  };
  if (!Object.keys(set).length) throw badRequest('Nothing to change');
  await db.transaction(async (tx) => {
    await tx.update(policies).set(set).where(eq(policies.id, row.p.id));
    const saleSet = { ...(b.carrier ? { carrier: b.carrier } : {}), ...(b.line ? { line: b.line } : {}), ...(b.premium ? { premium: b.premium } : {}) };
    if (Object.keys(saleSet).length) await tx.update(sales).set(saleSet).where(eq(sales.policyId, row.p.id));
  });
  res.json(await db.query.policies.findFirst({ where: eq(policies.id, row.p.id) }));
}));

bookRouter.get('/policies', ah<AuthedRequest>(async (req, res) => {
  const { renewWithinDays } = z.object({ renewWithinDays: z.coerce.number().int().min(1).max(365).optional() }).parse(req.query);
  const where = [custScope(req)];
  if (renewWithinDays) where.push(gt(policies.renewalDate, new Date()), lt(policies.renewalDate, new Date(Date.now() + renewWithinDays * 864e5)));
  const rows = await db.select({ p: policies, customerName: customers.name, agentName: users.name })
    .from(policies).innerJoin(customers, eq(policies.customerId, customers.id)).leftJoin(users, eq(policies.agentId, users.id))
    .where(and(...where)).orderBy(asc(policies.renewalDate)).limit(1000);
  res.json(rows.map((r) => ({ ...r.p, customerName: r.customerName, agentName: r.agentName })));
}));

/** Spreadsheet import (rows parsed in the browser). Matches agents by email; unmatched rows go to the importing user. */
bookRouter.post('/customers/import', ah<AuthedRequest>(async (req, res) => {
  const Row = z.object({
    name: z.string().min(1), phone: z.string().optional(), email: z.string().optional(), type: z.string().optional(),
    carrier: z.string().optional(), line: z.string().optional(), premium: z.coerce.number().min(0).max(10_000_000).optional(),
    effective_date: z.string().optional(), policy_number: z.string().optional(), agent_email: z.string().optional(),
  });
  const { rows } = z.object({ rows: z.array(Row).min(1).max(5000) }).parse(req.body);
  const team = await db.query.users.findMany({ where: eq(users.agencyId, req.user.agencyId) });
  let imported = 0; const skipped: { row: number; reason: string }[] = [];
  const digits10 = (v?: string | null) => (v ?? '').replace(/\D/g, '').slice(-10);
  const known = (await db.select({ id: customers.id, agentId: customers.agentId, name: customers.name, phone: customers.phone, email: customers.email }).from(customers).where(eq(customers.agencyId, req.user.agencyId)))
    .map((k) => ({ id: k.id, agentId: k.agentId, name: k.name.trim().toLowerCase(), d10: digits10(k.phone), email: (k.email ?? '').trim().toLowerCase() }));
  await db.transaction(async (tx) => {
    for (const [i, r] of rows.entries()) {
      const line = LINES.find((l) => l.toLowerCase() === (r.line ?? '').toLowerCase());
      const agent = team.find((u) => u.email.toLowerCase() === (r.agent_email ?? '').toLowerCase());
      // Same person already in the book (same name and same phone or email, e.g. the file was imported twice):
      // reuse them instead of creating a duplicate, and don't add a policy number they already have.
      const name = r.name.trim(), d10 = digits10(r.phone), em = (r.email ?? '').trim().toLowerCase();
      const same = known.find((k) => k.name === name.toLowerCase() && ((d10.length === 10 && k.d10 === d10) || (!!em && k.email === em)));
      let c: { id: string; agentId: string | null };
      if (same) c = { id: same.id, agentId: same.agentId };
      else {
        [c] = await insertReturning(tx, customers, {
          agencyId: req.user.agencyId, agentId: agent?.id ?? null, name, phone: r.phone || null, email: r.email || null,
          type: r.type?.toLowerCase() === 'commercial' || (line && lineType(line) === 'commercial') ? 'commercial' : 'personal', source: 'Spreadsheet import', imported: true,
        });
        known.push({ id: c.id, agentId: c.agentId, name: name.toLowerCase(), d10, email: em });
        imported++;
      }
      if (same && r.policy_number && (await tx.select({ id: policies.id }).from(policies).where(and(eq(policies.customerId, c.id), eq(policies.policyNumber, r.policy_number))).limit(1)).length) {
        skipped.push({ row: i + 2, reason: 'Already imported (same customer and policy number)' });
        continue;
      }
      if (same && !(line && r.premium && r.premium > 0)) { skipped.push({ row: i + 2, reason: 'Already a customer' }); continue; }
      if (line && r.premium && r.premium > 0) {
        const eff = r.effective_date && !Number.isNaN(Date.parse(r.effective_date)) ? new Date(r.effective_date) : new Date();
        const ren = new Date(eff); ren.setFullYear(ren.getFullYear() + 1);
        while (ren < new Date()) ren.setFullYear(ren.getFullYear() + 1);
        await tx.insert(policies).values({ customerId: c.id, agentId: c.agentId, policyNumber: r.policy_number || `IMP-${i + 1}`, carrier: r.carrier || 'Unknown', line, premium: r.premium, effectiveDate: eff, renewalDate: ren });
      } else if (r.line || r.premium) skipped.push({ row: i + 2, reason: 'Customer imported without a policy (line or premium missing/invalid)' });
    }
  });
  res.json({ imported, skipped });
}));

/* ---------- sales ledger ---------- */

/** The last 12 target months for the ledger's month filter (e.g. "Nov 20 – Dec 19"). */
bookRouter.get('/sales/months', ah<AuthedRequest>(async (req, res) => {
  const st = await getSettings(req.user.agencyId);
  res.json(Array.from({ length: 12 }, (_, i) => { const p = targetPeriod(st, new Date(), -i); return { key: p.key, label: p.label }; }));
}));

bookRouter.get('/sales', ah<AuthedRequest>(async (req, res) => {
  const q = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional(), agent: z.string().uuid().optional() }).parse(req.query);
  const where = [saleScope(req)];
  if (q.month) {
    // `month` is a target month's key (the month it starts in); the agency's target months can start on any day.
    const st = await getSettings(req.user.agencyId);
    const p = Array.from({ length: 36 }, (_, i) => targetPeriod(st, new Date(), -i)).find((x) => x.key === q.month);
    if (p) where.push(gte(sales.soldAt, p.start), lt(sales.soldAt, p.end));
  }
  if (q.agent && isManager(req.user)) where.push(eq(sales.agentId, q.agent));
  const rows = await db.select({ s: sales, customerName: customers.name, policyNumber: policies.policyNumber, agentName: users.name })
    .from(sales).innerJoin(customers, eq(sales.customerId, customers.id)).innerJoin(policies, eq(sales.policyId, policies.id)).leftJoin(users, eq(sales.agentId, users.id))
    .where(and(...where)).orderBy(desc(sales.soldAt)).limit(2000);
  res.json(rows.map((r) => ({ ...r.s, customerName: r.customerName, policyNumber: r.policyNumber, agentName: r.agentName })));
}));

/* ---------- targets ---------- */

bookRouter.get('/targets', ah<AuthedRequest>(async (req, res) => {
  const st = await getSettings(req.user.agencyId);
  const period = targetPeriod(st);
  const rows = await db.select({ agentId: sales.agentId, total: sql<number>`cast(coalesce(sum(${sales.premium}),0) as double)`, n: sql<number>`count(*)` })
    .from(sales).where(and(eq(sales.agencyId, req.user.agencyId), gte(sales.soldAt, period.start), lt(sales.soldAt, period.end))).groupBy(sales.agentId);
  const team = await salesTeam(req.user.agencyId);
  // Agents see their own target, plus everyone else's when the admin switches that on.
  const agents = team.filter((u) => isManager(req.user) || u.id === req.user.id || st.agentTargetsVisible).map((u) => {
    const r = rows.find((x) => x.agentId === u.id);
    return { id: u.id, name: u.name, target: u.monthlyTarget, achieved: Number(r?.total ?? 0), sold: r?.n ?? 0 };
  });
  const teamAchieved = rows.reduce((a, r) => a + Number(r.total), 0);
  res.json({ team: { target: st.teamTarget, achieved: teamAchieved }, agentTargetsVisible: st.agentTargetsVisible, period: { label: period.label, daysLeft: period.daysLeft }, agents });
}));

/* ---------- reports ---------- */

bookRouter.get('/reports', ah<AuthedRequest>(async (req, res) => {
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const { months, agent, from: fromDay, to: toDay } = z.object({
    months: z.coerce.number().int().min(1).max(24).default(6), agent: z.string().uuid().optional(),
    /** A date range (agency time, both days included): Today, or Custom dates. Overrides `months`. */
    from: day.optional(), to: day.optional(),
  }).parse(req.query);
  const agentId = isManager(req.user) ? agent : req.user.id;
  const st = await getSettings(req.user.agencyId);
  let from: Date, until: Date, periods: ReturnType<typeof targetPeriod>[];
  if (fromDay) {
    const [fy, fm, fd] = fromDay.split('-').map(Number), [ty, tm, td] = (toDay ?? fromDay).split('-').map(Number);
    from = zonedToUtc(fy, fm, fd, 0, 0, st.timezone);
    until = zonedToUtc(ty, tm, td + 1, 0, 0, st.timezone);
    if (+until <= +from) throw badRequest('The end date must be on or after the start date');
    if (+until - +from > 800 * 86400e3) throw badRequest('Pick a range of two years or less');
    // The target months the range touches, for the production chart.
    periods = [];
    for (let i = -30; i <= 1; i++) { const p = targetPeriod(st, new Date(), i); if (p.end > from && p.start < until) periods.push(p); }
  } else {
    // Months are the agency's target months (e.g. 20th → 19th).
    periods = Array.from({ length: months }, (_, i) => targetPeriod(st, new Date(), i - months + 1));
    from = periods[0].start; until = periods[periods.length - 1].end;
  }
  const sWhere = and(eq(sales.agencyId, req.user.agencyId), gte(sales.soldAt, from), lt(sales.soldAt, until), ...(agentId ? [eq(sales.agentId, agentId)] : []));
  const lWhere = and(eq(leads.agencyId, req.user.agencyId), gte(leads.createdAt, from), lt(leads.createdAt, until), ...(agentId ? [eq(leads.agentId, agentId)] : []));

  const custom = (await getSettings(req.user.agencyId)).customLines ?? [];
  const personalLines = [...PERSONAL_LINES, ...custom.filter((c) => c.type === 'personal').map((c) => c.name)];
  const [byAgent, bySource, byCarrier, byMonth, leadsBySource, perfCalls, leadsByAgent, sources] = await Promise.all([
    db.select({ agentId: sales.agentId, total: sql<number>`cast(sum(${sales.premium}) as double)`, n: sql<number>`count(*)`,
      personal: sql<number>`cast(coalesce(sum(case when ${sales.line} in (${sql.join(personalLines.map((x) => sql`${x}`), sql`, `)}) then ${sales.premium} else 0 end),0) as double)`,
    }).from(sales).where(sWhere).groupBy(sales.agentId),
    db.select({ key: sales.source, total: sql<number>`cast(sum(${sales.premium}) as double)`, n: sql<number>`count(*)` }).from(sales).where(sWhere).groupBy(sales.source),
    db.select({ key: sales.carrier, total: sql<number>`cast(sum(${sales.premium}) as double)`, n: sql<number>`count(*)` }).from(sales).where(sWhere).groupBy(sales.carrier),
    // Sales in the window; bucketed into the agency's target months below (works on any MySQL, no time-zone tables needed).
    db.select({ soldAt: sales.soldAt, premium: sales.premium }).from(sales).where(sWhere),
    db.select({ key: leads.source, n: sql<number>`count(*)`, bad: sql<number>`cast(coalesce(sum(case when ${leads.badReason} is not null then 1 else 0 end),0) as signed)`, won: sql<number>`cast(coalesce(sum(case when ${leads.stage} = 'won' then 1 else 0 end),0) as signed)`,
      // Contacted: someone talked with them for 1 minute or more on at least one call.
      contacted: sql<number>`cast(coalesce(sum(case when exists (select 1 from calls cc where cc.lead_id = ${sql.raw("`leads`.`id`")} and cc.duration_sec >= 60) then 1 else 0 end),0) as signed)` }).from(leads).where(lWhere).groupBy(leads.source),
    db.select({ userId: calls.userId, n: sql<number>`count(*)`,
      contacts: sql<number>`cast(coalesce(sum(case when ${calls.result} not in (${sql.join(NOT_REACHED.map((r) => sql`${r}`), sql`, `)}) then 1 else 0 end),0) as signed)`,
      quotes: sql<number>`cast(coalesce(sum(case when ${calls.result} = 'quoted' then 1 else 0 end),0) as signed)`,
      talk: sql<number>`cast(coalesce(sum(${calls.durationSec}),0) as signed)`,
    }).from(calls).innerJoin(leads, eq(calls.leadId, leads.id)).where(and(eq(leads.agencyId, req.user.agencyId), gte(calls.startedAt, from), lt(calls.startedAt, until), ...(agentId ? [eq(calls.userId, agentId)] : []))).groupBy(calls.userId),
    db.select({ agentId: leads.agentId, n: sql<number>`count(*)`, won: sql<number>`cast(coalesce(sum(case when ${leads.stage} = 'won' then 1 else 0 end),0) as signed)`,
      bad: sql<number>`cast(coalesce(sum(case when ${leads.badReason} is not null then 1 else 0 end),0) as signed)`, contacted: sql<number>`cast(coalesce(sum(case when exists (select 1 from calls cc where cc.lead_id = ${sql.raw("`leads`.`id`")} and cc.duration_sec >= 60) then 1 else 0 end),0) as signed)` }).from(leads).where(lWhere).groupBy(leads.agentId),
    db.select().from(leadSources).where(eq(leadSources.agencyId, req.user.agencyId)),
  ]);
  const team = await salesTeam(req.user.agencyId);
  const scopedTeam = agentId ? team.filter((u) => u.id === agentId) : team;

  // Meta (Facebook + Instagram): lead cost and lead count are Meta's own numbers for these dates (the same as Ads Manager:
  // every form submitted, including people already in Bliss). Days before Meta's numbers start use Bliss's leads and
  // the cost per lead set on the source.
  const metaCost = await (async () => {
    if (agentId || !enabled.metaAds()) return null;
    const tz = (await getSettings(req.user.agencyId)).timezone;
    const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: tz });
    const [[r]] = await db.execute(sql`select cast(coalesce(sum(case when day >= ${day(from)} and day < ${day(until)} then spend end), 0) as double) spend,
      cast(coalesce(sum(case when day >= ${day(from)} and day < ${day(until)} then leads end), 0) as signed) leads, min(day) first
      from meta_ad_stats where agency_id = ${req.user.agencyId}`) as unknown as [[{ spend: number; leads: number; first: string | Date | null }]];
    if (!r?.first) return null;
    const first = typeof r.first === 'string' ? r.first.slice(0, 10) : day(new Date(r.first));
    const [fy, fm, fd] = first.split('-').map(Number);
    const firstUtc = zonedToUtc(fy, fm, fd, 0, 0, tz);
    const [[older]] = firstUtc > from
      ? await db.execute(sql`select count(*) n from leads where agency_id = ${req.user.agencyId} and source = ${META_SOURCE} and created_at >= ${from} and created_at < ${firstUtc < until ? firstUtc : until}`) as unknown as [[{ n: number }]]
      : [[{ n: 0 }]];
    return { spend: Number(r.spend), leads: Number(r.leads), olderLeads: Number(older?.n ?? 0) };
  })();


  res.json({
    from: from.toISOString(), to: until.toISOString(),
    production: periods.map((p) => ({ month: p.key, label: p.label, premium: byMonth.filter((r) => r.soldAt >= p.start && r.soldAt < p.end).reduce((t, r) => t + Number(r.premium), 0) })),
    bySource: bySource.filter((r) => !sources.some((s) => s.hidden && s.name === r.key)).map((r) => ({ name: r.key ?? 'Unknown', premium: Number(r.total), sold: r.n })).sort((a, b) => b.premium - a.premium),
    byCarrier: byCarrier.map((r) => ({ name: r.key, premium: Number(r.total), sold: r.n })).sort((a, b) => b.premium - a.premium),
    roi: sources.filter((s) => !s.hidden).map((s) => {
      const l = leadsBySource.find((x) => x.key === s.name); const rev = Number(bySource.find((x) => x.key === s.name)?.total ?? 0);
      const fromMeta = s.name === META_SOURCE && !!metaCost;
      const leadsN = fromMeta ? metaCost.leads + metaCost.olderLeads : (l?.n ?? 0);
      const cost = fromMeta ? Math.round((metaCost.spend + metaCost.olderLeads * s.costPerLead) * 100) / 100 : leadsN * s.costPerLead;
      const cpl = fromMeta ? (leadsN ? Math.round((cost / leadsN) * 100) / 100 : 0) : s.costPerLead;
      return { name: s.name, vendor: s.isVendor, costFrom: fromMeta ? 'meta' : 'source', leads: leadsN, badLeads: Number(l?.bad ?? 0), goodLeads: leadsN - Number(l?.bad ?? 0), contacted: Number(l?.contacted ?? 0), contactedPct: leadsN ? Math.round((Number(l?.contacted ?? 0) / leadsN) * 100) : 0, costPerLead: cpl, cost, won: l?.won ?? 0, conversion: leadsN ? Math.round(((l?.won ?? 0) / leadsN) * 100) : 0, revenue: rev, roi: cost ? Math.round(((rev * ROI_SHARE - cost) / cost) * 100) : null };
    }),
    agents: scopedTeam.map((u) => {
      const s = byAgent.find((x) => x.agentId === u.id); const c = perfCalls.find((x) => x.userId === u.id); const l = leadsByAgent.find((x) => x.agentId === u.id);
      const premium = Number(s?.total ?? 0), personal = Number(s?.personal ?? 0);
      return { id: u.id, name: u.name, premium, sold: s?.n ?? 0, personal, commercial: premium - personal, calls: c?.n ?? 0, contacts: c?.contacts ?? 0, quotes: c?.quotes ?? 0, talkSec: c?.talk ?? 0, avgCallSec: c?.n ? Math.round((c.talk ?? 0) / c.n) : 0, leads: l?.n ?? 0, goodLeads: l ? l.n - Number(l.bad) : 0, contacted: Number(l?.contacted ?? 0),
        // Lead conversion: won ÷ good leads (bad numbers, DNC etc. can never convert).
        conversion: l && l.n - Number(l.bad) > 0 ? Math.round((l.won / (l.n - Number(l.bad))) * 100) : 0 };
    }),
  });
}));
