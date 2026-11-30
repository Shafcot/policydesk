import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { automationRuns, leads, messages } from '../src/db/schema.js';
import { ADMIN, as, freshPhone } from './helpers.js';

describe('new message to anyone', () => {
  it('texts a number that is not a lead: saves them as a lead with no automations', async () => {
    const phone = freshPhone();
    const r = await (await as(ADMIN)).post('/api/messages/direct', { channel: 'sms', to: phone, firstName: 'Walk', lastName: 'In', body: 'Hi from the agency' });
    expect(r.status).toBe(201);
    const lead = await db.query.leads.findFirst({ where: eq(leads.id, r.body.leadId) });
    expect(lead?.source).toBe('Direct message');
    expect(lead?.firstName).toBe('Walk');
    const msgs = await db.select().from(messages).where(eq(messages.leadId, r.body.leadId));
    expect(msgs).toHaveLength(1);
    expect(msgs[0].automated).toBe(false);
    const runs = await db.select().from(automationRuns).where(eq(automationRuns.leadId, r.body.leadId));
    expect(runs).toHaveLength(0);
  });

  it('reuses an existing lead with the same number', async () => {
    const phone = freshPhone();
    const admin = await as(ADMIN);
    const existing = await admin.post('/api/leads', { firstName: 'Known', lastName: 'Lead', phone, line: 'Auto', source: 'Referral' });
    const r = await admin.post('/api/messages/direct', { channel: 'sms', to: phone, body: 'Hello again' });
    expect(r.body.leadId).toBe(existing.body.id);
  });

  it('emails any address and needs a subject', async () => {
    const admin = await as(ADMIN);
    expect((await admin.post('/api/messages/direct', { channel: 'email', to: 'someone@example.com', body: 'Hi' })).status).toBe(400);
    const r = await admin.post('/api/messages/direct', { channel: 'email', to: 'Someone.New@Example.com', subject: 'Hello', body: 'Hi' });
    expect(r.status).toBe(201);
    const lead = await db.query.leads.findFirst({ where: eq(leads.id, r.body.leadId) });
    expect(lead?.email).toBe('someone.new@example.com');
  });

  it('rejects an invalid number', async () => {
    const r = await (await as(ADMIN)).post('/api/messages/direct', { channel: 'sms', to: 'abc', body: 'Hi' });
    expect(r.status).toBe(400);
  });
});

describe('booking link in texts', () => {
  it('gives a lead with no agent the agency owner’s booking page, not the bare site', async () => {
    const { varsFor, contactFor } = await import('../src/services/messaging.js');
    const admin = await as(ADMIN);
    const r = await admin.post('/api/messages/direct', { channel: 'sms', to: freshPhone(), body: 'x' });
    await db.update(leads).set({ agentId: null }).where(eq(leads.id, r.body.leadId));
    const c = await contactFor(db, { kind: 'lead', id: r.body.leadId });
    const v = await varsFor(db, c!);
    expect(v.booking).toMatch(/\/book\/[a-z0-9-]+$/);
  });
});
