import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { leads, users } from '../src/db/schema.js';
import { fromFields } from '../src/integrations/webhooks.js';
import { ADMIN, DANIEL, MAYA, as, freshPhone } from './helpers.js';

const userId = async (email: string) => (await db.query.users.findFirst({ where: eq(users.email, email) }))!.id;

describe('location address', () => {
  it('reads street, city and state from vendor fields, but never an email or IP as the street', () => {
    const l = fromFields({ first_name: 'Ann', phone: '6515550100', email_address: 'ann@example.com', street_address: '12 Oak St', city: 'Saint Paul', state: 'MN', zip: '55101', ip_address: '10.0.0.1' });
    expect([l.address, l.city, l.state, l.zip]).toEqual(['12 Oak St', 'Saint Paul', 'MN', '55101']);
    expect(Object.values(l.extra ?? {})).not.toContain('12 Oak St');
    const n = fromFields({ name: 'Bo Lee', phone: '6515550101', lead: { contact: { address: { address1: '9 Elm Ave', city: 'Eagan', state: 'MN' } } } });
    expect([n.address, n.city, n.state]).toEqual(['9 Elm Ave', 'Eagan', 'MN']);
    expect(fromFields({ name: 'Cy', phone: '6515550102', email_address: 'cy@example.com' }).address).toBe('');
  });

  it('saves the address on the lead and anyone on the team can edit it', async () => {
    const lead = (await (await as(ADMIN)).post('/api/leads', { firstName: 'Addr', lastName: 'Test', phone: freshPhone(), line: 'Home', source: 'Referral' })).body;
    const r = await (await as(MAYA)).patch(`/api/leads/${lead.id}`, { custom: { address: '1 Main St', city: 'Edina', state: 'MN', zip: '55410' } });
    expect(r.status).toBe(200);
    const row = await db.query.leads.findFirst({ where: eq(leads.id, lead.id) });
    expect(row?.custom).toMatchObject({ address: '1 Main St', city: 'Edina', state: 'MN', zip: '55410' });
  });
});

describe('power dialer queue', () => {
  it('shows agents leads owned by other people (old ones too), own leads first; My leads limits it', async () => {
    const admin = await as(ADMIN);
    const old = (await admin.post('/api/leads', { firstName: 'Old', lastName: 'Lead', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    await db.update(leads).set({ agentId: await userId(ADMIN), createdAt: new Date(Date.now() - 200 * 864e5), stage: 'new', attempts: 0, lastAttemptAt: null, lastCallById: null }).where(eq(leads.id, old.id));
    const maya = await as(MAYA);
    const all = (await maya.get('/api/leads/queue/mine?limit=1000')).body as { lead: { id: string; agentId: string | null }; bucket: string }[];
    expect(all.some((x) => x.lead.id === old.id)).toBe(true);
    const mayaId = await userId(MAYA);
    const news = all.filter((x) => x.bucket === 'new');
    const firstOther = news.findIndex((x) => x.lead.agentId !== mayaId);
    const lastMine = news.map((x) => x.lead.agentId === mayaId).lastIndexOf(true);
    if (firstOther >= 0 && lastMine >= 0) expect(lastMine).toBeLessThan(firstOther);
    const mine = (await maya.get('/api/leads/queue/mine?mine=1&limit=1000')).body as { lead: { agentId: string } }[];
    expect(mine.every((x) => x.lead.agentId === mayaId)).toBe(true);
    // The screens get counts plus the next few in each group (not the whole book).
    const v2 = (await maya.get('/api/leads/queue/mine?v=2&limit=3')).body as { counts: Record<string, number>; total: number; items: { bucket: string }[] };
    expect(v2.counts.new).toBe(news.length);
    expect(v2.items.filter((x) => x.bucket === 'new').length).toBe(Math.min(3, news.length));
    expect(v2.total).toBe(Object.values(v2.counts).reduce((t, n) => t + n, 0));
  });

  it('skips a lead a teammate called in the last few minutes', async () => {
    const admin = await as(ADMIN);
    const l = (await admin.post('/api/leads', { firstName: 'Just', lastName: 'Called', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    await db.update(leads).set({ stage: 'attempted', attempts: 1, lastAttemptAt: new Date(), lastCallById: await userId(DANIEL) }).where(eq(leads.id, l.id));
    const q = (await (await as(MAYA)).get('/api/leads/queue/mine?limit=1000')).body as { lead: { id: string } }[];
    expect(q.some((x) => x.lead.id === l.id)).toBe(false);
  });

  it('also skips a lead the user just called themselves', async () => {
    const l = (await (await as(ADMIN)).post('/api/leads', { firstName: 'Own', lastName: 'Recall', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    await db.update(leads).set({ stage: 'attempted', attempts: 1, lastAttemptAt: new Date(), lastCallById: await userId(MAYA) }).where(eq(leads.id, l.id));
    const q = (await (await as(MAYA)).get('/api/leads/queue/mine?limit=1000')).body as { lead: { id: string } }[];
    expect(q.some((x) => x.lead.id === l.id)).toBe(false);
  });

  it('leaves out a booked lead until the appointment is cancelled', async () => {
    const admin = await as(ADMIN);
    const l = (await admin.post('/api/leads', { firstName: 'Booked', lastName: 'Lead', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    const inQueue = async () => ((await (await as(MAYA)).get('/api/leads/queue/mine?limit=1000')).body as { lead: { id: string } }[]).some((x) => x.lead.id === l.id);
    expect(await inQueue()).toBe(true);
    const appt = (await admin.post('/api/appointments', { leadId: l.id, startsAt: new Date(Date.now() + 2 * 86400_000).toISOString(), type: 'Quote review' })).body;
    expect(await inQueue()).toBe(false);
    expect((await admin.patch(`/api/appointments/${appt.id}`, { status: 'cancelled' })).status).toBe(200);
    expect(await inQueue()).toBe(true);
  });
});
