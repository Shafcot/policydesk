// GoHighLevel (LeadConnector) texting: agents whose numbers live in the agency's GoHighLevel account text
// through GoHighLevel, so the messages go out from their GoHighLevel number and GoHighLevel bills them.
// Replies come back through a GoHighLevel workflow ("Customer replied" → Webhook to /webhooks/ghl?key=…).
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { phoneNumbers, users } from '../db/schema.js';
import { cfg } from './settings.js';
import { toE164 } from './phone.js';

const BASE = 'https://services.leadconnectorhq.com';
let fetchImpl: typeof fetch = (...a) => fetch(...a);
/** Tests replace the network. */
export function setGhlFetchForTests(f: typeof fetch | null) { fetchImpl = f ?? ((...a) => fetch(...a)); }

export class GhlError extends Error {}

async function ghl<T>(path: string, init: { method?: string; body?: unknown; version?: string } = {}): Promise<T> {
  const g = cfg.ghl();
  if (!g.apiKey || !g.locationId) throw new GhlError('GoHighLevel isn’t connected. Add the Private Integration key and Location ID in Settings → Integrations.');
  const r = await fetchImpl(`${BASE}${path}`, {
    method: init.method ?? 'GET',
    headers: { Authorization: `Bearer ${g.apiKey}`, Version: init.version ?? '2021-07-28', Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await r.text();
  const j = (text ? JSON.parse(text) : {}) as T & { message?: string | string[]; error?: string };
  if (!r.ok) {
    const msg = Array.isArray(j.message) ? j.message.join('; ') : j.message || j.error || `HTTP ${r.status}`;
    throw new GhlError(r.status === 401 || r.status === 403 ? `GoHighLevel refused the key (${msg}). Check the Private Integration key and its scopes.` : `GoHighLevel: ${msg}`);
  }
  return j;
}

/** "Test connection": reads the sub-account's name. */
export async function testGhl() {
  const j = await ghl<{ location?: { name?: string } }>(`/locations/${encodeURIComponent(cfg.ghl().locationId)}`);
  return `Connected to GoHighLevel sub-account "${j.location?.name ?? cfg.ghl().locationId}".`;
}

/** Finds or creates the GoHighLevel contact for a phone number (texts in GoHighLevel are sent to a contact). */
export async function ghlContactId(phone: string, who: { firstName?: string; lastName?: string; email?: string | null } = {}) {
  const j = await ghl<{ contact?: { id: string } }>('/contacts/upsert', { method: 'POST', body: {
    locationId: cfg.ghl().locationId, phone, ...(who.firstName ? { firstName: who.firstName } : {}), ...(who.lastName && who.lastName !== '-' ? { lastName: who.lastName } : {}), ...(who.email ? { email: who.email } : {}),
  } });
  if (!j.contact?.id) throw new GhlError('GoHighLevel did not return a contact');
  return j.contact.id;
}

/** Sends a text through GoHighLevel from `from` (one of the sub-account's numbers; empty = its default number). */
export async function sendGhlSms(to: string, from: string | null, text: string, who: { firstName?: string; lastName?: string; email?: string | null } = {}) {
  const contactId = await ghlContactId(to, who);
  const j = await ghl<{ messageId?: string; conversationId?: string }>('/conversations/messages', { method: 'POST', version: '2021-04-15', body: {
    type: 'SMS', contactId, message: text, ...(from ? { fromNumber: from } : {}),
  } });
  return { id: `ghl:${j.messageId ?? j.conversationId ?? contactId}` };
}

type GhlNumber = { phoneNumber?: string; number?: string; friendlyName?: string; name?: string };
/** The sub-account's phone numbers. */
export async function listGhlNumbers() {
  const j = await ghl<{ numbers?: GhlNumber[]; phoneNumbers?: GhlNumber[]; data?: GhlNumber[] }>(`/phone-system/numbers/location/${encodeURIComponent(cfg.ghl().locationId)}`);
  return (j.numbers ?? j.phoneNumbers ?? j.data ?? [])
    .map((n) => ({ number: toE164(n.phoneNumber ?? n.number ?? '') ?? '', name: (n.friendlyName ?? n.name ?? '').trim() }))
    .filter((n) => /^\+\d{8,15}$/.test(n.number));
}

const simple = (s: string) => s.toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
/** Which user a GoHighLevel number belongs to, from its friendly name ("Adam Davidson", "Heather - Farmers Ins"). */
export function matchUser<U extends { id: string; name: string }>(label: string, team: U[]) {
  const l = simple(label);
  if (!l) return null;
  const exact = team.find((u) => simple(u.name) === l);
  if (exact) return exact;
  const hits = team.filter((u) => { const n = simple(u.name); return n.length > 2 && (l.startsWith(`${n} `) || l === n || n.split(' ').length > 1 && l.includes(n)); });
  return hits.length === 1 ? hits[0] : null;
}

/** Adds the sub-account's numbers to Bliss as GoHighLevel numbers and gives each to the user it is named after (if that user has no number yet). */
export async function importGhlNumbers(agencyId: string, list?: { number: string; name: string }[]) {
  const nums = list ?? await listGhlNumbers();
  const team = await db.query.users.findMany({ where: and(eq(users.agencyId, agencyId), eq(users.active, true)) });
  let added = 0, assigned = 0;
  for (const n of nums) {
    const existing = await db.query.phoneNumbers.findFirst({ where: eq(phoneNumbers.number, n.number) });
    if (existing) {
      if (existing.provider !== 'ghl' && !existing.twilioSid) await db.update(phoneNumbers).set({ provider: 'ghl' }).where(eq(phoneNumbers.id, existing.id));
      continue;
    }
    const owner = matchUser(n.name, team);
    const free = owner && !owner.twilioNumber;
    await db.insert(phoneNumbers).values({ agencyId, number: n.number, label: n.name ? n.name.slice(0, 80) : null, provider: 'ghl', userId: free ? owner.id : null });
    if (free) { await db.update(users).set({ twilioNumber: n.number }).where(eq(users.id, owner.id)); owner.twilioNumber = n.number; assigned++; }
    added++;
  }
  return { added, assigned, total: nums.length };
}

/** Pulls the reply text and the sender's number out of a GoHighLevel workflow webhook. */
export function parseGhlReply(b: Record<string, unknown>) {
  const pick = (...v: unknown[]) => { for (const x of v) if (typeof x === 'string' && x.trim()) return x.trim(); return ''; };
  const msg = b.message as Record<string, unknown> | string | undefined;
  const custom = (b.customData ?? b.custom_data ?? {}) as Record<string, unknown>;
  const contact = (b.contact ?? {}) as Record<string, unknown>;
  const text = pick(typeof msg === 'string' ? msg : msg?.body, custom.message, custom.body, b.body, b.text);
  const phone = toE164(pick(b.phone, contact.phone, custom.phone, b.from));
  const type = pick(typeof msg === 'object' ? msg?.type : '', custom.type).toLowerCase();
  return { text, phone, isSms: !type || /sms|text|^2$/.test(type) };
}
