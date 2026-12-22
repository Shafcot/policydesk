// Call engine: outbound, listen-in/whisper, transfers, phone menu, missed calls and voicemail — against a fake Twilio REST client.
import { and, desc, eq, isNull } from 'drizzle-orm';
import request from 'supertest';
import twilio from 'twilio';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { agencies, callRecordings, calls, leads, liveCalls, messages, notes, phoneNumbers, users, voicemails } from '../src/db/schema.js';
import { DEFAULT_SETTINGS } from '../src/domain.js';
import { setTwilioClientForTests } from '../src/integrations/twilio.js';
import { endPhantomCalls, missedText } from '../src/integrations/callflow.js';
import { sql } from 'drizzle-orm';
import { ADMIN, DANIEL, MAYA, app, as } from './helpers.js';

type Op = [string, string | null, Record<string, unknown>];
let log: Op[] = [];
let n = 0;
const sid = () => `CA${String(++n).padStart(32, '0')}`;
const legStatus = new Map<string, string>();
const calls$ = Object.assign((s: string) => ({ update: async (v: Record<string, unknown>) => { log.push(['call.update', s, v]); return {}; }, fetch: async () => ({ status: legStatus.get(s) ?? 'ringing' }) }), {
  create: async (v: Record<string, unknown>) => { const s = sid(); log.push(['call.create', s, v]); return { sid: s }; },
});
const conferences$ = (s: string) => ({
  update: async (v: Record<string, unknown>) => { log.push(['conf.update', s, v]); return {}; },
  participants: (p: string) => ({ update: async (v: Record<string, unknown>) => { log.push(['participant.update', p, v]); return {}; } }),
});

function hook(path: string, params: Record<string, string>) {
  const url = `${process.env.PUBLIC_API_URL}/webhooks/twilio/${path}`;
  return request(app).post(`/webhooks/twilio/${path}`).set('x-twilio-signature', twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN!, url, params)).type('form').send(params);
}
const user = async (email: string) => (await db.query.users.findFirst({ where: eq(users.email, email) }))!;
const lc = async (id: string) => (await db.query.liveCalls.findFirst({ where: eq(liveCalls.id, id) }))!;
const latestLive = async () => (await db.select().from(liveCalls).orderBy(liveCalls.createdAt)).at(-1)!;
const roomId = (twiml: string) => twiml.match(/pd-([0-9a-f-]{36})/)![1];

async function setSettings(patch: Record<string, unknown>) {
  const a = (await db.select().from(agencies))[0];
  await db.update(agencies).set({ settings: { ...DEFAULT_SETTINGS, ...a.settings, ...patch } as never }).where(eq(agencies.id, a.id));
}
const open24 = { businessDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], businessOpen: '00:00', businessClose: '23:59' };

beforeAll(async () => {
  process.env.TWILIO_ACCOUNT_SID = 'AC' + '1'.repeat(32);
  setTwilioClientForTests({ calls: calls$, conferences: conferences$ });
  await db.update(users).set({ status: 'available' });
});
afterAll(() => { setTwilioClientForTests(null); delete process.env.TWILIO_ACCOUNT_SID; });
beforeEach(() => { log = []; });

/** Maya calls one of her leads; returns the live call once the customer has answered. */
async function outbound() {
  const maya = await user(MAYA);
  const lead = (await db.select().from(leads).where(and(eq(leads.agentId, maya.id), isNull(leads.lockedById))))[0];
  const agentSid = sid();
  const r = await hook('voice', { From: `client:${maya.id}`, CallSid: agentSid, leadId: lead.id });
  expect(r.text).toContain('<Conference');
  const id = roomId(r.text);
  await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-join', CallSid: agentSid, ConferenceSid: 'CF' + '9'.repeat(32) });
  const dialed = log.find((o) => o[0] === 'call.create')!;
  await hook(`customer-status?id=${id}`, { CallStatus: 'in-progress', CallSid: dialed[1]! });
  return { id, maya, lead, agentSid, customerSid: dialed[1]!, dialed };
}

