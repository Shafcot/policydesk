// Trust Hub registrations against a fake Twilio: drafts first, submitted only when Twilio's check passes.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { setTwilioClientForTests } from '../src/integrations/twilio.js';
import { registerTrust } from '../src/integrations/trusthub.js';

let ops: string[] = [];
let evalStatus = 'compliant';
let products: { sid: string; policySid: string; status: string; friendlyName: string }[] = [];
const list = (arr: () => unknown[]) => ({ list: async () => arr(), create: async (v: Record<string, unknown>) => { ops.push(`create ${JSON.stringify(v)}`); return { sid: 'X' + ops.length, ...v }; } });
const fake = {
  trusthub: { v1: {
    customerProfiles: Object.assign((sid: string) => ({ customerProfilesChannelEndpointAssignment: list(() => [{ channelEndpointSid: 'PN1' }]) }), { list: async () => [{ sid: 'BU1', status: 'twilio-approved', friendlyName: 'Kriener Agency', email: 'owner@example.com' }] }),
    policies: { list: async () => [{ sid: 'RN7a97559effdf62d00f4298208492a5ea', friendlyName: 'SHAKEN/STIR' }, { sid: 'RNf3db3cd1fe25fcfd3c3ded065c8fea53', friendlyName: 'CNAM Trust Product' }] },
    endUsers: Object.assign((_s: string) => ({ update: async () => ({}) }), { create: async (v: Record<string, unknown>) => { ops.push(`enduser ${JSON.stringify(v)}`); return { sid: 'IT1' }; } }),
    trustProducts: Object.assign((sid: string) => ({
      trustProductsEntityAssignments: Object.assign((_s: string) => ({ remove: async () => true }), list(() => [])),
      trustProductsChannelEndpointAssignment: list(() => []),
      trustProductsEvaluations: { create: async () => ({ status: evalStatus, results: [] }) },
      update: async (v: { status: string }) => { ops.push(`submit ${sid}`); return { status: v.status }; },
    }), {
      list: async () => products,
      create: async (v: { policySid: string; friendlyName: string }) => { ops.push(`product ${v.policySid}`); const p = { sid: 'BUp' + products.length, status: 'draft', ...v }; products.push(p); return p; },
    }),
  } },
};

beforeEach(() => { ops = []; products = []; evalStatus = 'compliant'; setTwilioClientForTests(fake as never); });
afterAll(() => setTwilioClientForTests(null));

describe('trust hub', () => {
  it('prepares SHAKEN/STIR, adds missing numbers to the profile, and submits only when asked', async () => {
    const r = await registerTrust('shaken', ['PN1', 'PN2'], { submit: false });
    expect(r.status).toBe('draft');
    expect(ops.some((o) => o.includes('"channelEndpointSid":"PN2"'))).toBe(true);
    expect(ops.some((o) => o.startsWith('submit'))).toBe(false);
    const s = await registerTrust('shaken', ['PN1', 'PN2'], { submit: true });
    expect(s.status).toBe('pending-review');
    expect(ops.filter((o) => o.startsWith('product')).length).toBe(1); // reused the draft
  });
  it('never submits when Twilio’s check fails', async () => {
    evalStatus = 'noncompliant';
    const r = await registerTrust('cnam', ['PN1'], { submit: true, displayName: 'Farmers Ins' });
    expect(r.status).toBe('draft');
    expect(ops.some((o) => o.startsWith('submit'))).toBe(false);
    expect(ops.some((o) => o.includes('Farmers Ins'))).toBe(true);
  });
  it('leaves one already in review alone', async () => {
    products = [{ sid: 'BUx', policySid: 'RN7a97559effdf62d00f4298208492a5ea', status: 'pending-review', friendlyName: 'x' }];
    const r = await registerTrust('shaken', ['PN1'], { submit: true });
    expect(r.status).toBe('pending-review');
    expect(ops.length).toBe(0);
  });
  it('adds missing numbers to an already approved registration (only when told to)', async () => {
    products = [{ sid: 'BUok', policySid: 'RN7a97559effdf62d00f4298208492a5ea', status: 'twilio-approved', friendlyName: 'x' }];
    const dry = await registerTrust('shaken', ['PN1', 'PN2'], { submit: false });
    expect(dry.steps.some((x) => x.includes('would add PN2'))).toBe(true);
    expect(ops.length).toBe(0);
    const r = await registerTrust('shaken', ['PN1', 'PN2'], { submit: true });
    expect(r.status).toBe('twilio-approved');
    expect(ops.filter((o) => o.includes('"channelEndpointSid":"PN2"')).length).toBe(2); // profile + registration
    expect(ops.some((o) => o.startsWith('product') || o.startsWith('submit'))).toBe(false);
  });
});
