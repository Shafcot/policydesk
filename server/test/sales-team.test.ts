import { and, eq, gte } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { leads, teamEmails, users } from '../src/db/schema.js';
import { ADMIN, DANIEL, MAYA, as, freshPhone } from './helpers.js';

const user = async (email: string) => (await db.query.users.findFirst({ where: eq(users.email, email) }))!;

describe('Add Lead: assign to an agent', () => {
  it('gives the lead to the teammate picked on the form', async () => {
    const daniel = await user(DANIEL);
    const r = await (await as(MAYA)).post('/api/leads', { firstName: 'Pick', lastName: 'Agent', phone: freshPhone(), line: 'Auto', source: 'Walk-in', agentId: daniel.id });
    expect(r.status).toBe(201);
    expect((await db.query.leads.findFirst({ where: eq(leads.id, r.body.id) }))?.agentId).toBe(daniel.id);
    expect((await (await as(MAYA)).post('/api/leads', { firstName: 'Bad', lastName: 'Agent', phone: freshPhone(), line: 'Auto', source: 'Referral', agentId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
  });
});

describe('sales', () => {
  it('emails the whole team and shows up as the latest sale for everyone', async () => {
    const admin = await as(ADMIN);
    const maya = await user(MAYA);
    const lead = (await admin.post('/api/leads', { firstName: 'Happy', lastName: 'Customer', phone: freshPhone(), line: 'Auto', source: 'Referral', agentId: maya.id })).body;
    const since = new Date(Date.now() - 1000);
    const r = await (await as(MAYA)).post(`/api/leads/${lead.id}/won`, { carrier: 'Progressive', line: 'Auto', premium: 1234, policyNumber: `P-${Date.now()}`, effectiveDate: '2026-12-01' });
    expect(r.status).toBe(201);
    await new Promise((x) => setTimeout(x, 300));
    const mails = await db.select().from(teamEmails).where(and(gte(teamEmails.createdAt, since)));
    const sale = mails.filter((m) => m.subject.includes('New sale'));
    const active = await db.query.users.findMany({ where: and(eq(users.agencyId, maya.agencyId), eq(users.active, true)) });
    expect(new Set(sale.map((m) => m.to))).toEqual(new Set(active.map((u) => u.email)));
    expect(sale[0].subject).toContain('Maya Torres sold Auto · $1,234');
    const latest = (await (await as(DANIEL)).get('/api/meta/latest-sale')).body;
    expect(latest.agentName).toBe('Maya Torres');
    expect(Number(latest.premium)).toBe(1234);
  });
});

describe('more than one policy per customer', () => {
  it('adds a second policy to the same customer as its own sale', async () => {
    const maya = await as(MAYA);
    const lead = (await maya.post('/api/leads', { firstName: 'Multi', lastName: 'Policy', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    const a = await maya.post(`/api/leads/${lead.id}/won`, { carrier: 'Progressive', line: 'Auto', premium: 900, policyNumber: `A-${Date.now()}`, effectiveDate: '2026-12-01' });
    const b = await maya.post(`/api/leads/${lead.id}/won`, { carrier: 'Travelers', line: 'Home', premium: 1500, policyNumber: `H-${Date.now()}`, effectiveDate: '2026-12-01' });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.customer.id).toBe(a.body.customer.id);
    const cust = (await maya.get(`/api/customers/${a.body.customer.id}`)).body;
    expect(cust.policies.map((p: { line: string }) => p.line).sort()).toEqual(['Auto', 'Home']);
  });
});

describe('edit lead', () => {
  it('fixes the name, phone, line and source of a lead', async () => {
    const maya = await as(MAYA);
    const lead = (await maya.post('/api/leads', { firstName: 'Unknown', lastName: '-', phone: freshPhone(), line: 'Auto', source: 'Next Call Club' })).body;
    const r = await maya.patch(`/api/leads/${lead.id}`, { firstName: 'Jane', lastName: 'Doe', phone: '(651) 555-0199', line: 'Home', source: 'Referral' });
    expect(r.status).toBe(200);
    expect([r.body.firstName, r.body.lastName, r.body.phone, r.body.line, r.body.type, r.body.source]).toEqual(['Jane', 'Doe', '(651) 555-0199', 'Home', 'personal', 'Referral']);
    expect((await maya.patch(`/api/leads/${lead.id}`, { phone: '555' })).status).toBe(400);
  });
});

describe('reports team = the Users list', () => {
  it('includes Super Admins, follows the user list, and leaves out users switched off', async () => {
    const admin = await as(ADMIN);
    const boss = await user(ADMIN);
    const names = async () => ((await admin.get('/api/reports?months=1')).body.agents as { name: string }[]).map((a) => a.name);
    expect(await names()).toContain(boss.name);
    const st = (await admin.get('/api/admin/settings')).body.settings;
    await admin.patch('/api/admin/settings', { settings: { hiddenFromReports: [boss.id] } });
    expect(await names()).not.toContain(boss.name);
    expect(((await admin.get('/api/targets')).body.agents as { id: string }[]).some((a) => a.id === boss.id)).toBe(false);
    expect(((await admin.get('/api/users')).body as { id: string; onReports: boolean }[]).find((u) => u.id === boss.id)?.onReports).toBe(false);
    await admin.patch('/api/admin/settings', { settings: { hiddenFromReports: st.hiddenFromReports ?? [] } });
    expect(await names()).toContain(boss.name);
  });
});
