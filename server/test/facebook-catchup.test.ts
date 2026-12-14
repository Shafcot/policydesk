// Facebook lead safety net: leads missed by the webhook are added from the Page's lead forms, old ones quietly.
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { leads, notes, users } from '../src/db/schema.js';
import { facebookCatchup } from '../src/integrations/facebookCatchup.js';
import { MAYA } from './helpers.js';

const old = new Date(Date.now() - 3 * 86400_000).toISOString();
const fresh = new Date(Date.now() - 5 * 60_000).toISOString();
const field = (name: string, v: string) => ({ name, values: [v] });
const graph = async (path: string, token: string) => {
  if (path.startsWith('me/accounts')) return { data: [{ id: 'p1', name: 'Farmers Page', access_token: 'page-tok' }] };
  expect(token).toBe('page-tok');
  if (path.startsWith('p1/leadgen_forms')) return { data: [{ id: 'f1', name: 'Home quote form' }] };
  if (path.startsWith('f1/leads')) return { data: [
    { id: 'L-old', created_time: old, campaign_name: 'Home quotes', field_data: [field('full_name', 'Olive Late'), field('phone_number', '+16515550901'), field('email', 'olive@example.com')] },
    { id: 'L-new', created_time: fresh, field_data: [field('full_name', 'Nate Fresh'), field('phone_number', '+16515550902')] },
  ] };
  throw new Error('unexpected ' + path);
};

describe('Facebook catch-up', () => {
  it('adds missed leads once; late ones quietly with their real time', async () => {
    const agency = (await db.query.users.findFirst({ where: eq(users.email, MAYA) }))!.agencyId;
    const r = await facebookCatchup(agency, new Date(Date.now() - 7 * 86400_000), graph);
    expect(r).toMatchObject({ pages: ['Farmers Page'], found: 2, added: 2 });
    const oldLead = (await db.query.leads.findFirst({ where: eq(leads.email, 'olive@example.com') }))!;
    expect(oldLead.source).toBe('Facebook Ads');
    expect(oldLead.automation).toBeNull();
    expect(Math.abs(new Date(oldLead.createdAt).getTime() - new Date(old).getTime())).toBeLessThan(2000);
    expect((await db.query.notes.findMany({ where: eq(notes.leadId, oldLead.id) })).some((n) => n.body.includes('Meta lead ID: L-old') && n.body.includes('Added late from Facebook'))).toBe(true);
    const again = await facebookCatchup(agency, new Date(Date.now() - 7 * 86400_000), graph);
    expect(again.added).toBe(0);
  });
});