describe('outbound calls', () => {
  it('puts the agent in a room, dials the customer into it, tracks on-call status, and ends cleanly', async () => {
    const { id, maya, lead, dialed, customerSid } = await outbound();
    expect(String(dialed[2].to)).toMatch(/^\+1\d{10}$/);
    expect(String(dialed[2].url)).toContain(`customer-join?id=${id}`);
    expect((await lc(id)).status).toBe('active');
    expect((await user(MAYA)).status).toBe('oncall');
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    const ended = await lc(id);
    expect(ended.status).toBe('ended');
    expect(log.some((o) => o[0] === 'conf.update' && o[2].status === 'completed')).toBe(true);
    expect((await user(MAYA)).status).toBe('available');
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, ended.leadId!));
    void maya;
  });

  it('ends the call when the customer doesn’t answer', async () => {
    const maya = await user(MAYA);
    const lead = (await db.select().from(leads).where(and(eq(leads.agentId, maya.id), isNull(leads.lockedById))))[0];
    const a = sid();
    const r = await hook('voice', { From: `client:${maya.id}`, CallSid: a, leadId: lead.id });
    const id = roomId(r.text);
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-join', CallSid: a });
    const cust = log.find((o) => o[0] === 'call.create')![1]!;
    await hook(`customer-status?id=${id}`, { CallStatus: 'no-answer', CallSid: cust });
    expect(await lc(id)).toMatchObject({ status: 'ended', endReason: 'no-answer' });
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, lead.id));
  });
});

describe('listen in and whisper', () => {
  it('lets a teammate join muted or coaching the agent', async () => {
    const { id, agentSid, customerSid, lead } = await outbound();
    const admin = await user(ADMIN), daniel = await user(DANIEL);
    const listen = await hook('voice', { From: `client:${admin.id}`, CallSid: sid(), monitor: id, mode: 'listen' });
    expect(listen.text).toMatch(/muted="true"/);
    expect(listen.text).toContain(`pd-${id}`);
    const whisper = await hook('voice', { From: `client:${admin.id}`, CallSid: sid(), monitor: id, mode: 'whisper' });
    expect(whisper.text).toContain(`coach="${agentSid}"`);
    const agent = await hook('voice', { From: `client:${daniel.id}`, CallSid: sid(), monitor: id, mode: 'listen' });
    expect(agent.text).toContain('<Conference');
    // the admin leaving doesn't end the call
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: 'CA' + '7'.repeat(32) });
    expect((await lc(id)).status).toBe('active');
    const live = await (await as(ADMIN)).get('/api/calls/live');
    expect(live.body.calls.some((c: { id: string }) => c.id === id)).toBe(true);
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, lead.id));
  });
});

describe('call state for the call screen', () => {
  it('reports ringing, then answered, for the agent’s own call by its CallSid', async () => {
    const { id, agentSid, customerSid, lead } = await outbound();
    const m = await as(MAYA);
    const before = (await m.get(`/api/calls/live/state?sid=${agentSid}`)).body;
    expect(before).toMatchObject({ id, handedOff: false });
    await hook(`customer-status?id=${id}`, { CallStatus: 'in-progress', CallSid: customerSid });
    const after = (await m.get(`/api/calls/live/state?id=${id}`)).body;
    expect(after.status).toBe('active');
    expect(after.answeredAt).toBeTruthy();
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    expect((await m.get(`/api/calls/live/state?id=${id}`)).body.status).toBe('ended');
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, lead.id));
  });
});

