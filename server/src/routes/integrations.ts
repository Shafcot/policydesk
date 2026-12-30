// Signed-in endpoints for integrations: status, browser-calling token, recordings, push registration.
import { Router } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client.js';
import { calls, deviceTokens, leads, messages, users, voicemails } from '../db/schema.js';
import { ah, badRequest, notFound } from '../lib/http.js';
import { requireAdmin, type AuthedRequest } from '../middleware/auth.js';
import { integrationStatus, cfg, enabled, rawSetting, sourceOf } from '../integrations/settings.js';
import { GROUPS, fieldDef, saveIntegrationSettings } from '../integrations/store.js';
import { openai, sendEmail } from '../integrations/providers.js';
import { twilioClient } from '../integrations/twilio.js';
import { testOutlook } from '../integrations/outlook.js';
import { testRingCentralKeys } from '../integrations/ringcentral.js';
import { testGhl } from '../integrations/ghl.js';
import { cert, deleteApp, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { signPath, verifyPath, readOpenToken, readUnsubToken } from '../integrations/signed.js';
import { fetchRecording, fetchTwilioMedia, voiceToken } from '../integrations/twilio.js';
import { getVisibleLead } from '../services/scope.js';
import { stopRuns } from '../services/automation.js';
import { ensureLeadgenSubscription, facebookCatchup, fbHealth } from '../integrations/facebookCatchup.js';
import { env } from '../config.js';
import { DriveError, completeDriveConnect, disconnectDrive, driveAuthorizeUrl, driveBackupRunning, gdriveRedirectUri, lastDriveBackup, readDriveState, runDriveBackup } from '../integrations/gdrive.js';
import { randomBytes } from 'node:crypto';

export const integrationsRouter = Router();

integrationsRouter.get('/integrations/status', ah<AuthedRequest>(async (req, res) => {
  const st = integrationStatus();
  // Texting works when either Twilio texting or RingCentral is connected (RingCentral texts go from the agent's own number).
  const sms = st.sms || st.ringcentral || enabled.ghl();
  if (req.user.role !== 'admin') return res.json({ voice: st.voice, sms, email: st.email, push: st.push, ringcentral: st.ringcentral });
  const api = cfg.publicApiUrl() || `${req.protocol}://${req.get('host')}`; // falls back to the address this page was loaded from
  res.json({ ...st, sms, webhooks: {
    ringcentralRedirect: `${api}/api/ringcentral/callback`, ringcentralTexts: `${api}/webhooks/ringcentral`,
    twilioVoiceApp: `${api}/webhooks/twilio/voice`, twilioInbound: `${api}/webhooks/twilio/inbound`, twilioSms: `${api}/webhooks/twilio/sms`,
    sendgridInbound: `${api}/webhooks/sendgrid/inbound?key=<SENDGRID_INBOUND_KEY>`, ghlReplies: `${api}/webhooks/ghl?key=<GHL_INBOUND_KEY>`, facebook: `${api}/webhooks/facebook`, googleAds: `${api}/webhooks/google-ads`, leads: `${api}/webhooks/leads/<source key>`,
  } });
}));

/** Browser calling token (Twilio Voice SDK). 404 when calling is not connected, so the dialer stays in manual mode. */
integrationsRouter.get('/voice/token', ah<AuthedRequest>(async (req, res) => {
  if (!enabled.voice()) throw notFound('Calling is not connected yet');
  res.json({ token: voiceToken(req.user.id), identity: req.user.id });
}));

/** Permanent signed link to the recording (no sign-in needed to play it, so it can be shared). */
integrationsRouter.get('/calls/:id/recording-url', ah<AuthedRequest>(async (req, res) => {
  const call = await db.query.calls.findFirst({ where: eq(calls.id, String(req.params.id)) });
  if (!call?.recordingUrl) throw notFound('No recording for this call');
  await getVisibleLead(req.user, call.leadId); // same visibility rules as the lead
  res.json({ url: signPath(`/media/recordings/${call.id}`, 0) });
}));

integrationsRouter.post('/push/register', ah<AuthedRequest>(async (req, res) => {
  const { token } = z.object({ token: z.string().min(20).max(4096) }).parse(req.body);
  await db.insert(deviceTokens).values({ token, userId: req.user.id }).onDuplicateKeyUpdate({ set: { userId: req.user.id } });
  res.json({ ok: true });
}));
integrationsRouter.delete('/push/register', ah<AuthedRequest>(async (req, res) => {
  const { token } = z.object({ token: z.string() }).parse(req.body);
  await db.delete(deviceTokens).where(and(eq(deviceTokens.token, token), eq(deviceTokens.userId, req.user.id)));
  res.json({ ok: true });
}));

/** Media + unsubscribe (no sign-in; protected by signatures). Mounted at the app root. */
export const mediaRouter = Router();
mediaRouter.get('/media/recordings/:id', ah(async (req, res) => {
  const path = `/media/recordings/${req.params.id}`;
  if (!verifyPath(path, String(req.query.exp ?? ''), String(req.query.sig ?? ''))) return res.sendStatus(403);
  const call = await db.query.calls.findFirst({ where: eq(calls.id, String(req.params.id)) });
  if (!call?.recordingUrl) return res.sendStatus(404);
  const r = await fetchRecording(call.recordingUrl).catch(() => null);
  if (!r?.ok) return res.status(502).type('text/plain').send('Recording is not available right now');
  res.setHeader('content-type', /^audio\//.test(r.headers.get('content-type') ?? '') ? r.headers.get('content-type')! : 'audio/mpeg');
  res.setHeader('cache-control', 'private, max-age=3600');
  res.send(Buffer.from(await r.arrayBuffer()));
}));
/** A picture or file a customer texted in (signed link, like recordings). */
mediaRouter.get('/media/mms/:id/:n', ah(async (req, res) => {
  const path = `/media/mms/${req.params.id}/${req.params.n}`;
  if (!verifyPath(path, String(req.query.exp ?? ''), String(req.query.sig ?? ''))) return res.sendStatus(403);
  const msg = await db.query.messages.findFirst({ where: eq(messages.id, String(req.params.id)) });
  let item: { url?: string; type?: string } | undefined;
  try { item = (JSON.parse(msg?.media ?? '[]') as { url?: string; type?: string }[])[Number(req.params.n)]; } catch { item = undefined; }
  if (!item?.url || !/^https:\/\/api\.twilio\.com\//.test(item.url)) return res.sendStatus(404);
  const r = await fetchTwilioMedia(item.url).catch(() => null);
  if (!r?.ok) return res.status(502).type('text/plain').send('This attachment is not available right now');
  const type = r.headers.get('content-type') || item.type || 'application/octet-stream';
  const ext = (type.split('/')[1] ?? 'bin').split(';')[0].replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
  // Only plain pictures, PDFs, audio and video open in the browser; anything else (e.g. SVG/HTML) downloads, so it can't run on our site.
  const safe = /^(image\/(jpe?g|png|gif|webp|heic|heif|bmp)|application\/pdf|audio\/[\w.+-]+|video\/[\w.+-]+)$/i.test(type.split(';')[0].trim());
  res.setHeader('content-type', safe ? type : 'application/octet-stream');
  res.setHeader('content-disposition', `${safe ? 'inline' : 'attachment'}; filename="attachment-${Number(req.params.n) + 1}.${ext}"`);
  if (!safe) res.setHeader('content-security-policy', "default-src 'none'; sandbox");
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cache-control', 'private, max-age=3600');
  res.send(Buffer.from(await r.arrayBuffer()));
}));
/** Voicemail audio (signed link, like call recordings). */
mediaRouter.get('/media/voicemails/:id', ah(async (req, res) => {
  const path = `/media/voicemails/${req.params.id}`;
  if (!verifyPath(path, String(req.query.exp ?? ''), String(req.query.sig ?? ''))) return res.sendStatus(403);
  const vm = await db.query.voicemails.findFirst({ where: eq(voicemails.id, String(req.params.id)) });
  if (!vm) return res.sendStatus(404);
  const r = await fetchRecording(vm.recordingUrl).catch(() => null);
  if (!r?.ok) return res.status(502).type('text/plain').send('Voicemail is not available right now');
  res.setHeader('content-type', 'audio/mpeg');
  res.setHeader('cache-control', 'private, max-age=3600');
  res.send(Buffer.from(await r.arrayBuffer()));
}));
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
/** Email open tracking: records the first open, always answers with a 1×1 transparent image. */
mediaRouter.get('/api/public/o/:token.gif', ah(async (req, res) => {
  const id = readOpenToken(String(req.params.token));
  if (id) await db.update(messages).set({ openedAt: new Date() }).where(and(eq(messages.id, id), isNull(messages.openedAt))).catch(() => undefined);
  res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0' }).send(PIXEL);
}));

mediaRouter.get('/api/public/unsubscribe/:token', ah(async (req, res) => {
  const t = readUnsubToken(String(req.params.token));
  let leadId: string | null = null;
  if (t?.kind === 'lead') leadId = t.id;
  if (t?.kind === 'customer') leadId = (await db.query.customers.findFirst({ where: (c, { eq }) => eq(c.id, t.id) }))?.leadId ?? null;
  if (leadId) { await db.update(leads).set({ optOut: true }).where(eq(leads.id, leadId)); await stopRuns(db, leadId, 'opt_out'); }
  res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width"><title>Unsubscribed</title><body style="font-family:system-ui;max-width:480px;margin:15vh auto;padding:0 16px"><h2>You’re unsubscribed</h2><p>${t ? 'You won’t receive any more messages from us.' : 'This link is not valid.'}</p></body>`);
}));

/* ---------- API keys (Settings → Integrations) ---------- */

const GROUP_ON: Record<string, () => boolean> = {
  general: () => !!cfg.publicApiUrl(), twilio: () => enabled.voice() || enabled.sms(), sendgrid: enabled.email, openai: enabled.ai,
  firebase: () => enabled.push() && !!cfg.firebaseWeb().apiKey, facebook: enabled.facebook, google: enabled.googleAds, microsoft: enabled.outlook,
  ringcentral: () => !!(cfg.ringcentral().clientId && cfg.ringcentral().clientSecret),
  ghl: enabled.ghl, metaads: enabled.metaAds, gdrive: enabled.gdrive, hostmail: () => cfg.hostMail().on && !!cfg.hostMail().from,
};
/** Not used by this agency: kept working if keys exist, but not listed in Settings → Integrations. */
const HIDDEN_GROUPS = new Set(['ringcentral', 'hostmail', 'microsoft', 'google', 'openai']);
const mask = (v: string) => (v.length <= 8 ? '••••' : `••••${v.slice(-4)}`);

/** Every key with where its value comes from. Secrets are never sent back, only the last 4 characters. */
integrationsRouter.get('/admin/integrations/keys', requireAdmin, ah<AuthedRequest>(async (_req, res) => {
  res.json({
    publicApiUrl: cfg.publicApiUrl(),
    groups: GROUPS.filter((g) => !HIDDEN_GROUPS.has(g.id)).map((g) => ({
      ...g, connected: GROUP_ON[g.id]?.() ?? false,
      fields: g.fields.filter((f) => !f.hidden).map((f) => { const v = rawSetting(f.key); return { ...f, source: sourceOf(f.key), value: f.secret ? null : v, preview: f.secret && v ? mask(v) : null }; }),
    })),
  });
}));

const CHECKS: Record<string, [RegExp, string]> = {
  PUBLIC_API_URL: [/^https:\/\/[^\s/]+(\/.*)?$/, 'The public address must start with https://'],
  TWILIO_ACCOUNT_SID: [/^AC[0-9a-f]{32}$/i, 'The Account SID starts with AC and has 34 characters'],
  TWILIO_AUTH_TOKEN: [/^[0-9a-f]{32}$/i, 'The Auth Token has 32 characters'],
  TWILIO_API_KEY: [/^SK[0-9a-f]{32}$/i, 'The API key SID starts with SK'],
  TWILIO_TWIML_APP_SID: [/^AP[0-9a-f]{32}$/i, 'The TwiML App SID starts with AP'],
  TWILIO_MESSAGING_SERVICE_SID: [/^MG[0-9a-f]{32}$/i, 'The Messaging Service SID starts with MG'],
  TWILIO_CALLER_ID: [/^\+[1-9]\d{7,14}$/, 'Enter the caller ID like +15125550100'],
  SENDGRID_API_KEY: [/^SG\./, 'SendGrid API keys start with SG.'],
  SENDGRID_FROM_EMAIL: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter a valid From email'],
  SENDGRID_INBOUND_DOMAIN: [/^[a-z0-9.-]+\.[a-z]{2,}$/i, 'Enter the reply domain without https://, e.g. reply.youragency.com'],
};

integrationsRouter.put('/admin/integrations/keys', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const { values } = z.object({ values: z.record(z.string(), z.string().max(20000).nullable()) }).parse(req.body);
  for (const [k, v] of Object.entries(values)) {
    if (!fieldDef(k) || fieldDef(k)?.hidden) throw badRequest(`Unknown setting ${k}`);
    if (k === 'GOOGLE_DRIVE_KEEP' && v && v.trim() && !/^\d{1,3}$/.test(v.trim())) throw badRequest('Backups to keep must be a number, e.g. 30');
    if (v === null || !v.trim()) continue;
    const check = CHECKS[k];
    if (check && !check[0].test(v.trim())) throw badRequest(check[1]);
    if (k === 'FIREBASE_SERVICE_ACCOUNT_JSON') {
      try { const j = JSON.parse(v); if (!j.private_key || !j.client_email) throw new Error(); } catch { throw badRequest('Paste the whole service account JSON file (it contains "private_key" and "client_email")'); }
    }
  }
  await saveIntegrationSettings(values);
  res.json({ ok: true, status: integrationStatus() });
}));

/* ---------- Google Drive backups ---------- */

integrationsRouter.get('/admin/backups/drive', requireAdmin, ah<AuthedRequest>(async (_req, res) => {
  const d = cfg.gdrive();
  res.json({ appReady: enabled.gdriveApp(), connected: enabled.gdrive(), email: d.email || null, keep: d.keep, redirectUri: gdriveRedirectUri(), running: driveBackupRunning(), last: lastDriveBackup() });
}));
integrationsRouter.post('/admin/backups/drive/connect', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  if (!enabled.gdriveApp()) throw badRequest('Add and save the Google Client ID and Client secret first.');
  res.json({ url: driveAuthorizeUrl(req.user.id) });
}));
integrationsRouter.delete('/admin/backups/drive', requireAdmin, ah<AuthedRequest>(async (_req, res) => {
  await disconnectDrive();
  res.json({ ok: true });
}));
/** Starts a backup now; it runs in the background (the page checks back for the result). */
integrationsRouter.post('/admin/backups/drive/run', requireAdmin, ah<AuthedRequest>(async (_req, res) => {
  if (!enabled.gdrive()) throw badRequest('Connect Google Drive first.');
  if (driveBackupRunning()) throw badRequest('A backup is already running.');
  void runDriveBackup().catch(() => undefined);
  res.json({ started: true });
}));

