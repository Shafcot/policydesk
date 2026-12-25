// Email through the hosting server: a stand-in "sendmail" captures exactly what would be handed to the mail system,
// and replies dropped in the reply folder come back into the lead's conversation.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desc, eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import { leads, messages, users } from '../src/db/schema.js';
import { buildMessage, newestReply, parseEmail } from '../src/integrations/hostmail.js';
import { deliverQueued } from '../src/integrations/delivery.js';
import { readEmailReplies } from '../src/services/jobs.js';
import { queueMessage } from '../src/services/messaging.js';
import { ADMIN, freshPhone } from './helpers.js';

let dir = '', outFile = '', inbox = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hostmail-'));
  outFile = join(dir, 'sent.eml'); inbox = join(dir, 'inbound');
  const fake = join(dir, 'sendmail');
  await writeFile(fake, `#!/bin/sh\necho "$@" > ${outFile}.args\ncat > ${outFile}\n`);
  await chmod(fake, 0o755);
  Object.assign(process.env, { EMAIL_PROVIDER: 'hosting', EMAIL_FROM: 'team@bliss-erp.test', EMAIL_FROM_NAME: 'Kriener Agency', EMAIL_REPLY_DOMAIN: 'bliss-erp.test', SENDMAIL_PATH: fake, EMAIL_INBOUND_DIR: inbox });
});
afterAll(() => { for (const k of ['EMAIL_PROVIDER', 'EMAIL_FROM', 'EMAIL_FROM_NAME', 'EMAIL_REPLY_DOMAIN', 'SENDMAIL_PATH', 'EMAIL_INBOUND_DIR']) delete process.env[k]; });

// The plain-text body: the whole body, or the text/plain part of a text + HTML email.
const decodeBody = (raw: string) => {
  const part = raw.includes('multipart/alternative') ? raw.split('Content-Type: text/plain; charset=UTF-8')[1].split('\r\n\r\n')[1].split('\r\n--')[0] : raw.split('\r\n\r\n')[1];
  return Buffer.from(part.replace(/\s+/g, ''), 'base64').toString('utf8');
};

describe('email through the hosting server', () => {
  it('builds a clean message: agent name, both reply addresses, UTF-8 subject and body', () => {
    const { raw } = buildMessage({ from: { email: 'team@x.com', name: 'Blake Mahre – Kriener Agency' }, to: 'c@y.com', replyTo: ['blake@farmersagency.com', 'reply+l.1@x.com'], subject: 'Your quote ✓', text: 'Hi\nthere' });
    expect(raw).toContain('From: =?UTF-8?B?');
    expect(raw).toContain('Reply-To: blake@farmersagency.com, reply+l.1@x.com');
    expect(raw).toContain('Subject: =?UTF-8?B?');
    expect(decodeBody(raw)).toBe('Hi\r\nthere');
  });

  it('an agent’s email goes out from the team address with their name, replies to their inbox and back into Bliss', async () => {
    const admin = (await db.query.users.findFirst({ where: eq(users.email, ADMIN) }))!;
    const [{ id }] = await db.insert(leads).values({ agencyId: admin.agencyId, firstName: 'Ema', lastName: 'Il', phone: freshPhone(), email: 'ema@example.com', line: 'Auto', type: 'personal', source: 'Referral', agentId: admin.id }).$returningId();
    await queueMessage(db, { kind: 'lead', id }, { channel: 'email', subject: 'Your auto quote', body: 'Here it is.', userId: admin.id });
    await deliverQueued();
    const sent = (await db.select().from(messages).where(eq(messages.leadId, id)).orderBy(desc(messages.createdAt)))[0];
    expect(sent).toMatchObject({ status: 'sent', error: null });
    const raw = await readFile(outFile, 'utf8');
    expect(raw).toContain(`Reply-To: ${admin.email}, reply+l.${id}@bliss-erp.test`);
    expect(raw).toMatch(/From: .*<team@bliss-erp\.test>/);
    expect(raw).toContain('To: ema@example.com');
    expect(decodeBody(raw)).toContain('Here it is.');
    expect(decodeBody(raw)).toContain('Unsubscribe:');
    expect(await readFile(`${outFile}.args`, 'utf8')).toContain('-f team@bliss-erp.test');

    // The customer replies (quoted history underneath); the pipe saves it in the reply folder.
    const reply = [
      `To: "Agent" <${admin.email}>, reply+l.${id}@bliss-erp.test`, 'From: Ema <ema@example.com>', 'Subject: Re: Your auto quote',
      'Content-Type: multipart/alternative; boundary="b1"', '', '--b1', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: quoted-printable', '',
      'Yes please, call me tomorrow =E2=9C=93', '', 'On Mon, Dec 7, 2026 at 9:00 AM Agent wrote:', '> Here it is.', '--b1', 'Content-Type: text/html', '', '<p>Yes please</p>', '--b1--', '',
    ].join('\r\n');
    await import('node:fs/promises').then((f) => f.mkdir(inbox, { recursive: true }));
    await writeFile(join(inbox, '1-a.eml'), reply);
    await writeFile(join(inbox, '2-b.eml'), 'To: someone@bliss-erp.test\r\nSubject: spam\r\n\r\nbuy now');
    expect(await readEmailReplies()).toBe(2);
    const inbound = await db.select().from(messages).where(eq(messages.leadId, id));
    const got = inbound.find((x) => x.direction === 'in');
    expect(got).toMatchObject({ channel: 'email', body: 'Yes please, call me tomorrow ✓', subject: 'Re: Your auto quote' });
    expect(await readdir(join(inbox, 'done'))).toEqual(['1-a.eml', '2-b.eml']);
    expect(await readEmailReplies()).toBe(0);
  });

  it('ignores out-of-office auto replies and keeps only the newest part of a reply', () => {
    expect(parseEmail('To: reply+l.x@d\r\nAuto-Submitted: auto-replied\r\n\r\nI am away').autoReply).toBe(true);
    expect(newestReply('Thanks!\n\n-----Original Message-----\nFrom: a')).toBe('Thanks!');
    expect(newestReply('Sounds good\nFrom: Agent <a@b.com>\nSent: Monday\nold')).toBe('Sounds good');
  });

  it('a failure in the mail system is recorded on the message', async () => {
    process.env.SENDMAIL_PATH = '/bin/false';
    const admin = (await db.query.users.findFirst({ where: eq(users.email, ADMIN) }))!;
    const [{ id }] = await db.insert(leads).values({ agencyId: admin.agencyId, firstName: 'Fa', lastName: 'Il', phone: freshPhone(), email: 'fail@example.com', line: 'Auto', type: 'personal', source: 'Referral' }).$returningId();
    await queueMessage(db, { kind: 'lead', id }, { channel: 'email', subject: 'x', body: 'y' });
    await deliverQueued();
    const m = (await db.select().from(messages).where(eq(messages.leadId, id)))[0];
    expect(m.status).toBe('failed');
    expect(m.error).toContain('Mail server refused');
  });
});