describe('transfers', () => {
  it('warm: rings the other agent, 3-way, then hands the call and the lead over', async () => {
    const { id, agentSid, lead, customerSid } = await outbound();
    const daniel = await user(DANIEL);
    const r = await (await as(MAYA)).post(`/api/calls/live/${id}/transfer`, { mode: 'warm', userId: daniel.id });
    expect(r.status).toBe(200);
    const leg = log.find((o) => o[0] === 'call.create' && o[2].to === `client:${daniel.id}`)!;
    expect(leg).toBeTruthy();
    expect(log.some((o) => o[0] === 'call.update' && o[1] === agentSid)).toBe(false); // warm: Maya stays on
    await hook(`transfer-status?id=${id}`, { CallStatus: 'in-progress', CallSid: leg[1]! });
    expect((await lc(id)).transfer?.state).toBe('joined');
    expect((await (await as(MAYA)).post(`/api/calls/live/${id}/transfer/complete`)).status).toBe(200);
    expect(log.some((o) => o[0] === 'call.update' && o[1] === agentSid && o[2].status === 'completed')).toBe(true);
    // Maya's leg leaving must not end the call
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: agentSid });
    const after = await lc(id);
    expect(after.status).toBe('active');
    expect(after.agentId).toBe(daniel.id);
    expect((await db.query.leads.findFirst({ where: eq(leads.id, lead.id) }))!.agentId).toBe(daniel.id);
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    expect((await lc(id)).status).toBe('ended');
    await db.update(leads).set({ lockedById: null, agentId: (await user(MAYA)).id }).where(eq(leads.id, lead.id));
  });

  it('add to call: a conference where everyone stays; the added person can leave and the call goes on', async () => {
    const { id, agentSid, customerSid, lead } = await outbound();
    const r = await (await as(MAYA)).post(`/api/calls/live/${id}/transfer`, { mode: 'add', number: '(800) 555-0199' });
    expect(r.status).toBe(200);
    const leg = log.find((o) => o[0] === 'call.create' && o[2].to === '+18005550199')!;
    expect(leg).toBeTruthy();
    expect(log.some((o) => o[0] === 'call.update' && o[1] === agentSid)).toBe(false); // the agent stays on
    await hook(`transfer-status?id=${id}`, { CallStatus: 'in-progress', CallSid: leg[1]! });
    expect((await lc(id)).transfer).toMatchObject({ mode: 'add', state: 'joined' });
    // the added person hangs up: the call carries on with the agent and the customer
    await hook(`transfer-status?id=${id}`, { CallStatus: 'completed', CallSid: leg[1]! });
    const after = await lc(id);
    expect(after.transfer).toBeNull();
    expect(after.status).toBe('active');
    expect(after.agentId).toBe((await user(MAYA)).id);
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, lead.id));
  });

  it('blind: the agent drops off at once; an outside number takes the call', async () => {
    const { id, agentSid, customerSid, lead } = await outbound();
    const r = await (await as(MAYA)).post(`/api/calls/live/${id}/transfer`, { mode: 'blind', number: '(800) 555-0123' });
    expect(r.status).toBe(200);
    expect(log.some((o) => o[0] === 'call.update' && o[1] === agentSid && o[2].status === 'completed')).toBe(true);
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: agentSid });
    expect((await lc(id)).status).toBe('active');
    const leg = log.find((o) => o[0] === 'call.create' && o[2].to === '+18005550123')!;
    await hook(`transfer-status?id=${id}`, { CallStatus: 'in-progress', CallSid: leg[1]! });
    const after = await lc(id);
    expect(after.agentCallSid).toBe(leg[1]);
    expect(after.transfer).toBeNull();
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, lead.id));
  });

  it('only the call’s agent (or the admin) can transfer it', async () => {
    const { id, customerSid, lead } = await outbound();
    const r = await (await as(DANIEL)).post(`/api/calls/live/${id}/transfer`, { mode: 'blind', number: '8005550123' });
    expect(r.status).toBe(403);
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, lead.id));
  });
});

