// Twilio Trust Hub registrations for the agency's numbers: SHAKEN/STIR (calls show as verified) and CNAM (caller name).
// Uses the agency's approved business profile. Drafts are prepared first and checked by Twilio's own evaluation;
// a registration is only sent for review when that check passes.
import { twilioClient } from './twilio.js';

export type TrustKind = 'shaken' | 'cnam';
const POLICY_NAME: Record<TrustKind, RegExp> = { shaken: /shaken|stir/i, cnam: /cnam/i };
/** Twilio's published policy SIDs (used when the policy's name doesn't say what it is). */
export const POLICY_SID: Record<TrustKind, string> = { shaken: 'RN7a97559effdf62d00f4298208492a5ea', cnam: 'RNf3db3cd1fe25fcfd3c3ded065c8fea53' };
const LABEL: Record<TrustKind, string> = { shaken: 'SHAKEN/STIR', cnam: 'CNAM' };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function businessProfile() {
  const profiles = await twilioClient().trusthub.v1.customerProfiles.list({ limit: 20 });
  return profiles.find((p) => p.status === 'twilio-approved') ?? null;
}

async function policyFor(kind: TrustKind) {
  const all = await twilioClient().trusthub.v1.policies.list({ limit: 100 });
  return all.find((p) => p.sid === POLICY_SID[kind]) ?? all.find((p) => POLICY_NAME[kind].test(p.friendlyName)) ?? { sid: POLICY_SID[kind], friendlyName: LABEL[kind] };
}

/** What is set up today, read-only. */
export async function trustOverview(numberSids: string[]) {
  const c = twilioClient();
  const profile = await businessProfile();
  const products = await c.trusthub.v1.trustProducts.list({ limit: 50 });
  const policies = await c.trusthub.v1.policies.list({ limit: 100 });
  const onProfile = profile ? await c.trusthub.v1.customerProfiles(profile.sid).customerProfilesChannelEndpointAssignment.list({ limit: 500 }) : [];
  const onProfileSet = new Set(onProfile.map((a) => a.channelEndpointSid));
  return {
    profile: profile && { sid: profile.sid, name: profile.friendlyName, status: profile.status, email: profile.email },
    numbersOnProfile: numberSids.filter((s) => onProfileSet.has(s)).length,
    numbers: numberSids.length,
    products: await Promise.all(products.map(async (p) => ({
      sid: p.sid, name: p.friendlyName, status: p.status, policySid: p.policySid,
      policy: policies.find((x) => x.sid === p.policySid)?.friendlyName ?? null,
      kind: p.policySid === POLICY_SID.shaken ? 'shaken' : p.policySid === POLICY_SID.cnam ? 'cnam' : null,
      numbers: (await c.trusthub.v1.trustProducts(p.sid).trustProductsChannelEndpointAssignment.list({ limit: 500 })).length,
      errors: p.errors,
    }))),
    policies: policies.map((p) => ({ sid: p.sid, name: p.friendlyName })),
  };
}

/**
 * Prepares (and, with submit, sends for review) one registration for all the given numbers.
 * Idempotent: reuses an existing draft for the same policy; leaves one that is already in review or approved alone.
 */
