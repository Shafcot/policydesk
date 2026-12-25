// Outbox: delivers queued SMS/email through Twilio / SendGrid, and turns call recordings into transcripts + summaries.
import { and, eq, inArray, lt } from 'drizzle-orm';
import { env } from '../config.js';
import { db } from '../db/client.js';
import { agencies, callRecordings, calls, customers, leads, messages, users } from '../db/schema.js';
import { sendEmail, summarizeCall, transcribe } from './providers.js';
import { cfg, enabled } from './settings.js';
import { toE164 } from './phone.js';
import { openToken, unsubToken } from './signed.js';
import { fetchRecording, sendSms } from './twilio.js';
import { lineFor, sendRcSms } from './ringcentral.js';
import { sendGhlSms } from './ghl.js';

/** A queued message older than this is never sent: it was written for a moment that has passed. */
export const OUTBOX_MAX_AGE_HOURS = 6;
export const EXPIRED_ERROR = 'Not sent: it waited too long in the outbox (texting or email wasn’t connected yet).';

/** Marks old queued messages as not sent, so connecting a provider never releases a backlog of stale texts or emails. */
export async function expireStaleQueued() {
  const cutoff = new Date(Date.now() - OUTBOX_MAX_AGE_HOURS * 3600_000);
  const r = await db.update(messages).set({ status: 'failed', error: EXPIRED_ERROR })
    .where(and(eq(messages.status, 'queued'), eq(messages.direction, 'out'), lt(messages.createdAt, cutoff)));
  return (r as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0;
}

/** Sends up to `limit` queued messages whose channel has a provider. Safe to run from several workers (row locks). */
export async function deliverQueued(limit = 50) {
  await expireStaleQueued();
  const channels = [...(enabled.sms() || enabled.ringcentral() || enabled.ghl() ? ['sms'] : []), ...(enabled.email() ? ['email'] : [])] as ('sms' | 'email')[];
  if (!channels.length) return 0;
  const batch = await db.transaction(async (tx) => {
    const rows = await tx.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.status, 'queued'), eq(messages.direction, 'out'), inArray(messages.channel, channels)))
      .orderBy(messages.createdAt).limit(limit).for('update', { skipLocked: true });
    if (rows.length) await tx.update(messages).set({ status: 'sending' }).where(inArray(messages.id, rows.map((r) => r.id)));
    return rows.map((r) => r.id);
  });
  for (const id of batch) await deliverOne(id);
  return batch.length;
}