describe('main number phone menu', () => {
  const MAIN = '+15125550100';
  it('plays the menu, rings the chosen agent, and takes a voicemail + texts the booking link when they don’t answer', async () => {
    const maya = await user(MAYA);
    await setSettings({ ...open24, phoneMenu: { ...DEFAULT_SETTINGS.phoneMenu, enabled: true, mainNumber: MAIN, options: [{ digit: '1', label: 'auto and home', userIds: [maya.id] }] }, missedCallTextOn: true });
    const caller = '+14155550161', callerSid = sid();
    const menu = await hook('inbound', { From: caller, To: MAIN, CallSid: callerSid });
    expect(menu.text).toContain('<Gather');
    expect(menu.text).toContain('For auto and home, press 1.');
    // After the last option: the hold line, then 5 seconds to press a key before going to a representative.
    expect(menu.text).toContain('For auto and home, press 1. Please hold, let me get you connected with a representative.');
    expect(menu.text).toMatch(/timeout="5"/);
    const routed = await hook('menu?agency=' + maya.agencyId, { Digits: '1', From: caller, CallSid: callerSid });
    expect(routed.text).toMatch(/startConferenceOnEnter="false"/);
    const ring = log.find((o) => o[0] === 'call.create')!;
    expect(ring[2].to).toBe(`client:${maya.id}`);
    const live = await latestLive();
    expect(live).toMatchObject({ direction: 'in', agentId: maya.id, customerCallSid: callerSid });
    await hook(`agent-status?id=${live.id}`, { CallStatus: 'no-answer', CallSid: ring[1]! });
    expect(log.some((o) => o[0] === 'call.update' && o[1] === callerSid && String(o[2].url).includes(`/vm?id=${live.id}`))).toBe(true);
    const vm = await hook(`vm?id=${live.id}`, { CallSid: callerSid });
    expect(vm.text).toContain('<Record');
    expect(vm.text).toContain(`agent=${maya.id}`);
    await new Promise((r) => setTimeout(r, 300)); // missed-call text is sent in the background
    const lead = (await db.select().from(leads).where(eq(leads.phone, caller)))[0];
    expect(lead).toMatchObject({ source: 'Inbound call', agentId: maya.id });
    const texts = await db.select().from(messages).where(eq(messages.leadId, lead.id));
    expect(texts.some((m) => m.channel === 'sms' && m.body.includes('/book/'))).toBe(true);
    // the voicemail lands with Maya
    await hook(`voicemail?agency=${maya.agencyId}&agent=${maya.id}&from=${encodeURIComponent(caller)}`, { RecordingUrl: 'https://api.twilio.com/rec/RE1', RecordingDuration: '14' });
    const vms = (await (await as(MAYA)).get('/api/voicemails')).body;
    expect(vms[0]).toMatchObject({ fromNumber: caller, durationSec: 14, leadId: lead.id });
    expect(vms[0].audio).toMatch(/^\/media\/voicemails\/.+sig=/);
  });

  it('skips agents already on a call', async () => {
    const maya = await user(MAYA);
    await db.update(users).set({ status: 'oncall' }).where(eq(users.id, maya.id));
    const r = await hook('menu?agency=' + maya.agencyId, { Digits: '1', From: '+14155550162', CallSid: sid() });
    expect(r.text).toContain('<Record');
    expect(log.some((o) => o[0] === 'call.create')).toBe(false);
    await db.update(users).set({ status: 'available' }).where(eq(users.id, maya.id));
  });

  it('plays the menu on every Bliss number when "use on every number" is on', async () => {
    const maya = await user(MAYA);
    const other = '+15125550177';
    await db.insert(phoneNumbers).values({ agencyId: maya.agencyId, number: other, label: 'Direct line' }).catch(() => undefined);
    await setSettings({ ...open24, phoneMenu: { ...DEFAULT_SETTINGS.phoneMenu, enabled: true, mainNumber: MAIN, options: [{ digit: '1', label: 'sales', userIds: [maya.id] }] } });
    expect((await hook('inbound', { From: '+14155550170', To: other, CallSid: sid() })).text).not.toContain('<Gather');
    await setSettings({ ...open24, phoneMenu: { ...DEFAULT_SETTINGS.phoneMenu, enabled: true, mainNumber: MAIN, allNumbers: true, options: [{ digit: '1', label: 'sales', userIds: [maya.id] }] } });
    expect((await hook('inbound', { From: '+14155550171', To: other, CallSid: sid() })).text).toContain('For sales, press 1.');
    await db.delete(phoneNumbers).where(eq(phoneNumbers.number, other));
    await setSettings({ ...open24, phoneMenu: { ...DEFAULT_SETTINGS.phoneMenu, enabled: true, mainNumber: MAIN, options: [{ digit: '1', label: 'sales', userIds: [maya.id] }] } });
  });

  it('after hours: message + voicemail, no ringing', async () => {
    await setSettings({ businessDays: [], businessOpen: '09:00', businessClose: '09:01' });
    const r = await hook('inbound', { From: '+14155550163', To: MAIN, CallSid: sid() });
    expect(r.text).toContain('closed');
    expect(r.text).toContain('<Record');
    expect(r.text).not.toContain('<Gather');
    await setSettings({ ...open24, phoneMenu: DEFAULT_SETTINGS.phoneMenu });
  });

  it('caller hangs up while waiting → missed call + text', async () => {
    const maya = await user(MAYA);
    await setSettings({ ...open24, phoneMenu: { ...DEFAULT_SETTINGS.phoneMenu, enabled: true, mainNumber: MAIN, options: [{ digit: '1', label: 'sales', userIds: [maya.id] }] } });
    const caller = '+14155550164', callerSid = sid();
    await hook('menu?agency=' + maya.agencyId, { Digits: '1', From: caller, CallSid: callerSid });
    const live = await latestLive();
    await hook(`conf-events?id=${live.id}`, { StatusCallbackEvent: 'participant-leave', CallSid: callerSid });
    expect(await lc(live.id)).toMatchObject({ status: 'ended', endReason: 'abandoned' });
    expect(log.some((o) => o[0] === 'call.update' && o[1] === live.agentCallSid && o[2].status === 'canceled')).toBe(true);
    await setSettings({ phoneMenu: DEFAULT_SETTINGS.phoneMenu });
  });
});

