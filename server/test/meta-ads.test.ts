// Meta Ads page: Meta's spend/leads per ad next to what those Facebook leads became in Bliss (with a fake Graph API).
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { leadSources, leads, notes, users } from '../src/db/schema.js';
import { insertReturning } from '../src/db/helpers.js';
import { backfillLeadCampaigns, leadCount, syncMetaAds } from '../src/integrations/metaAds.js';
import { ADMIN, MAYA, as } from './helpers.js';

const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const fakeGraph = (async (url: string) => {
  const u = new URL(url);
  expect(u.searchParams.get('access_token')).toBe('test-token');
  if (u.pathname.endsWith('/insights')) return { json: async () => ({ data: [
    { date_start: today, ad_id: 'ad1', ad_name: 'Home video', adset_id: 'as1', adset_name: 'MN homeowners', campaign_id: 'c1', campaign_name: 'Home quotes', spend: '120.50', impressions: '10000', reach: '8000', clicks: '250', actions: [{ action_type: 'lead', value: '10' }] },
    { date_start: today, ad_id: 'ad2', ad_name: 'Auto carousel', adset_id: 'as2', adset_name: 'MN drivers', campaign_id: 'c2', campaign_name: 'Auto quotes', spend: '79.50', impressions: '5000', reach: '4000', clicks: '50', actions: [{ action_type: 'onsite_conversion.lead_grouped', value: '4' }] },
  ] }) };
  if (u.pathname.endsWith('/campaigns')) return { json: async () => ({ data: [
    { id: 'c1', name: 'Home quotes', status: 'ACTIVE', effective_status: 'ACTIVE', daily_budget: '5000' },
    { id: 'c2', name: 'Auto quotes', status: 'PAUSED', effective_status: 'PAUSED' },
  ] }) };
  throw new Error('unexpected ' + url);
}) as unknown as typeof fetch;

describe('Meta Ads', () => {
  it('counts leads from the right action types', () => {
    expect(leadCount([{ action_type: 'link_click', value: '9' }, { action_type: 'lead', value: '3' }])).toBe(3);
    expect(leadCount(undefined)).toBe(0);
  });

  it('syncs ad results and matches them to Bliss leads, sales and bad leads', async () => {
    process.env.META_AD_ACCOUNT_ID = 'act_999'; process.env.META_ADS_TOKEN = 'test-token';
    const maya = (await db.query.users.findFirst({ where: eq(users.email, MAYA) }))!;
    expect(await syncMetaAds(maya.agencyId, 3, fakeGraph)).toEqual({ rows: 2, campaigns: 2 });
    expect(await syncMetaAds(maya.agencyId, 3, fakeGraph)).toEqual({ rows: 2, campaigns: 2 }); // re-sync updates, no duplicates

    const base = { agencyId: maya.agencyId, line: 'Home', type: 'personal' as const, source: 'Facebook Ads' };
    const [a] = await insertReturning(db, leads, { ...base, firstName: 'Fb', lastName: 'One', phone: '(651) 555-8801', metaCampaignId: 'c1', metaAdId: 'ad1' });
    await insertReturning(db, leads, { ...base, firstName: 'Fb', lastName: 'Bad', phone: '(651) 555-8802', metaCampaignId: 'c1', metaAdId: 'ad1', badReason: 'bad_number' });
    // An older lead that only has the campaign in its intake note.
    const [old] = await insertReturning(db, leads, { ...base, firstName: 'Fb', lastName: 'Old', phone: '(651) 555-8803' });
    await db.insert(notes).values({ leadId: old.id, userId: null, body: 'Meta lead form: Auto\nCampaign: Auto quotes\nAd: Auto carousel\nMeta lead ID: 1' });
    await backfillLeadCampaigns();
    expect((await db.query.leads.findFirst({ where: eq(leads.id, old.id) }))).toMatchObject({ metaCampaignName: 'Auto quotes', metaAdName: 'Auto carousel' });

    const agent = await as(MAYA);
    expect((await agent.post(`/api/leads/${a.id}/won`, { carrier: 'Farmers', line: 'Home', premium: 1500, policyNumber: 'FB-1', effectiveDate: today })).status).toBe(201);

    const admin = await as(ADMIN);
    const r = await admin.get(`/api/meta-ads?from=${yesterday}&to=${today}`);
    expect(r.status).toBe(200);
    expect(r.body.connected).toBe(true);
    expect(r.body.totals).toMatchObject({ spend: 200, clicks: 300, leads: 14 });
    const home = r.body.campaigns.find((c: { id: string }) => c.id === 'c1');
    expect(home).toMatchObject({ name: 'Home quotes', status: 'ACTIVE', dailyBudget: 50, spend: 120.5, leads: 10 });
    expect(home.bliss).toMatchObject({ leads: 2, good: 1, bad: 1, sold: 1, revenue: 1500 });
    expect(home.ads[0]).toMatchObject({ id: 'ad1', name: 'Home video', adset: 'MN homeowners' });
    expect(home.ads[0].bliss.sold).toBe(1);
    const auto = r.body.campaigns.find((c: { id: string }) => c.id === 'c2');
    expect(auto.bliss.leads).toBeGreaterThanOrEqual(1); // matched by name from the note
    expect(auto.ads[0].bliss.leads).toBeGreaterThanOrEqual(1);

    expect((await admin.get('/api/meta-ads?from=2026-12-10&to=2026-12-01')).status).toBe(400);
    // Reports: the Meta source's lead cost is the real ad spend for the dates, not leads × cost per lead.
    await insertReturning(db, leads, { ...base, source: 'Meta', firstName: 'Meta', lastName: 'Lead', phone: '(651) 555-8804' });
    const rep = await admin.get(`/api/reports?from=${yesterday}&to=${today}`);
    const meta = rep.body.roi.find((x: { name: string }) => x.name === 'Meta');
    expect(meta.costFrom).toBe('meta');
    // $200 of Meta spend, plus days before Meta's numbers start at the source's cost per lead.
    const src = (await db.query.leadSources.findFirst({ where: and(eq(leadSources.agencyId, maya.agencyId), eq(leadSources.name, 'Meta')) }))!;
    expect((meta.cost - 200) % src.costPerLead).toBe(0);
    expect(meta.costPerLead).toBe(Math.round((meta.cost / meta.leads) * 100) / 100);
    delete process.env.META_AD_ACCOUNT_ID; delete process.env.META_ADS_TOKEN;
  });
});
