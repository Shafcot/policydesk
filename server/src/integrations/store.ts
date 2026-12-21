// Provider API keys entered by the Super Admin in Settings → Integrations.
// Stored encrypted (AES-256-GCM) in the database and cached in memory; environment variables are the fallback.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { env } from '../config.js';
import { db } from '../db/client.js';
import { integrationSettings } from '../db/schema.js';

export type Field = { key: string; label: string; secret?: boolean; multiline?: boolean; hint?: string; placeholder?: string; /** Saved by Bliss itself (e.g. after Connect); never shown or typed in. */ hidden?: boolean };
export type Group = { id: string; name: string; about: string; fields: Field[] };

/** Every setting that can be entered in the app. Keys match the environment variable names. */
export const GROUPS: Group[] = [
  { id: 'general', name: 'App address', about: 'The public HTTPS address of this CRM. Providers send calls, texts, emails and leads here. Leave empty to use the address the app is served from.', fields: [
    { key: 'PUBLIC_API_URL', label: 'Public address', placeholder: 'https://crm.youragency.com' },
  ] },
  { id: 'twilio', name: 'Twilio: calling, recording and SMS', about: 'Account SID and Auth Token are on the Twilio Console home page. Save those, then use "Set up calling" to create the API key and TwiML app automatically.', fields: [
    { key: 'TWILIO_ACCOUNT_SID', label: 'Account SID', placeholder: 'AC…' },
    { key: 'TWILIO_AUTH_TOKEN', label: 'Auth Token', secret: true },
    { key: 'TWILIO_API_KEY', label: 'API key SID', placeholder: 'SK…', hint: 'Filled in by "Set up calling".' },
    { key: 'TWILIO_API_SECRET', label: 'API key secret', secret: true, hint: 'Filled in by "Set up calling".' },
    { key: 'TWILIO_TWIML_APP_SID', label: 'TwiML App SID', placeholder: 'AP…', hint: 'Filled in by "Set up calling".' },
    { key: 'TWILIO_MESSAGING_SERVICE_SID', label: 'Messaging Service SID', placeholder: 'MG…', hint: 'Needed for US texting (A2P 10DLC).' },
    { key: 'TWILIO_CALLER_ID', label: 'Default caller ID', placeholder: '+15125550100', hint: 'Used when a user has no number of their own.' },
    { key: 'CALL_RECORDING_NOTICE', label: 'Recording notice (optional)', placeholder: 'This call may be recorded for quality.' },
  ] },
  { id: 'ghl', name: 'GoHighLevel: texting from GoHighLevel numbers', about: 'For numbers that stay in GoHighLevel (LC Phone). Texts to and from those numbers go through GoHighLevel and are billed there. In GoHighLevel: Settings → Private Integrations → Create (scopes: conversations, conversations/message, contacts, locations read, phone numbers read). The Location ID is in the GoHighLevel address bar after /location/. For replies, create a GoHighLevel workflow: trigger "Customer Replied" (channel SMS) → action "Webhook" (POST) to the reply address shown below.', fields: [
    { key: 'GHL_API_KEY', label: 'Private Integration key', secret: true, placeholder: 'pit-…' },
    { key: 'GHL_LOCATION_ID', label: 'Location ID' },
    { key: 'GHL_INBOUND_KEY', label: 'Reply webhook secret', secret: true, hint: 'Any random text. It goes at the end of the reply address: …/webhooks/ghl?key=<this text>' },
  ] },
  { id: 'ringcentral', name: 'RingCentral: calling and texting from RingCentral numbers', about: 'For agents whose number is on RingCentral. Create an app at developers.ringcentral.com (REST API app, 3-legged OAuth with authorization code, app scopes: VoIP Calling, Read Accounts, Read Call Log, Read Call Recording, SMS, Read Messages, Webhook Subscriptions) and add the redirect address shown below. Each user then connects their own RingCentral line from their profile.', fields: [
    { key: 'RINGCENTRAL_CLIENT_ID', label: 'Client ID' },
    { key: 'RINGCENTRAL_CLIENT_SECRET', label: 'Client secret', secret: true },
    { key: 'RINGCENTRAL_SERVER', label: 'Server', placeholder: 'https://platform.ringcentral.com', hint: 'Leave empty for live use. For RingCentral’s test environment use https://platform.devtest.ringcentral.com.' },
  ] },
  { id: 'hostmail', name: 'Email through your hosting (free)', about: 'Sends email through this server’s own mail system instead of SendGrid: no outside account or daily cap. Each email shows the sending agent’s name and replies go to the agent’s own inbox and back into Bliss. Needs a domain you control, set up for email in cPanel (DKIM and SPF on), and its catch-all address piped to the Bliss reply folder.', fields: [
    { key: 'EMAIL_PROVIDER', label: 'Send email with', placeholder: 'hosting', hint: 'Type hosting to use this server. Leave empty to keep using SendGrid.' },
    { key: 'EMAIL_FROM', label: 'From address', placeholder: 'team@yourdomain.com', hint: 'An address on your own domain. The display name changes to the agent who sends.' },
    { key: 'EMAIL_FROM_NAME', label: 'From name for automatic emails', placeholder: 'Kriener Agency' },
    { key: 'EMAIL_REPLY_DOMAIN', label: 'Reply domain', placeholder: 'yourdomain.com', hint: 'Replies to reply+…@this domain come back into the lead’s conversation.' },
    { key: 'EMAIL_INBOUND_DIR', label: 'Reply folder (advanced)', placeholder: '~/bliss-inbound', hint: 'Where the catch-all pipe saves incoming email. Leave empty for the default.' },
  ] },
  { id: 'sendgrid', name: 'SendGrid: email', about: 'API key with Mail Send permission, and a sender on an authenticated domain. Inbound fields are for email replies.', fields: [
    { key: 'SENDGRID_API_KEY', label: 'API key', secret: true, placeholder: 'SG.…' },
    { key: 'SENDGRID_FROM_EMAIL', label: 'From email', placeholder: 'quotes@youragency.com' },
    { key: 'SENDGRID_FROM_NAME', label: 'From name' },
    { key: 'SENDGRID_REPLY_TO', label: 'Reply-to email', placeholder: 'you@youragency.com', hint: 'Where replies go when Inbound Parse isn’t set up. Can be any inbox.' },
    { key: 'SENDGRID_INBOUND_DOMAIN', label: 'Reply domain (Inbound Parse)', placeholder: 'reply.youragency.com' },
    { key: 'SENDGRID_INBOUND_KEY', label: 'Inbound Parse secret', secret: true, hint: 'Any random text. Also goes on the end of the Inbound Parse URL.' },
  ] },
  { id: 'openai', name: 'OpenAI: transcripts, summaries and AI replies', about: 'An API key from platform.openai.com.', fields: [
    { key: 'OPENAI_API_KEY', label: 'API key', secret: true, placeholder: 'sk-…' },
    { key: 'OPENAI_TRANSCRIBE_MODEL', label: 'Transcription model', placeholder: 'whisper-1' },
    { key: 'OPENAI_CHAT_MODEL', label: 'Chat model', placeholder: 'gpt-4o-mini' },
  ] },
  { id: 'firebase', name: 'Firebase: push notifications', about: 'Service account JSON (Project settings → Service accounts) for sending, plus the web app config and VAPID key (Project settings → General / Cloud Messaging).', fields: [
    { key: 'FIREBASE_SERVICE_ACCOUNT_JSON', label: 'Service account JSON', secret: true, multiline: true },
    { key: 'FIREBASE_WEB_API_KEY', label: 'Web API key' },
    { key: 'FIREBASE_WEB_AUTH_DOMAIN', label: 'Auth domain', placeholder: 'project.firebaseapp.com' },
    { key: 'FIREBASE_WEB_PROJECT_ID', label: 'Project ID' },
    { key: 'FIREBASE_WEB_MESSAGING_SENDER_ID', label: 'Messaging sender ID' },
    { key: 'FIREBASE_WEB_APP_ID', label: 'App ID' },
    { key: 'FIREBASE_WEB_VAPID_KEY', label: 'Web push key (VAPID)' },
  ] },
  { id: 'facebook', name: 'Facebook / Instagram Lead Ads', about: 'From your Meta app: app secret, a verify token you choose, and a Page access token with leads_retrieval.', fields: [
    { key: 'FACEBOOK_APP_SECRET', label: 'App secret', secret: true },
    { key: 'FACEBOOK_VERIFY_TOKEN', label: 'Verify token', secret: true },
    { key: 'FACEBOOK_PAGE_ACCESS_TOKEN', label: 'Page access token', secret: true },
    { key: 'FACEBOOK_GRAPH_VERSION', label: 'Graph API version', placeholder: 'v21.0' },
  ] },
  { id: 'metaads', name: 'Meta Ads reporting', about: 'Read-only: shows spend, clicks, leads and cost per lead from your ad account on the Meta Ads page. In Meta Business Settings, create a system user, give it View access to the ad account, and generate a token with the ads_read permission. Bliss never changes your ads.', fields: [
    { key: 'META_AD_ACCOUNT_ID', label: 'Ad account ID', placeholder: 'act_1234567890' },
    { key: 'META_ADS_TOKEN', label: 'Access token (ads_read)', secret: true },
  ] },
  { id: 'microsoft', name: 'Outlook / Microsoft 365 calendar', about: 'In the Microsoft Entra admin center, register an app, add the Microsoft Graph application permission Calendars.ReadWrite and grant admin consent, then create a client secret. CRM appointments then appear in each user’s Outlook calendar, and Outlook busy times block booking.', fields: [
    { key: 'MS_TENANT_ID', label: 'Directory (tenant) ID' },
    { key: 'MS_CLIENT_ID', label: 'Application (client) ID' },
    { key: 'MS_CLIENT_SECRET', label: 'Client secret value', secret: true },
  ] },
  { id: 'gdrive', name: 'Google Drive: daily backups', about: 'Every night Bliss saves a full copy of its database to a folder called “Bliss ERP backups” in the Google Drive you connect, and keeps the newest copies. One-time setup in Google Cloud Console (console.cloud.google.com): create a project, enable the Google Drive API, set up the OAuth consent screen (External, then Publish app so the connection doesn’t expire), and create an OAuth client ID of type Web application with the redirect address shown below. Paste its Client ID and Client secret here and save. This is done once; after that the Google account is connected from Settings → Backups by signing in, like a phone backup. Bliss can only see the files it creates there.', fields: [
    { key: 'GOOGLE_DRIVE_CLIENT_ID', label: 'Client ID', placeholder: '…apps.googleusercontent.com' },
    { key: 'GOOGLE_DRIVE_CLIENT_SECRET', label: 'Client secret', secret: true },
    { key: 'GOOGLE_DRIVE_KEEP', label: 'Backups to keep', placeholder: '30', hint: 'Older backups are deleted from the folder. Default 30 (one month).' },
    { key: 'GOOGLE_DRIVE_REFRESH_TOKEN', label: 'Connection', secret: true, hidden: true },
    { key: 'GOOGLE_DRIVE_EMAIL', label: 'Connected account', hidden: true },
    { key: 'GOOGLE_DRIVE_FOLDER_ID', label: 'Backup folder', hidden: true },
    { key: 'GOOGLE_DRIVE_LAST', label: 'Last backup', hidden: true },
  ] },
  { id: 'google', name: 'Google Ads lead forms', about: 'The key you enter in the lead form\'s webhook settings.', fields: [
    { key: 'GOOGLE_ADS_WEBHOOK_KEY', label: 'Webhook key', secret: true },
  ] },
];
export const FIELD_KEYS = new Set(GROUPS.flatMap((g) => g.fields.map((f) => f.key)));
export const fieldDef = (key: string) => GROUPS.flatMap((g) => g.fields).find((f) => f.key === key);

