// Public privacy policy (also linked from Meta lead forms and the Meta app). Uses the agency's name and
// reply-to email from Settings, so it stays correct if those change.
import { Router } from 'express';
import { db } from '../db/client.js';
import { agencies } from '../db/schema.js';
import { cfg } from '../integrations/settings.js';
import { env } from '../config.js';

export const legalRouter = Router();

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const UPDATED = 'November 29, 2026';

export function privacyHtml(agency: string, email: string, site: string) {
  const a = esc(agency), e = esc(email), s = esc(site);
  const contact = e ? `<a href="mailto:${e}">${e}</a>` : 'the contact details on our Facebook Page';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Privacy Policy · ${a}</title><meta name="robots" content="index,follow">
<style>body{font:16px/1.65 system-ui,-apple-system,Segoe UI,sans-serif;background:#F4F7FB;color:#14213D;margin:0;padding:32px 16px}
main{max-width:760px;margin:auto;background:#fff;border:1px solid #DCE4EF;border-radius:14px;padding:28px 28px 20px}
h1{font-size:28px;margin:0 0 4px}h2{font-size:19px;margin:28px 0 6px}p,li{margin:6px 0}ul{padding-left:22px}small{color:#5B6B85}a{color:#1F5FD6}</style></head>
<body><main>
<h1>Privacy Policy</h1><small>${a} · Last updated ${UPDATED}</small>
<p>This policy explains how ${a} ("we", "us") collects, uses and protects personal information when you ask us about insurance, including through our Facebook and Instagram lead forms, our online forms, phone calls, text messages and email. It applies to the information we manage in our customer system at ${s}.</p>

<h2>Information we collect</h2>
<ul>
<li><b>What you give us:</b> your name, phone number, email address, mailing or property address, and the answers you provide about the insurance you need (for example vehicle, home, business or health and household details).</li>
<li><b>From lead forms and partners:</b> when you submit a Facebook or Instagram lead form, Meta sends us the answers you entered, along with the form, ad and campaign it came from. We may also receive your request from insurance quote websites you used to ask for quotes.</li>
<li><b>Our conversations:</b> records of calls, voicemails, text messages and emails between you and our agency, including call recordings where the law allows and you are told the call may be recorded.</li>
</ul>

<h2>How we use it</h2>
<ul>
<li>To contact you about the insurance you asked about and to prepare quotes.</li>
<li>To service policies you buy from us, including renewals, reminders and account questions.</li>
<li>To send you follow-up messages you can opt out of at any time.</li>
<li>To meet our legal, regulatory and record-keeping obligations.</li>
</ul>
<p>We do not sell your personal information, and we do not share it with other companies for their own marketing.</p>

<h2>Who we share it with</h2>
<ul>
<li><b>Insurance companies</b> we work with, only as needed to quote, issue and service your coverage.</li>
<li><b>Service providers</b> that help us run our agency, such as our hosting provider and our phone, text message and email providers. They may use the information only to provide those services to us.</li>
<li><b>Authorities</b> when the law requires it.</li>
</ul>

<h2>Text messages and email</h2>
<p>If you give us your phone number, we may call or text you about your insurance request. Message and data rates may apply. Reply <b>STOP</b> to any text to stop receiving texts, or <b>HELP</b> for help. Every marketing email includes an unsubscribe link. Your mobile number and text opt-in are never shared with third parties for their marketing. <b>We do not sell or share your SMS opt-in data or personal information with third parties for marketing purposes.</b> See our <a href="/terms">Terms &amp; Conditions</a> for our SMS terms.</p>

<h2>How long we keep it</h2>
<p>We keep your information while we are helping you and for as long as insurance and record-keeping laws require. After that we delete it or make it anonymous.</p>

<h2>How we protect it</h2>
<p>Our customer system is accessible only to our licensed staff with their own sign-ins, over encrypted connections. Access is limited to what each person needs for their work.</p>

<h2 id="data-deletion">Your choices and deleting your data</h2>
<p>You can ask us at any time to see, correct or delete the personal information we hold about you, or to stop contacting you. Email ${contact} with the subject "Data request", and include your name and the phone number or email you used. We will confirm and complete your request within 30 days, except for records the law requires us to keep.</p>
<p>This includes information we received from a Facebook or Instagram lead form. You can also remove our access to your Facebook information in your Facebook settings under <b>Apps and websites</b>.</p>

<h2>Children</h2>
<p>Our services are for adults. We do not knowingly collect information from anyone under 18.</p>

<h2>Changes</h2>
<p>We may update this policy. The date at the top shows when it last changed.</p>

<h2>Contact us</h2>
<p>${a}<br>Email: ${contact}</p>
</main></body></html>`;
}

legalRouter.get(['/privacy', '/privacy-policy', '/data-deletion'], async (_req, res) => {
  const first = (await db.select({ name: agencies.name }).from(agencies).limit(1))[0];
  const site = env.CLIENT_ORIGIN.replace(/^https?:\/\//, '').replace(/\/$/, '');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.type('html').send(privacyHtml(first?.name || 'Our agency', cfg.sendgrid().replyTo || '', site));
});
