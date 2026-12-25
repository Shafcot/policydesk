// Facebook lead catch-up: a safety net under the Facebook webhook. Every 15 minutes Bliss asks Facebook for the
// leads on the Page's lead forms and adds any it doesn't have yet. So a lead is never lost when a webhook is
// missed or the connection breaks for a while: once it works again, everything since the last good check comes in.
// Leads that arrive late (over 2 hours old) come in quietly: no automations, texts or alerts, real arrival time kept.
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { agencies, leads, notes } from '../db/schema.js';
import { getSettings } from '../services/rules.js';
import { META_SOURCE } from '../domain.js';
import { cfg, enabled } from './settings.js';
import { intake, metaLeadNote, metaLeadToLead, type MetaLead } from './webhooks.js';

type Graph = (path: string, token: string) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const realGraph: Graph = async (path, token) => {
  const v = cfg.facebook().graphVersion;
  const url = path.startsWith('https://') ? path : `https://graph.facebook.com/${v}/${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const j = await r.json();
  if (j?.error) throw new Error(j.error.message ?? 'Facebook error');
  return j;
};

/** Health of the Facebook connection, as last seen by the catch-up. */
export const fbHealth = { ok: null as boolean | null, checkedAt: null as Date | null, lastOkAt: null as Date | null, error: '', added: 0, pages: [] as string[] };

const LATE_MS = 2 * 3600_000;
const LEAD_FIELDS = 'id,created_time,field_data,form_id,campaign_id,campaign_name,adset_id,ad_id,ad_name,platform,is_organic';

async function all(graph: Graph, path: string, token: string, max = 2000) {
  const out: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  let page = await graph(path, token);
  while (page) {
    out.push(...(page.data ?? []));
    if (out.length >= max || !page.paging?.next) break;
    page = await graph(page.paging.next, token);
  }
  return out;
}

/** Leadgen IDs Bliss already has (the Facebook webhook writes "Meta lead ID: …" in a note). */
async function knownIds(ids: string[]): Promise<Set<string>> {
  const have = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const rows = await db.select({ body: notes.body }).from(notes).where(and(like(notes.body, '%Meta lead ID:%'), sql`(${sql.join(chunk.map((id) => sql`${notes.body} LIKE ${'%Meta lead ID: ' + id + '%'}`), sql` OR `)})`));
    for (const r of rows) for (const id of chunk) if (r.body.includes(`Meta lead ID: ${id}`)) have.add(id);
  }
  return have;
}

/** Adds every Facebook lead created after `since` that Bliss doesn't have yet. */
export async function facebookCatchup(agencyId: string, since: Date, graph: Graph = realGraph) {
  const token = cfg.facebook().pageToken;
  const st = await getSettings(agencyId);
  const when = (d: Date) => d.toLocaleString('en-US', { timeZone: st.timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  // A system user token lists its Pages (with Page tokens); a Page token is the Page itself.
  let pages: { id: string; name: string; access_token: string }[] = [];
  try { pages = (await all(graph, 'me/accounts?fields=id,name,access_token&limit=100', token)).filter((p) => p.access_token); } catch { /* a Page token */ }
  if (!pages.length) { const me = await graph('me?fields=id,name', token); pages = [{ id: me.id, name: me.name, access_token: token }]; }

  const found: (MetaLead & { formName: string })[] = [];
  const filter = encodeURIComponent(JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since.getTime() / 1000) }]));
  for (const p of pages) {
    const forms = await all(graph, `${p.id}/leadgen_forms?fields=id,name&limit=100`, p.access_token, 500);
    for (const f of forms) {
      const ls = await all(graph, `${f.id}/leads?fields=${LEAD_FIELDS}&limit=100&filtering=${filter}`, p.access_token);
      for (const l of ls) found.push({ ...l, form_id: l.form_id ?? f.id, formName: f.name ?? '' });
    }
  }
  const have = await knownIds(found.map((l) => String(l.id)));
  let added = 0, dupes = 0;
  for (const l of found.sort((a, b) => String(a.created_time).localeCompare(String(b.created_time)))) {
    if (have.has(String(l.id))) continue;
    const created = l.created_time ? new Date(l.created_time) : new Date();
    const late = Date.now() - created.getTime() > LATE_MS;
    const note = metaLeadNote(l, l.formName, String(l.id)) + (late ? `\nAdded late from Facebook. Submitted ${when(created)}.` : '');
    const r = await intake(agencyId, META_SOURCE, metaLeadToLead(l, l.formName), { allowNoPhone: true, note, quiet: late ? { createdAt: created } : undefined });
    if (r.ok && !r.duplicate && r.id) {
      added++;
      await db.update(leads).set({ metaCampaignId: l.campaign_id ?? null, metaCampaignName: l.campaign_name ?? null, metaAdsetId: l.adset_id ?? null, metaAdId: l.ad_id ?? null, metaAdName: l.ad_name ?? null }).where(eq(leads.id, r.id));
    } else if (r.ok) dupes++;
  }
  return { pages: pages.map((p) => p.name), found: found.length, added, duplicates: dupes };
}

/** Is the Page still sending new leads to Bliss? Re-subscribes it if the subscription was lost. */
export async function ensureLeadgenSubscription(graph: Graph = realGraph) {
  const token = cfg.facebook().pageToken;
  let pages: { id: string; name: string; access_token: string }[] = [];
  try { pages = (await all(graph, 'me/accounts?fields=id,name,access_token&limit=100', token)).filter((p) => p.access_token); } catch { /* Page token */ }
  const out: { page: string; subscribed: boolean; fixed?: boolean; error?: string }[] = [];
  for (const p of pages) {
    try {
      const subs = await graph(`${p.id}/subscribed_apps?fields=id,subscribed_fields`, p.access_token);
      const ok = (subs.data ?? []).some((a: { subscribed_fields?: string[] }) => a.subscribed_fields?.includes('leadgen'));
      if (ok) { out.push({ page: p.name, subscribed: true }); continue; }
      const v = cfg.facebook().graphVersion;
      const r = await fetch(`https://graph.facebook.com/${v}/${p.id}/subscribed_apps?subscribed_fields=leadgen&access_token=${encodeURIComponent(p.access_token)}`, { method: 'POST' }).then((x) => x.json());
      out.push({ page: p.name, subscribed: !!r.success, fixed: !!r.success, error: r.error?.message });
    } catch (e) { out.push({ page: p.name, subscribed: false, error: e instanceof Error ? e.message : String(e) }); }
  }
  return out;
}

