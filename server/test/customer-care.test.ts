import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import { users } from '../src/db/schema.js';
import { assignmentPool } from '../src/services/rules.js';
import { MAYA, as } from './helpers.js';

describe('Customer care status', () => {
  it('gets no new leads, no Power Dialer, no leads list, and keeps the status through calls', async () => {
    const maya = await as(MAYA);
    const on = await maya.patch('/api/users/me/status', { status: 'care' });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ status: 'available', care: true });
    const me = on.body as { id: string; agencyId: string };
    for (const bulk of [false, true]) expect((await assignmentPool({ agencyId: me.agencyId, line: 'Auto' }, db, { bulk })).some((u) => u.id === me.id)).toBe(false);
    expect((await maya.get('/api/leads/queue/mine?v=2')).body.total).toBe(0);
    expect((await maya.get('/api/leads')).status).toBe(403);
    // Automatic on-call / back changes send only the status and keep Customer care on.
    expect((await maya.patch('/api/users/me/status', { status: 'oncall' })).body.care).toBe(true);
    const off = await maya.patch('/api/users/me/status', { status: 'available', care: false });
    expect(off.body.care).toBe(false);
    await db.update(users).set({ care: false, status: 'available' }).where(eq(users.id, me.id));
  });
});
