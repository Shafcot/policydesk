// Manager's last feedback: no duplicate leads from any path, contacted-lead reporting, lines & carriers,
// open tracking on emails, and agents' own campaigns/automations reaching only their leads.
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { agencies, automationRuns, automations, calls, campaigns, leadSources, leads, messages, users } from '../src/db/schema.js';
import { DEFAULT_SETTINGS } from '../src/domain.js';
import { insertReturning } from '../src/db/helpers.js';
import { missedText } from '../src/integrations/callflow.js';
import { openToken } from '../src/integrations/signed.js';
import { fire } from '../src/services/automation.js';
import { ADMIN, DANIEL, MAYA, app, as, freshPhone } from './helpers.js';

const user = async (email: string) => (await db.query.users.findFirst({ where: eq(users.email, email) }))!;
const last10 = (p: string) => p.replace(/\D/g, '').slice(-10);
const byPhone = async (p: string) => (await db.select().from(leads)).filter((l) => last10(l.phone) === last10(p));
async function setSettings(patch: Record<string, unknown>) {
  const a = (await db.select().from(agencies))[0];
  await db.update(agencies).set({ settings: { ...DEFAULT_SETTINGS, ...a.settings, ...patch } as never }).where(eq(agencies.id, a.id));
}

describe('no duplicate leads', () => {
  it('a missed call and its voicemail arriving together make one lead', async () => {
    const maya = await user(MAYA);
    await setSettings({ missedCallTextOn: true });
    const caller = `+1415${String(Math.floor(1e6 + Math.random() * 8e6))}`;
    await Promise.all([missedText(maya.agencyId, null, caller), missedText(maya.agencyId, null, caller), missedText(maya.agencyId, null, caller)]);
    expect(await byPhone(caller)).toHaveLength(1);
  });

  it('manual New lead for someone already in Bliss opens the existing lead instead', async () => {
    const phone = freshPhone();
    const admin = await as(ADMIN);
    const first = await admin.post('/api/leads', { firstName: 'Dup', lastName: 'One', phone, line: 'Auto', source: 'Walk-in' });
    expect(first.status).toBe(201);
    const again = await admin.post('/api/leads', { firstName: 'Dup', lastName: 'Two', phone: `+1 ${phone}`, line: 'Home', source: 'Walk-in' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe(`duplicate:${first.body.id}`);
    expect(await byPhone(phone)).toHaveLength(1);
    // Same email, different phone (a spouse, a placeholder email): two people.
    const email = `dup${Date.now()}@example.com`;
    const a = await admin.post('/api/leads', { firstName: 'Em', lastName: 'One', phone: freshPhone(), email, line: 'Auto', source: 'Walk-in' });
    const b = await admin.post('/api/leads', { firstName: 'Em', lastName: 'Two', phone: freshPhone(), email: email.toUpperCase(), line: 'Auto', source: 'Walk-in' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
  });

  it('two vendor webhooks for the same person at the same moment make one lead', async () => {
    const src = (await db.query.leadSources.findFirst({ where: eq(leadSources.name, 'Website') })) ?? (await db.query.leadSources.findFirst())!;
    const phone = freshPhone();
    const body = { first_name: 'Race', last_name: 'Twice', phone, insurance_type: 'Auto' };
    const r = await Promise.all([1, 2, 3].map(() => request(app).post(`/webhooks/leads/${src.webhookKey}`).send(body)));
    expect(r.filter((x) => x.status === 201)).toHaveLength(1);
    expect(r.filter((x) => x.status === 200 && x.body.duplicate)).toHaveLength(2);
    expect(await byPhone(phone)).toHaveLength(1);
  });
});

describe('reports', () => {
  it('contacted leads (a call of 1 minute or more) and conversion on good leads', async () => {
    const maya = await user(MAYA);
    const admin = await as(ADMIN);
    const src = `Report test ${Date.now()}`;
    await db.insert(leadSources).values({ agencyId: maya.agencyId, name: src, costPerLead: 0, isVendor: false });
    const mk = async (o: Partial<typeof leads.$inferInsert>) => (await insertReturning(db, leads, { agencyId: maya.agencyId, firstName: 'R', lastName: 'T', phone: freshPhone(), line: 'Auto', type: 'personal', source: src, agentId: maya.id, ...o }))[0];
    const talked = await mk({});
    const short = await mk({});
    await mk({ badReason: 'bad_number' });
    await mk({});
    await db.insert(calls).values([{ leadId: talked.id, userId: maya.id, result: 'call_back', durationSec: 75 }, { leadId: short.id, userId: maya.id, result: 'no_answer', durationSec: 20 }]);
    const r = await admin.get('/api/reports?months=1');
    const row = r.body.roi.find((x: { name: string }) => x.name === src);
    expect(row).toMatchObject({ leads: 4, goodLeads: 3, badLeads: 1, contacted: 1, contactedPct: 25 });
    const ag = r.body.agents.find((x: { id: string }) => x.id === maya.id);
    expect(typeof ag.goodLeads).toBe('number');
  });
});

describe('lines and carriers', () => {
  it('offers the new lines, agency-added lines, and Farmers first', async () => {
    await setSettings({ customLines: [{ name: 'RV', type: 'personal' }], carriers: ['Progressive', 'Travelers'] });
    const l = (await (await as(MAYA)).get('/api/meta/lookups')).body;
    for (const x of ['Motorcycle', 'ATV', 'Boat', 'Trailer', 'Landlord', 'RV']) expect(l.lines).toContain(x);
    expect(l.carriers.slice(0, 4)).toEqual(['Farmers', 'Foremost', 'Bristol West', 'Progressive']);
    expect(l.carriers).toContain('Travelers');
    const r = await (await as(ADMIN)).post('/api/leads', { firstName: 'Rv', lastName: 'Owner', phone: freshPhone(), line: 'RV', source: 'Walk-in' });
    expect(r.status).toBe(201);
    expect(r.body.line).toBe('RV');
  });
});

describe('email opens', () => {
  it('the tracking image marks the email opened once; a bad token does nothing', async () => {
    const maya = await user(MAYA);
    const [lead] = await insertReturning(db, leads, { agencyId: maya.agencyId, firstName: 'Open', lastName: 'Me', phone: freshPhone(), line: 'Auto', type: 'personal', source: 'Walk-in', agentId: maya.id });
    const [m] = await insertReturning(db, messages, { leadId: lead.id, channel: 'email', direction: 'out', subject: 'Hi', body: 'Hello', status: 'sent' });
    expect((await request(app).get(`/api/public/o/${m.id}.bogus.gif`)).status).toBe(200);
    expect((await db.query.messages.findFirst({ where: eq(messages.id, m.id) }))!.openedAt).toBeNull();
    const ok = await request(app).get(`/api/public/o/${openToken(m.id)}.gif`);
    expect(ok.headers['content-type']).toContain('image/gif');
    const opened = (await db.query.messages.findFirst({ where: eq(messages.id, m.id) }))!.openedAt;
    expect(opened).not.toBeNull();
    await request(app).get(`/api/public/o/${openToken(m.id)}.gif`);
    expect((await db.query.messages.findFirst({ where: eq(messages.id, m.id) }))!.openedAt!.getTime()).toBe(opened!.getTime());
  });
});

describe('agents’ own campaigns and automations', () => {
  it('an agent’s broadcast audience is only their assigned leads', async () => {
    const maya = await user(MAYA);
    const mine = (await db.select().from(leads).where(and(eq(leads.agentId, maya.id), eq(leads.optOut, false)))).length;
    const r = await (await as(MAYA)).post('/api/campaigns/audience', { includeCustomers: false });
    expect(r.body.recipients).toBe(mine);
    const all = await (await as(ADMIN)).post('/api/campaigns/audience', { includeCustomers: false });
    expect(all.body.recipients).toBeGreaterThan(r.body.recipients);
  });

  it('an agent’s automation only starts for their leads, and they can’t edit the agency’s', async () => {
    const maya = await user(MAYA);
    const daniel = await user(DANIEL);
    const flow = { name: `Maya flow ${Date.now()}`, active: true, trigger: 'stage_change', triggerConfig: {}, steps: [{ type: 'wait', amount: 1, unit: 'days' }], stopOnReply: true, stopOnBooking: true, stopOnWonLost: true, businessHoursOnly: true };
    const c = await (await as(MAYA)).post('/api/automations', flow);
    expect(c.status).toBe(201);
    expect(c.body.ownerId).toBe(maya.id);
    const mk = async (agentId: string) => (await insertReturning(db, leads, { agencyId: maya.agencyId, firstName: 'A', lastName: 'B', phone: freshPhone(), line: 'Auto', type: 'personal', source: 'Walk-in', agentId }))[0];
    const hers = await mk(maya.id), his = await mk(daniel.id);
    await fire(db, 'stage_change', { agencyId: maya.agencyId, leadId: hers.id, stage: 'attempted' });
    await fire(db, 'stage_change', { agencyId: maya.agencyId, leadId: his.id, stage: 'attempted' });
    const runs = await db.select().from(automationRuns).where(eq(automationRuns.automationId, c.body.id));
    expect(runs.map((r) => r.leadId)).toEqual([hers.id]);
    // The agency's flows: visible, not editable by agents.
    const agencyFlow = (await db.select().from(automations).where(eq(automations.agencyId, maya.agencyId))).find((a) => !a.ownerId)!;
    expect((await (await as(MAYA)).put(`/api/automations/${agencyFlow.id}`, flow)).status).toBe(404);
    expect((await (await as(MAYA)).delete(`/api/automations/${agencyFlow.id}`)).status).toBe(200);
    expect(await db.query.automations.findFirst({ where: eq(automations.id, agencyFlow.id) })).toBeTruthy();
    // Daniel doesn't see Maya's flow.
    const list = (await (await as(DANIEL)).get('/api/automations')).body as { id: string }[];
    expect(list.some((a) => a.id === c.body.id)).toBe(false);
    await db.delete(campaigns).where(eq(campaigns.ownerId, maya.id));
  });
});
