// Incoming SMS/email replies. Milestone 3 webhooks (Twilio, SendGrid inbound parse) call receiveReply().
import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { leads, messages } from '../db/schema.js';
import { stopRuns } from './automation.js';
import { aiConverse } from './aichat.js';
import { emitLead } from './realtime.js';
import { getSettings, notify } from './rules.js';

export type MediaItem = { url: string; type: string };
export async function receiveReply(leadId: string, channel: 'sms' | 'email', body: string, subject?: string, extra?: { media?: MediaItem[]; providerId?: string }) {
  const lead = await db.query.leads.findFirst({ where: eq(leads.id, leadId) });
  if (!lead) return null;
  const st = await getSettings(lead.agencyId);
  const name = `${lead.firstName} ${lead.lastName}`;
  const isStop = !!body.trim() && st.optOutKeywords.includes(body.trim().toUpperCase());
  await db.transaction(async (tx) => {
    await tx.insert(messages).values({ leadId, channel, direction: 'in', body, subject: subject ?? null, status: 'received', media: extra?.media?.length ? JSON.stringify(extra.media) : null, providerId: extra?.providerId ?? null });
    if (isStop) {
      // SOW 6 opt-out: removed from all messages, every running automation stops.
      await tx.update(leads).set({ optOut: true, updatedAt: new Date() }).where(eq(leads.id, leadId));
      await stopRuns(tx, leadId, 'opt_out');
      await notify(tx, { agencyId: lead.agencyId, userId: lead.agentId, kind: 'warn', text: `${name} replied ${body.trim().toUpperCase()} and was removed from all messages`, leadId });
    } else {
      await stopRuns(tx, leadId, 'reply');
      // They texted us, so replying by text is fine from now on.
      if (channel === 'sms' && lead.smsConsent === false) await tx.update(leads).set({ smsConsent: true, updatedAt: new Date() }).where(eq(leads.id, leadId));
      await notify(tx, { agencyId: lead.agencyId, userId: lead.agentId, kind: 'reply', text: `${name} replied by ${channel === 'sms' ? 'SMS' : 'email'}`, leadId });
      if (!lead.agentId) await notify(tx, { agencyId: lead.agencyId, userId: null, kind: 'reply', text: `${name} replied by ${channel === 'sms' ? 'SMS' : 'email'}`, leadId });
    }
  });
  emitLead(lead.agencyId, lead.agentId, 'message:new', { leadId });
  // Two-way AI texting: answer and try to book them (skips itself when off, handed over or an agent is replying).
  if (!isStop && process.env.NODE_ENV !== 'test') setImmediate(() => { aiConverse(leadId, channel).catch((e) => console.error('AI conversation failed', e)); });
  return { optedOut: isStop };
}