describe('several people on a line', () => {
  const MAIN = '+15125550100';
  it('rings everyone available at once; the first to answer gets the call and the other phones stop', async () => {
    const maya = await user(MAYA), daniel = await user(DANIEL);
    await setSettings({ ...open24, phoneMenu: { ...DEFAULT_SETTINGS.phoneMenu, enabled: true, mainNumber: MAIN, options: [{ digit: '2', label: 'sales', userIds: [maya.id, daniel.id] }] } });
    const callerSid = sid();
    await hook('menu?agency=' + maya.agencyId, { Digits: '2', From: '+14155550171', CallSid: callerSid });
    const rings = log.filter((o) => o[0] === 'call.create');
    expect(rings.map((o) => o[2].to)).toEqual([`client:${maya.id}`, `client:${daniel.id}`]);
    const live = await latestLive();
    const danielLeg = rings[1][1]!, mayaLeg = rings[0][1]!;
    const joined = await hook(`agent-join?id=${live.id}&agent=${daniel.id}`, { CallSid: danielLeg });
    expect(joined.text).toContain('<Conference');
    expect(await lc(live.id)).toMatchObject({ status: 'active', agentId: daniel.id, agentCallSid: danielLeg });
    expect(log.some((o) => o[0] === 'call.update' && o[1] === mayaLeg && o[2].status === 'canceled')).toBe(true);
    // Maya picks up a moment too late: she is hung up, the call stays Daniel's.
    const late = await hook(`agent-join?id=${live.id}&agent=${maya.id}`, { CallSid: mayaLeg });
    expect(late.text).toContain('<Hangup');
    expect((await lc(live.id)).agentId).toBe(daniel.id);
    await db.update(users).set({ status: 'available' });
  });

  it('nobody answers → one voicemail, not one per phone', async () => {
    const maya = await user(MAYA), daniel = await user(DANIEL);
    const callerSid = sid();
    await hook('menu?agency=' + maya.agencyId, { Digits: '2', From: '+14155550172', CallSid: callerSid });
    const [a, b] = log.filter((o) => o[0] === 'call.create').map((o) => o[1]!);
    const live = await latestLive();
    legStatus.set(a, 'no-answer');
    await hook(`agent-status?id=${live.id}&agent=${maya.id}`, { CallStatus: 'no-answer', CallSid: a });
    expect((await lc(live.id)).status).toBe('ringing'); // Daniel's phone is still ringing
    legStatus.set(b, 'no-answer');
    await hook(`agent-status?id=${live.id}&agent=${daniel.id}`, { CallStatus: 'no-answer', CallSid: b });
    expect(await lc(live.id)).toMatchObject({ status: 'ended', endReason: 'missed' });
    const vm = log.filter((o) => o[0] === 'call.update' && o[1] === callerSid && String(o[2].url).includes('/vm?'));
    expect(vm).toHaveLength(1);
    expect(String(vm[0][2].url)).toContain(`agent=${maya.id}`);
    await setSettings({ phoneMenu: DEFAULT_SETTINGS.phoneMenu });
  });
});

describe('logging a browser call', () => {
  it('files the conference recording under the call the agent logs', async () => {
    const { id, lead, customerSid } = await outbound();
    await hook(`conf-recording?id=${id}`, { RecordingUrl: 'https://api.twilio.com/rec/RE2', RecordingSid: 'RE2', RecordingDuration: '40' });
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    const r = await (await as(MAYA)).post(`/api/leads/${lead.id}/calls`, { result: 'call_back', durationSec: 40, liveCallId: id });
    expect(r.status).toBe(201);
    const logged = (await db.select().from(calls).where(eq(calls.leadId, lead.id))).find((c) => c.recordingUrl === 'https://api.twilio.com/rec/RE2');
    expect(logged).toBeTruthy();
    expect(await db.query.callRecordings.findFirst({ where: eq(callRecordings.recordingSid, 'RE2') })).toBeTruthy();
  });
});

