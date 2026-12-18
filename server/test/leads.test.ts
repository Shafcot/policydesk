import { eq } from 'drizzle-orm';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { leadSources, leads, notes, voicemails } from '../src/db/schema.js';
import { ADMIN, MAYA, app, as, freshPhone } from './helpers.js';

describe('lead intake', () => {
  it('creates a lead manually and starts the new-lead automations', async () => {
    const a = await as(ADMIN);
    const r = await a.post('/api/leads', { firstName: 'Test', lastName: 'Manual', phone: freshPhone(), email: 'manual@example.com', line: 'Auto', source: 'Referral' });
    expect(r.status).toBe(201);
    const runs = await a.get(`/api/leads/${r.body.id}/runs`);
    expect(runs.status).toBe(200);
    expect(runs.body.some((x: { status: string }) => x.status === 'active' || x.status === 'waiting')).toBe(true);
  });

  it('validates input', async () => {
    const r = await (await as(ADMIN)).post('/api/leads', { firstName: '', lastName: 'X', phone: '1', line: 'Spaceship', source: 'x' });
    expect(r.status).toBe(400);
  });

  it('accepts vendor/website leads on the per-source webhook and ignores duplicates', async () => {
    const src = await db.query.leadSources.findFirst({ where: eq(leadSources.name, 'Website') }) ?? await db.query.leadSources.findFirst();
    const phone = freshPhone();
    const body = { first_name: 'Web', last_name: 'Form', phone, email: 'web@example.com', insurance_type: 'Home' };
    const first = await request(app).post(`/webhooks/leads/${src!.webhookKey}`).send(body);
    expect(first.status).toBe(201);
    const again = await request(app).post(`/webhooks/leads/${src!.webhookKey}`).type('form').send(body);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    const saved = await db.select().from(leads).where(eq(leads.phone, phone));
    expect(saved).toHaveLength(1);
    expect(saved[0].line).toBe('Home');
  });

  it('takes vendor leads sent as plain-text JSON or in the URL query string', async () => {
    const src = await db.query.leadSources.findFirst();
    const p1 = freshPhone();
    const a = await request(app).post(`/webhooks/leads/${src!.webhookKey}`).set('Content-Type', 'text/plain').send(JSON.stringify({ FirstName: 'Plain', LastName: 'Text', PhoneNumber: p1 }));
    expect(a.status).toBe(201);
    const p2 = freshPhone();
    const b = await request(app).post(`/webhooks/leads/${src!.webhookKey}?first_name=Query&last_name=String&phone=${encodeURIComponent(p2)}`);
    expect(b.status).toBe(201);
    expect(await db.select().from(leads).where(eq(leads.phone, p2))).toHaveLength(1);
  });

  it('reads nested vendor payloads (MediaAlpha / EverQuote style)', async () => {
    const src = await db.query.leadSources.findFirst({ where: eq(leadSources.name, 'Website') }) ?? await db.query.leadSources.findFirst();
    const phone = freshPhone();
    const body = {
      lead_id: 'MA-123', vertical: 'auto_insurance',
      contact: { first_name: 'Nested', last_name: 'Vendor', primary_phone: phone, email: 'nested@example.com', address: { zip: '55401', city: 'Minneapolis' } },
      drivers: [{ first_name: 'Ignored', birth_date: '1980-02-03' }],
      vehicles: [{ year: 2019, make: 'Honda', model: 'Civic' }],
    };
    const r = await request(app).post(`/webhooks/leads/${src!.webhookKey}`).send(body);
    expect(r.status).toBe(201);
    const [saved] = await db.select().from(leads).where(eq(leads.phone, phone));
    expect(saved.firstName).toBe('Nested');
    expect(saved.lastName).toBe('Vendor');
    expect(saved.email).toBe('nested@example.com');
    expect(saved.line).toBe('Auto');
    const ns = await db.select().from(notes).where(eq(notes.leadId, saved.id));
    const answers = ns.find((n) => n.body.startsWith('Form answers'))?.body ?? '';
    expect(answers).toContain('vehicles make: Honda');
    expect(answers).toContain('lead id: MA-123');
    expect(answers).not.toContain(phone);
  });

  it('rejects unknown webhook keys and unsigned provider webhooks', async () => {
    expect((await request(app).post('/webhooks/leads/not-a-real-key').send({ phone: '5125550000' })).status).toBe(404);
    expect((await request(app).post('/webhooks/google-ads').send({ google_key: 'x' })).status).toBe(403);
    expect((await request(app).post('/webhooks/facebook').send({ entry: [] })).status).toBe(403);
    expect((await request(app).post('/webhooks/sendgrid/inbound?key=wrong').field('to', 'x')).status).toBe(403);
  });

  it('imports a spreadsheet and skips phone numbers already in the CRM', async () => {
    const a = await as(ADMIN);
    const existing = await db.query.leads.findFirst();
    const phone = freshPhone();
    const r = await a.post('/api/leads/import', {
      rows: [
        { firstName: 'Imp', lastName: 'One', phone, line: 'Auto', source: 'Import' },
        { firstName: 'Imp', lastName: 'Dup', phone: existing!.phone, line: 'Auto', source: 'Import' },
      ],
      defaultSource: 'Import',
    });
    expect(r.status).toBeLessThan(300);
    expect(r.body.imported).toBe(1);
    expect(r.body.duplicates).toBe(1);
  });

  it('imports addresses and shares auto-assigned leads out in turn', async () => {
    const a = await as(ADMIN);
    const phones = [freshPhone(), freshPhone(), freshPhone(), freshPhone()];
    const r = await a.post('/api/leads/import', { defaultSource: 'RR test', autoAssign: true, rows: phones.map((phone, i) => ({ firstName: 'Rr', lastName: `L${i}`, phone, line: i % 2 ? 'Home' : 'Auto', address: `${i + 1} Main St`, city: 'Onalaska', state: 'WI', zip: '54650' })) });
    expect(r.body.imported).toBe(4);
    const got = await db.query.leads.findMany({ where: eq(leads.source, 'RR test') });
    expect(got.find((l) => l.lastName === 'L0')!.custom).toMatchObject({ address: '1 Main St', city: 'Onalaska', state: 'WI', zip: '54650' });
    const agents = new Set(got.map((l) => l.agentId).filter(Boolean));
    expect(agents.size).toBeGreaterThan(1); // not all on one agent
    // Round robin: one turn order across the file, whatever the line (L0 Auto and L1 Home go to different agents).
    expect(got.find((l) => l.lastName === 'L0')!.agentId).not.toBe(got.find((l) => l.lastName === 'L1')!.agentId);
  });

  it('re-importing a file fills in only what leads already in Bliss are missing', async () => {
    const a = await as(ADMIN);
    const p1 = freshPhone(), p2 = freshPhone();
    const first = await a.post('/api/leads/import', { defaultSource: 'Fill test', autoAssign: false, rows: [
      { firstName: 'Fill', lastName: 'One', phone: p1 },
      { firstName: 'Fill', lastName: 'Two', phone: p2, email: 'keep@example.com', city: 'Keepville' },
    ] });
    expect(first.body.imported).toBe(2);
    const before = await db.query.leads.findMany({ where: eq(leads.source, 'Fill test') });
    const again = await a.post('/api/leads/import', { defaultSource: 'Fill test', autoAssign: true, fillExisting: true, rows: [
      { firstName: 'Other', lastName: 'Name', phone: p1, address: '9 Oak St', city: 'Onalaska', state: 'WI', zip: '54650', email: 'new@example.com', stage: 'Quoted' },
      { firstName: 'Fill', lastName: 'Two', phone: p2, email: 'other@example.com', city: 'Elsewhere', zip: '11111' },
    ] });
    expect(again.body).toMatchObject({ imported: 0, duplicates: 2, updated: 2 });
    const after = await db.query.leads.findMany({ where: eq(leads.source, 'Fill test') });
    const one = after.find((l) => l.lastName === 'One')!, two = after.find((l) => l.lastName === 'Two')!;
    expect(one.custom).toMatchObject({ address: '9 Oak St', city: 'Onalaska', state: 'WI', zip: '54650' });
    expect(one.email).toBe('new@example.com');
    expect(one.firstName).toBe('Fill'); // names, stage and agent are left alone
    expect(one.stage).toBe(before.find((l) => l.lastName === 'One')!.stage);
    expect(one.agentId).toBe(before.find((l) => l.lastName === 'One')!.agentId);
    expect(two.email).toBe('keep@example.com'); // already filled in: kept
    expect(two.custom).toMatchObject({ city: 'Keepville', zip: '11111' });
    // Without the option, duplicates are only skipped.
    const plain = await a.post('/api/leads/import', { defaultSource: 'Fill test', rows: [{ firstName: 'Fill', lastName: 'Two', phone: p2, state: 'MN' }] });
    expect(plain.body).toMatchObject({ imported: 0, duplicates: 1, updated: 0 });
  });
});