const cache = new Map<string, string>();
let version = 0;
/** Bumps whenever saved values change, so provider clients know to rebuild. */
export const settingsVersion = () => version;

const encKey = () => createHash('sha256').update(`${process.env.SETTINGS_ENCRYPTION_KEY || env.JWT_SECRET}:integration-settings`).digest();
/** AES-256-GCM, keyed from the app secret. Also used for other stored secrets (e.g. RingCentral sign-ins). */
export function encrypt(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`;
}
export function decrypt(stored: string): string | null {
  try {
    const [v, iv, tag, data] = stored.split(':');
    if (v !== 'v1') return null;
    const d = createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch { return null; } // wrong key (JWT_SECRET changed) → treated as not set
}

/** Value saved in the app for `key`, if any. */
export const savedValue = (key: string) => cache.get(key);

/** Loads saved values into memory. Called at startup and by the worker every tick. */
export async function loadIntegrationSettings() {
  const rows = await db.select().from(integrationSettings);
  const next = new Map<string, string>();
  for (const r of rows) { const v = decrypt(r.value); if (v !== null && FIELD_KEYS.has(r.key)) next.set(r.key, v); }
  const changed = next.size !== cache.size || [...next].some(([k, v]) => cache.get(k) !== v);
  if (changed) { cache.clear(); next.forEach((v, k) => cache.set(k, v)); version++; }
}

/** Saves values (empty string or null clears the app value, falling back to the environment). */
export async function saveIntegrationSettings(values: Record<string, string | null>) {
  const entries = Object.entries(values).filter(([k]) => FIELD_KEYS.has(k));
  const clear = entries.filter(([, v]) => v === null || v.trim() === '').map(([k]) => k);
  const set = entries.filter(([, v]) => v !== null && v.trim() !== '') as [string, string][];
  await db.transaction(async (tx) => {
    if (clear.length) await tx.delete(integrationSettings).where(inArray(integrationSettings.key, clear));
    for (const [k, v] of set) {
      const value = encrypt(fieldDef(k)?.multiline ? v.trim() : v.trim());
      await tx.insert(integrationSettings).values({ key: k, value }).onDuplicateKeyUpdate({ set: { value, updatedAt: new Date() } });
    }
  });
  await loadIntegrationSettings();
}
