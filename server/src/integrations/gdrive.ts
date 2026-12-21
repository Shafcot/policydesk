// Daily backup to Google Drive. The admin enters a Google OAuth app (Client ID + secret) in Settings → Integrations and
// clicks "Connect Google Drive"; Bliss keeps the refresh token (encrypted) and, once a day, uploads a gzipped mysqldump
// to a "Bliss ERP backups" folder in that Drive, keeping the newest N copies. Scope drive.file: Bliss can only see and
// delete files it created itself, never anything else in the Drive.
import { createHmac } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { env } from '../config.js';
import { backupDatabase } from '../services/backup.js';
import { cfg, enabled } from './settings.js';
import { saveIntegrationSettings } from './store.js';

const SCOPES = 'https://www.googleapis.com/auth/drive.file openid email';
const FOLDER = 'Bliss ERP backups';
export const gdriveRedirectUri = () => `${cfg.publicApiUrl()}/api/gdrive/callback`;

export class DriveError extends Error {}

/* ---------------- connect (OAuth) ---------------- */

/** Signed, 15-minute `state` so the callback knows which admin started the connection (and can't be forged). */
const sign = (userId: string, exp: number) => createHmac('sha256', env.JWT_SECRET).update(`gdrive-state:${userId}:${exp}`).digest('base64url');
export function driveState(userId: string) { const exp = Math.floor(Date.now() / 1000) + 900; return `${userId}.${exp}.${sign(userId, exp)}`; }
export function readDriveState(state: string): string | null {
  const [userId, exp, sig] = String(state).split('.');
  if (!userId || !exp || !sig || Number(exp) < Date.now() / 1000) return null;
  return sign(userId, Number(exp)) === sig ? userId : null;
}

export function driveAuthorizeUrl(userId: string) {
  const q = new URLSearchParams({
    client_id: cfg.gdrive().clientId, redirect_uri: gdriveRedirectUri(), response_type: 'code', scope: SCOPES,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state: driveState(userId),
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

type Token = { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; error?: string; error_description?: string };
async function tokenRequest(body: Record<string, string>) {
  const g = cfg.gdrive();
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, ...body }),
  });
  const j = (await r.json().catch(() => ({}))) as Token;
  if (!r.ok || !j.access_token) {
    if (j.error === 'invalid_grant') throw new DriveError('The Google Drive connection has expired or was removed. Click Connect Google Drive again.');
    throw new DriveError(j.error_description || j.error || `Google sign-in failed (${r.status})`);
  }
  return j;
}

/** The callback: exchanges the code, remembers the account and creates the backup folder. */
export async function completeDriveConnect(code: string) {
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: gdriveRedirectUri() });
  if (!t.refresh_token) throw new DriveError('Google didn’t return a lasting connection. Remove Bliss from the Google account’s third-party access and connect again.');
  let email = '';
  try { email = String(JSON.parse(Buffer.from((t.id_token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8')).email ?? ''); } catch { /* no id token */ }
  cachedToken = { value: t.access_token!, exp: Date.now() + ((t.expires_in ?? 3600) - 60) * 1000 };
  const folderId = await ensureFolder(t.access_token!, '');
  await saveIntegrationSettings({ GOOGLE_DRIVE_REFRESH_TOKEN: t.refresh_token, GOOGLE_DRIVE_EMAIL: email || null, GOOGLE_DRIVE_FOLDER_ID: folderId });
  return { email };
}

/** Forgets the connection (and tells Google to revoke it). Backups already in the Drive stay there. */
export async function disconnectDrive() {
  const rt = cfg.gdrive().refreshToken;
  if (rt) await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(rt)}`, { method: 'POST' }).catch(() => undefined);
  cachedToken = null;
  await saveIntegrationSettings({ GOOGLE_DRIVE_REFRESH_TOKEN: null, GOOGLE_DRIVE_EMAIL: null, GOOGLE_DRIVE_FOLDER_ID: null });
}

/* ---------------- Drive calls ---------------- */

let cachedToken: { value: string; exp: number } | null = null;
async function accessToken() {
  if (cachedToken && cachedToken.exp > Date.now()) return cachedToken.value;
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: cfg.gdrive().refreshToken });
  cachedToken = { value: t.access_token!, exp: Date.now() + ((t.expires_in ?? 3600) - 60) * 1000 };
  return cachedToken.value;
}

async function drive<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(`https://www.googleapis.com${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  if (r.status === 204) return undefined as T;
  const j = (await r.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!r.ok) throw Object.assign(new DriveError(j.error?.message ?? `Google Drive error ${r.status}`), { status: r.status });
  return j;
}

/** The "Bliss ERP backups" folder: the saved one if it still exists, otherwise a new one. */
async function ensureFolder(token: string, saved: string) {
  if (saved) {
    const f = await drive<{ id: string; trashed?: boolean }>(token, `/drive/v3/files/${saved}?fields=id,trashed`).catch(() => null);
    if (f && !f.trashed) return f.id;
  }
  const made = await drive<{ id: string }>(token, '/drive/v3/files?fields=id', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
  });
  return made.id;
}

/** Uploads a file with a resumable session (works for large backups). */
async function upload(token: string, folderId: string, name: string, file: string) {
  const size = (await stat(file)).size;
  const start = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'application/gzip', 'x-upload-content-length': String(size) },
    body: JSON.stringify({ name, parents: [folderId], description: 'Bliss ERP database backup (gzipped mysqldump). Restore with: gunzip -c file | mysql dbname' }),
  });
  const session = start.headers.get('location');
  if (!start.ok || !session) throw new DriveError(`Google Drive refused the upload (${start.status})`);
  const r = await fetch(session, { method: 'PUT', headers: { 'content-type': 'application/gzip', 'content-length': String(size) }, body: await readFile(file) });
  const j = (await r.json().catch(() => ({}))) as { id?: string; size?: string; error?: { message?: string } };
  if (!r.ok || !j.id) throw new DriveError(j.error?.message ?? `Upload to Google Drive failed (${r.status})`);
  if (j.size && Number(j.size) !== size) throw new DriveError('The upload to Google Drive was incomplete');
  return { id: j.id, size };
}