describe('lead card voicemails', () => {
  it('shows voicemails the lead left on the lead card', async () => {
    const a = await as(ADMIN);
    const phone = freshPhone();
    const r = await a.post('/api/leads/import', { defaultSource: 'VM test', autoAssign: false, rows: [{ firstName: 'Vm', lastName: 'Lead', phone }] });
    expect(r.body.imported).toBe(1);
    const lead = (await db.query.leads.findFirst({ where: eq(leads.source, 'VM test') }))!;
    await db.insert(voicemails).values({ agencyId: lead.agencyId, leadId: lead.id, fromNumber: phone.slice(0, 20), recordingUrl: 'https://api.twilio.com/rec/RE1', durationSec: 21 });
    const d = await a.get(`/api/leads/${lead.id}`);
    expect(d.body.voicemails).toHaveLength(1);
    expect(d.body.voicemails[0]).toMatchObject({ durationSec: 21 });
    expect(d.body.voicemails[0].audio).toContain('/media/voicemails/');
    expect(d.body.voicemails[0].recordingUrl).toBeUndefined();
  });
});

describe('import bridge', () => {
  it('serves the bridge page without opener isolation, and bulk import keeps notes, stages and dates', async () => {
    const page = await request(app).get('/import-bridge');
    expect(page.status).toBe(200);
    expect(page.headers['cross-origin-opener-policy']).toBeUndefined();
    expect(page.text).toContain('/import-bridge.js');
    const a = await as(ADMIN);
    const p1 = freshPhone(), p2 = freshPhone();
    const rows = Array.from({ length: 620 }, (_, i) => ({ firstName: `Bulk${i}`, lastName: 'Row', phone: i === 619 ? p1 : freshPhone(), stage: i % 2 ? 'Quoted' : 'new', createdAt: '2024-03-05T10:00:00-06:00', notes: `Old CRM #${i}` }));
    rows.push({ firstName: 'Dup', lastName: 'Row', phone: p1, stage: 'new', createdAt: '2024-03-05T10:00:00-06:00', notes: '' });
    rows.push({ firstName: '', lastName: 'NoName', phone: p2, stage: 'new', createdAt: '', notes: '' });
    const r = await a.post('/api/leads/import', { rows, defaultSource: 'AgencyZoom', autoAssign: false });
    expect(r.body).toMatchObject({ imported: 620, duplicates: 1 });
    expect(r.body.skipped).toHaveLength(1);
    const l0 = await db.query.leads.findFirst({ where: eq(leads.phone, p1) });
    const l = l0 && { ...l0, notes: await db.select().from(notes).where(eq(notes.leadId, l0.id)) };
    expect(l?.stage).toBe('quoted');
    expect(l?.createdAt.toISOString()).toBe('2024-03-05T16:00:00.000Z');
    expect(l?.notes?.[0]?.body).toContain('Old CRM #619');
  });
});

