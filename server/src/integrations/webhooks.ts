// Incoming webhooks from Twilio, SendGrid, Facebook Lead Ads, Google Ads lead forms, and vendors / website forms.
// Every endpoint verifies the sender (signature, secret key or token) before touching data.
import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router, type Request } from 'express';
import multer from 'multer';
import { and, eq, like, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { agencies, callRecordings, leads, leadSources, notes, users } from '../db/schema.js';
import { LINES, META_SOURCE } from '../domain.js';
import { DuplicateLeadError } from '../services/dedupe.js';
import { ah } from '../lib/http.js';
import { createLead } from '../routes/leads.js';
import { receiveReply } from '../services/inbound.js';
import { getSettings } from '../services/rules.js';
import { notify } from '../services/rules.js';
import { attachRecording, updateSmsStatus } from './delivery.js';
import { last10, toE164 } from './phone.js';
import { cfg, enabled } from './settings.js';
import { messagingResponse, requireTwilioSignature } from './twilio.js';
import { verificationToken as rcVerificationToken } from './ringcentral.js';
import { parseGhlReply } from './ghl.js';
import { callWebhooks, leadByPhone } from './callflow.js';

export const webhooks = Router();
type RawReq = Request & { rawBody?: Buffer };
const form = express.urlencoded({ extended: false });
const json = express.json({ limit: '1mb', verify: (req, _res, buf) => { (req as RawReq).rawBody = buf; } });
/** Vendors sometimes post JSON as text/plain or with no content type. */
const text = express.text({ type: ['text/*', ''], limit: '1mb' });
const anyBody = (b: unknown): Record<string, unknown> => {
  if (typeof b === 'string') { try { const j = JSON.parse(b); return j && typeof j === 'object' ? j : {}; } catch { return Object.fromEntries(new URLSearchParams(b)); } }
  return b && typeof b === 'object' ? b as Record<string, unknown> : {};
};

export { leadByPhone };
const defaultAgency = async () => cfg.defaultAgencyId() || (await db.select({ id: agencies.id }).from(agencies).orderBy(agencies.createdAt).limit(1))[0]?.id;

/* ---------------- Twilio voice: see callflow.ts (conference-based calls, phone menu, transfers) ---------------- */

webhooks.use('/twilio', callWebhooks);

/** Recording finished → store it and link it to the logged call (matched on CallSid). */
webhooks.post('/twilio/recording', form, requireTwilioSignature, ah(async (req, res) => {
  if (req.body.RecordingStatus === 'completed' && req.body.CallSid && req.body.RecordingUrl) {
    await db.insert(callRecordings).values({ callSid: String(req.body.CallSid), recordingSid: String(req.body.RecordingSid), url: String(req.body.RecordingUrl), durationSec: Number(req.body.RecordingDuration ?? 0) }).onDuplicateKeyUpdate({ set: { callSid: sql`call_sid` } });
    await attachRecording(String(req.body.CallSid));
  }
  res.sendStatus(204);
}));

/* ---------------- Twilio SMS ---------------- */

webhooks.post('/twilio/sms', form, requireTwilioSignature, ah(async (req, res) => {
  const lead = await leadByPhone(String(req.body.From ?? ''));
  // Pictures and files sent by text (MMS) arrive as MediaUrl0…N with their content types.
  const n = Math.min(Number(req.body.NumMedia ?? 0) || 0, 10);
  const media = Array.from({ length: n }, (_, i) => ({ url: String(req.body[`MediaUrl${i}`] ?? ''), type: String(req.body[`MediaContentType${i}`] ?? '') })).filter((m) => /^https:\/\/api\.twilio\.com\//.test(m.url));
  if (lead) await receiveReply(lead.id, 'sms', String(req.body.Body ?? ''), undefined, { media, providerId: req.body.MessageSid ? String(req.body.MessageSid) : undefined });
  res.type('text/xml').send(messagingResponse().toString()); // empty reply; Twilio Advanced Opt-Out handles STOP confirmations
}));

webhooks.post('/twilio/sms-status', form, requireTwilioSignature, ah(async (req, res) => {
  await updateSmsStatus(String(req.body.MessageSid ?? ''), String(req.body.MessageStatus ?? ''), req.body.ErrorCode ? String(req.body.ErrorCode) : undefined);
  res.sendStatus(204);
}));

/* ---------------- RingCentral (incoming texts to an agent's RingCentral number) ---------------- */

const seenRc = new Set<string>();
/** RingCentral webhook: first a validation handshake (echo the token), then instant SMS events for that user. */
webhooks.post('/ringcentral', json, ah(async (req, res) => {
  const handshake = req.header('validation-token');
  if (handshake) { res.setHeader('Validation-Token', handshake); return res.sendStatus(200); }
  const userId = String(req.query.u ?? '');
  const given = String(req.header('verification-token') ?? '');
  const want = userId ? rcVerificationToken(userId) : '';
  if (!want || given.length !== want.length || !timingSafeEqual(Buffer.from(given), Buffer.from(want))) return res.sendStatus(403);
  res.sendStatus(200); // acknowledge fast; RingCentral retries slow responses
  const m = req.body?.body as { id?: string | number; type?: string; direction?: string; from?: { phoneNumber?: string }; subject?: string } | undefined;
  if (!m || m.type !== 'SMS' || m.direction !== 'Inbound' || !m.from?.phoneNumber || !m.subject) return;
  const key = `${userId}:${m.id}`;
  if (seenRc.has(key)) return; // RingCentral can deliver the same event twice
  seenRc.add(key); if (seenRc.size > 2000) seenRc.delete(seenRc.values().next().value!);
  try {
    const u = await db.query.users.findFirst({ where: (t, { eq }) => eq(t.id, userId) });
    const lead = u ? await leadByPhone(m.from.phoneNumber, u.agencyId) : null;
    if (lead) await receiveReply(lead.id, 'sms', String(m.subject).slice(0, 5000));
  } catch (e) { console.error('RingCentral text failed', e); }
}));

/* ---------------- SendGrid Inbound Parse ---------------- */

/** Email replies: reply+<l|c>.<id>@<inbound domain>. Protected by ?key= (Inbound Parse has no signature). */
webhooks.post('/sendgrid/inbound', multer().none(), ah(async (req, res) => {
  const key = cfg.sendgrid().inboundKey;
  if (!key || req.query.key !== key) return res.sendStatus(403);
  const to = String(req.body.to ?? '');
  const m = to.match(/reply\+([lc])\.([0-9a-f-]{36})@/i);
  const text = String(req.body.text ?? '').split(/\r?\nOn .+wrote:\r?\n/)[0].split(/\r?\n-{2,}\s*\r?\n/)[0].trim();
  if (m?.[1] === 'l' && text) await receiveReply(m[2], 'email', text.slice(0, 5000), String(req.body.subject ?? ''));
  res.sendStatus(200);
}));

/* ---------------- Lead sources ---------------- */

type LeadIn = { firstName: string; lastName: string; phone: string; email?: string; company?: string; line?: string; zip?: string; address?: string; city?: string; state?: string; carrier?: string; extra?: Record<string, string> };
const pickLine = (s?: string) => LINES.find((l) => l.toLowerCase() === (s ?? '').trim().toLowerCase()) ?? LINES.find((l) => (s ?? '').toLowerCase().includes(l.toLowerCase())) ?? 'Auto';

/**
 * Creates a lead from a webhook. Without a usable phone number the lead is refused, unless `allowNoPhone`
 * (paid Meta leads must never be dropped): then it is kept, de-duplicated by email, and can't be dialled until a number is added.
 */
export async function intake(agencyId: string, source: string, l: LeadIn, opts: { allowNoPhone?: boolean; note?: string; quiet?: { createdAt: Date } } = {}) {
  const email = l.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(l.email.trim()) ? l.email.trim() : '';
  const hasPhone = !!l.phone && last10(l.phone).length >= 10;
  if (!hasPhone && !opts.allowNoPhone) return { ok: false as const, reason: 'missing phone' };
  if (!hasPhone && !email && !l.firstName) return { ok: false as const, reason: 'no name, phone or email' };
  const existing = hasPhone ? await leadByPhone(l.phone, agencyId)
    : email ? await db.query.leads.findFirst({ where: and(eq(leads.agencyId, agencyId), sql`lower(${leads.email}) = ${email.toLowerCase()}`) }) : null;
  // Already in Bliss: no second lead, but nothing is lost. The new submission is noted on their lead
  // (once: a resent Meta lead with the same ID isn't noted twice).
  const noteRepeat = async (prev: { id: string }) => {
    const metaId = opts.note?.match(/Meta lead ID: (\S+)/)?.[1];
    const seen = metaId && await db.query.notes.findFirst({ where: and(eq(notes.leadId, prev.id), like(notes.body, `%Meta lead ID: ${metaId}%`)) });
    if (!seen) {
      const at = (opts.quiet?.createdAt ?? new Date()).toLocaleString('en-US', { timeZone: (await getSettings(agencyId)).timezone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
      const given = [l.firstName && `${l.firstName} ${l.lastName ?? ''}`.trim(), l.phone, email].filter(Boolean).join(' · ');
      const body = [`Submitted again through ${source} on ${at}.`, given && `Details given: ${given}`, opts.note].filter(Boolean).join('\n');
      await db.insert(notes).values({ leadId: prev.id, body: body.slice(0, 5000) });
    }
    return { ok: true as const, duplicate: true as boolean, id: prev.id };
  };
  if (existing) return noteRepeat(existing);
  let lead;
  try {
    lead = await createLead(agencyId, { firstName: (l.firstName || 'Unknown').slice(0, 80), lastName: (l.lastName || '-').slice(0, 80), phone: hasPhone ? l.phone : '', email, company: l.company, line: pickLine(l.line) as (typeof LINES)[number], source }, undefined, opts.quiet);
  } catch (e) {
    if (e instanceof DuplicateLeadError) return noteRepeat(e.lead);
    throw e;
  }
  if (opts.note) await db.insert(notes).values({ leadId: lead.id, body: opts.note.slice(0, 5000) });
  // Extra form questions fill the agency's custom fields (matched by key, label or a common alias); the rest go in a note.
  const st = await getSettings(agencyId);
  const custom: Record<string, string> = {};
  for (const k of ['address', 'city', 'state', 'zip', 'carrier'] as const) { const v = (l[k] ?? '').trim(); if (v) custom[k] = v.slice(0, 200); }
  const leftovers: string[] = [];
  for (const [k, v] of Object.entries(l.extra ?? {})) {
    const key = matchCustomField(k, st.customFields);
    if (key) custom[key] = v; else leftovers.push(`${k.replace(/_/g, ' ')}: ${v}`);
  }
  if (Object.keys(custom).length) await db.update(leads).set({ custom }).where(eq(leads.id, lead.id));
  if (leftovers.length) await db.insert(notes).values({ leadId: lead.id, body: `Form answers from ${source}:\n${leftovers.join('\n')}` });
  return { ok: true as const, duplicate: false as boolean, id: lead.id };
}

const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const ALIASES: Record<string, string> = { date_of_birth: 'dob', birthdate: 'dob', birth_date: 'dob', birthday: 'dob', current_carrier: 'carrier', current_insurance: 'carrier', current_insurer: 'carrier', insurance_company: 'carrier', current_insurance_company: 'carrier', postal_code: 'zip', zip_code: 'zip', zipcode: 'zip' };
/** Which custom field a form question fills, if any. */
function matchCustomField(question: string, fields: { key: string; label: string }[]) {
  const n = norm(question);
  const want = ALIASES[n] ?? n;
  return fields.find((f) => f.key === want || norm(f.label) === n || norm(f.label) === want)?.key ?? null;
}
const KNOWN = new Set(['full_name', 'fullname', 'name', 'first_name', 'firstname', 'fname', 'last_name', 'lastname', 'lname', 'phone', 'phone_number', 'phonenumber', 'mobile', 'cell', 'email', 'email_address', 'emailaddress', 'company', 'company_name', 'business_name', 'line', 'product', 'insurance_type', 'coverage', 'lob', 'zip', 'zip_code', 'postal_code', 'zipcode', 'google_key', 'key', 'source']);

/**
 * Flattens a vendor payload. Vendors such as MediaAlpha, EverQuote or QuoteWizard nest the person under
 * objects like `lead.contact` or `drivers[0]`. `paths` holds every value by its full path (`lead_contact_phone`);
 * `byKey` also makes it reachable by any trailing part of the path (`contact_phone`, `phone`). Shallower values
 * win, so top-level fields take priority over nested ones.
 */
export function flattenPayload(input: unknown): { paths: Record<string, string>; byKey: Record<string, string> } {
  const paths: Record<string, string> = {}, byKey: Record<string, string> = {};
  const queue: [unknown, string][] = [[input, '']];
  while (queue.length) {
    const [v, path] = queue.shift()!;
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) { v.slice(0, 10).forEach((x, i) => queue.push([x, i === 0 ? path : `${path}_${i + 1}`])); continue; }
    if (typeof v === 'object') { for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 200)) queue.push([x, path ? `${path}_${norm(k)}` : norm(k)]); continue; }
    const s = String(v).trim();
    if (!s || !path || path in paths) continue;
    paths[path] = s;
    const parts = path.split('_');
    for (let i = 0; i < parts.length; i++) { const k = parts.slice(i).join('_'); if (!(k in byKey)) byKey[k] = s; }
  }
  return { paths, byKey };
}

const F = {
  first: ['first_name', 'firstname', 'fname', 'given_name'],
  last: ['last_name', 'lastname', 'lname', 'surname', 'family_name'],
  full: ['full_name', 'fullname', 'contact_name', 'name'],
  phone: ['phone', 'phone_number', 'phonenumber', 'primary_phone', 'home_phone', 'cell_phone', 'mobile_phone', 'day_phone', 'phone1', 'phone_1', 'mobile', 'cell', 'telephone', 'contact_phone', 'work_phone', 'work_phone_number', 'business_phone', 'business_phone_number'],
  email: ['email', 'email_address', 'emailaddress', 'primary_email', 'contact_email', 'work_email', 'business_email'],
  company: ['company', 'company_name', 'business_name'],
  line: ['line', 'product', 'insurance_type', 'insurancetype', 'coverage', 'lob', 'line_of_business', 'lineofbusiness', 'vertical', 'lead_type', 'leadtype', 'product_type', 'producttype', 'campaign_type'],
  zip: ['zip', 'zip_code', 'postal_code', 'zipcode', 'postcode'],
};
/** Location address fields. Checked by value too, since `email_address` or `ip_address` also end in "address". */
const ADDR = {
  address: ['street_address', 'address_1', 'address1', 'address_line_1', 'address_line1', 'street', 'mailing_address', 'home_address', 'property_address', 'address'],
  city: ['city', 'town'],
  state: ['state', 'state_code', 'state_province', 'province'],
  carrier: ['current_carrier', 'currentcarrier', 'current_insurer', 'currentinsurer', 'current_insurance_company', 'current_insurance_carrier', 'current_company', 'insurance_company', 'insurer', 'carrier'],
};
const okAddr = { address: (v: string) => !v.includes('@') && !/^\d{1,3}(\.\d{1,3}){3}$/.test(v) && /[a-z]/i.test(v), city: (v: string) => /^[a-z .'-]{2,60}$/i.test(v), state: (v: string) => /^[a-z .]{2,30}$/i.test(v), carrier: (v: string) => v.length <= 80 && !/^(true|false|yes|no|\d+)$/i.test(v) };
const USED = new Set(Object.values(F).flat());

/** Normalises common field names from vendors and website forms. Anything else becomes `extra` (custom fields / note). */
export function fromFields(f: Record<string, unknown>): LeadIn {
  const { paths, byKey } = flattenPayload(f);
  const g = (keys: string[]) => { for (const k of keys) if (byKey[k]) return byKey[k]; return ''; };
  const full = g(F.full);
  const [fn, ...ln] = full.split(/\s+/);
  // A path is "used" when it ends in one of the mapped field names (lead_contact_phone ends in phone).
  const isUsed = (p: string) => { const parts = p.split('_'); for (let i = 0; i < parts.length; i++) { const k = parts.slice(i).join('_'); if (USED.has(k) || KNOWN.has(k)) return true; } return false; };
  const ga = (k: keyof typeof ADDR) => { for (const key of ADDR[k]) { const v = byKey[key]; if (v && okAddr[k](v)) return v; } return ''; };
  const address = ga('address'), city = ga('city'), state = ga('state'), carrier = ga('carrier');
  const taken = new Set([address, city, state, carrier].filter(Boolean));
  const isAddr = (p: string, v: string) => taken.has(v) && Object.values(ADDR).flat().some((k) => p === k || p.endsWith(`_${k}`));
  return {
    firstName: g(F.first) || fn || '', lastName: g(F.last) || ln.join(' '),
    phone: g(F.phone), email: g(F.email), company: g(F.company), line: g(F.line), zip: g(F.zip), address, city, state, carrier,
    extra: Object.fromEntries(Object.entries(paths).filter(([p, v]) => !isUsed(p) && !isAddr(p, v)).map(([p, v]) => [p, v.slice(0, 500)]).slice(0, 40)),
  };
}

/** Generic lead webhook for vendors (EverQuote, MediaAlpha, …) and website forms: POST JSON or form data to /webhooks/leads/<key>. */
webhooks.post('/leads/:key', json, form, text, ah(async (req, res) => {
  const src = await db.query.leadSources.findFirst({ where: eq(leadSources.webhookKey, String(req.params.key)) });
  if (!src) return res.status(404).json({ error: 'Unknown source key' });
  // Fields may come in the body (JSON or form) or in the URL's query string; the body wins.
  const raw = { ...(req.query as Record<string, unknown>), ...anyBody(req.body) };
  const l = fromFields(raw);
  // No name in the payload: keep everything the vendor sent on the lead, so it's clear what they're sending.
  const note = l.firstName ? undefined : `${src.name} sent no name with this lead. Everything they sent:\n${Object.entries(flattenPayload(raw).paths).map(([k, v]) => `${k}: ${v}`).join('\n').slice(0, 3000) || '(nothing)'}`;
  const r = await intake(src.agencyId, src.name, l, { note });
  if (!r.ok) return res.status(400).json({ error: `Lead rejected: ${r.reason}` });
  res.status(r.duplicate ? 200 : 201).json({ ok: true, duplicate: !!r.duplicate });
}));

export type MetaLead = { created_time?: string; id?: string;  error?: { message: string }; field_data?: { name: string; values?: string[] }[]; form_id?: string; campaign_id?: string; campaign_name?: string; adset_id?: string; ad_id?: string; ad_name?: string; platform?: string; is_organic?: boolean };

/** Insurance line for a Meta lead: from its coverage answer, else the form's name (business forms → General Liability). */
export function metaLine(answers: string, formName: string) {
  const t = `${answers} ${formName}`.toLowerCase();
  if (/workers/.test(t)) return 'Workers Comp';
  if (/restaurant|electric|roof|hvac|plumb|contractor|business|commercial|general liab|\bbop\b/.test(t)) return 'General Liability';
  if (/\blife\b/.test(t)) return 'Life';
  if (/renter/.test(t)) return 'Renters';
  if (/home|house|property|condo/.test(t)) return 'Home';
  if (/umbrella/.test(t)) return 'Umbrella';
  return 'Auto';
}
export function metaLeadToLead(d: MetaLead, formName: string): LeadIn {
  const fields = Object.fromEntries((d.field_data ?? []).map((x) => [x.name, x.values?.[0] ?? '']));
  const l = fromFields(fields);
  const coverage = Object.entries(fields).filter(([k]) => /cover|need|insurance|product/.test(k)).map(([, v]) => v).join(' ');
  return { ...l, line: l.line || metaLine(coverage, formName) };
}
export function metaLeadNote(d: MetaLead, formName: string, leadgenId: string) {
  return ['Meta lead' + (formName ? ` form: ${formName}` : ''), d.campaign_name ? `Campaign: ${d.campaign_name}` : d.is_organic ? 'Organic (not from an ad)' : '', d.ad_name ? `Ad: ${d.ad_name}` : '', d.platform ? `Platform: ${d.platform}` : '', `Meta lead ID: ${leadgenId}`].filter(Boolean).join('\n');
}

/** Facebook Lead Ads: verification handshake. */
webhooks.get('/facebook', (req, res) => {
  const f = cfg.facebook();
  if (req.query['hub.mode'] === 'subscribe' && f.verifyToken && req.query['hub.verify_token'] === f.verifyToken) return res.send(String(req.query['hub.challenge'] ?? ''));
  res.sendStatus(403);
});

/** Facebook Lead Ads: leadgen events (signed with the app secret) → fetch the lead from the Graph API. */
webhooks.post('/facebook', json, ah(async (req, res) => {
  const f = cfg.facebook();
  const sig = String(req.header('x-hub-signature-256') ?? '');
  const raw = (req as RawReq).rawBody ?? Buffer.from('');
  const expected = 'sha256=' + createHmac('sha256', f.appSecret).update(raw).digest('hex');
  if (!enabled.facebook() || sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return res.sendStatus(403);
  res.sendStatus(200); // acknowledge fast; Facebook retries slow responses
  const agencyId = await defaultAgency(); if (!agencyId) return;
  for (const entry of req.body?.entry ?? []) for (const ch of entry.changes ?? []) {
    if (ch.field !== 'leadgen' || !ch.value?.leadgen_id) continue;
    try {
      const graph = (path: string) => fetch(`https://graph.facebook.com/${f.graphVersion}/${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(f.pageToken)}`).then((r) => r.json());
      const data = await graph(`${ch.value.leadgen_id}?fields=field_data,form_id,campaign_id,campaign_name,adset_id,ad_id,ad_name,platform,is_organic`) as MetaLead;
      if (data.error) { console.error('facebook lead fetch failed', data.error.message); continue; }
      const formName = data.form_id ? ((await graph(`${data.form_id}?fields=name`).catch(() => ({}))) as { name?: string }).name ?? '' : '';
      const r = await intake(agencyId, META_SOURCE, metaLeadToLead(data, formName), { allowNoPhone: true, note: metaLeadNote(data, formName, ch.value.leadgen_id) });
      if (!r.ok) console.error('facebook lead not added:', r.reason, ch.value.leadgen_id);
      // Remember which campaign and ad it came from, for the Meta Ads page.
      else if ('id' in r && r.id) await db.update(leads).set({ metaCampaignId: data.campaign_id ?? null, metaCampaignName: data.campaign_name ?? null, metaAdsetId: data.adset_id ?? null, metaAdId: data.ad_id ?? null, metaAdName: data.ad_name ?? null }).where(eq(leads.id, r.id));
    } catch (e) { console.error('facebook lead fetch failed', e); }
  }
}));

/** GoHighLevel workflow ("Customer replied" → Webhook): a reply to a text sent from a GoHighLevel number. */
webhooks.post('/ghl', json, form, ah(async (req, res) => {
  const key = cfg.ghl().inboundKey;
  if (!key || String(req.query.key ?? '') !== key) return res.sendStatus(403);
  const r = parseGhlReply((req.body ?? {}) as Record<string, unknown>);
  res.json({ ok: true });
  if (!r.text || !r.phone || !r.isSms) return;
  const agencyId = await defaultAgency(); if (!agencyId) return;
  const lead = await leadByPhone(r.phone, agencyId);
  if (lead) await receiveReply(lead.id, 'sms', r.text.slice(0, 5000));
}));

/** Google Ads lead form webhook (key set in the form's webhook settings). */
webhooks.post('/google-ads', json, ah(async (req, res) => {
  const b = req.body ?? {};
  if (!enabled.googleAds() || b.google_key !== cfg.googleAds().webhookKey) return res.sendStatus(403);
  const cols = (b.user_column_data ?? []) as { column_id: string; column_name?: string; string_value: string }[];
  const col = Object.fromEntries(cols.map((c) => [c.column_id, c.string_value]));
  const standard = new Set(['FULL_NAME', 'FIRST_NAME', 'LAST_NAME', 'PHONE_NUMBER', 'EMAIL', 'POSTAL_CODE', 'COMPANY_NAME', 'STREET_ADDRESS', 'CITY', 'REGION']);
  const extra = Object.fromEntries(cols.filter((c) => !standard.has(c.column_id) && c.string_value).map((c) => [c.column_name || c.column_id, c.string_value]));
  const agencyId = await defaultAgency();
  if (!agencyId || b.is_test) return res.json({ ok: true, test: !!b.is_test });
  const [fn, ...ln] = String(col.FULL_NAME ?? '').split(/\s+/);
  const r = await intake(agencyId, 'Google Ads', { firstName: col.FIRST_NAME ?? fn ?? '', lastName: col.LAST_NAME ?? ln.join(' '), phone: col.PHONE_NUMBER ?? '', email: col.EMAIL, zip: col.POSTAL_CODE, address: col.STREET_ADDRESS, city: col.CITY, state: col.REGION, company: col.COMPANY_NAME, extra });
  res.status(r.ok ? 200 : 400).json(r);
}));

