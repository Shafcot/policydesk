import { describe, expect, it } from 'vitest';
import { ADMIN, as, freshPhone } from './helpers.js';
import { missedText } from '../src/integrations/callflow.js';
import { db } from '../src/db/client.js';
import { leads } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';

describe('inbound callers stay out of the Power Dialer', () => {
  it('leaves out callers saved as a lead after an inbound call, and missed callers', async () => {
    const a = await as(ADMIN);
    const saved = await a.post('/api/leads', { firstName: 'Rang', lastName: 'In', phone: freshPhone(), line: 'Auto', source: 'Manual', assignToMe: true, fromInbound: true });
    expect(saved.status).toBe(201);
    const normal = await a.post('/api/leads', { firstName: 'Normal', lastName: 'Lead', phone: freshPhone(), line: 'Auto', source: 'Manual', assignToMe: true });
    const missed = freshPhone();
    await missedText(saved.body.agencyId, null, missed);
    const auto = (await db.select().from(leads).where(eq(leads.phone, missed)))[0];
    const q = (await a.get('/api/leads/queue/mine?limit=1000')).body as { lead: { id: string } }[];
    const ids = new Set(q.map((x) => x.lead.id));
    expect(ids.has(normal.body.id)).toBe(true);
    expect(ids.has(saved.body.id)).toBe(false);
    if (auto) expect(ids.has(auto.id)).toBe(false);
  });
});
