import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { appointments } from '../src/db/schema.js';
import { fromFields } from '../src/integrations/webhooks.js';
import { localAt, localParts } from '../src/services/hours.js';
import { ADMIN, MAYA, as, freshPhone } from './helpers.js';

describe('agency-time bookings', () => {
  it('localAt gives the wall-clock time in the agency time zone', () => {
    const now = new Date('2026-12-03T05:00:00Z'); // 11 PM Dec 2 in Chicago
    const t = localAt('America/Chicago', 1, 10, 0, now);
    expect(t.toISOString()).toBe('2026-12-03T16:00:00.000Z'); // Dec 3, 10:00 CST
    expect(localParts(localAt('America/Chicago', 0, 0, 0, now), 'America/Chicago')).toMatchObject({ d: 2, h: 0 });
  });

  it('a "Call back" result books tomorrow 10:00 agency time, not 10:00 UTC (4 AM)', async () => {
    const lead = (await (await as(ADMIN)).post('/api/leads', { firstName: 'Call', lastName: 'Back', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    expect((await (await as(MAYA)).post(`/api/leads/${lead.id}/calls`, { result: 'call_back' })).status).toBe(201);
    const a = await db.query.appointments.findFirst({ where: eq(appointments.leadId, lead.id) });
    const tz = (await (await as(ADMIN)).get('/api/admin/settings')).body.settings.timezone;
    expect(localParts(a!.startsAt, tz)).toMatchObject({ h: 10, min: 0 });
  });
});

describe('leads page', () => {
  it('filters by a received date-time range', async () => {
    const admin = await as(ADMIN);
    const l = (await admin.post('/api/leads', { firstName: 'Range', lastName: 'Test', phone: freshPhone(), line: 'Auto', source: 'Referral' })).body;
    const from = new Date(Date.now() - 60e3).toISOString(), to = new Date(Date.now() + 60e3).toISOString();
    const inRange = (await admin.get(`/api/leads?from=${from}&to=${to}&limit=200`)).body as { id: string }[];
    expect(inRange.some((x) => x.id === l.id)).toBe(true);
    const before = (await admin.get(`/api/leads?to=${from}&limit=200`)).body as { id: string }[];
    expect(before.some((x) => x.id === l.id)).toBe(false);
  });

  it('maps the vendor current insurer to Current carrier and lead type to the line', () => {
    const l = fromFields({ firstname: 'A', phone: '6515550111', currentinsurer: 'State Farm', currentlyinsured: 'true', leadtype: 'Home Insurance' });
    expect(l.carrier).toBe('State Farm');
    expect(l.line).toBe('Home Insurance');
    expect(Object.values(l.extra ?? {})).not.toContain('State Farm');
  });
});
