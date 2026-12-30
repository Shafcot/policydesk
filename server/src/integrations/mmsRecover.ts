import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { leads, messages } from '../db/schema.js';
import { cfg, enabled } from './settings.js';
import { twilioClient } from './twilio.js';
import { last10 } from './phone.js';

/**
 * One-time catch-up: texts with pictures/files that came in before Bliss kept attachments.
 * Reads (never changes) the recent incoming texts on the Twilio account and attaches each one's
 * media to the matching message already in Bliss (same sender, same words, within 15 minutes).
 */
export async function recoverMms(agencyId: string, days = 45) {
  if (!enabled.sms() || process.env.NODE_ENV === 'test') return 0;
  const tw = twilioClient();
  const since = new Date(Date.now() - days * 864e5);
  const numbers = await tw.incomingPhoneNumbers.list({ limit: 100 });
  let fixed = 0;
  for (const num of numbers) {
    const inbound = await tw.messages.list({ to: num.phoneNumber, dateSentAfter: since, limit: 5000 });
    for (const m of inbound.filter((x) => Number(x.numMedia) > 0)) {
      const media = (await tw.messages(m.sid).media.list({ limit: 10 })).map((x) => ({
        url: `https://api.twilio.com/2010-04-01/Accounts/${cfg.twilio().accountSid}/Messages/${m.sid}/Media/${x.sid}`,
        type: x.contentType,
      }));
      if (!media.length) continue;
      const sent = m.dateSent ?? m.dateCreated;
      const d = last10(m.from);
      const [row] = await db.select({ id: messages.id }).from(messages).innerJoin(leads, eq(messages.leadId, leads.id))
        .where(and(eq(leads.agencyId, agencyId), eq(messages.channel, 'sms'), eq(messages.direction, 'in'), isNull(messages.media),
          sql`right(regexp_replace(${leads.phone}, '[^0-9]', ''), 10) = ${d}`,
          sql`${messages.body} = ${m.body ?? ''}`,
          sql`abs(timestampdiff(second, ${messages.createdAt}, ${sent})) < 900`))
        .limit(1);
      if (!row) continue;
      await db.update(messages).set({ media: JSON.stringify(media), providerId: m.sid }).where(eq(messages.id, row.id));
      fixed++;
    }
  }
  console.log(`recovered attachments on ${fixed} earlier texts`);
  return fixed;
}