/** Google sends the admin back here after they allow access; the small page closes its own popup. */
mediaRouter.get('/api/gdrive/callback', ah(async (req, res) => {
  const nonce = randomBytes(16).toString('base64');
  res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'`);
  const page = (ok: boolean, msg: string) => res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Google Drive</title><body style="font-family:system-ui;max-width:460px;margin:15vh auto;padding:0 16px;color:#0F2347"><h2>${ok ? 'Google Drive connected' : 'Google Drive wasn’t connected'}</h2><p>${msg.replace(/[<>&]/g, '')}</p><p>You can close this window.</p><script nonce="${nonce}">try{window.opener&&window.opener.postMessage({type:'gdrive-connected',ok:${ok}},location.origin)}catch(e){}setTimeout(function(){window.close()},${ok ? 1500 : 8000})</script></body>`);
  if (req.query.error) return page(false, String(req.query.error) === 'access_denied' ? 'Access was not allowed.' : String(req.query.error));
  const userId = readDriveState(String(req.query.state ?? ''));
  const admin = userId ? await db.query.users.findFirst({ where: eq(users.id, userId) }) : null;
  if (!admin || admin.role !== 'admin' || !admin.active || !req.query.code) return page(false, 'This link expired. Start again from Settings → Integrations.');
  try {
    const r = await completeDriveConnect(String(req.query.code));
    page(true, `Backups will be saved every night to the “Bliss ERP backups” folder${r.email ? ` in ${r.email}` : ''}.`);
  } catch (e) { page(false, e instanceof DriveError ? e.message : 'Something went wrong'); }
}));

/** Checks the saved keys against the provider. */
integrationsRouter.post('/admin/integrations/test/:group', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const g = String(req.params.group);
  const ok = (message: string) => res.json({ ok: true, message });
  const fail = (message: string) => res.json({ ok: false, message });
  try {
    if (g === 'twilio') {
      const t = cfg.twilio();
      if (!t.accountSid || !t.authToken) return fail('Add the Account SID and Auth Token first.');
      const acct = await twilioClient().api.v2010.accounts(t.accountSid).fetch();
      const missing = [!t.apiKey && 'API key', !t.apiSecret && 'API key secret', !t.twimlAppSid && 'TwiML App'].filter(Boolean);
      return ok(`Connected to "${acct.friendlyName}" (${acct.status}${acct.type === 'Trial' ? ', trial account' : ''}).${missing.length ? ` Browser calling still needs: ${missing.join(', ')}. Use "Set up calling".` : ''}${!t.messagingServiceSid && !t.callerId ? ' Texting needs a Messaging Service SID or default caller ID.' : ''}`);
    }
    if (g === 'gdrive') {
      const d = cfg.gdrive();
      if (!d.clientId || !d.clientSecret) return fail('Add the Client ID and Client secret first.');
      // A made-up code: Google answers invalid_grant when the app keys are right, invalid_client when they're wrong.
      const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: d.clientId, client_secret: d.clientSecret, code: 'bliss-key-check', grant_type: 'authorization_code', redirect_uri: gdriveRedirectUri() }) });
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      if (j.error === 'invalid_client' || j.error === 'unauthorized_client') return fail('Google rejected the Client ID or Client secret.');
      if (!enabled.gdrive()) return ok(`Google accepted the keys. Make sure this redirect address is on the OAuth client: ${gdriveRedirectUri()}. Then click Connect Google Drive.`);
      const last = lastDriveBackup();
      return ok(`Connected to ${d.email || 'Google Drive'}.${last ? ` Last backup: ${last.ok ? 'saved' : 'failed'} ${new Date(last.at).toUTCString()}.` : ' The first backup runs tonight, or click Back up now.'}`);
    }
    if (g === 'sendgrid') {
      const s = cfg.sendgrid();
      if (!s.apiKey) return fail('Add the API key first.');
      const r = await fetch('https://api.sendgrid.com/v3/scopes', { headers: { authorization: `Bearer ${s.apiKey}` } });
      if (r.status === 401 || r.status === 403) return fail('SendGrid rejected the API key.');
      const scopes = ((await r.json()) as { scopes?: string[] }).scopes ?? [];
      if (!scopes.includes('mail.send')) return fail('This API key does not have Mail Send permission.');
      return ok(`API key works and can send mail.${s.from ? '' : ' Add a From email to start sending.'}`);
    }
    if (g === 'hostmail') {
      const h = cfg.hostMail();
      if (!h.on) return fail('Type hosting in "Send email with" and save first.');
      if (!h.from) return fail('Add the From email first.');
      const to = typeof req.body?.to === 'string' && req.body.to.includes('@') ? req.body.to.trim() : req.user.email;
      await sendEmail({ to, subject: 'Bliss test email', text: `This is a test email from Bliss, sent through your hosting server.\n\nIf you can read this, email sending works.`, replyTo: req.user.email, fromName: h.fromName || undefined });
      return ok(`Test email handed to the server for ${to}. Check that inbox (and spam) in a minute.`);
    }
    if (g === 'openai') {
      if (!cfg.openai().apiKey) return fail('Add the API key first.');
      await openai().models.retrieve(cfg.openai().chatModel);
      return ok(`API key works (model ${cfg.openai().chatModel} available).`);
    }
    if (g === 'firebase') {
      const sa = cfg.firebase().serviceAccount;
      if (!sa) return fail('Add the service account JSON first.');
      const app = initializeApp({ credential: cert(JSON.parse(sa)) }, `test-${Date.now()}`);
      try { await getMessaging(app).send({ topic: 'connection-test', notification: { title: 'test' } }, true); } finally { await deleteApp(app); }
      const w = cfg.firebaseWeb();
      return ok(`Service account works.${w.apiKey && w.projectId && w.messagingSenderId && w.appId && w.vapidKey ? '' : ' Fill in all the web app fields so browsers can turn on push.'}`);
    }
    if (g === 'facebook') {
      const f = cfg.facebook();
      if (!f.pageToken) return fail('Add the Page access token first.');
      const r = await fetch(`https://graph.facebook.com/${f.graphVersion}/me?fields=name&access_token=${encodeURIComponent(f.pageToken)}`);
      const j = (await r.json()) as { name?: string; error?: { message: string } };
      return j.name ? ok(`Page token works for "${j.name}".`) : fail(j.error?.message ?? 'Facebook rejected the token.');
    }
    if (g === 'metaads') {
      const f = cfg.facebook();
      if (!f.adAccountId) return fail('Add the ad account ID first.');
      if (!f.adsToken && !f.pageToken) return fail('Add the access token first.');
      const r = await fetch(`https://graph.facebook.com/${f.graphVersion}/act_${f.adAccountId}?fields=name,currency,timezone_name,account_status&access_token=${encodeURIComponent(f.adsToken || f.pageToken)}`);
      const j = (await r.json()) as { name?: string; currency?: string; timezone_name?: string; error?: { message: string } };
      if (!j.name) return fail(j.error?.message ?? 'Meta rejected the token or ad account.');
      const { metaSyncSoon } = await import('../integrations/metaAds.js'); metaSyncSoon();
      return ok(`Connected to ad account "${j.name}" (${j.currency}, ${j.timezone_name}). Results appear on the Meta Ads page within a few minutes.`);
    }
    if (g === 'microsoft') {
      if (!enabled.outlook()) return fail('Fill in all three Microsoft fields first.');
      return ok(await testOutlook(req.user.calendarEmail || req.user.email));
    }
    if (g === 'ringcentral') return ok(await testRingCentralKeys());
    if (g === 'ghl') return ok(await testGhl());
    return fail('There is nothing to test for this one. It works once saved.');
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}));

