// Meta (Facebook / Instagram) ads reporting, read-only: pulls spend, reach, clicks and leads per ad per day from the
// ad account, plus each campaign's status and budget. Bliss never changes anything in the ad account.
import { and, eq, isNull, like, or } from 'drizzle-orm';
import { db, pool } from '../db/client.js';
import { agencies, leads, notes } from '../db/schema.js';
import { cfg, enabled } from './settings.js';

type Insight = {
  date_start: string; ad_id: string; ad_name?: string; adset_id?: string; adset_name?: string; campaign_id?: string; campaign_name?: string;
  spend?: string; impressions?: string; reach?: string; clicks?: string; actions?: { action_type: string; value: string }[];
};
type Campaign = { id: string; name?: string; status?: string; effective_status?: string; objective?: string; daily_budget?: string; lifetime_budget?: string };
type Page<T> = { data?: T[]; paging?: { next?: string }; error?: { message: string; code?: number } };

/** The last sync, for the Meta Ads page. */
export const metaSync = { at: null as Date | null, error: '' as string, running: false };

const token = () => { const f = cfg.facebook(); return f.adsToken || f.pageToken; };
const graphUrl = (path: string, params: Record<string, string>) => {
  const f = cfg.facebook();
  const u = new URL(`https://graph.facebook.com/${f.graphVersion}/${path}`);
  Object.entries({ ...params, access_token: token() }).forEach(([k, v]) => u.searchParams.set(k, v));
  return u.toString();
};
/** Fetches every page of a Graph API list (Meta pages results). */
export async function graphAll<T>(path: string, params: Record<string, string>, fetcher: typeof fetch = fetch): Promise<T[]> {
  const out: T[] = [];
  let url: string | undefined = graphUrl(path, params);
  for (let i = 0; url && i < 50; i++) {
    const r = (await (await fetcher(url)).json()) as Page<T>;
    if (r.error) throw new Error(r.error.message);
    out.push(...(r.data ?? []));
    url = r.paging?.next;
  }
  return out;
}

/** Meta counts lead-form leads under a few action names; use the first one present. */
export function leadCount(actions: Insight['actions']): number {
  for (const t of ['lead', 'onsite_conversion.lead_grouped', 'leadgen_grouped', 'offsite_conversion.fb_pixel_lead']) {
    const a = actions?.find((x) => x.action_type === t);
    if (a) return Math.round(Number(a.value) || 0);
  }
  return 0;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const money = (cents?: string) => (cents == null || cents === '' ? null : Number(cents) / 100);

/** Pulls the last `days` days of ad results and all campaigns into Bliss. */
export async function syncMetaAds(agencyId: string, days: number, fetcher: typeof fetch = fetch) {
  const acct = `act_${cfg.facebook().adAccountId}`;
  const until = new Date(), since = new Date(Date.now() - (days - 1) * 864e5);
  const rows = await graphAll<Insight>(`${acct}/insights`, {
    level: 'ad', time_increment: '1', limit: '500',
    time_range: JSON.stringify({ since: ymd(since), until: ymd(until) }),
    fields: 'ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,impressions,reach,clicks,actions',
  }, fetcher);
  for (const r of rows) {
    await pool.query(
      `INSERT INTO meta_ad_stats (agency_id, day, ad_id, ad_name, adset_id, adset_name, campaign_id, campaign_name, spend, impressions, reach, clicks, leads, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NOW(3))
       ON DUPLICATE KEY UPDATE ad_name=VALUES(ad_name), adset_id=VALUES(adset_id), adset_name=VALUES(adset_name), campaign_id=VALUES(campaign_id), campaign_name=VALUES(campaign_name),
         spend=VALUES(spend), impressions=VALUES(impressions), reach=VALUES(reach), clicks=VALUES(clicks), leads=VALUES(leads), updated_at=NOW(3)`,
      [agencyId, r.date_start, r.ad_id, r.ad_name ?? null, r.adset_id ?? null, r.adset_name ?? null, r.campaign_id ?? null, r.campaign_name ?? null,
        Number(r.spend ?? 0), Number(r.impressions ?? 0), Number(r.reach ?? 0), Number(r.clicks ?? 0), leadCount(r.actions)]);
  }
  const camps = await graphAll<Campaign>(`${acct}/campaigns`, { fields: 'id,name,status,effective_status,objective,daily_budget,lifetime_budget', limit: '200' }, fetcher);
  for (const c of camps) {
    await pool.query(
      `INSERT INTO meta_campaigns (agency_id, campaign_id, name, status, effective_status, objective, daily_budget, lifetime_budget, updated_at)
       VALUES (?,?,?,?,?,?,?,?,NOW(3))
       ON DUPLICATE KEY UPDATE name=VALUES(name), status=VALUES(status), effective_status=VALUES(effective_status), objective=VALUES(objective),
         daily_budget=VALUES(daily_budget), lifetime_budget=VALUES(lifetime_budget), updated_at=NOW(3)`,
      [agencyId, c.id, c.name ?? null, c.status ?? null, c.effective_status ?? null, c.objective ?? null, money(c.daily_budget), money(c.lifetime_budget)]);
  }
  return { rows: rows.length, campaigns: camps.length };
}

/** Older Facebook leads only kept the campaign and ad names in their intake note: copy them onto the lead. */
export async function backfillLeadCampaigns() {
  const rows = await db.select({ id: leads.id, body: notes.body }).from(leads)
    .innerJoin(notes, and(eq(notes.leadId, leads.id), like(notes.body, 'Meta lead%')))
    .where(and(isNull(leads.metaCampaignName), isNull(leads.metaCampaignId), or(like(leads.source, 'Facebook%'), like(leads.source, 'Instagram%'))))
    .limit(2000);
  for (const r of rows) {
    const camp = /^Campaign: (.+)$/m.exec(r.body)?.[1]?.trim();
    const ad = /^Ad: (.+)$/m.exec(r.body)?.[1]?.trim();
    if (camp || ad) await db.update(leads).set({ metaCampaignName: camp ?? null, metaAdName: ad ?? null }).where(eq(leads.id, r.id));
  }
  return rows.length;
}

let lastRun = 0;
/** Called by the background worker: every 20 minutes, the last 3 days (the first time, 90 days). */
let backfilled = false;
export async function metaAdsHousekeeping() {
  if (!backfilled) { backfilled = true; await backfillLeadCampaigns().catch((e) => console.error('Meta lead campaign backfill failed', e)); }
  if (!enabled.metaAds() || Date.now() - lastRun < 20 * 60_000) return;
  lastRun = Date.now();
  metaSync.running = true;
  try {
    const agencyId = cfg.defaultAgencyId() || (await db.select({ id: agencies.id }).from(agencies).limit(1))[0]?.id;
    if (!agencyId) return;
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM meta_ad_stats WHERE agency_id = ?', [agencyId]) as unknown as [[{ n: number }]];
    await syncMetaAds(agencyId, Number(n) ? 3 : 90);
    await backfillLeadCampaigns();
    metaSync.at = new Date(); metaSync.error = '';
  } catch (e) {
    metaSync.error = e instanceof Error ? e.message : String(e);
    console.error('Meta ads sync failed:', metaSync.error);
  } finally { metaSync.running = false; }
}

/** Run the next sync right away (after the keys are saved, or "Refresh now"). */
export function metaSyncSoon() { lastRun = 0; }
