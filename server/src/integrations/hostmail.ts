// Email through the hosting server's own mail system (cPanel/Exim) — no outside email service needed.
// Sending: the local sendmail program. Replies: the domain's catch-all pipes each message into a folder,
// and the worker reads that folder every minute.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type MailAddress = { name?: string; email: string };

/** RFC 2047 encoded-word for header text that isn't plain ASCII. */
function encWord(s: string) {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}
const addr = (a: MailAddress) => {
  const email = a.email.replace(/[\r\n<>"]/g, '');
  if (!a.name) return email;
  const n = a.name.replace(/[\r\n"]/g, '');
  return /^[\x20-\x7e]*$/.test(n) ? `"${n}" <${email}>` : `${encWord(n)} <${email}>`;
};

/** Builds a plain-text message (UTF-8, base64 body). Exported for tests. */
export function buildMessage(m: { from: MailAddress; to: string; replyTo?: string[]; subject: string; text: string; html?: string }) {
  const domain = m.from.email.split('@')[1] ?? 'localhost';
  const id = `<${Date.now().toString(36)}.${randomBytes(8).toString('hex')}@${domain}>`;
  const headers = [
    `From: ${addr(m.from)}`,
    `To: ${m.to.replace(/[\r\n]/g, '')}`,
    ...(m.replyTo?.length ? [`Reply-To: ${m.replyTo.map((e) => e.replace(/[\r\n<>]/g, '')).join(', ')}`] : []),
    `Subject: ${encWord(m.subject.replace(/[\r\n]+/g, ' '))}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${id}`,
    'MIME-Version: 1.0',
  ];
  const b64 = (t: string) => Buffer.from(t.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  if (!m.html) {
    headers.push('Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64');
    return { id, raw: `${headers.join('\r\n')}\r\n\r\n${b64(m.text)}\r\n` };
  }
  // Text and HTML versions of the same message; mail apps show the HTML one.
  const boundary = `b_${randomBytes(12).toString('hex')}`;
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  const part = (type: string, t: string) => `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(t)}\r\n`;
  return { id, raw: `${headers.join('\r\n')}\r\n\r\n${part('text/plain', m.text)}${part('text/html', m.html)}--${boundary}--\r\n` };
}

/** Hands the message to the server's mail system. Resolves once it's accepted for delivery. */
export function sendViaHost(m: Parameters<typeof buildMessage>[0], sendmailPath = '/usr/sbin/sendmail') {
  const { id, raw } = buildMessage(m);
  return new Promise<{ id: string }>((resolve, reject) => {
    // -t: recipients from headers; -i: a lone "." doesn't end the message; -f: bounce address.
    const p = spawn(sendmailPath, ['-t', '-i', '-f', m.from.email], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += String(d); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ id }) : reject(new Error(`Mail server refused the email (${code}): ${err.trim().slice(0, 300)}`))));
    p.stdin.end(raw);
  });
}

/* ---------- Reading replies ---------- */

function decodeWords(s: string) {
  return s.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_, cs: string, enc: string, txt: string) => {
    try {
      const buf = enc.toUpperCase() === 'B' ? Buffer.from(txt, 'base64') : Buffer.from(qp(txt.replace(/_/g, ' ')), 'latin1');
      return new TextDecoder(cs.toLowerCase()).decode(buf);
    } catch { return txt; }
  });
}
function qp(s: string) {
  return s.replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}
function splitHeaders(part: string) {
  const i = part.search(/\r?\n\r?\n/);
  const head = i < 0 ? part : part.slice(0, i);
  const body = i < 0 ? '' : part.slice(i).replace(/^\r?\n\r?\n/, '');
  const h: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = line.match(/^([\w-]+):\s*(.*)$/);
    if (m) h[m[1].toLowerCase()] = h[m[1].toLowerCase()] ? `${h[m[1].toLowerCase()]}, ${m[2]}` : m[2];
  }
  return { h, body };
}
function decodeBody(body: string, h: Record<string, string>) {
  const enc = (h['content-transfer-encoding'] ?? '').toLowerCase();
  const cs = (h['content-type'] ?? '').match(/charset="?([^";]+)/i)?.[1] ?? 'utf-8';
  let buf: Buffer;
  if (enc === 'base64') buf = Buffer.from(body.replace(/\s+/g, ''), 'base64');
  else if (enc === 'quoted-printable') buf = Buffer.from(qp(body), 'latin1');
  else buf = Buffer.from(body, 'latin1');
  try { return new TextDecoder(cs.toLowerCase()).decode(buf); } catch { return buf.toString('utf8'); }
}
const stripHtml = (s: string) => s.replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"');

/** The readable text of a part, walking multipart bodies (plain text preferred over HTML). */
function textOf(part: string): string {
  const { h, body } = splitHeaders(part);
  const ct = h['content-type'] ?? 'text/plain';
  const boundary = ct.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/^multipart\//i.test(ct) && boundary) {
    const parts = body.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith('--'));
    const texts = parts.map((p) => ({ ct: splitHeaders(p).h['content-type'] ?? 'text/plain', t: textOf(p) }));
    return (texts.find((x) => /text\/plain/i.test(x.ct) && x.t.trim()) ?? texts.find((x) => x.t.trim()))?.t ?? '';
  }
  if (/text\/html/i.test(ct)) return stripHtml(decodeBody(body, h));
  if (/^text\//i.test(ct) || !h['content-type']) return decodeBody(body, h);
  return '';
}

/** Drops the quoted earlier conversation and signature separators from a reply. */
export function newestReply(text: string) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^On .{4,200}wrote:\s*$/.test(l) || (/^On /.test(l) && /wrote:\s*$/.test(lines[i + 1] ?? ''))) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(l) || /^_{5,}\s*$/.test(l) || /^From: .+/.test(l) && /^(Sent|Date): /.test(lines[i + 1] ?? '')) break;
    if (/^--\s*$/.test(l)) break;
    if (/^>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').trim();
}

/** Parses a raw email: who it was addressed to (all recipients), the subject and the new reply text. */
export function parseEmail(raw: string) {
  const { h } = splitHeaders(raw);
  const to = [h['to'], h['cc'], h['delivered-to'], h['x-original-to'], h['envelope-to']].filter(Boolean).join(', ');
  return { to, from: decodeWords(h['from'] ?? ''), subject: decodeWords(h['subject'] ?? ''), text: newestReply(textOf(raw)), autoReply: /auto-replied|auto-generated/i.test(h['auto-submitted'] ?? '') || /bulk|junk|list/i.test(h['precedence'] ?? '') };
}

export const inboundDir = (custom?: string) => custom || join(homedir(), 'bliss-inbound');

/** Reads every waiting email in the folder, hands each to `handle`, then moves it to done/ (or bad/ if it failed). */
export async function drainInbound(dir: string, handle: (m: ReturnType<typeof parseEmail>) => Promise<void>) {
  let names: string[];
  try { names = (await readdir(dir)).filter((n) => n.endsWith('.eml')).sort(); } catch { return 0; }
  if (!names.length) return 0;
  await mkdir(join(dir, 'done'), { recursive: true });
  await mkdir(join(dir, 'bad'), { recursive: true });
  let n = 0;
  for (const name of names.slice(0, 200)) {
    const file = join(dir, name);
    try {
      const raw = await readFile(file, 'latin1');
      await handle(parseEmail(raw));
      await rename(file, join(dir, 'done', name));
      n++;
    } catch (e) {
      console.error('could not read incoming email', name, e);
      await rename(file, join(dir, 'bad', name)).catch(() => undefined);
    }
  }
  return n;
}