/** Creates the Twilio API key and TwiML App for browser calling, using the saved Account SID + Auth Token. */
integrationsRouter.post('/admin/integrations/twilio/setup', requireAdmin, ah<AuthedRequest>(async (_req, res) => {
  const t = cfg.twilio();
  const base = cfg.publicApiUrl();
  if (!t.accountSid || !t.authToken) throw badRequest('Save the Twilio Account SID and Auth Token first.');
  if (!/^https:\/\//.test(base)) throw badRequest('The app needs a public https:// address first (App address section).');
  const c = twilioClient();
  const voiceUrl = `${base}/webhooks/twilio/voice`;
  const values: Record<string, string> = {};
  if (t.twimlAppSid) {
    try { await c.applications(t.twimlAppSid).update({ voiceUrl, voiceMethod: 'POST' }); } catch { values.TWILIO_TWIML_APP_SID = ''; }
  }
  if (!t.twimlAppSid || values.TWILIO_TWIML_APP_SID === '') {
    const app = await c.applications.create({ friendlyName: 'CRM browser calling', voiceUrl, voiceMethod: 'POST' });
    values.TWILIO_TWIML_APP_SID = app.sid;
  }
  if (!t.apiKey || !t.apiSecret) {
    const key = await c.newKeys.create({ friendlyName: 'CRM browser calling' });
    values.TWILIO_API_KEY = key.sid; values.TWILIO_API_SECRET = key.secret;
  }
  await saveIntegrationSettings(values);
  res.json({ ok: true, voice: enabled.voice(), message: 'Browser calling is set up. Reload the page to start calling from the browser.' });
}));

/** Firebase web config for the browser (public values). */
integrationsRouter.get('/integrations/push-config', ah<AuthedRequest>(async (_req, res) => {
  const w = cfg.firebaseWeb();
  res.json(enabled.push() && w.apiKey && w.projectId && w.messagingSenderId && w.appId && w.vapidKey ? w : null);
}));

/** Facebook lead safety net: connection health, and "catch up now" (adds any Facebook leads Bliss doesn't have since a date). */
integrationsRouter.get('/admin/facebook/health', requireAdmin, ah(async (_req, res) => { res.json(fbHealth); }));
integrationsRouter.post('/admin/facebook/catchup', requireAdmin, ah<AuthedRequest>(async (req, res) => {
  const b = z.object({ since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
  if (!enabled.facebook()) throw badRequest('Facebook is not set up');
  const since = new Date(`${b.since}T00:00:00Z`);
  const r = await facebookCatchup(req.user.agencyId, since);
  const subs = await ensureLeadgenSubscription().catch((e) => [{ page: '?', subscribed: false, error: String(e) }]);
  res.json({ ...r, subscription: subs });
}));
