// Signed links for media the browser loads directly (audio tags can't send auth headers).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config.js';

const sig = (payload: string) => createHmac('sha256', env.JWT_SECRET).update(payload).digest('base64url');

/** ttlSec 0 = a permanent link (exp=0 never expires). */
export function signPath(path: string, ttlSec = 3600) {
  const exp = ttlSec === 0 ? 0 : Math.floor(Date.now() / 1000) + ttlSec;
  return `${path}?exp=${exp}&sig=${sig(`${path}:${exp}`)}`;
}
export function verifyPath(path: string, exp: string, s: string) {
  if (exp === undefined || exp === '' || !s || (exp !== '0' && Number(exp) < Date.now() / 1000)) return false;
  const a = Buffer.from(sig(`${path}:${exp}`)), b = Buffer.from(s);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Unsubscribe token for a lead or customer (stable, no expiry). */
export const unsubToken = (kind: 'lead' | 'customer', id: string) => `${kind[0]}.${id}.${sig(`unsub:${kind}:${id}`).slice(0, 22)}`;
export function readUnsubToken(t: string): { kind: 'lead' | 'customer'; id: string } | null {
  const [k, id, s] = t.split('.');
  const kind = k === 'l' ? 'lead' : k === 'c' ? 'customer' : null;
  if (!kind || !id || !s) return null;
  return unsubToken(kind, id) === t ? { kind, id } : null;
}

/** Email open-tracking image: /api/public/o/<messageId>.<sig>.gif */
export const openToken = (messageId: string) => `${messageId}.${sig(`open:${messageId}`).slice(0, 16)}`;
export const readOpenToken = (t: string) => { const [id, s] = t.split('.'); return id && s && openToken(id) === t ? id : null; };

/** A text's attachments as signed links the browser can open (no Twilio credentials leave the server). */
export function withAttachments<T extends { id: string; media?: string | null }>(m: T): Omit<T, 'media'> & { attachments: { type: string; url: string }[] } {
  const { media, ...rest } = m;
  let list: { type?: string }[] = [];
  try { list = media ? JSON.parse(media) : []; } catch { list = []; }
  return { ...rest, attachments: list.map((x, i) => ({ type: String(x.type ?? ''), url: signPath(`/media/mms/${m.id}/${i}`, 0) })) };
}
