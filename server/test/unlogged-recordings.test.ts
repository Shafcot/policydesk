// Recorded calls with no logged result are added to the lead so the recording and transcript show.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { agencies, callRecordings, calls, leads, liveCalls, users } from '../src/db/schema.js';
import { adoptUnloggedRecordings } from '../src/services/jobs.js';
import { ADMIN } from './helpers.js';

const sid = (n: number) => `CA${String(n).padStart(32, '9')}`;
const old = new Date(Date.now() - 3600_000);

describe('unlogged recordings', () => {
  it('adds dial-pad calls to the lead that has the number now, once; skips unknown numbers and logged calls', async () => {
    const agency = (await db.select().from(agencies))[0];
    const agent = (await db.query.users.findFirst({ where: eq(users.email, ADMIN) }))!;
    const lead = { id: randomUUID() };
    await db.insert(leads).values({ id: lead.id, agencyId: agency.id, firstName: 'Debra', lastName: 'Test', phone: '(651) 555-1146', source: 'Walk-in', line: 'Auto', type: 'personal' } as never);
    const base = { agencyId: agency.id, direction: 'out' as const, agentId: agent.id, status: 'ended' as const, createdAt: old, endedAt: old };
    await db.insert(liveCalls).values([
      { ...base, agentCallSid: sid(1), logCallSid: sid(1), customerNumber: '+16515551146', leadId: null },
      { ...base, agentCallSid: sid(2), logCallSid: sid(2), customerNumber: '+16515550000', leadId: null },
      { ...base, agentCallSid: sid(3), logCallSid: sid(3), customerNumber: '+16515551146', leadId: lead.id },
    ] as never);
    await db.insert(callRecordings).values([1, 2, 3].map((n) => ({ callSid: sid(n), recordingSid: `RE${n}`, url: `https://api.twilio.com/rec/${n}`, durationSec: 767 })));
    await db.insert(calls).values({ leadId: lead.id, userId: agent.id, result: 'sold', twilioSid: sid(3), durationSec: 700 });

    await adoptUnloggedRecordings();
    await adoptUnloggedRecordings();

    const rows = await db.select().from(calls).where(eq(calls.leadId, lead.id));
    expect(rows).toHaveLength(2);
    const added = rows.find((r) => r.twilioSid === sid(1))!;
    expect(added).toMatchObject({ result: 'recorded', recordingUrl: 'https://api.twilio.com/rec/1', durationSec: 767, userId: agent.id });
    expect(await db.select().from(calls).where(eq(calls.twilioSid, sid(2)))).toHaveLength(0);
  });
});