/** Deletes the oldest Bliss backups in the folder beyond `keep`. Only files Bliss made (drive.file scope). */
async function prune(token: string, folderId: string, keep: number) {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false and name contains 'bliss-backup-'`);
  const list = await drive<{ files: { id: string; name: string }[] }>(token, `/drive/v3/files?q=${q}&orderBy=createdTime desc&pageSize=1000&fields=files(id,name)`);
  for (const f of list.files.slice(keep)) await drive(token, `/drive/v3/files/${f.id}`, { method: 'DELETE' }).catch(() => undefined);
  return Math.max(0, list.files.length - keep);
}

/* ---------------- the backup ---------------- */

export type LastBackup = { at: string; ok: boolean; message: string; file?: string; bytes?: number };
export const lastDriveBackup = (): LastBackup | null => { try { return JSON.parse(cfg.gdrive().last) as LastBackup; } catch { return null; } };
let running = false;
export const driveBackupRunning = () => running;

/** Dumps the database, gzips it, uploads it to the Drive folder and trims old copies. Records the result either way. */
export async function runDriveBackup(): Promise<LastBackup> {
  if (!enabled.gdrive()) throw new DriveError('Connect Google Drive first.');
  if (running) throw new DriveError('A backup is already running.');
  running = true;
  const dir = await mkdtemp(join(tmpdir(), 'bliss-backup-'));
  let result: LastBackup;
  try {
    const dump = await backupDatabase(dir, 1);
    if (!dump) throw new DriveError('The database copy could not be made.');
    const name = `bliss-backup-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.sql.gz`;
    const gz = join(dir, name);
    await pipeline(createReadStream(dump.file), createGzip({ level: 9 }), createWriteStream(gz));
    const token = await accessToken();
    const g = cfg.gdrive();
    const folderId = await ensureFolder(token, g.folderId);
    if (folderId !== g.folderId) await saveIntegrationSettings({ GOOGLE_DRIVE_FOLDER_ID: folderId });
    const up = await upload(token, folderId, name, gz);
    await prune(token, folderId, g.keep);
    result = { at: new Date().toISOString(), ok: true, message: `Saved ${name} to “${FOLDER}”${g.email ? ` in ${g.email}` : ''}.`, file: name, bytes: up.size };
  } catch (e) {
    const msg = e instanceof DriveError ? e.message : /ENOENT|mysqldump/i.test(String(e)) ? 'The server’s database copy tool (mysqldump) isn’t available.' : 'The backup failed. It will be tried again.';
    console.error('Google Drive backup failed', e);
    result = { at: new Date().toISOString(), ok: false, message: msg };
  } finally {
    running = false;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  await saveIntegrationSettings({ GOOGLE_DRIVE_LAST: JSON.stringify(result) }).catch(() => undefined);
  return result;
}
