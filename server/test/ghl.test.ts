// GoHighLevel texting: numbers stay in GoHighLevel, texts go out through it (billed there) and replies come back
// through a GoHighLevel workflow webhook. A fake GoHighLevel answers every request, so nothing is ever sent.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import { leads, messages, phoneNumbers, users } from '../src/db/schema.js';
import { matchUser, parseGhlReply, setGhlFetchForTests } from '../src/integrations/ghl.js';
import { deliverQueued } from '../src/integrations/delivery.js';
import { queueMessage } from '../src/services/messaging.js';
import { ADMIN, app, as, freshPhone } from './helpers.js';

const seen: { path: string; method: string; body: string; auth: string; version: string }[] = [];
const n1 = `+1651555${String(Date.now()).slice(-4)}`;
const n2 = `+1612555${String(Date.now() + 7).slice(-4)}`;

function fakeGhl(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const u = new URL(String(url));
  const h = (init?.headers ?? {}) as Record<string, string>;
  const body = typeof init?.body === 'string' ? init.body : '';
  seen.push({ path: u.pathname, method: init?.method ?? 'GET', body, auth: h.Authorization ?? '', version: h.Version ?? '' });
  const json = (status: number, j: unknown) => Promise.resolve(new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json' } }));
  if (h.Authorization !== 'Bearer pit-test') return json(401, { message: 'Invalid JWT' });
  if (u.pathname === '/locations/LOC123') return json(200, { location: { name: 'Duane Kriener Agency Inc.' } });
  if (u.pathname === '/phone-system/numbers/location/LOC123') return json(200, { numbers: [{ phoneNumber: n1, friendlyName: 'Gina Highlevel' }, { phoneNumber: n2, friendlyName: '' }] });
  if (u.pathname === '/contacts/upsert') return json(200, { contact: { id: 'contact-1' } });
  if (u.pathname === '/conversations/messages') return json(200, { conversationId: 'conv-1', messageId: 'msg-1' });
  return json(404, { message: `Unexpected ${u.pathname}` });
}

let ginaId = '';
beforeAll(async () => {
  process.env.GHL_API_KEY = 'pit-test'; process.env.GHL_LOCATION_ID = 'LOC123'; process.env.GHL_INBOUND_KEY = 'ghl-secret';
  setGhlFetchForTests(fakeGhl as typeof fetch);
  const inv = await (await as(ADMIN)).post('/api/admin/users/invite', { name: 'Gina Highlevel', email: `gina${Date.now()}@example.com`, role: 'agent' });
  ginaId = inv.body.user.id;
});
afterAll(() => {
  delete process.env.GHL_API_KEY; delete process.env.GHL_LOCATION_ID; delete process.env.GHL_INBOUND_KEY;
  setGhlFetchForTests(null);
});

describe('GoHighLevel', () => {
  it('checks the key from Settings → Integrations', async () => {
    const r = await (await as(ADMIN)).post('/api/admin/integrations/test/ghl');
    expect(r.body).toMatchObject({ ok: true });
    expect(r.body.message).toContain('Duane Kriener Agency Inc.');
  });

  it('imports the GoHighLevel numbers and gives each to the user it is named after', async () => {
    const a = await as(ADMIN);
    const r = await a.post('/api/admin/numbers/sync-ghl');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ added: 2, assigned: 1, total: 2 });
    const row = await db.query.phoneNumbers.findFirst({ where: eq(phoneNumbers.number, n1) });
    expect(row).toMatchObject({ provider: 'ghl', userId: ginaId, label: 'Gina Highlevel' });
    expect((await db.query.users.findFirst({ where: eq(users.id, ginaId) }))?.twilioNumber).toBe(n1);
    expect((await a.post('/api/admin/numbers/sync-ghl')).body).toMatchObject({ added: 0 });
    expect((await a.get('/api/admin/numbers')).body.ghl).toBe(true);
  });

  it('a text sent by hand goes out from the sender’s own number; with no number of their own, GoHighLevel’s default', async () => {
    const admin = await db.query.users.findFirst({ where: eq(users.email, ADMIN) });
    const [lead] = await db.insert(leads).values({ agencyId: admin!.agencyId, firstName: 'Hand', lastName: 'Sent', phone: freshPhone(), line: 'Auto', type: 'personal', source: 'Referral', agentId: admin!.id }).$returningId();
    await queueMessage(db, { kind: 'lead', id: lead.id }, { channel: 'sms', body: 'From Gina', userId: ginaId });
    await deliverQueued();
    expect(JSON.parse(seen.filter((x) => x.path === '/conversations/messages').at(-1)!.body).fromNumber).toBe(n1);
    const [lead2] = await db.insert(leads).values({ agencyId: admin!.agencyId, firstName: 'No', lastName: 'Line', phone: freshPhone(), line: 'Auto', type: 'personal', source: 'Referral', agentId: null }).$returningId();
    await queueMessage(db, { kind: 'lead', id: lead2.id }, { channel: 'sms', body: 'Default number' });
    await deliverQueued();
    const m = await db.query.messages.findFirst({ where: eq(messages.leadId, lead2.id) });
    expect(m?.status).toBe('sent');
    expect(JSON.parse(seen.filter((x) => x.path === '/conversations/messages').at(-1)!.body).fromNumber).toBeUndefined();
  });

  it('texts through GoHighLevel from the agent’s GoHighLevel number, and takes replies from the workflow webhook', async () => {
    const admin = await db.query.users.findFirst({ where: eq(users.email, ADMIN) });
    const phone = freshPhone();
    const [lead] = await db.insert(leads).values({ agencyId: admin!.agencyId, firstName: 'Text', lastName: 'Ghl', phone, line: 'Auto', type: 'personal', source: 'Referral', agentId: ginaId }).$returningId();
    await queueMessage(db, { kind: 'lead', id: lead.id }, { channel: 'sms', body: 'Hi from Bliss' });
    await deliverQueued();
    const m = await db.query.messages.findFirst({ where: eq(messages.leadId, lead.id) });
    expect(m).toMatchObject({ status: 'sent', providerId: 'ghl:msg-1' });
    const upsert = JSON.parse(seen.filter((s) => s.path === '/contacts/upsert').at(-1)!.body);
    expect(upsert).toMatchObject({ locationId: 'LOC123', firstName: 'Text', lastName: 'Ghl' });
    const sent = seen.filter((s) => s.path === '/conversations/messages').at(-1)!;
    expect(sent.version).toBe('2021-04-15');
    expect(JSON.parse(sent.body)).toEqual({ type: 'SMS', contactId: 'contact-1', message: 'Hi from Bliss', fromNumber: n1 });

    const reply = { phone, full_name: 'Text Ghl', message: { type: 'SMS', body: 'Yes, call me after 5' } };
    expect((await request(app).post('/webhooks/ghl?key=wrong').send(reply)).status).toBe(403);
    expect((await request(app).post('/webhooks/ghl?key=ghl-secret').send(reply)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    const inbound = (await db.select().from(messages).where(eq(messages.leadId, lead.id))).filter((x) => x.direction === 'in');
    expect(inbound.map((x) => x.body)).toEqual(['Yes, call me after 5']);
  });

  it('matches number names to users and reads workflow payloads', () => {
    const team = [{ id: '1', name: 'Heather Smith' }, { id: '2', name: 'Adam Davidson' }, { id: '3', name: 'Noah Kriener' }];
    expect(matchUser('Adam Davidson', team)?.id).toBe('2');
    expect(matchUser('Heather Smith - Farmers Ins', team)?.id).toBe('1');
    expect(matchUser('Kriener Agency Main', team)).toBeNull();
    expect(matchUser('', team)).toBeNull();
    expect(parseGhlReply({ phone: '(651) 555-0100', message: { body: 'hello', type: 'SMS' } })).toMatchObject({ text: 'hello', phone: '+16515550100', isSms: true });
    expect(parseGhlReply({ contact: { phone: '6515550100' }, customData: { message: 'hi' } })).toMatchObject({ text: 'hi', phone: '+16515550100' });
    expect(parseGhlReply({ phone: '6515550100', message: { body: 'x', type: 'Email' } }).isSms).toBe(false);
  });
});

describe('caller ID verification', () => {
  it('needs Twilio and reports verification on the numbers list', async () => {
    const a = await as(ADMIN);
    const row = await db.query.phoneNumbers.findFirst({ where: eq(phoneNumbers.number, n1) });
    const r = await a.post(`/api/admin/numbers/${row!.id}/verify-caller-id`);
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('Connect Twilio');
    const list = (await a.get('/api/admin/numbers')).body.numbers;
    expect(list.find((x: { number: string }) => x.number === n1).callerIdVerified).toBe(false);
  });
});

describe('outbox backlog', () => {
  it('never sends a text that waited in the outbox for hours, and lists what went out through GoHighLevel', async () => {
    const admin = await db.query.users.findFirst({ where: eq(users.email, ADMIN) });
    const [lead] = await db.insert(leads).values({ agencyId: admin!.agencyId, firstName: 'Old', lastName: 'Queue', phone: freshPhone(), line: 'Auto', type: 'personal', source: 'Referral', agentId: ginaId }).$returningId();
    await db.insert(messages).values({ leadId: lead.id, channel: 'sms', direction: 'out', body: 'Your quote is ready', automated: true, status: 'queued', createdAt: new Date(Date.now() - 3 * 864e5) });
    const before = seen.filter((s) => s.path === '/conversations/messages').length;
    await deliverQueued();
    expect(seen.filter((s) => s.path === '/conversations/messages').length).toBe(before);
    const m = await db.query.messages.findFirst({ where: eq(messages.leadId, lead.id) });
    expect(m).toMatchObject({ status: 'failed' });
    expect(m?.error).toContain('waited too long');
    const sum = (await (await as(ADMIN)).get('/api/admin/messages/summary')).body;
    expect(sum.ghlSent).toBeGreaterThan(0);
    expect(sum.ghl.some((x: { body: string }) => x.body === 'Hi from Bliss')).toBe(true);
  });
});

describe('cancel outbox', () => {
  it('cancels everything still waiting', async () => {
    const admin = await db.query.users.findFirst({ where: eq(users.email, ADMIN) });
    const [lead] = await db.insert(leads).values({ agencyId: admin!.agencyId, firstName: 'Cancel', lastName: 'Me', phone: freshPhone(), line: 'Auto', type: 'personal', source: 'Referral' }).$returningId();
    await db.insert(messages).values({ leadId: lead.id, channel: 'sms', direction: 'out', body: 'x', automated: true, status: 'queued' });
    const r = await (await as(ADMIN)).post('/api/admin/messages/cancel-queued');
    expect(r.body.cancelled).toBeGreaterThan(0);
    expect((await db.query.messages.findFirst({ where: eq(messages.leadId, lead.id) }))?.status).toBe('failed');
  });
});
