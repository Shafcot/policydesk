// Which integrations are switched on. Keys come from Settings → Integrations (saved in the database),
// falling back to environment variables (server/.env). See INTEGRATIONS.md.
import { env } from '../config.js';
import { savedValue } from './store.js';

const v = (k: string) => (savedValue(k) ?? process.env[k] ?? '').trim();
/** Where a setting's current value comes from. */
export const sourceOf = (k: string): 'app' | 'env' | null => (savedValue(k)?.trim() ? 'app' : (process.env[k] ?? '').trim() ? 'env' : null);
export const rawSetting = v;

export const cfg = {
  /** Public HTTPS address of this API, used to build webhook URLs for Twilio and to verify Twilio signatures. */
  // Falls back to CLIENT_ORIGIN: the app and API are served from one address in production.
  publicApiUrl: () => (v('PUBLIC_API_URL') || (/^https:\/\//.test(env.CLIENT_ORIGIN) ? env.CLIENT_ORIGIN : '')).replace(/\/$/, ''),
  twilio: () => ({ accountSid: v('TWILIO_ACCOUNT_SID'), authToken: v('TWILIO_AUTH_TOKEN'), apiKey: v('TWILIO_API_KEY'), apiSecret: v('TWILIO_API_SECRET'), twimlAppSid: v('TWILIO_TWIML_APP_SID'), messagingServiceSid: v('TWILIO_MESSAGING_SERVICE_SID'), callerId: v('TWILIO_CALLER_ID'), recordingNotice: v('CALL_RECORDING_NOTICE') }),
  sendgrid: () => ({ apiKey: v('SENDGRID_API_KEY'), from: v('SENDGRID_FROM_EMAIL'), fromName: v('SENDGRID_FROM_NAME') || 'Bliss', replyTo: v('SENDGRID_REPLY_TO'), inboundDomain: v('SENDGRID_INBOUND_DOMAIN'), inboundKey: v('SENDGRID_INBOUND_KEY') }),
  /** Email through the hosting server's mail system instead of SendGrid. */
  hostMail: () => ({ on: v('EMAIL_PROVIDER') === 'hosting', from: v('EMAIL_FROM'), fromName: v('EMAIL_FROM_NAME'), replyDomain: v('EMAIL_REPLY_DOMAIN'), sendmail: v('SENDMAIL_PATH') || '/usr/sbin/sendmail', inboundDir: v('EMAIL_INBOUND_DIR') }),
  openai: () => ({ apiKey: v('OPENAI_API_KEY'), transcribeModel: v('OPENAI_TRANSCRIBE_MODEL') || 'whisper-1', chatModel: v('OPENAI_CHAT_MODEL') || 'gpt-4o-mini' }),
  firebase: () => ({ serviceAccount: v('FIREBASE_SERVICE_ACCOUNT_JSON') }),
  /** Public web config for browser push (safe to send to the browser). */
  firebaseWeb: () => ({ apiKey: v('FIREBASE_WEB_API_KEY'), authDomain: v('FIREBASE_WEB_AUTH_DOMAIN'), projectId: v('FIREBASE_WEB_PROJECT_ID'), messagingSenderId: v('FIREBASE_WEB_MESSAGING_SENDER_ID'), appId: v('FIREBASE_WEB_APP_ID'), vapidKey: v('FIREBASE_WEB_VAPID_KEY') }),
  facebook: () => ({ appSecret: v('FACEBOOK_APP_SECRET'), verifyToken: v('FACEBOOK_VERIFY_TOKEN'), pageToken: v('FACEBOOK_PAGE_ACCESS_TOKEN'), graphVersion: v('FACEBOOK_GRAPH_VERSION') || 'v21.0',
    /** Ads reporting (read-only): the ad account and a token with ads_read (a system user token is best). */
    adAccountId: v('META_AD_ACCOUNT_ID').replace(/^act_/, ''), adsToken: v('META_ADS_TOKEN') }),
  googleAds: () => ({ webhookKey: v('GOOGLE_ADS_WEBHOOK_KEY') }),
  microsoft: () => ({ tenantId: v('MS_TENANT_ID'), clientId: v('MS_CLIENT_ID'), clientSecret: v('MS_CLIENT_SECRET') }),
  ghl: () => ({ apiKey: v('GHL_API_KEY'), locationId: v('GHL_LOCATION_ID'), inboundKey: v('GHL_INBOUND_KEY') }),
  ringcentral: () => ({ clientId: v('RINGCENTRAL_CLIENT_ID'), clientSecret: v('RINGCENTRAL_CLIENT_SECRET'), server: (v('RINGCENTRAL_SERVER') || 'https://platform.ringcentral.com').replace(/\/$/, '') }),
  /** Daily backup to Google Drive: the Google OAuth app (entered by the admin) and the connected account (saved by Connect). */
  gdrive: () => ({ clientId: v('GOOGLE_DRIVE_CLIENT_ID'), clientSecret: v('GOOGLE_DRIVE_CLIENT_SECRET'), keep: Math.min(365, Math.max(1, Number(v('GOOGLE_DRIVE_KEEP')) || 30)),
    refreshToken: v('GOOGLE_DRIVE_REFRESH_TOKEN'), email: v('GOOGLE_DRIVE_EMAIL'), folderId: v('GOOGLE_DRIVE_FOLDER_ID'), last: v('GOOGLE_DRIVE_LAST') }),
  /** Agency that receives leads from Facebook / Google webhooks (single-agency installs can leave it empty = first agency). */
  defaultAgencyId: () => v('DEFAULT_AGENCY_ID'),
};

export const enabled = {
  /** Google app keys entered (Connect can be used). */
  gdriveApp: () => { const g = cfg.gdrive(); return !!(g.clientId && g.clientSecret); },
  /** A Google account is connected: daily backups run. */
  gdrive: () => { const g = cfg.gdrive(); return !!(g.clientId && g.clientSecret && g.refreshToken); },
  voice: () => { const t = cfg.twilio(); return !!(t.accountSid && t.authToken && t.apiKey && t.apiSecret && t.twimlAppSid && cfg.publicApiUrl()); },
  sms: () => { const t = cfg.twilio(); return !!(t.accountSid && t.authToken && (t.messagingServiceSid || t.callerId)); },
  email: () => { const h = cfg.hostMail(); if (h.on) return !!h.from; const s = cfg.sendgrid(); return !!(s.apiKey && s.from); },
  inboundEmail: () => { const h = cfg.hostMail(); if (h.on) return !!h.replyDomain; const s = cfg.sendgrid(); return !!(s.inboundDomain && s.inboundKey); },
  ai: () => !!cfg.openai().apiKey,
  push: () => !!cfg.firebase().serviceAccount,
  facebook: () => { const f = cfg.facebook(); return !!(f.appSecret && f.verifyToken && f.pageToken); },
  metaAds: () => { const f = cfg.facebook(); return !!(f.adAccountId && (f.adsToken || f.pageToken)); },
  googleAds: () => !!cfg.googleAds().webhookKey,
  outlook: () => { const m = cfg.microsoft(); return !!(m.tenantId && m.clientId && m.clientSecret); },
  /** RingCentral app keys saved and a public https address (needed for the sign-in redirect and text webhooks). */
  ghl: () => { const g = cfg.ghl(); return !!(g.apiKey && g.locationId); },
  ringcentral: () => { const r = cfg.ringcentral(); return !!(r.clientId && r.clientSecret && /^https:\/\//.test(cfg.publicApiUrl())); },
};

export function integrationStatus() {
  return Object.fromEntries(Object.entries(enabled).map(([k, f]) => [k, f()])) as Record<keyof typeof enabled, boolean>;
}
