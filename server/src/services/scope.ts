import { and, asc, eq, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import { leads, users, type Lead, type User } from '../db/schema.js';
import { badRequest, forbidden, notFound } from '../lib/http.js';

/** Row filter for leads the user may see: admins see the whole agency, agents only their own. */
export function leadScope(u: User): SQL {
  const agency = eq(leads.agencyId, u.agencyId);
  return u.role === 'admin' ? agency : and(agency, eq(leads.agentId, u.id))!;
}

/** Row filter for browsing leads: everyone in the agency can see every lead. */
export function viewScope(u: User): SQL {
  return eq(leads.agencyId, u.agencyId);
}

/** Loads any lead in the user's agency for viewing, or throws 404. Use getVisibleLead for anything that changes it. */
export async function getViewableLead(u: User, id: string): Promise<Lead> {
  const lead = await db.query.leads.findFirst({ where: and(eq(leads.id, id), viewScope(u)) });
  if (!lead) throw notFound('Lead not found');
  return lead;
}

/** Loads a lead the user may work on: anyone in the agency can call, text, update and assign any lead. */
export async function getVisibleLead(u: User, id: string): Promise<Lead> {
  return getViewableLead(u, id);
}

/** Anyone in the agency can call any lead, except one locked by someone else's live call or marked Do Not Call. */
export function assertCanCall(u: User, lead: Lead) {
  if (lead.lockedById && lead.lockedById !== u.id) throw forbidden('Another user is on a call with this lead');
  if (lead.phone.replace(/\D/g, '').length < 7) throw badRequest('This lead has no phone number yet. Add one to call.');
  if (lead.badReason === 'dnc' || lead.badReason === 'dns') throw forbidden(`This lead is marked ${lead.badReason === 'dnc' ? 'Do Not Call' : 'Do Not Solicit'}. Calling is blocked.`);
}

/**
 * The sales team on reports, targets and leaderboards: every active user on the Users list (Super Admins who sell
 * included), minus anyone the Super Admin has switched off there. Adding or removing a user updates it automatically.
 */
export async function salesTeam(agencyId: string) {
  const { getSettings } = await import('./rules.js');
  const hidden = new Set((await getSettings(agencyId)).hiddenFromReports ?? []);
  const list = await db.query.users.findMany({ where: and(eq(users.agencyId, agencyId), eq(users.active, true)), orderBy: asc(users.name) });
  return list.filter((u) => !hidden.has(u.id));
}
