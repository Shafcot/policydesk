// One lead per person: every path that creates a lead (manual entry, vendor/Meta webhooks, website form, booking link,
// direct messages, missed calls and voicemails) checks for an existing lead with the same phone or email first,
// under a database lock so two requests for the same person at the same moment can't both create one.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { leads, type Lead } from '../db/schema.js';
import { last10 } from '../integrations/phone.js';

/** The agency's existing lead for this phone (last 10 digits); with no phone, for this email. */
export async function findExistingLead(agencyId: string, phone?: string | null, email?: string | null): Promise<Lead | null> {
  const d = last10(phone);
  if (d.length === 10) {
    const [a, b, e] = [d.slice(0, 3), d.slice(3, 6), d.slice(6)];
    const usual = [d, `1${d}`, `+1${d}`, `(${a}) ${b}-${e}`, `(${a})${b}-${e}`, `${a}-${b}-${e}`, `${a}.${b}.${e}`, `${a} ${b} ${e}`, `+1 (${a}) ${b}-${e}`, `+1 ${a}-${b}-${e}`, `1-${a}-${b}-${e}`, `+1-${a}-${b}-${e}`];
    const [quick] = await db.select().from(leads).where(and(eq(leads.agencyId, agencyId), inArray(leads.phone, usual))).orderBy(leads.createdAt).limit(1);
    if (quick) return quick;
    const [slow] = await db.select().from(leads).where(and(eq(leads.agencyId, agencyId), sql`${leads.phone} like ${`%${e}`}`, sql`right(regexp_replace(${leads.phone}, '[^0-9]', ''), 10) = ${d}`)).orderBy(leads.createdAt).limit(1);
    if (slow) return slow;
    // A phone number decides: families and placeholder emails share an email but not a phone.
    return null;
  }
  const em = (email ?? '').trim().toLowerCase();
  if (em) {
    const [byEmail] = await db.select().from(leads).where(and(eq(leads.agencyId, agencyId), sql`lower(${leads.email}) = ${em}`)).orderBy(leads.createdAt).limit(1);
    if (byEmail) return byEmail;
  }
  return null;
}

/**
 * Runs `create` only if there is no lead for this person yet, while holding a lock on the person's phone/email
 * (works across every app process). Returns the existing lead instead when there is one.
 */
export async function createOnce<T extends Lead>(agencyId: string, phone: string | null | undefined, email: string | null | undefined, create: () => Promise<T>): Promise<{ lead: Lead; created: boolean }> {
  const keys = [last10(phone).length === 10 ? `p${last10(phone)}` : (email ?? '').trim() ? `e${(email ?? '').trim().toLowerCase()}` : null].filter((k): k is string => !!k);
  if (!keys.length) return { lead: await create(), created: true };
  // MariaDB named locks belong to one connection: hold them inside a transaction so they stay on it.
  return db.transaction(async (tx) => {
    const names = keys.map((k) => `bliss:${agencyId.slice(0, 8)}:${k}`.slice(0, 64));
    for (const n of names) await tx.execute(sql`select get_lock(${n}, 15)`);
    try {
      const existing = await findExistingLead(agencyId, phone, email);
      if (existing) return { lead: existing, created: false };
      return { lead: await create(), created: true };
    } finally {
      for (const n of names) await tx.execute(sql`select release_lock(${n})`);
    }
  });
}

export class DuplicateLeadError extends Error {
  constructor(public lead: Lead) { super(`Already a lead: ${lead.firstName} ${lead.lastName}`.trim()); }
}
