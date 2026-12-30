import { loadIntegrationSettings } from '../integrations/store.js';
// Background worker: advances automation runs, sends appointment reminders and scheduled broadcasts,
// and runs daily jobs (auto-moves, renewals, birthdays, holidays) once per agency per local day.
import { and, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import { db, pool } from '../db/client.js';
import { agencies, appointments, callRecordings, calls, campaigns, customers, jobRuns, leads, liveCalls, policies, users } from '../db/schema.js';
import { fire, processDueRuns } from './automation.js';
import { isBusinessTime, localAt, localParts } from './hours.js';
import { fill, queueMessage, varsFor, contactFor } from './messaging.js';
import { getSettings, notify, runAutoMoves } from './rules.js';
import { sendBroadcast } from './campaigns.js';
import { backupDatabase } from './backup.js';
import { deliverQueued } from '../integrations/delivery.js';
import { sleeping } from './activity.js';
import { rowsOf } from '../db/helpers.js';
import { syncOutlook } from '../integrations/outlook.js';
import { ringcentralHousekeeping } from '../integrations/ringcentral.js';
import { attachRecording } from '../integrations/delivery.js';
import { drainInbound, inboundDir } from '../integrations/hostmail.js';
import { metaAdsHousekeeping } from '../integrations/metaAds.js';
import { facebookHousekeeping } from '../integrations/facebookCatchup.js';
import { endPhantomCalls, releaseStaleLocks, startDialWatch } from '../integrations/callflow.js';
import { cfg, enabled } from '../integrations/settings.js';
import { last10 } from '../integrations/phone.js';
import { lastDriveBackup, runDriveBackup } from '../integrations/gdrive.js';
import { receiveReply } from './inbound.js';
import { recoverMms } from '../integrations/mmsRecover.js';

const LOCK_KEY = 4207061; // only one worker process does the work at a time

async function once(job: string, agencyId: string, day: string, fn: () => Promise<unknown>) {
  // INSERT IGNORE: 1 row affected = we claimed today's run; 0 = it already ran.
  const [r] = await db.insert(jobRuns).ignore().values({ job, agencyId, day });
  if (!r.affectedRows) return false;
  try { await fn(); } catch (e) { console.error(`job ${job} failed`, e); await db.delete(jobRuns).where(and(eq(jobRuns.job, job), eq(jobRuns.agencyId, agencyId), eq(jobRuns.day, day))); }
  return true;
}

/** Renewal trigger: policies renewing in exactly N days (N from each renewal automation), in the agency's time zone. */
async function renewals(agencyId: string) {
  const autos = await db.query.automations.findMany({ where: (a, { and, eq }) => and(eq(a.agencyId, agencyId), eq(a.trigger, 'renewal_date'), eq(a.active, true)) });
  const days = [...new Set(autos.flatMap((a) => a.triggerConfig.daysBefore ?? [60, 30]))];
  for (const n of days) {
    const from = localAt((await getSettings(agencyId)).timezone, n, 0, 0);
    const to = new Date(from); to.setDate(to.getDate() + 1);
    const due = await db.select({ p: policies, c: customers }).from(policies).innerJoin(customers, eq(policies.customerId, customers.id))
      .where(and(eq(customers.agencyId, agencyId), eq(policies.status, 'active'), sql`${policies.renewalDate} >= ${from}`, sql`${policies.renewalDate} < ${to}`));
    for (const { p, c } of due) {
      await fire(db, 'renewal_date', { agencyId, customerId: c.id, leadId: c.leadId, policyId: p.id, daysBefore: n });
      await notify(db, { agencyId, userId: p.agentId, kind: 'renew', text: `Upcoming renewal in ${n} days: ${c.name} · ${p.line} (${p.carrier})`, leadId: c.leadId });
    }
  }
}

/** "Follow-ups due today" notification for each agent (SOW 5). */
async function followupsDue(agencyId: string) {
  const end = new Date(localAt((await getSettings(agencyId)).timezone, 1, 0, 0).getTime() - 1);
  const rows = await db.select({ agentId: leads.agentId, n: sql<number>`count(*)` }).from(leads)
    .where(and(eq(leads.agencyId, agencyId), sql`${leads.followUpAt} <= ${end}`, sql`${leads.stage} not in ('won','lost','recycled')`, sql`${leads.agentId} is not null`)).groupBy(leads.agentId);
  for (const r of rows) if (r.n > 0) await notify(db, { agencyId, userId: r.agentId, kind: 'followups', text: `You have ${r.n} follow-up${r.n === 1 ? '' : 's'} due today` });
}

/** Birthday trigger + the birthday campaign message (SOW 4). */
async function birthdays(agencyId: string, md: string) {
  const camp = await db.query.campaigns.findFirst({ where: and(eq(campaigns.agencyId, agencyId), eq(campaigns.kind, 'birthday')) });
  const people = await db.select().from(customers).where(and(eq(customers.agencyId, agencyId), sql`right(${customers.dob}, 5) = ${md}`));
  for (const c of people) {
    await fire(db, 'birthday', { agencyId, customerId: c.id, leadId: c.leadId });
    if (camp?.active) {
      const r = { kind: 'customer' as const, id: c.id };
      const contact = await contactFor(db, r); if (!contact) continue;
      await queueMessage(db, r, { channel: camp.channel, body: fill(camp.body, await varsFor(db, contact)), subject: camp.subject, automated: true });
    }
  }
}

async function holidays(agencyId: string, md: string) {
  const list = await db.query.campaigns.findMany({ where: and(eq(campaigns.agencyId, agencyId), eq(campaigns.kind, 'holiday'), eq(campaigns.active, true), eq(campaigns.holidayDate, md)) });
  for (const h of list) await sendBroadcast(h.id, { includeCustomers: true });
}

/** Appointment reminders: notify the agent and text the lead `reminderMinutes` before the start. */
/** "No contact for N days" automations: re-contact quiet open leads (once per N days per flow). */
async function inactiveLeads(agencyId: string) {
  const flows = await db.query.automations.findMany({ where: (a, { and, eq }) => and(eq(a.agencyId, agencyId), eq(a.trigger, 'inactive'), eq(a.active, true)) });
  for (const f of flows) {
    const days = f.triggerConfig.days ?? 45;
    const quiet = await rowsOf<{ id: string }>(db, sql`
      select l.id from leads l
      where l.agency_id = ${agencyId} and l.stage not in ('won', 'lost') and l.opt_out = false
        and coalesce(l.last_contact_at, l.created_at) < now() - interval ${days} day
        and not exists (select 1 from automation_runs r where r.automation_id = ${f.id} and r.lead_id = l.id and r.created_at > now() - interval ${days} day)
      order by coalesce(l.last_contact_at, l.created_at) limit 200`);
    for (const r of quiet) await fire(db, 'inactive', { agencyId, leadId: r.id, days });
  }
}

export async function reminders() {
  const rows = await db.select({ a: appointments, l: leads }).from(appointments).innerJoin(leads, eq(appointments.leadId, leads.id))
    .where(and(eq(appointments.status, 'scheduled'), isNull(appointments.remindedAt), gt(appointments.startsAt, new Date()), lte(appointments.startsAt, new Date(Date.now() + 24 * 36e5))));
  for (const { a, l } of rows) {
    const st = await getSettings(l.agencyId);
    if (a.startsAt.getTime() - Date.now() > st.reminderMinutes * 6e4) continue;
    await db.update(appointments).set({ remindedAt: new Date() }).where(eq(appointments.id, a.id));
    const when = a.startsAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: st.timezone });
    await notify(db, { agencyId: l.agencyId, userId: a.userId, kind: 'call', text: `Upcoming ${a.type.toLowerCase()} with ${l.firstName} ${l.lastName} at ${when}`, leadId: l.id });
    if (!a.remindCustomer) continue; // booked without the customer reminder
    const agent = await db.query.users.findFirst({ where: eq(users.id, a.userId) });
    await queueMessage(db, { kind: 'lead', id: l.id }, { channel: 'sms', automated: true, body: `Hi ${l.firstName}, a reminder that ${agent?.name ?? 'your agent'} will talk with you at ${when}.` });
  }
}