describe('migration extras', () => {
  it('imports leads without a phone when allowed (deduped by email), blocks calling them, and adds history by phone', async () => {
    const a = await as(ADMIN);
    const em = `nophone-${Date.now()}@example.com`;
    const r = await a.post('/api/leads/import', { allowNoPhone: true, autoAssign: false, defaultSource: 'AgencyZoom', rows: [
      { firstName: 'Email', lastName: 'Only', email: em },
      { firstName: 'Email', lastName: 'Again', email: em.toUpperCase() },
      { firstName: 'Nothing', lastName: 'Else' },
    ] });
    expect(r.body).toMatchObject({ imported: 2, duplicates: 1 });
    const l = await db.query.leads.findFirst({ where: eq(leads.email, em) });
    expect(l?.phone).toBe('');
    expect((await a.post(`/api/leads/${l!.id}/lock`)).status).toBe(400);
    const strict = await a.post('/api/leads/import', { defaultSource: 'X', rows: [{ firstName: 'No', lastName: 'Phone', email: 'x@example.com' }] });
    expect(strict.body.imported).toBe(0);

    const phone = freshPhone();
    await a.post('/api/leads/import', { autoAssign: false, defaultSource: 'AgencyZoom', rows: [{ firstName: 'Has', lastName: 'History', phone }] });
    const n = await a.post('/api/leads/notes/bulk', { items: [{ phone, body: 'AgencyZoom history: called twice' }, { phone: '(000) 000-0000', body: 'nobody' }] });
    expect(n.body).toEqual({ added: 1, unmatched: 1 });
    const w0 = await db.query.leads.findFirst({ where: eq(leads.phone, phone) });
    const withNotes = w0 && { ...w0, notes: await db.select().from(notes).where(eq(notes.leadId, w0.id)) };
    expect(withNotes?.notes.some((x) => x.body.includes('called twice'))).toBe(true);
  });
});

