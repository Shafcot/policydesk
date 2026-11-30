import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { messages } from '../src/db/schema.js';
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

  it('is Super Admin only', async () => {
    expect((await (await as(MAYA)).get('/api/admin/text-search?q=zorblax')).status).toBe(403);
  });
});
