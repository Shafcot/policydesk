// Twilio: browser calling (Voice JS SDK), call recording, two-way SMS.
// Docs: Voice JS SDK + TwiML App (outbound from browser), <Dial record>, Messaging Services, webhook signature validation.
import type { NextFunction, Request, Response as ExpressResponse } from 'express';
import twilio from 'twilio';
import { cfg, enabled } from './settings.js';
import { fetchRcRecording, isRcRecording } from './ringcentral.js';

let client: { key: string; c: ReturnType<typeof twilio> } | null = null;
/** REST client; rebuilt when the Account SID or Auth Token changes in Settings → Integrations. */
let testClient: unknown = null;
/** Tests only: replace the Twilio REST client with a fake. */
export const setTwilioClientForTests = (c: unknown) => { testClient = c; };
export function twilioClient() {
  if (testClient) return testClient as ReturnType<typeof twilio>;
  const t = cfg.twilio();
  if (!t.accountSid || !t.authToken) throw new Error('Twilio is not connected. Add the Account SID and Auth Token in Settings → Integrations.');
  const key = `${t.accountSid}:${t.authToken}`;
  if (client?.key !== key) client = { key, c: twilio(t.accountSid, t.authToken) };
  return client.c;
}

/** Access token for the agent's browser (Voice SDK). Identity = user id, so inbound calls can ring that agent. */
export function voiceToken(identity: string, ttlSec = 3600) {
  const t = cfg.twilio();
  const { AccessToken } = twilio.jwt;
  const token = new AccessToken(t.accountSid, t.apiKey, t.apiSecret, { identity, ttl: ttlSec });
  token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: t.twimlAppSid, incomingAllow: true }));
  return token.toJwt();
}

/** Rejects requests that were not signed by Twilio (X-Twilio-Signature over the public URL + form params). */
export function requireTwilioSignature(req: Request, res: ExpressResponse, next: NextFunction) {
  const t = cfg.twilio();
  const url = `${cfg.publicApiUrl()}${req.originalUrl}`;
  const ok = !!t.authToken && twilio.validateRequest(t.authToken, String(req.header('x-twilio-signature') ?? ''), url, req.body ?? {});
  if (!ok) return res.status(403).type('text/plain').send('Invalid Twilio signature');
  next();
}

/**
 * Sends an SMS from `from` (the agent's own Twilio number) when given, else from the Messaging Service (needed for A2P 10DLC)
 * or the default caller ID. With both a number and a service, Twilio sends from that number through the service.
 */
export async function sendSms(to: string, body: string, from?: string | null) {
  const t = cfg.twilio();
  const msg = await twilioClient().messages.create({
    to, body,
    ...(t.messagingServiceSid ? { messagingServiceSid: t.messagingServiceSid } : {}),
    ...(from ? { from } : t.messagingServiceSid ? {} : { from: t.callerId }),
    statusCallback: `${cfg.publicApiUrl()}/webhooks/twilio/sms-status`,
  });
  return { sid: msg.sid, status: msg.status };
}

/** Downloads a recording (Twilio media URLs need account credentials; RingCentral ones the agent's sign-in). */
export async function fetchRecording(url: string): Promise<Response> {
  if (isRcRecording(url)) return fetchRcRecording(url);
  const t = cfg.twilio();
  const mp3 = url.endsWith('.mp3') ? url : `${url}.mp3`;
  return fetch(mp3, { headers: { authorization: `Basic ${Buffer.from(`${t.accountSid}:${t.authToken}`).toString('base64')}` } });
}

/** A picture or file someone texted in (Twilio MMS media), fetched with the account's credentials. */
export async function fetchTwilioMedia(url: string): Promise<Response> {
  const t = cfg.twilio();
  return fetch(url, { redirect: 'follow', headers: { authorization: `Basic ${Buffer.from(`${t.accountSid}:${t.authToken}`).toString('base64')}` } });
}

export const voiceResponse = () => new twilio.twiml.VoiceResponse();
export const messagingResponse = () => new twilio.twiml.MessagingResponse();
export { enabled };