describe('speed-dial contacts', () => {
  it('saves personal numbers and shares team numbers', async () => {
    const m = await as(MAYA);
    const c = await m.post('/api/speed-dial/contacts', { name: 'Progressive service', phone: '(800) 776-4737' });
    expect(c.status).toBe(201);
    expect(c.body.phone).toBe('+18007764737');
    const shared = await (await as(ADMIN)).post('/api/speed-dial/contacts', { name: 'Travelers claims', phone: '8002528377', shared: true });
    const mine = (await m.get('/api/speed-dial/contacts')).body.map((x: { name: string }) => x.name);
    expect(mine).toEqual(expect.arrayContaining(['Progressive service', 'Travelers claims']));
    expect((await (await as(DANIEL)).get('/api/speed-dial/contacts')).body.map((x: { name: string }) => x.name)).toEqual(['Travelers claims']);
    expect((await (await as(DANIEL)).delete(`/api/speed-dial/contacts/${shared.body.id}`)).status).toBe(403);
    void voicemails;
  });
});

describe('hold and voicemail drop', () => {
  it('puts the customer on hold with music and takes them off', async () => {
    const { id, customerSid } = await outbound();
    const maya = await as(MAYA);
    expect((await maya.post(`/api/calls/live/${id}/hold`, { hold: true })).status).toBe(200);
    const on = log.find((o) => o[0] === 'participant.update')!;
    expect(on[1]).toBe(customerSid);
    expect(on[2]).toMatchObject({ hold: true });
    expect(String(on[2].holdUrl)).toContain('/webhooks/twilio/hold-music');
    await maya.post(`/api/calls/live/${id}/hold`, { hold: false });
    expect(log.filter((o) => o[0] === 'participant.update').at(-1)![2]).toEqual({ hold: false });
    expect((await (await as(DANIEL)).post(`/api/calls/live/${id}/hold`, { hold: true })).status).toBe(403);
    await maya.post(`/api/calls/live/${id}/transfer/cancel`);
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'conference-end' });
  });

  it('leaves the voicemail message on the customer line, keeps it up, and ends the agent side', async () => {
    await setSettings({ voicemailDrop: 'Hi {first}, {agent} from {agency} here. Call {number}.' });
    const { id, customerSid, agentSid, lead } = await outbound();
    const r = await (await as(MAYA)).post(`/api/calls/live/${id}/voicemail`);
    expect(r.status).toBe(200);
    const redirect = log.find((o) => o[0] === 'call.update' && o[1] === customerSid)!;
    expect(String(redirect[2].url)).toContain(`/webhooks/twilio/vm-drop?id=${id}`);
    // the customer leg is redirected, never hung up; the agent leg ends
    expect(log.some((o) => o[0] === 'call.update' && o[1] === customerSid && o[2].status)).toBe(false);
    expect(log.some((o) => o[0] === 'call.update' && o[1] === agentSid && o[2].status === 'completed')).toBe(true);
    const row = await lc(id);
    expect(row.status).toBe('ended');
    expect(row.endReason).toBe('voicemail_drop');
    const tw = await hook(`vm-drop?id=${id}`, { CallSid: customerSid });
    expect(tw.text).toContain(`Hi ${lead.firstName}, Maya from`);
    expect(tw.text).toContain('<Hangup');
    await setSettings({ voicemailDrop: '' });
  });
});

describe('result logged on the lead page', () => {
  it('is tied to the agent’s latest Bliss call with that lead, so the recording is kept', async () => {
    const { id, lead, agentSid } = await outbound();
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'conference-end' });
    await hook(`conf-recording?id=${id}`, { RecordingUrl: 'https://api.twilio.com/rec/RE1', RecordingSid: 'RE' + '1'.repeat(32), RecordingDuration: '42' });
    const r = await (await as(MAYA)).post(`/api/leads/${lead.id}/calls`, { result: 'quoted' });
    expect(r.status).toBe(201);
    const row = (await db.select().from(calls).where(eq(calls.leadId, lead.id)).orderBy(desc(calls.startedAt)).limit(1))[0];
    expect(row.twilioSid).toBe(agentSid);
    expect(row.recordingUrl).toBe('https://api.twilio.com/rec/RE1');
  });
});

