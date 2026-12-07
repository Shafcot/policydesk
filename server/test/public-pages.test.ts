// Public Privacy / Text messaging terms / Get a quote: agency details and the quote form's text-consent record.
import { desc, eq } from 'drizzle-orm';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { leads, notes } from '../src/db/schema.js';
import { app, freshPhone } from './helpers.js';

describe('public pages', () => {
  it('serves the agency details for the legal pages', async () => {
    const r = await request(app).get('/api/public/agency');
    expect(r.status).toBe(200);
    expect(r.body.name).toBeTruthy();
    expect(r.body.optOutKeywords).toContain('STOP');
  });

  it('a quote request becomes a Website Form lead with the consent wording and time recorded', async () => {
    const phone = freshPhone();
    const r = await request(app).post('/api/public/quote').send({ firstName: 'Quinn', lastName: 'Form', phone, email: '', line: 'Auto', smsConsent: true });
    expect(r.status).toBe(201);
    const lead = (await db.select().from(leads).where(eq(leads.phone, phone)).orderBy(desc(leads.createdAt)))[0];
    expect(lead).toMatchObject({ firstName: 'Quinn', source: 'Website Form' });
    const n = await db.select().from(notes).where(eq(notes.leadId, lead.id));
    expect(n.some((x) => x.body.startsWith('Agreed to receive text messages') && x.body.includes('Reply STOP to opt out'))).toBe(true);
  });

  it('records when they did not agree to texts, and rejects bots filling the hidden field', async () => {
    const phone = freshPhone();
    await request(app).post('/api/public/quote').send({ firstName: 'Nora', lastName: 'NoText', phone, line: 'Home', smsConsent: false }).expect(201);
    const lead = (await db.select().from(leads).where(eq(leads.phone, phone)))[0];
    const n = await db.select().from(notes).where(eq(notes.leadId, lead.id));
    expect(n.some((x) => x.body.startsWith('Did NOT tick the text-message consent box'))).toBe(true);
    const bot = await request(app).post('/api/public/quote').send({ firstName: 'B', lastName: 'Ot', phone: freshPhone(), line: 'Auto', smsConsent: true, website: 'spam' });
    expect(bot.status).toBe(400);
  });
});
