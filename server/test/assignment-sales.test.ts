// New leads can stay unassigned; a sale counts for whoever made it; reports take a date range.
import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { agencies, leadSources, leads, notes, sales, users } from '../src/db/schema.js';
import { insertReturning } from '../src/db/helpers.js';
import { ADMIN, MAYA, as } from './helpers.js';

const setRule = async (agencyId: string, rule: string) =>
  db.update(agencies).set({ settings: sql`json_set(${agencies.settings}, '$.assignRule', ${rule})` }).where(eq(agencies.id, agencyId));

describe('lead assignment off', () => {
  let agencyId = '';
  afterAll(async () => { if (agencyId) await setRule(agencyId, 'round_robin'); });

  it('leaves new leads unassigned until someone takes them, and records who assigned it', async () => {
    const maya = (await db.query.users.findFirst({ where: eq(users.email, MAYA) }))!;
    agencyId = maya.agencyId;
    await setRule(agencyId, 'none');
    const admin = await as(ADMIN);
    const made = await admin.post('/api/leads', { firstName: 'Una', lastName: 'Signed', phone: '(651) 555-7711', line: 'Home', source: 'Referral' });
    expect(made.status).toBe(201);
    expect(made.body.agentId).toBeNull();

    const agent = await as(MAYA);
    expect((await agent.patch(`/api/leads/${made.body.id}`, { agentId: maya.id })).status).toBe(200);
    expect((await db.query.leads.findFirst({ where: eq(leads.id, made.body.id) }))!.agentId).toBe(maya.id);
    const log = await db.select().from(notes).where(eq(notes.leadId, made.body.id));
    expect(log.some((n) => n.body.includes('assigned this lead to themselves'))).toBe(true);
  });
});

describe('sale credit', () => {
  it('goes to the person who sold it, not the lead owner', async () => {
    const maya = (await db.query.users.findFirst({ where: eq(users.email, MAYA) }))!;
    const adminUser = (await db.query.users.findFirst({ where: eq(users.email, ADMIN) }))!;
    const [lead] = await insertReturning(db, leads, { agencyId: maya.agencyId, firstName: 'Allen', lastName: 'Credit', phone: '(651) 555-7722', line: 'Home', type: 'personal', source: 'Referral', agentId: adminUser.id });
    const agent = await as(MAYA);
    const won = await agent.post(`/api/leads/${lead.id}/won`, { carrier: 'Farmers', line: 'Home', premium: 1068, policyNumber: 'T-1068', effectiveDate: '2026-12-07' });
    expect(won.status).toBe(201);
    const [s] = await db.select().from(sales).where(eq(sales.policyId, won.body.policy.id));
    expect(s.agentId).toBe(maya.id);

    // An admin can record a sale for the agent who made it.
    const [lead2] = await insertReturning(db, leads, { agencyId: maya.agencyId, firstName: 'Second', lastName: 'Credit', phone: '(651) 555-7733', line: 'Auto', type: 'personal', source: 'Referral' });
    const admin = await as(ADMIN);
    const won2 = await admin.post(`/api/leads/${lead2.id}/won`, { carrier: 'Farmers', line: 'Auto', premium: 500, policyNumber: 'T-500', effectiveDate: '2026-12-07', soldById: maya.id });
    expect(won2.status).toBe(201);
    const [s2] = await db.select().from(sales).where(eq(sales.policyId, won2.body.policy.id));
    expect(s2.agentId).toBe(maya.id);
    expect((await db.query.leads.findFirst({ where: eq(leads.id, lead2.id) }))!.agentId).toBe(maya.id); // unassigned lead → the seller's
  });
});

describe('report dates', () => {
  it('accepts Today and custom ranges', async () => {
    const admin = await as(ADMIN);
    const d = new Date().toISOString().slice(0, 10);
    const today = await admin.get(`/api/reports?from=${d}&to=${d}`);
    expect(today.status).toBe(200);
    expect(today.body.production.length).toBeGreaterThanOrEqual(1);
    expect((await admin.get('/api/reports?from=2026-12-10&to=2026-12-01')).status).toBe(400);
    expect((await admin.get('/api/reports?from=2026-11-01&to=2026-12-10')).status).toBe(200);
  });
});

describe('ROI', () => {
  it('uses 10% of sales revenue against lead cost', async () => {
    const admin = await as(ADMIN);
    await db.update(leadSources).set({ costPerLead: 5 }).where(eq(leadSources.name, 'Referral'));
    const r = await admin.get('/api/reports?from=2026-01-01&to=2026-12-31');
    const row = r.body.roi.find((x: { name: string }) => x.name === 'Referral');
    expect(row.cost).toBeGreaterThan(0);
    expect(row.roi).toBe(Math.round(((row.revenue * 0.1 - row.cost) / row.cost) * 100));
  });
});