describe('carrier says "not in service"', () => {
  it('does not flag the lead as a bad number by itself; it leaves a note for the agent', async () => {
    const maya = await user(MAYA);
    const lead = (await db.select().from(leads).where(and(eq(leads.agentId, maya.id), isNull(leads.lockedById), isNull(leads.badReason))))[0];
    const agentSid = sid();
    const r = await hook('voice', { From: `client:${maya.id}`, CallSid: agentSid, leadId: lead.id });
    const id = roomId(r.text);
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-join', CallSid: agentSid, ConferenceSid: 'CF' + '8'.repeat(32) });
    const dialed = log.filter((o) => o[0] === 'call.create').at(-1)!;
    await hook(`customer-status?id=${id}`, { CallStatus: 'failed', CallSid: dialed[1]!, SipResponseCode: '404' });
    const after = await db.query.leads.findFirst({ where: eq(leads.id, lead.id) });
    expect(after?.badReason).toBeNull();
    expect((await db.select().from(notes).where(eq(notes.leadId, lead.id))).some((n) => n.body.includes('not in service'))).toBe(true);
  });
});

describe('call lock, keypad and answered backstop', () => {
  it('frees the lead when the call ends, even with no result logged', async () => {
    const { id, lead, customerSid } = await outbound();
    expect((await db.query.leads.findFirst({ where: eq(leads.id, lead.id) }))!.lockedById).not.toBeNull();
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: customerSid });
    expect((await lc(id)).status).toBe('ended');
    expect((await db.query.leads.findFirst({ where: eq(leads.id, lead.id) }))!.lockedById).toBeNull();
  });

  it('releases old locks with no call behind them, keeps live ones', async () => {
    const { releaseStaleLocks } = await import('../src/integrations/callflow.js');
    const maya = await user(MAYA);
    const [stale, fresh] = (await db.select().from(leads).where(and(eq(leads.agentId, maya.id), isNull(leads.lockedById)))).slice(0, 2);
    await db.update(leads).set({ lockedById: maya.id, lockedAt: new Date(Date.now() - 3600_000) }).where(eq(leads.id, stale.id));
    await db.update(leads).set({ lockedById: maya.id, lockedAt: new Date() }).where(eq(leads.id, fresh.id));
    await releaseStaleLocks();
    expect((await db.query.leads.findFirst({ where: eq(leads.id, stale.id) }))!.lockedById).toBeNull();
    expect((await db.query.leads.findFirst({ where: eq(leads.id, fresh.id) }))!.lockedById).toBe(maya.id);
    await db.update(leads).set({ lockedById: null, lockedAt: null }).where(eq(leads.id, fresh.id));
  });

  it('marks the call connected when the customer joins, even if the "answered" notice is lost', async () => {
    const maya = await user(MAYA);
    const lead = (await db.select().from(leads).where(and(eq(leads.agentId, maya.id), isNull(leads.lockedById))))[0];
    const agentSid = sid();
    const id = roomId((await hook('voice', { From: `client:${maya.id}`, CallSid: agentSid, leadId: lead.id })).text);
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-join', CallSid: agentSid, ConferenceSid: 'CF' + '8'.repeat(32) });
    const cust = log.find((o) => o[0] === 'call.create')![1]!;
    await hook(`customer-join?id=${id}`, { CallSid: cust });
    expect((await lc(id)).status).toBe('active');
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: cust });
  });

  it('sends real key presses on the customer side, and the call carries on', async () => {
    const { id, agentSid, customerSid } = await outbound();
    const a = await as(MAYA);
    expect((await a.post(`/api/calls/live/${id}/digits`, { digits: '1#' })).status).toBe(200);
    const op = log.find((o) => o[0] === 'call.update' && o[1] === customerSid)!;
    const tw = String(op[2].twiml);
    expect(tw).toContain('<Play digits="1#"');
    expect(tw.indexOf('<Play')).toBeLessThan(tw.indexOf('<Conference')); // tones first, then back into the room
    expect(roomId(tw)).toBe(id);
    // Stepping out to play the tones is not a hang-up.
    legStatus.set(customerSid, 'in-progress');
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: customerSid });
    expect((await lc(id)).status).toBe('active');
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-join', CallSid: customerSid });
    expect((await lc(id)).status).toBe('active');
    expect((await a.post(`/api/calls/live/${id}/digits`, { digits: 'abc' })).status).toBe(400);
    // They really hang up right after a key press: the call ends.
    await hook(`customer-status?id=${id}`, { CallStatus: 'completed', CallSid: customerSid });
    expect((await lc(id)).status).toBe('ended');
    expect(agentSid).toBeTruthy();
  });

  it('ends the call when they hang up right after a key press, even if only the room reports it', async () => {
    const { id, customerSid } = await outbound();
    expect((await (await as(MAYA)).post(`/api/calls/live/${id}/digits`, { digits: '2' })).status).toBe(200);
    legStatus.set(customerSid, 'completed');
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: customerSid });
    expect((await lc(id)).status).toBe('ended');
  });
});