let numbersMatchedAt = 0;
export async function tick() {
  // MySQL named lock: held by this connection until released, so the same connection releases it.
  const conn = await pool.getConnection();
  const [got] = await conn.query('SELECT GET_LOCK(?, 0) AS ok', [`bliss_worker_${LOCK_KEY}`]);
  if (!(got as { ok: number }[])[0]?.ok) { conn.release(); return; }
  try {
    await loadIntegrationSettings(); // pick up keys saved in Settings → Integrations (other processes)
    await processDueRuns();
    await deliverQueued();
    await readEmailReplies().catch((e) => console.error('reading email replies failed', e));
    await syncOutlook().catch((e) => console.error('Outlook sync failed', e));
    await ringcentralHousekeeping(attachRecording).catch((e) => console.error('RingCentral housekeeping failed', e));
    await endPhantomCalls().catch((e) => console.error('closing never-dialled calls failed', e));
    // Calls whose end Twilio never reported (lost webhook): close them after 4 hours and free the agent.
    await db.execute(sql`update live_calls set status = 'ended', ended_at = now(), end_reason = coalesce(end_reason, 'stale') where status in ('ringing', 'active') and created_at < now() - interval 4 hour`);
    await db.execute(sql`update users set status = 'available' where status = 'oncall' and not exists (select 1 from live_calls lc where lc.agent_id = users.id and lc.status in ('ringing', 'active')) and exists (select 1 from live_calls lc where lc.agent_id = users.id and lc.end_reason = 'stale' and lc.ended_at > now() - interval 5 minute)`);
    await releaseStaleLocks().catch((e) => console.error('releasing call locks failed', e));
    await reminders();
    // Matching unknown numbers reads every lead, so it runs every 5 minutes rather than on every tick.
    const matchNumbers = Date.now() - numbersMatchedAt > 5 * 60_000;
    if (matchNumbers) numbersMatchedAt = Date.now();
    await adoptUnloggedRecordings({ matchNumbers }).catch((e) => console.error('adopting unlogged recordings failed', e));
    await transcribeBacklog().catch((e) => console.error('transcription catch-up failed', e));
    await metaAdsHousekeeping().catch((e) => console.error('Meta ads sync failed', e));
    await facebookHousekeeping().catch((e) => console.error('Facebook catch-up failed', e));
    const due = await db.query.campaigns.findMany({ where: and(eq(campaigns.kind, 'broadcast'), isNull(campaigns.sentAt), lte(campaigns.scheduledFor, new Date())) });
    for (const c of due) {
      const st = await getSettings(c.agencyId);
      if (isBusinessTime(new Date(), st)) await sendBroadcast(c.id);
    }
    for (const a of await db.select().from(agencies)) {
      const st = await getSettings(a.id);
      const p = localParts(new Date(), st.timezone);
      await once('mms_recover', a.id, 'v1', () => recoverMms(a.id)); // one time: pictures texted in before attachments were kept
      if (p.h * 60 + p.min < Number(st.businessOpen.slice(0, 2)) * 60 + Number(st.businessOpen.slice(3))) continue; // daily jobs run after opening time
      await once('auto_moves', a.id, p.date, () => runAutoMoves(a.id));
      await once('renewals', a.id, p.date, () => renewals(a.id));
      await once('birthdays', a.id, p.date, () => birthdays(a.id, p.md));
      await once('holidays', a.id, p.date, () => holidays(a.id, p.md));
      await once('followups', a.id, p.date, () => followupsDue(a.id));
      await once('inactive', a.id, p.date, () => inactiveLeads(a.id));
    }
    // Google Drive backup: once a night after 2 AM in the (first) agency's time zone, quiet hours.
    const firstAg = (await db.select({ id: agencies.id }).from(agencies).limit(1))[0];
    if (firstAg && enabled.gdrive()) {
      const p = localParts(new Date(), (await getSettings(firstAg.id)).timezone);
      const last = lastDriveBackup();
      const waitAfterFailure = !!last && !last.ok && Date.now() - new Date(last.at).getTime() < 3600_000; // a failed night is retried hourly, not every minute
      if (p.h >= 2 && !waitAfterFailure) await once('gdrive_backup', firstAg.id, p.date, async () => { const r = await runDriveBackup(); if (!r.ok) throw new Error(r.message); });
    }
    // One database backup per day (first agency's date is fine: the backup covers everything).
    const first = (await db.select({ id: agencies.id }).from(agencies).limit(1))[0];
    if (first && process.env.BACKUP_DIR) await once('backup', first.id, new Date().toISOString().slice(0, 10), async () => { const r = await backupDatabase(); if (r) console.log('Backup written', r.file); });
  } finally {
    await conn.query('SELECT RELEASE_LOCK(?)', [`bliss_worker_${LOCK_KEY}`]).catch(() => undefined);
    conn.release();
  }
}