let lastRun = 0, lastOkSince: Date | null = null, subscriptionChecked = 0;
/** Runs from the worker loop: every 15 minutes, catch up on leads since the last good check. */
export async function facebookHousekeeping(graph: Graph = realGraph) {
  if (!enabled.facebook() || Date.now() - lastRun < 15 * 60_000) return;
  lastRun = Date.now();
  const agencyId = cfg.defaultAgencyId() || (await db.select({ id: agencies.id }).from(agencies).orderBy(agencies.createdAt).limit(1))[0]?.id;
  if (!agencyId) return;
  // First run: start from the newest Facebook lead Bliss has (so a gap from a broken connection is filled), at most 90 days back.
  if (!lastOkSince) {
    const [row] = await db.select({ at: sql<Date>`max(${leads.createdAt})` }).from(leads).where(and(eq(leads.agencyId, agencyId), inArray(leads.source, [META_SOURCE, 'Facebook Ads', 'Facebook'])));
    const newest = row?.at ? new Date(row.at) : null;
    lastOkSince = new Date(Math.max(Date.now() - 89 * 86400_000, (newest?.getTime() ?? 0) - 86400_000));
  }
  const startedAt = new Date();
  fbHealth.checkedAt = startedAt;
  try {
    const r = await facebookCatchup(agencyId, lastOkSince, graph);
    if (Date.now() - subscriptionChecked > 6 * 3600_000) { subscriptionChecked = Date.now(); await ensureLeadgenSubscription(graph).catch(() => undefined); }
    lastOkSince = new Date(startedAt.getTime() - 3600_000); // overlap an hour; duplicates are skipped
    Object.assign(fbHealth, { ok: true, lastOkAt: startedAt, error: '', added: fbHealth.added + r.added, pages: r.pages });
    if (r.added) console.log(`facebook catch-up added ${r.added} lead(s)`);
  } catch (e) {
    Object.assign(fbHealth, { ok: false, error: e instanceof Error ? e.message : String(e) });
    console.error('facebook catch-up failed:', fbHealth.error);
  }
}