describe('calls where the customer was never dialled', () => {
  it('closes them after 1 minute, hangs up the agent leg and unlocks the lead', async () => {
    const maya = await user(MAYA);
    const [lead] = await db.select().from(leads).where(eq(leads.agencyId, maya.agencyId)).limit(1);
    await db.update(leads).set({ lockedById: maya.id, lockedAt: new Date(Date.now() - 20 * 60e3) }).where(eq(leads.id, lead.id));
    const agentSid = sid();
    await db.insert(liveCalls).values({ agencyId: maya.agencyId, direction: 'out', status: 'ringing', agentId: maya.id, agentCallSid: agentSid, logCallSid: agentSid, customerNumber: '+14155550190', leadId: lead.id });
    const row = await latestLive();
    await db.execute(sql`update live_calls set created_at = now() - interval 2 minute where id = ${row.id}`);
    expect(await endPhantomCalls()).toBeGreaterThanOrEqual(1);
    expect(await lc(row.id)).toMatchObject({ status: 'ended', endReason: 'stale' });
    expect(log.some((o) => o[0] === 'call.update' && o[1] === agentSid && o[2].status === 'completed')).toBe(true);
    expect((await db.query.leads.findFirst({ where: eq(leads.id, lead.id) }))!.lockedById).toBeNull();
  });
});

describe('missed callers nobody was assigned to', () => {
  it('gets the new caller lead an agent from the round robin', async () => {
    const maya = await user(MAYA);
    await setSettings({ missedCallTextOn: true });
    const caller = '+14155550288';
    await missedText(maya.agencyId, null, caller);
    const lead = (await db.select().from(leads).where(eq(leads.phone, caller)))[0];
    expect(lead.source).toBe('Inbound call');
    expect(lead.agentId).not.toBeNull();
    const n = await db.select().from(notes).where(eq(notes.leadId, lead.id));
    expect(n.some((x) => x.body.includes('(round robin)'))).toBe(true);
  });
});

describe('dialling the customer always happens, exactly once', () => {
  async function startCall() {
    const maya = await user(MAYA);
    const lead = (await db.select().from(leads).where(and(eq(leads.agentId, maya.id), isNull(leads.lockedById))))[0];
    const agentSid = sid();
    const r = await hook('voice', { From: `client:${maya.id}`, CallSid: agentSid, leadId: lead.id });
    return { id: roomId(r.text), agentSid, lead };
  }
  const dials = () => log.filter((o) => o[0] === 'call.create').length;

  it('dials once even when Twilio sends the "agent joined" notice twice', async () => {
    const { id, agentSid, lead } = await startCall();
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-join', CallSid: agentSid });
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-join', CallSid: agentSid });
    expect(dials()).toBe(1);
    expect((await lc(id)).customerCallSid).toMatch(/^CA/);
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: agentSid });
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, lead.id));
  });

  it('dials straight away, without waiting for the "agent joined" notice, and never twice', async () => {
    const { id, agentSid, lead } = await startCall();
    await expect.poll(dials, { timeout: 1000 }).toBe(1);
    legStatus.set(agentSid, 'in-progress');
    await new Promise((r) => setTimeout(r, 3600));
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-join', CallSid: agentSid });
    expect(dials()).toBe(1);
    expect((await lc(id)).status).toBe('ringing');
    await hook(`conf-events?id=${id}`, { StatusCallbackEvent: 'participant-leave', CallSid: agentSid });
    await db.update(leads).set({ lockedById: null }).where(eq(leads.id, lead.id));
  });

  it('stops ringing the customer when the agent never made it into the call', async () => {
    const { id, agentSid } = await startCall();
    legStatus.set(agentSid, 'completed');
    await new Promise((r) => setTimeout(r, 3600));
    const c = await lc(id);
    expect(c.status).toBe('ended');
    expect(log.some((o) => o[0] === 'call.update' && o[1] === c.customerCallSid && o[2].status === 'completed')).toBe(true);
  });
});
