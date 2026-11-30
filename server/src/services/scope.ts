import { and, eq, type SQL } from 'drizzle-orm';
import { db } from '../db/client.js';
import { leads, type Lead, type User } from '../db/schema.js';
import { badRequest, forbidden, notFound } from '../lib/http.js';

/** Row filter for leads the user may see: admins see the whole agency, agents only their own. */
export function leadScope(u: User): SQL {
  const agency = eq(leads.agencyId, u.agencyId);
  return u.role === 'admin' ? agency : and(agency, eq(leads.agentId, u.id))!;
}

/** Row filter for browsing leads: everyone in the agency can see every lead (working a lead still needs ownership). */
export function viewScope(u: User): SQL {
  return eq(leads.agencyId, u.agencyId);
}

/** Loads any lead in the user's agency for viewing, or throws 404. Use getVisibleLead for anything that changes it. */
export async function getViewableLead(u: User, id: string): Promise<Lead> {
  const lead = await db.query.leads.findFirst({ where: and(eq(leads.id, id), viewScope(u)) });
  if (!lead) throw notFound('Lead not found');
  return lead;
}

/** Loads a lead the user may work on (agents: their own). 404 if it isn't in the agency, 403 if it's another agent's. */
export async function getVisibleLead(u: User, id: string): Promise<Lead> {
  const lead = await getViewableLead(u, id);
  if (u.role !== 'admin' && lead.agentId !== u.id) throw forbidden('This lead is assigned to another agent');
  return lead;
}

/** SOW 6: other agents cannot call a lead someone else owns; nobody can call a lead locked by a live call. */
export function assertCanCall(u: User, lead: Lead) {
  if (u.role !== 'admin' && lead.agentId !== u.id) throw forbidden('Only the lead owner can call this lead');
  if (lead.lockedById && lead.lockedById !== u.id) throw forbidden('Another user is on a call with this lead');
  if (lead.phone.replace(/\D/g, '').length < 7) throw badRequest('This lead has no phone number yet. Add one to call.');
  if (lead.badReason === 'dnc' || lead.badReason === 'dns') throw forbidden(`This lead is marked ${lead.badReason === 'dnc' ? 'Do Not Call' : 'Do Not Solicit'}. Calling is blocked.`);
}