export async function registerTrust(kind: TrustKind, numberSids: string[], o: { submit: boolean; displayName?: string }) {
  const c = twilioClient();
  const steps: string[] = [];
  const profile = await businessProfile();
  if (!profile) throw new Error('No approved business profile in Trust Hub');
  const policy = await policyFor(kind);
  if (!policy) throw new Error(`Twilio has no ${LABEL[kind]} policy on this account`);

  // 1. The numbers have to be on the business profile first.
  const onProfile = new Set((await c.trusthub.v1.customerProfiles(profile.sid).customerProfilesChannelEndpointAssignment.list({ limit: 500 })).map((a) => a.channelEndpointSid));
  for (const sid of numberSids.filter((s) => !onProfile.has(s))) {
    if (!o.submit) { steps.push(`would add ${sid} to the business profile`); continue; }
    try { await c.trusthub.v1.customerProfiles(profile.sid).customerProfilesChannelEndpointAssignment.create({ channelEndpointType: 'phone-number', channelEndpointSid: sid }); steps.push(`added ${sid} to the business profile`); } catch (e) { steps.push(`${sid} not added to the business profile: ${errText(e)}`); }
  }

  // 2. The registration itself (a draft until submitted).
  const existing = (await c.trusthub.v1.trustProducts.list({ limit: 50 })).filter((p) => p.policySid === policy.sid);
  const approved = existing.find((p) => p.status === 'twilio-approved');
  if (approved) {
    // Already approved: just make sure every number is on it (numbers can be added to an approved registration).
    const tpA = c.trusthub.v1.trustProducts(approved.sid);
    const have = new Set((await tpA.trustProductsChannelEndpointAssignment.list({ limit: 500 })).map((a) => a.channelEndpointSid));
    for (const sid of numberSids.filter((s) => !have.has(s))) {
      if (!o.submit) { steps.push(`would add ${sid}`); continue; }
      try { await tpA.trustProductsChannelEndpointAssignment.create({ channelEndpointType: 'phone-number', channelEndpointSid: sid }); steps.push(`added ${sid}`); } catch (e) { steps.push(`${sid} not added: ${errText(e)}`); }
    }
    steps.push(`numbers on the approved registration: ${(await tpA.trustProductsChannelEndpointAssignment.list({ limit: 500 })).length}`);
    return { kind, sid: approved.sid, status: approved.status, steps, evaluation: null };
  }
  const live = existing.find((p) => ['pending-review', 'in-review'].includes(p.status));
  if (live) return { kind, sid: live.sid, status: live.status, steps: [...steps, `already ${live.status}; nothing changed`], evaluation: null };
  let product = existing.find((p) => p.status === 'draft');
  if (!product) {
    product = await c.trusthub.v1.trustProducts.create({ friendlyName: `${profile.friendlyName} ${LABEL[kind]}`.slice(0, 64), email: profile.email, policySid: policy.sid });
    steps.push(`created draft ${product.sid}`);
  } else steps.push(`using draft ${product.sid}`);
  const tp = c.trusthub.v1.trustProducts(product.sid);

  const assigned = new Set((await tp.trustProductsEntityAssignments.list({ limit: 50 })).map((a) => a.objectSid));
  if (!assigned.has(profile.sid)) { await tp.trustProductsEntityAssignments.create({ objectSid: profile.sid }); steps.push('attached the business profile'); }

  if (kind === 'cnam') {
    const name = (o.displayName ?? '').trim();
    if (!name || name.length > 15) throw new Error('The caller name must be 1–15 characters');
    // One caller-name entry per registration: update the one already attached, drop any extras.
    const ends = (await tp.trustProductsEntityAssignments.list({ limit: 50 })).filter((a) => a.objectSid.startsWith('IT'));
    if (ends.length) {
      await c.trusthub.v1.endUsers(ends[0].objectSid).update({ attributes: { cnam_display_name: name } });
      for (const extra of ends.slice(1)) await tp.trustProductsEntityAssignments(extra.sid).remove().catch(() => undefined);
      steps.push(`caller name set to "${name}"`);
    } else {
      const eu = await c.trusthub.v1.endUsers.create({ friendlyName: `Caller name ${name}`, type: 'cnam_information', attributes: { cnam_display_name: name } });
      await tp.trustProductsEntityAssignments.create({ objectSid: eu.sid });
      steps.push(`attached caller name "${name}"`);
    }
  }

  const onProduct = new Set((await tp.trustProductsChannelEndpointAssignment.list({ limit: 500 })).map((a) => a.channelEndpointSid));
  for (const sid of numberSids.filter((s) => !onProduct.has(s))) {
    try { await tp.trustProductsChannelEndpointAssignment.create({ channelEndpointType: 'phone-number', channelEndpointSid: sid }); } catch (e) { steps.push(`${sid} not added: ${errText(e)}`); }
  }
  steps.push(`numbers on the registration: ${(await tp.trustProductsChannelEndpointAssignment.list({ limit: 500 })).length}`);

  // 3. Twilio's own completeness check; submit only when it passes.
  const ev = await tp.trustProductsEvaluations.create({ policySid: policy.sid });
  const evaluation = { status: ev.status, results: ev.results };
  if (ev.status !== 'compliant') return { kind, sid: product.sid, status: 'draft', steps: [...steps, 'Twilio check did not pass; not submitted'], evaluation };
  if (!o.submit) return { kind, sid: product.sid, status: 'draft', steps: [...steps, 'Twilio check passed; ready to submit'], evaluation };
  const sent = await tp.update({ status: 'pending-review' });
  steps.push(`submitted for review (${sent.status})`);
  return { kind, sid: product.sid, status: sent.status, steps, evaluation };
}