/**
 * Recordings without a transcript (made before the AI key was connected, or whose first try failed): a few per tick,
 * newest first, last 60 days. Failed ones are retried once an hour at most.
 */
/**
 * Recorded calls nobody logged a result for (dial-pad calls to a number that only became a lead later, or the
 * agent closed the call without picking a result) are added to the lead as "Recorded call", so the recording
 * and transcript show on the lead. Waits 15 minutes after the call so a normal log can attach first.
 */
export async function adoptUnloggedRecordings(opts: { matchNumbers?: boolean } = {}) {
  type Row = { leadId: string; userId: string | null; startedAt: Date; durationSec: number; recordingUrl: string; twilioSid: string };
  // Plain reads first, then small inserts. (One big INSERT … SELECT here used to lock the leads and calls it read, which held up dialing.)
  const unlogged = and(eq(liveCalls.status, 'ended'), sql`${liveCalls.endedAt} < now() - interval 15 minute`, sql`${liveCalls.createdAt} > now() - interval 60 day`,
    sql`not exists (select 1 from calls c where c.twilio_sid = ${liveCalls.logCallSid})`);
  const cols = { agencyId: liveCalls.agencyId, number: liveCalls.customerNumber, leadId: liveCalls.leadId, userId: liveCalls.agentId, startedAt: liveCalls.createdAt, durationSec: callRecordings.durationSec, recordingUrl: callRecordings.url, twilioSid: callRecordings.callSid };
  const found: Row[] = (await db.select(cols).from(liveCalls).innerJoin(callRecordings, eq(callRecordings.callSid, liveCalls.logCallSid))
    .where(and(unlogged, sql`${liveCalls.leadId} is not null`)).orderBy(sql`${liveCalls.createdAt} desc`).limit(50)).map((r) => ({ ...r, leadId: r.leadId! }));
  // Calls to numbers that weren't a lead at the time: one pass over the leads for all of them together.
  if (opts.matchNumbers !== false) {
    const loose = await db.select(cols).from(liveCalls).innerJoin(callRecordings, eq(callRecordings.callSid, liveCalls.logCallSid))
      .where(and(unlogged, isNull(liveCalls.leadId))).orderBy(sql`${liveCalls.createdAt} desc`).limit(2000);
    const digits = [...new Set(loose.map((r) => last10(r.number)).filter((d) => d.length === 10))];
    if (digits.length) {
      const d10 = sql<string>`right(regexp_replace(${leads.phone}, '[^0-9]', ''), 10)`;
      const hits = await db.select({ id: leads.id, agencyId: leads.agencyId, d: d10 }).from(leads).where(inArray(d10, digits)).orderBy(sql`${leads.createdAt} desc`);
      const byNumber = new Map<string, string>();
      for (const h of hits) if (!byNumber.has(`${h.agencyId}:${h.d}`)) byNumber.set(`${h.agencyId}:${h.d}`, h.id); // newest lead wins
      for (const r of loose) { const leadId = byNumber.get(`${r.agencyId}:${last10(r.number)}`); if (leadId && found.length < 100) found.push({ ...r, leadId }); }
    }
  }
  for (const r of found) await db.insert(calls).values({ leadId: r.leadId, userId: r.userId, startedAt: r.startedAt, durationSec: r.durationSec, result: 'recorded', recordingUrl: r.recordingUrl, twilioSid: r.twilioSid });
}

