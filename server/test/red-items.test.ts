// Manager feedback (red items): agents can't unassign, Current Customer / Others leave the dialer, call log.
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { leads, liveCalls, users } from '../src/db/schema.js';
import { insertReturning } from '../src/db/helpers.js';
import { ADMIN, DANIEL, MAYA, as, freshPhone } from './helpers.js';

const user = async (email: string) => (await db.query.users.findFirst({ where: eq(users.email, email) }))!;
async function newLead(agentEmail = MAYA, name = 'Red') {
  const u = await user(agentEmail);
  const [l] = await insertReturning(db, leads, { agencyId: u.agencyId, firstName: name, lastName: 'Item', phone: freshPhone(), line: 'Auto', type: 'personal', source: 'Website', agentId: u.id });
  return l;
}
const get = async (id: string) => (await db.query.leads.findFirst({ where: eq(leads.id, id) }))!;
const inQueue = async (id: string) => (await (await as(MAYA)).get('/api/leads/queue/mine?limit=1000')).body.some((x: { lead: { id: string } }) => x.lead.id === id);

describe('red items', () => {
  it('an agent cannot unassign a lead; they can hand it to a teammate; the Super Admin can unassign', async () => {
    const lead = await newLead();
    const maya = await as(MAYA);
    expect((await maya.patch(`/api/leads/${lead.id}`, { agentId: null })).status).toBe(403);
    expect((await get(lead.id)).agentId).toBe((await user(MAYA)).id);
    const daniel = await user(DANIEL);
    expect((await maya.patch(`/api/leads/${lead.id}`, { agentId: daniel.id })).status).toBe(200);
    expect((await (await as(ADMIN)).patch(`/api/leads/${lead.id}`, { agentId: null })).status).toBe(200);
    expect((await get(lead.id)).agentId).toBeNull();
  });

  it('Current Customer and Others take the lead out of the dialer for good and keep the stage', async () => {
    for (const result of ['current_customer', 'other'] as const) {
      const lead = await newLead();
      expect(await inQueue(lead.id)).toBe(true);
      const r = await (await as(MAYA)).post(`/api/leads/${lead.id}/calls`, { result });
      expect(r.status).toBe(201);
      const l = await get(lead.id);
      expect(l.badReason).toBe(result);
      expect(l.stage).toBe('new');
      expect(l.followUpAt).toBeNull();
      expect(l.optOut).toBe(false);
      expect(await inQueue(lead.id)).toBe(false);
    }
  });

  it('a Current Customer renewal sale is credited to the assigned agent', async () => {
    const lead = await newLead(MAYA);
    const maya = await user(MAYA);
    const admin = await as(ADMIN);
    await admin.post(`/api/leads/${lead.id}/calls`, { result: 'current_customer' });
    const r = await admin.post(`/api/leads/${lead.id}/won`, { carrier: 'Farmers', line: 'Auto', premium: 900, policyNumber: `RN-${Date.now()}`, effectiveDate: '2026-12-20', soldById: maya.id });
    expect(r.status).toBe(201);
    const sales = (await admin.get(`/api/sales?agent=${maya.id}`)).body as { customerName: string; premium: number }[];
    expect(sales.some((s) => s.customerName === 'Red Item' && s.premium === 900)).toBe(true);
  });

  it('call log lists inbound and outbound calls and searches by name, number and agent', async () => {
    const maya = await user(MAYA);
    const lead = await newLead(MAYA, 'Logsearch');
    const num = `+1415${String(Math.floor(1e6 + Math.random() * 8e6))}`;
    const ago = (m: number) => new Date(Date.now() - m * 60e3);
    await db.insert(liveCalls).values([
      { agencyId: maya.agencyId, direction: 'in', status: 'ended', agentId: maya.id, customerNumber: num, leadId: lead.id, answeredAt: ago(10), endedAt: ago(8), createdAt: ago(10) },
      { agencyId: maya.agencyId, direction: 'out', status: 'ended', agentId: maya.id, customerNumber: num, leadId: lead.id, createdAt: ago(5), endedAt: ago(5) },
    ]);
    const admin = await as(ADMIN);
    const byName = (await admin.get('/api/calls/log?q=logsearch')).body;
    expect(byName.total).toBe(2);
    expect(byName.rows[0].direction).toBe('out');
    expect(byName.rows[1]).toMatchObject({ direction: 'in', answered: true, durationSec: 120, leadName: 'Logsearch Item', agentName: maya.name });
    expect((await admin.get(`/api/calls/log?q=${num.slice(-7)}`)).body.total).toBe(2);
    expect((await admin.get(`/api/calls/log?q=logsearch&type=in_answered`)).body.total).toBe(1);
    expect((await admin.get(`/api/calls/log?q=logsearch&type=out_answered`)).body.total).toBe(0);
    expect((await admin.get(`/api/calls/log?q=logsearch&agent=${(await user(DANIEL)).id}`)).body.total).toBe(0);
  });
});
