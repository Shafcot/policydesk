// Meta Ads page: Meta's numbers (spend, clicks, leads, cost per lead) next to what those leads became in Bliss.
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/client.js';
import { NOT_REACHED } from '../domain.js';
import { ah, badRequest } from '../lib/http.js';
import type { AuthedRequest } from '../middleware/auth.js';
import { cfg, enabled } from '../integrations/settings.js';
import { metaSync, metaSyncSoon } from '../integrations/metaAds.js';
import { getSettings } from '../services/rules.js';
import { zonedToUtc } from '../services/hours.js';

export const metaAdsRouter = Router();

type Stat = { campaign_id: string | null; campaign_name: string | null; adset_id: string | null; adset_name: string | null; ad_id: string; ad_name: string | null; spend: number; impressions: number; reach: number; clicks: number; leads: number };
type BlissLead = { id: string; campaign_id: string | null; campaign_name: string | null; ad_id: string | null; ad_name: string | null; bad: number; reached: number; quoted: number; won: number; revenue: number };

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rows = async <T>(q: string, p: unknown[]) => (await pool.query(q, p))[0] as T[];

metaAdsRouter.get('/meta-ads', ah<AuthedRequest>(async (req, res) => {
  const q = z.object({ from: day, to: day }).parse(req.query);
  if (q.to < q.from) throw badRequest('The end date must be on or after the start date');
  const agencyId = req.user.agencyId;
  const st = await getSettings(agencyId);
  const [fy, fm, fd] = q.from.split('-').map(Number), [ty, tm, td] = q.to.split('-').map(Number);
  const start = zonedToUtc(fy, fm, fd, 0, 0, st.timezone), end = zonedToUtc(ty, tm, td + 1, 0, 0, st.timezone);

  const stats = await rows<Stat>(
    `SELECT campaign_id, MAX(campaign_name) campaign_name, adset_id, MAX(adset_name) adset_name, ad_id, MAX(ad_name) ad_name,
       CAST(SUM(spend) AS DOUBLE) spend, CAST(SUM(impressions) AS SIGNED) impressions, CAST(SUM(reach) AS SIGNED) reach, CAST(SUM(clicks) AS SIGNED) clicks, CAST(SUM(leads) AS SIGNED) leads
     FROM meta_ad_stats WHERE agency_id = ? AND day BETWEEN ? AND ? GROUP BY campaign_id, adset_id, ad_id`, [agencyId, q.from, q.to]);
  const daily = await rows<{ day: string; spend: number; leads: number; clicks: number }>(
    `SELECT DATE_FORMAT(day, '%Y-%m-%d') day, CAST(SUM(spend) AS DOUBLE) spend, CAST(SUM(leads) AS SIGNED) leads, CAST(SUM(clicks) AS SIGNED) clicks
     FROM meta_ad_stats WHERE agency_id = ? AND day BETWEEN ? AND ? GROUP BY day ORDER BY day`, [agencyId, q.from, q.to]);
  const campaigns = await rows<{ campaign_id: string; name: string | null; status: string | null; effective_status: string | null; daily_budget: number | null; lifetime_budget: number | null }>(
    'SELECT campaign_id, name, status, effective_status, CAST(daily_budget AS DOUBLE) daily_budget, CAST(lifetime_budget AS DOUBLE) lifetime_budget FROM meta_campaigns WHERE agency_id = ?', [agencyId]);
  // Facebook / Instagram leads that arrived in Bliss in the range, and what became of them.
  const notReached = NOT_REACHED.map(() => '?').join(',');
  const bliss = await rows<BlissLead>(
    `SELECT l.id, l.meta_campaign_id campaign_id, l.meta_campaign_name campaign_name, l.meta_ad_id ad_id, l.meta_ad_name ad_name,
       (l.bad_reason IS NOT NULL) bad,
       EXISTS(SELECT 1 FROM calls c WHERE c.lead_id = l.id AND c.result NOT IN (${notReached})) reached,
       (l.stage IN ('quoted','won') OR EXISTS(SELECT 1 FROM calls c WHERE c.lead_id = l.id AND c.result = 'quoted')) quoted,
       (l.stage = 'won' OR EXISTS(SELECT 1 FROM customers cu WHERE cu.lead_id = l.id)) won,
       COALESCE((SELECT CAST(SUM(s.premium) AS DOUBLE) FROM sales s JOIN customers cu ON cu.id = s.customer_id WHERE cu.lead_id = l.id), 0) revenue
     FROM leads l WHERE l.agency_id = ? AND l.created_at >= ? AND l.created_at < ? AND (l.source = 'Meta' OR l.source LIKE 'Facebook%' OR l.source LIKE 'Instagram%' OR l.meta_campaign_id IS NOT NULL)`,
    [...NOT_REACHED, agencyId, start, end]);

  // Group Bliss leads by campaign (id when known, else the campaign name from older leads) and by ad.
  const nameToId = new Map<string, string>();
  for (const s of stats) if (s.campaign_name && s.campaign_id) nameToId.set(s.campaign_name, s.campaign_id);
  for (const c of campaigns) if (c.name) nameToId.set(c.name, c.campaign_id);
  const adNameToId = new Map<string, string>();
  for (const s of stats) if (s.ad_name) adNameToId.set(`${s.campaign_id}|${s.ad_name}`, s.ad_id);
  const outcome = () => ({ leads: 0, good: 0, bad: 0, reached: 0, quoted: 0, sold: 0, revenue: 0 });
  type Outcome = ReturnType<typeof outcome>;
  const add = (o: Outcome, l: BlissLead) => { o.leads++; if (Number(l.bad)) o.bad++; else o.good++; if (Number(l.reached)) o.reached++; if (Number(l.quoted)) o.quoted++; if (Number(l.won)) o.sold++; o.revenue += Number(l.revenue); };
  const byCamp = new Map<string, Outcome>(), byAd = new Map<string, Outcome>(), total = outcome();
  for (const l of bliss) {
    add(total, l);
    const cid = l.campaign_id ?? (l.campaign_name ? nameToId.get(l.campaign_name) ?? `name:${l.campaign_name}` : 'unknown');
    if (!byCamp.has(cid)) byCamp.set(cid, outcome()); add(byCamp.get(cid)!, l);
    const aid = l.ad_id ?? (l.ad_name ? adNameToId.get(`${cid}|${l.ad_name}`) : undefined);
    if (aid) { if (!byAd.has(aid)) byAd.set(aid, outcome()); add(byAd.get(aid)!, l); }
  }

  const sum = (xs: Stat[]) => xs.reduce((t, s) => ({ spend: t.spend + Number(s.spend), impressions: t.impressions + Number(s.impressions), reach: t.reach + Number(s.reach), clicks: t.clicks + Number(s.clicks), leads: t.leads + Number(s.leads) }), { spend: 0, impressions: 0, reach: 0, clicks: 0, leads: 0 });
  const campIds = new Set<string>([...stats.map((s) => s.campaign_id ?? 'unknown'), ...byCamp.keys()]);
  const campaignRows = [...campIds].map((cid) => {
    const mine = stats.filter((s) => (s.campaign_id ?? 'unknown') === cid);
    const meta = campaigns.find((c) => c.campaign_id === cid);
    const name = meta?.name ?? mine[0]?.campaign_name ?? (cid.startsWith('name:') ? cid.slice(5) : cid === 'unknown' ? 'Campaign not recorded (older leads)' : cid);
    const ads = mine.map((s) => ({ id: s.ad_id, name: s.ad_name ?? s.ad_id, adset: s.adset_name ?? '', ...sum([s]), bliss: byAd.get(s.ad_id) ?? outcome() })).sort((a, b) => b.spend - a.spend);
    return { id: cid, name, status: meta?.effective_status ?? meta?.status ?? null, dailyBudget: meta?.daily_budget ?? null, lifetimeBudget: meta?.lifetime_budget ?? null, ...sum(mine), bliss: byCamp.get(cid) ?? outcome(), ads };
  }).sort((a, b) => b.spend - a.spend || b.bliss.leads - a.bliss.leads);

  const f = cfg.facebook();
  res.json({
    connected: enabled.metaAds(), adAccountId: f.adAccountId ? `act_${f.adAccountId}` : null,
    lastSync: metaSync.at?.toISOString() ?? null, syncing: metaSync.running, error: metaSync.error || null,
    hasData: (await rows<{ n: number }>('SELECT COUNT(*) n FROM meta_ad_stats WHERE agency_id = ?', [agencyId]))[0]?.n > 0,
    totals: { ...sum(stats), bliss: total }, daily, campaigns: campaignRows,
  });
}));

metaAdsRouter.post('/meta-ads/refresh', ah<AuthedRequest>(async (_req, res) => {
  if (!enabled.metaAds()) throw badRequest('Add the ad account ID and token in Settings → Integrations → Meta Ads reporting first.');
  metaSyncSoon();
  res.json({ ok: true });
}));