async function transcribeBacklog() {
  const { enabled } = await import('../integrations/settings.js');
  if (!enabled.ai()) return;
  const { transcribeCall } = await import('../integrations/delivery.js');
  const rows = await db.select({ id: calls.id }).from(calls)
    .where(and(sql`${calls.recordingUrl} is not null`, gt(calls.startedAt, new Date(Date.now() - 60 * 864e5)),
      sql`(${calls.transcriptStatus} is null or (${calls.transcriptStatus} = 'pending' and ${calls.startedAt} < now() - interval 30 minute))`))
    .orderBy(sql`${calls.startedAt} desc`).limit(3);
  for (const r of rows) {
    await db.update(calls).set({ transcriptStatus: 'pending' }).where(eq(calls.id, r.id));
    await transcribeCall(r.id).catch((e) => console.error('transcription failed', e));
  }
}

export function startWorker(everyMs = 15_000) {
  let busy = false;
  const run = async () => { if (busy || sleeping()) return; busy = true; try { await tick(); } catch (e) { console.error('worker tick failed', e); } finally { busy = false; } };
  setTimeout(run, 2000);
  startDialWatch().unref();
  return setInterval(run, everyMs);
}

/** Customer email replies saved by the hosting mail pipe: reply+l.<lead id>@… goes back into that lead's conversation. */
export async function readEmailReplies() {
  const h = cfg.hostMail();
  if (!h.on || !h.replyDomain) return 0;
  return drainInbound(inboundDir(h.inboundDir), async (m) => {
    const hit = m.to.match(/reply\+([lc])\.([0-9a-f-]{36})@/i);
    if (!hit || hit[1].toLowerCase() !== 'l' || m.autoReply || !m.text) return; // not a reply to a lead, or an out-of-office
    await receiveReply(hit[2].toLowerCase(), 'email', m.text.slice(0, 5000), m.subject.slice(0, 240));
  });
}
