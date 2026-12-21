// Google Drive backups: admin keys, Connect (OAuth popup), the nightly/now backup upload and trimming old copies.
// A fake Google answers every request, so nothing leaves the test machine.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { gunzipSync } from 'node:zlib';
import { driveState, runDriveBackup } from '../src/integrations/gdrive.js';
import { saveIntegrationSettings } from '../src/integrations/store.js';
import { cfg, enabled } from '../src/integrations/settings.js';
import { ADMIN, MAYA, app, as } from './helpers.js';

const seen: { url: string; method: string }[] = [];
let uploaded: Buffer | null = null;
let files = [{ id: 'old3', name: 'bliss-backup-2026-01-03.sql.gz' }, { id: 'old2', name: 'bliss-backup-2026-01-02.sql.gz' }, { id: 'old1', name: 'bliss-backup-2026-01-01.sql.gz' }];
const deleted: string[] = [];
const idToken = `x.${Buffer.from(JSON.stringify({ email: 'backups@example.com' })).toString('base64url')}.y`;

const realFetch = globalThis.fetch;
function fakeGoogle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  const method = init?.method ?? 'GET';
  const json = (status: number, j: unknown, headers: Record<string, string> = {}) => Promise.resolve(new Response(JSON.stringify(j), { status, headers: { 'content-type': 'application/json', ...headers } }));
  const u = new URL(url);
  if (!/google/.test(u.hostname)) return realFetch(input, init);
  seen.push({ url, method });
  if (u.pathname === '/token') {
    const p = new URLSearchParams(String(init?.body ?? ''));
    if (p.get('client_secret') === 'wrong') return json(401, { error: 'invalid_client' });
    if (p.get('code') === 'bliss-key-check') return json(400, { error: 'invalid_grant' });
    if (p.get('grant_type') === 'authorization_code') return json(200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, id_token: idToken });
    return json(200, { access_token: 'at-2', expires_in: 3600 });
  }
  if (u.pathname === '/revoke') return json(200, {});
  if (u.pathname === '/drive/v3/files' && method === 'POST') return json(200, { id: 'folder-1' });
  if (u.pathname === '/drive/v3/files/folder-1') return json(200, { id: 'folder-1', trashed: false });
  if (u.pathname === '/drive/v3/files' && method === 'GET') return json(200, { files: [{ id: 'new', name: 'bliss-backup-new.sql.gz' }, ...files] });
  if (u.pathname.startsWith('/drive/v3/files/') && method === 'DELETE') { deleted.push(u.pathname.split('/').pop()!); return Promise.resolve(new Response(null, { status: 204 })); }
  if (u.pathname === '/upload/drive/v3/files' && method === 'POST') return json(200, {}, { location: 'https://www.googleapis.com/upload/session-1' });
  if (u.pathname === '/upload/session-1' && method === 'PUT') { uploaded = Buffer.from(init!.body as Uint8Array); return json(200, { id: 'new', size: String(uploaded.length) }); }
  return json(404, { error: { message: `Unexpected ${method} ${u.pathname}` } });
}

beforeAll(() => { vi.spyOn(globalThis, 'fetch').mockImplementation(fakeGoogle as typeof fetch); });
afterAll(async () => {
  vi.restoreAllMocks();
  await saveIntegrationSettings({ GOOGLE_DRIVE_CLIENT_ID: null, GOOGLE_DRIVE_CLIENT_SECRET: null, GOOGLE_DRIVE_REFRESH_TOKEN: null, GOOGLE_DRIVE_EMAIL: null, GOOGLE_DRIVE_FOLDER_ID: null, GOOGLE_DRIVE_LAST: null, GOOGLE_DRIVE_KEEP: null });
});

