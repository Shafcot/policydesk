// Appointments can be edited (time, type, length, agent) and cancelled; leads are found by any phone format.
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { appointments, leads, users } from '../src/db/schema.js';
import { insertReturning } from '../src/db/helpers.js';
import { ADMIN, MAYA, as } from './helpers.js';

describe('appointment edits', () => {
  it('reschedules, retypes, reassigns and cancels; a new time gets a new reminder', async () => {
    const admin = await as(ADMIN);
    const maya = (await db.query.users.findFirst({ where: eq(users.email, MAYA) }))!;
    const [lead] = await insertReturning(db, leads, { agencyId: maya.agencyId, firstName: 'Caller', lastName: '2393', phone: '(651) 347-2393', line: 'Auto', type: 'personal', source: 'Inbound call', agentId: maya.id });
    const when = new Date(Date.now() + 2 * 864e5).toISOString();
    const made = await admin.post('/api/appointments', { leadId: lead.id, startsAt: when, type: 'Quote review' });
    expect(made.status).toBe(201);
    await db.update(appointments).set({ remindedAt: new Date() }).where(eq(appointments.id, made.body.id));

    const later = new Date(Date.now() + 3 * 864e5).toISOString();
    const r = await admin.patch(`/api/appointments/${made.body.id}`, { startsAt: later, type: 'Call-back', durationMin: 45 });
    expect(r.status).toBe(200);
    const a = (await db.query.appointments.findFirst({ where: eq(appointments.id, made.body.id) }))!;
    expect(a.startsAt.toISOString()).toBe(later);
    expect(a).toMatchObject({ type: 'Call-back', durationMin: 45, remindedAt: null });
    expect((await db.query.leads.findFirst({ where: eq(leads.id, lead.id) }))!.followUpAt?.toISOString()).toBe(later);

    expect((await admin.patch(`/api/appointments/${made.body.id}`, { userId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
    expect((await admin.patch(`/api/appointments/${made.body.id}`, { status: 'cancelled' })).status).toBe(200);
    expect((await db.query.appointments.findFirst({ where: eq(appointments.id, made.body.id) }))!.status).toBe('cancelled');

    // name fix on the lead
    expect((await admin.patch(`/api/leads/${lead.id}`, { firstName: 'Debra', lastName: 'Smith' })).status).toBe(200);
    // found by digits however typed
    const found = await admin.get('/api/leads?q=651%20347%202393');
    expect(found.body.map((l: { id: string }) => l.id)).toContain(lead.id);
  });
});
