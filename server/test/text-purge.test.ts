import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { calls, messages } from '../src/db/schema.js';
import { ADMIN, MAYA, as, freshPhone } from './helpers.js';

describe('find and remove a word everywhere', () => {
  it('finds a word in any table and deletes the messages that contain it', async () => {
    const admin = await as(ADMIN);
    const lead = (await admin.post('/api/leads', { firstName: 'Purge', lastName: 'Test', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    const m = (await admin.post(`/api/leads/${lead.id}/messages`, { channel: 'sms', body: 'Greetings from Zorblaxcorp!' })).body;
    const found = (await admin.get('/api/admin/text-search?q=zorblax')).body.hits;
    expect(found.some((h: { table: string }) => h.table === 'messages')).toBe(true);
    const r = await admin.post('/api/admin/text-purge', { q: 'Zorblax' });
    expect(r.body.deleted.messages).toBeGreaterThanOrEqual(1);
    expect(r.body.remaining).toHaveLength(0);
    expect(await db.query.messages.findFirst({ where: eq(messages.id, m.id) })).toBeUndefined();
  });

  it('removing is Super Admin only', async () => {
    expect((await (await as(MAYA)).post('/api/admin/text-purge', { q: 'zorblax' })).status).toBe(403);
  });
});

describe('deleting one message or call', () => {
  it('deletes a single message and a single call', async () => {
    const admin = await as(ADMIN);
    const lead = (await admin.post('/api/leads', { firstName: 'Del', lastName: 'Entry', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    const m = (await admin.post(`/api/leads/${lead.id}/messages`, { channel: 'sms', body: 'to delete' })).body;
    expect((await admin.delete(`/api/messages/${m.id}`)).status).toBe(200);
    expect(await db.query.messages.findFirst({ where: eq(messages.id, m.id) })).toBeUndefined();
    await admin.post(`/api/leads/${lead.id}/calls`, { result: 'no_answer', durationSec: 5 });
    const callId = (await admin.get(`/api/leads/${lead.id}`)).body.calls[0].id;
    expect((await admin.delete(`/api/calls/${callId}`)).status).toBe(200);
    expect(await db.query.calls.findFirst({ where: eq(calls.id, callId) })).toBeUndefined();
  });

  it('removes messages whose link has nothing after the site address (regex)', async () => {
    const admin = await as(ADMIN);
    const lead = (await admin.post('/api/leads', { firstName: 'Bare', lastName: 'Link', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    const bad = (await admin.post(`/api/leads/${lead.id}/messages`, { channel: 'sms', body: 'Grab a time here: https://example-bare.test' })).body;
    const good = (await admin.post(`/api/leads/${lead.id}/messages`, { channel: 'sms', body: 'Grab a time here: https://example-bare.test/book/duane' })).body;
    const r = await admin.post('/api/admin/text-purge', { q: 'https://example-bare\\.test([^/]|$)', regex: true });
    expect(r.body.deleted.messages).toBe(1);
    expect(await db.query.messages.findFirst({ where: eq(messages.id, bad.id) })).toBeUndefined();
    expect(await db.query.messages.findFirst({ where: eq(messages.id, good.id) })).toBeDefined();
  });
});

describe('target months', () => {
  it('lists the ledger months as target months and filters sales by them', async () => {
    const admin = await as(ADMIN);
    const months = (await admin.get('/api/sales/months')).body as { key: string; label: string }[];
    expect(months).toHaveLength(12);
    const r = await admin.get(`/api/sales?month=${months[0].key}`);
    expect(r.status).toBe(200);
  });
});

describe('missed calls', () => {
  it('lists unanswered incoming calls and marks the ones called back since', async () => {
    const { liveCalls, users: usersT } = await import('../src/db/schema.js');
    const admin = await db.query.users.findFirst({ where: eq(usersT.email, ADMIN) });
    const n1 = freshPhone(), n2 = freshPhone();
    const t0 = new Date(Date.now() - 3600_000);
    await db.insert(liveCalls).values([
      { agencyId: admin!.agencyId, direction: 'in', status: 'ended', customerNumber: n1, endReason: 'missed', createdAt: t0 },
      { agencyId: admin!.agencyId, direction: 'in', status: 'ended', customerNumber: n2, endReason: 'abandoned', createdAt: t0 },
      { agencyId: admin!.agencyId, direction: 'out', status: 'ended', customerNumber: n1, agentId: admin!.id, endReason: 'completed', createdAt: new Date() },
      { agencyId: admin!.agencyId, direction: 'in', status: 'ended', customerNumber: freshPhone(), answeredAt: t0, createdAt: t0 },
    ]);
    const list = (await (await as(MAYA)).get('/api/calls/missed')).body as { fromNumber: string; calledBack: boolean }[];
    expect(list.find((m) => m.fromNumber === n1)?.calledBack).toBe(true);
    expect(list.find((m) => m.fromNumber === n2)?.calledBack).toBe(false);
    expect(list.every((m) => m.fromNumber !== undefined)).toBe(true);
  });
});

describe('editing a policy', () => {
  it('updates the policy and its ledger sale', async () => {
    const admin = await as(ADMIN);
    const cust = (await admin.get('/api/customers')).body[0];
    const p = (await admin.post(`/api/customers/${cust.id}/policies`, { carrier: 'Travelers', line: 'Auto', premium: 1200, policyNumber: 'ED-1', effectiveDate: '2026-11-25' })).body;
    const r = await admin.patch(`/api/policies/${p.id}`, { premium: 1500, carrier: 'Safeco', renewalDate: '2027-12-01', status: 'cancelled' });
    expect(r.status).toBe(200);
    expect(r.body.premium).toBe(1500);
    expect(r.body.status).toBe('cancelled');
    const { sales } = await import('../src/db/schema.js');
    const s = await db.query.sales.findFirst({ where: eq(sales.policyId, p.id) });
    expect(Number(s?.premium)).toBe(1500);
    expect(s?.carrier).toBe('Safeco');
  });
});

describe('power dialer gap', () => {
  it('defaults to 20 seconds and can be changed by the Super Admin', async () => {
    const admin = await as(ADMIN);
    expect((await admin.get('/api/settings/public')).body.dialerDelaySec).toBe(20);
    await admin.patch('/api/admin/settings', { settings: { dialerDelaySec: 35 } });
    expect((await (await as(MAYA)).get('/api/settings/public')).body.dialerDelaySec).toBe(35);
    await admin.patch('/api/admin/settings', { settings: { dialerDelaySec: 20 } });
  });
});
