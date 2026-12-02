import { and, eq, ne } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { leads, users } from '../src/db/schema.js';
import request from 'supertest';
import { ADMIN, DANIEL, MAYA, app, as } from './helpers.js';

const userId = async (email: string) => (await db.query.users.findFirst({ where: eq(users.email, email) }))!.id;

describe('permissions', () => {
  it('everyone sees every lead in the agency', async () => {
    const maya = await userId(MAYA);
    const mine = await (await as(MAYA)).get('/api/leads?limit=500');
    expect(mine.status).toBe(200);
    expect(mine.body.some((l: { agentId: string }) => l.agentId !== maya)).toBe(true);
    const own = await (await as(MAYA)).get(`/api/leads?limit=500&agent=${maya}`);
    expect(own.body.every((l: { agentId: string }) => l.agentId === maya)).toBe(true);
  });

  it("lets any agent call, text, update and assign another agent's lead", async () => {
    const daniel = await userId(DANIEL);
    const maya = await userId(MAYA);
    const other = await db.query.leads.findFirst({ where: and(eq(leads.agentId, daniel), ne(leads.phone, '')) });
    const m = await as(MAYA);
    expect((await m.get(`/api/leads/${other!.id}`)).status).toBe(200);
    expect((await m.post(`/api/leads/${other!.id}/calls`, { result: 'no_answer', durationSec: 10 })).status).toBe(201);
    expect((await m.post(`/api/leads/${other!.id}/messages`, { channel: 'sms', body: 'hi' })).status).toBe(201);
    const r = await m.patch(`/api/leads/${other!.id}`, { agentId: maya });
    expect(r.status).toBe(200);
    expect((await db.query.leads.findFirst({ where: eq(leads.id, other!.id) }))?.agentId).toBe(maya);
    await db.update(leads).set({ agentId: daniel }).where(eq(leads.id, other!.id));
  });

  it('keeps deleting with the Super Admin', async () => {
    const m = await as(MAYA);
    expect((await m.post('/api/leads/delete', { ids: [] })).status).toBe(403);
    expect((await m.delete('/api/messages/00000000-0000-0000-0000-000000000000')).status).toBe(403);
  });

  it('keeps admin routes away from agents', async () => {
    const a = await as(MAYA);
    // agents get settings and automations like the Super Admin, but not inviting, roles or integrations
    expect((await a.get('/api/admin/settings')).status).toBe(200);
    expect((await a.get('/api/automations')).status).toBe(200);
    expect((await a.post('/api/admin/users/invite', { name: 'X', email: 'x@example.com', role: 'admin' })).status).toBe(403);
    expect((await a.get('/api/admin/integrations/keys')).status).toBe(403);
    expect((await a.get('/api/admin/numbers')).status).toBe(403);
    const daniel = (await a.get('/api/users')).body.find((u: { email?: string }) => u.email === DANIEL);
    expect((await a.patch(`/api/admin/users/${daniel.id}`, { role: 'admin' })).status).toBe(403);
    expect((await a.patch(`/api/admin/users/${daniel.id}`, { maxCallsPerDay: 120 })).status).toBe(200);
  });

  it('hides lead-source webhook keys from agents', async () => {
    const r = await (await as(MAYA)).get('/api/meta/lookups');
    expect(JSON.stringify(r.body)).not.toMatch(/webhookKey"\s*:\s*"[a-f0-9]/);
  });
});

describe('removing and re-inviting a user', () => {
  it('brings the same user back with a fresh invite; the old password stops working', async () => {
    const a = await as(ADMIN);
    const email = `returning${Date.now()}@example.com`;
    const first = await a.post('/api/admin/users/invite', { name: 'Returning Agent', email, role: 'agent' });
    expect(first.status).toBe(201);
    const id = first.body.user.id;
    const token1 = new URL(first.body.inviteLink).searchParams.get('token');
    expect((await request(app).post('/api/auth/accept-invite').send({ token: token1, password: 'FirstPass123' })).status).toBe(200);

    expect((await a.delete(`/api/admin/users/${id}`)).status).toBe(200);
    expect((await a.get('/api/users')).body.some((u: { id: string }) => u.id === id)).toBe(false);

    // Inviting the same email again (any case) works and reuses the same record, so history stays linked.
    const again = await a.post('/api/admin/users/invite', { name: 'Returning Agent', email: email.toUpperCase(), role: 'agent' });
    expect(again.status).toBe(201);
    expect(again.body.user.id).toBe(id);
    expect(again.body.user.active).toBe(true);
    expect((await request(app).post('/api/auth/login').send({ email, password: 'FirstPass123' })).status).toBe(401);
    const token2 = new URL(again.body.inviteLink).searchParams.get('token');
    expect((await request(app).post('/api/auth/accept-invite').send({ token: token2, password: 'SecondPass123' })).status).toBe(200);
    expect((await request(app).post('/api/auth/login').send({ email, password: 'SecondPass123' })).status).toBe(200);
    expect((await a.get('/api/users')).body.some((u: { id: string }) => u.id === id)).toBe(true);

    // An active user's email is still refused.
    expect((await a.post('/api/admin/users/invite', { name: 'Dup', email, role: 'agent' })).status).toBe(400);
  });
});

describe('editing a user', () => {
  it('lets the Super Admin correct a sign-in email, but not to one already in use', async () => {
    const a = await as(ADMIN);
    const inv = await a.post('/api/admin/users/invite', { name: 'Typo Person', email: `typo-${Date.now()}@exmaple.com`, role: 'agent', lines: ['Auto'] });
    const id = inv.body.user.id;
    const fixed = `fixed-${Date.now()}@example.com`;
    const r = await a.patch(`/api/admin/users/${id}`, { email: ` ${fixed.toUpperCase()} ` });
    expect(r.status).toBe(200);
    expect(r.body.email).toBe(fixed);
    expect((await a.patch(`/api/admin/users/${id}`, { email: ADMIN })).status).toBe(400);
  });
});