describe('lead totals', () => {
  it('counts every lead matching the same filters as the list', async () => {
    const a = await as(ADMIN);
    const list = (await a.get('/api/leads?limit=5')).body;
    const all = (await a.get('/api/leads/count')).body.total;
    expect(list).toHaveLength(5);
    expect(all).toBeGreaterThan(5);
    const stage = (await a.get('/api/leads/count?stage=won')).body.total;
    expect(stage).toBe((await a.get('/api/leads?stage=won&limit=500')).body.length);
    expect(stage).toBeLessThan(all);
    // Agents see (and count) every lead too; the agent filter narrows it to their own.
    const m = await as(MAYA);
    expect((await m.get('/api/leads/count')).body.total).toBe(all);
    const me = (await m.get('/api/auth/me')).body;
    const meId = me.user?.id ?? me.id;
    const mine = (await m.get(`/api/leads/count?agent=${meId}`)).body.total;
    expect(mine).toBe((await m.get(`/api/leads?limit=500&agent=${meId}`)).body.length);
    expect(mine).toBeLessThan(all);
  });

  it('pages through every lead, newest first, without repeats', async () => {
    const a = await as(ADMIN);
    const p1 = (await a.get('/api/leads?limit=3&page=1')).body;
    const p2 = (await a.get('/api/leads?limit=3&page=2')).body;
    const both = (await a.get('/api/leads?limit=6')).body;
    expect([...p1, ...p2].map((l: { id: string }) => l.id)).toEqual(both.map((l: { id: string }) => l.id));
    const total = (await a.get('/api/leads/count')).body.total;
    const last = (await a.get(`/api/leads?limit=5&page=${Math.ceil(total / 5)}`)).body;
    expect(last.length).toBe(total % 5 || 5);
  });
});

describe('privacy policy page', () => {
  it('is public, names the agency, and explains how to delete data', async () => {
    const r = await request(app).get('/privacy');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
    expect(r.text).toContain('Privacy Policy');
    expect(r.text).toContain('id="data-deletion"');
    expect(r.text).toContain('Reply <b>STOP</b>');
    expect((await request(app).get('/data-deletion')).status).toBe(200);
  });
});