async function deliverOne(id: string) {
  const m = await db.query.messages.findFirst({ where: eq(messages.id, id) });
  if (!m) return;
  const lead = m.leadId ? await db.query.leads.findFirst({ where: eq(leads.id, m.leadId) }) : null;
  const cust = m.customerId ? await db.query.customers.findFirst({ where: eq(customers.id, m.customerId) }) : null;
  const phone = lead?.phone ?? cust?.phone ?? null;
  const email = lead?.email ?? cust?.email ?? null;
  const optedOut = lead?.optOut ?? false;
  const fail = (error: string) => db.update(messages).set({ status: 'failed', error: error.slice(0, 500) }).where(eq(messages.id, id));
  if (optedOut) return fail('Contact opted out');
  try {
    if (m.channel === 'sms') {
      const to = toE164(phone);
      if (!to) return fail('No valid phone number');
      // A text someone sent by hand goes out from their own line; automated texts from the contact's agent's line.
      const contactOwner = lead?.agentId ?? cust?.agentId ?? null;
      const senderLine = m.userId ? await lineFor(m.userId) : null;
      const owner = senderLine ? m.userId : contactOwner;
      const line = senderLine ?? await lineFor(contactOwner);
      if (line?.provider === 'ringcentral' && owner && enabled.ringcentral()) {
        const r = await sendRcSms(owner, line.number, to, m.body);
        await db.update(messages).set({ status: 'sent', providerId: r.id, error: null }).where(eq(messages.id, id));
        return;
      }
      // GoHighLevel numbers text through GoHighLevel (billed there). Without Twilio texting, GoHighLevel's default number is used.
      // No line of their own: GoHighLevel's default number, since Twilio can't text from a number it doesn't own.
      if (enabled.ghl() && (line?.provider === 'ghl' || !line || !enabled.sms())) {
        const [cf, ...cl] = (cust?.name ?? '').split(/\s+/);
        const who = lead ? { firstName: lead.firstName, lastName: lead.lastName } : { firstName: cf, lastName: cl.join(' ') };
        const r = await sendGhlSms(to, line?.provider === 'ghl' ? line.number : null, m.body, { ...who, email });
        await db.update(messages).set({ status: 'sent', providerId: r.id, error: null }).where(eq(messages.id, id));
        return;
      }
      if (!enabled.sms()) return fail('Texting isn’t set up for this contact: their agent has no RingCentral number and Twilio texting isn’t connected');
      // Their own Twilio number when they have one, so replies come back to the same line.
      const r = await sendSms(to, m.body, line?.provider === 'twilio' && line.inTwilio ? line.number : null);
      await db.update(messages).set({ status: 'sent', providerId: r.sid, error: null }).where(eq(messages.id, id));
    } else {
      if (!email) return fail('No email address');
      const kind = lead ? 'lead' : 'customer';
      const contactId = (lead?.id ?? cust?.id)!;
      const h = cfg.hostMail();
      const replyDomain = h.on ? h.replyDomain : cfg.sendgrid().inboundDomain;
      // Replies go to reply+<l|c>.<id>@reply-domain and come back into the thread (catch-all pipe or Inbound Parse).
      const blissReply = enabled.inboundEmail() ? `reply+${kind[0]}.${contactId}@${replyDomain}` : undefined;
      // Who it's from: the person who wrote it, else the contact's agent. Their own inbox also gets the customer's reply.
      const senderId = m.userId ?? lead?.agentId ?? cust?.agentId ?? null;
      const sender = senderId ? await db.query.users.findFirst({ where: eq(users.id, senderId) }) : null;
      const agencyId = lead?.agencyId ?? cust?.agencyId;
      const agency = agencyId ? await db.query.agencies.findFirst({ where: eq(agencies.id, agencyId) }) : null;
      const fromName = sender ? `${sender.name}${agency ? ` – ${agency.name}` : ''}` : undefined;
      const replyTo = [sender?.email, blissReply].filter((x): x is string => !!x && /@/.test(x));
      const unsub = `${env.CLIENT_ORIGIN}/api/public/unsubscribe/${unsubToken(kind, contactId)}`;
      const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const linkify = (t: string) => esc(t).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
      // Same words as the text version; the tiny image tells Bliss when it's opened (shown as ticks in the Inbox).
      const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#111">${linkify(m.body).replace(/\r?\n/g, '<br>')}`
        + `<p style="margin-top:24px;font-size:12px;color:#777">Don't want these emails? <a href="${unsub}">Unsubscribe</a></p></div>`
        + `<img src="${env.CLIENT_ORIGIN}/api/public/o/${openToken(id)}.gif" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
      const r = await sendEmail({ to: email, subject: m.subject ?? 'A message from your agent', text: `${m.body}\n\n—\nDon't want these emails? Unsubscribe: ${unsub}`, html, replyTo, fromName });
      await db.update(messages).set({ status: 'sent', providerId: r.id, error: null }).where(eq(messages.id, id));
    }
  } catch (e) {
    await fail(e instanceof Error ? e.message : String(e));
  }
}

/** Twilio SMS status callback → delivered / failed / undelivered. */
export async function updateSmsStatus(sid: string, status: string, errorCode?: string) {
  const map: Record<string, string> = { delivered: 'delivered', sent: 'sent', failed: 'failed', undelivered: 'failed' };
  if (!map[status]) return;
  await db.update(messages).set({ status: map[status], ...(errorCode ? { error: `Twilio error ${errorCode}` } : {}) }).where(eq(messages.providerId, sid));
}

/** Links a finished recording to its call (whichever arrives second) and starts transcription. */
export async function attachRecording(callSid: string) {
  const rec = await db.query.callRecordings.findFirst({ where: eq(callRecordings.callSid, callSid) });
  const call = await db.query.calls.findFirst({ where: eq(calls.twilioSid, callSid) });
  if (!rec || !call || call.recordingUrl) return;
  await db.update(calls).set({ recordingUrl: rec.url, durationSec: Math.max(call.durationSec, rec.durationSec), transcriptStatus: enabled.ai() ? 'pending' : null }).where(eq(calls.id, call.id));
  if (enabled.ai()) setImmediate(() => { transcribeCall(call.id).catch((e) => console.error('transcription failed', e)); });
}

/** Recording → transcript (OpenAI) → 2-3 sentence summary on the lead page (SOW 6). */
export async function transcribeCall(callId: string) {
  const call = await db.query.calls.findFirst({ where: eq(calls.id, callId) });
  if (!call?.recordingUrl) return;
  try {
    const res = await fetchRecording(call.recordingUrl);
    if (!res.ok) throw new Error(`recording download failed: ${res.status}`);
    const text = await transcribe(await res.arrayBuffer());
    const lead = await db.query.leads.findFirst({ where: eq(leads.id, call.leadId) });
    const summary = text.trim() ? await summarizeCall(text, { lead: lead ? `${lead.firstName} ${lead.lastName}` : 'lead', line: lead?.line ?? '', result: call.result.replace('_', ' ') }) : '';
    await db.update(calls).set({ transcript: [{ speaker: 'Call', text }], summary: summary || call.summary, transcriptStatus: 'done' }).where(eq(calls.id, callId));
  } catch (e) {
    await db.update(calls).set({ transcriptStatus: 'failed' }).where(eq(calls.id, callId));
    throw e;
  }
}