describe('Google Drive backups', () => {
  it('shows only the keys an admin types; the connection itself is never shown or typed in', async () => {
    const a = await as(ADMIN);
    const k = await a.get('/api/admin/integrations/keys');
    const g = k.body.groups.find((x: { id: string }) => x.id === 'gdrive');
    expect(g.fields.map((f: { key: string }) => f.key)).toEqual(['GOOGLE_DRIVE_CLIENT_ID', 'GOOGLE_DRIVE_CLIENT_SECRET', 'GOOGLE_DRIVE_KEEP']);
    expect(g.connected).toBe(false);
    expect((await a.put('/api/admin/integrations/keys', { values: { GOOGLE_DRIVE_REFRESH_TOKEN: 'x' } })).status).toBe(400);
    expect((await a.put('/api/admin/integrations/keys', { values: { GOOGLE_DRIVE_KEEP: 'lots' } })).status).toBe(400);
    expect((await (await as(MAYA)).get('/api/admin/backups/drive')).status).toBe(403);
  });

  it('checks the keys with Google, then connects through the popup', async () => {
    const a = await as(ADMIN);
    expect((await a.post('/api/admin/backups/drive/connect', {})).status).toBe(400); // no keys yet
    await a.put('/api/admin/integrations/keys', { values: { GOOGLE_DRIVE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_DRIVE_CLIENT_SECRET: 'wrong', GOOGLE_DRIVE_KEEP: '2' } });
    expect((await a.post('/api/admin/integrations/test/gdrive', {})).body).toMatchObject({ ok: false });
    await a.put('/api/admin/integrations/keys', { values: { GOOGLE_DRIVE_CLIENT_SECRET: 'secret' } });
    expect((await a.post('/api/admin/integrations/test/gdrive', {})).body.message).toContain('/api/gdrive/callback');
    const c = await a.post('/api/admin/backups/drive/connect', {});
    const auth = new URL(c.body.url);
    expect(auth.hostname).toBe('accounts.google.com');
    expect(auth.searchParams.get('scope')).toContain('drive.file');
    expect(auth.searchParams.get('access_type')).toBe('offline');
    // A forged / expired state is refused.
    expect((await request(app).get('/api/gdrive/callback?code=abc&state=nope')).text).toContain('wasn’t connected');
    const me = (await a.get('/api/auth/me')).body;
    const cb = await request(app).get(`/api/gdrive/callback?code=abc&state=${encodeURIComponent(driveState(me.user?.id ?? me.id))}`);
    expect(cb.text).toContain('Google Drive connected');
    expect(cb.text).toContain('backups@example.com');
    expect(enabled.gdrive()).toBe(true);
    expect(cfg.gdrive()).toMatchObject({ email: 'backups@example.com', folderId: 'folder-1', refreshToken: 'rt-1', keep: 2 });
    const st = (await a.get('/api/admin/backups/drive')).body;
    expect(st).toMatchObject({ connected: true, email: 'backups@example.com', keep: 2 });
    expect(JSON.stringify(st)).not.toContain('rt-1');
  });

  it('uploads a full gzipped copy of the database and keeps only the newest copies', async () => {
    const r = await runDriveBackup();
    expect(r).toMatchObject({ ok: true });
    expect(r.message).toContain('backups@example.com');
    const sql = gunzipSync(uploaded!).toString('utf8');
    expect(sql).toContain('CREATE TABLE `leads`');
    expect(sql).toContain('INSERT INTO `leads`');
    expect(sql).toMatch(/Dump completed/);
    expect(deleted.sort()).toEqual(['old1', 'old2']); // keep 2: the new one and old3
    const st = (await (await as(ADMIN)).get('/api/admin/backups/drive')).body;
    expect(st.last).toMatchObject({ ok: true });
  });

  it('disconnect forgets the account; backups already in the Drive stay', async () => {
    const a = await as(ADMIN);
    expect((await a.delete('/api/admin/backups/drive')).status).toBe(200);
    expect(seen.some((x) => x.url.includes('/revoke'))).toBe(true);
    expect(enabled.gdrive()).toBe(false);
    expect((await a.post('/api/admin/backups/drive/run', {})).status).toBe(400);
  });
});
