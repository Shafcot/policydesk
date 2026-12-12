// Property lookups (Quick links on the lead card): finds the Redfin or realtor.com page for an address on the
// server, so the browser opens that page directly instead of going through Google's "Redirect Notice" screen.
// Read-only lookups on public search pages; nothing about the lead is stored or sent anywhere but the address.
import { Router } from 'express';
import { z } from 'zod';
import { ah } from '../lib/http.js';

export const propertyLinkRouter = Router();

type Site = 'redfin' | 'realtor';
const HOST: Record<Site, string> = { redfin: 'redfin.com', realtor: 'realtor.com' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const cache = new Map<string, { url: string; at: number }>();
const DAY = 24 * 3600_000;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

async function get(f: Fetcher, url: string, accept = 'text/html'): Promise<string> {
  const r = await f(url, { headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en-US,en;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

/** A listing page on the site (not its home or a search page). */
export function isListing(site: Site, url: string): boolean {
  try {
    const u = new URL(url);
    if (!u.hostname.endsWith(HOST[site])) return false;
    return site === 'redfin' ? /\/home\/\d+/.test(u.pathname) : /\/realestateandhomes-detail\//.test(u.pathname);
  } catch { return false; }
}

/** Redfin's own address search. */
async function redfin(f: Fetcher, addr: string): Promise<string | null> {
  const txt = await get(f, `https://www.redfin.com/stingray/do/location-autocomplete?location=${encodeURIComponent(addr)}&v=2`, 'application/json');
  const j = JSON.parse(txt.replace(/^\{\}&&/, '').replace(/^[^{]*/, ''));
  const rows = [j?.payload?.exactMatch, ...((j?.payload?.sections ?? []).flatMap((s: { rows?: unknown[] }) => s.rows ?? []))] as { url?: string }[];
  const hit = rows.find((r) => r?.url && /\/home\/\d+/.test(r.url));
  return hit?.url ? `https://www.redfin.com${hit.url}` : null;
}

/** realtor.com's own address search: builds the listing link from its property id. */
async function realtor(f: Fetcher, addr: string): Promise<string | null> {
  const txt = await get(f, `https://parser-external.geo.moveaws.com/suggest?input=${encodeURIComponent(addr)}&client_id=rdc-home&limit=3&area_types=address`, 'application/json');
  const j = JSON.parse(txt);
  const a = (j?.autocomplete ?? []).find((x: { mpr_id?: string }) => x?.mpr_id);
  if (!a) return null;
  const id = String(a.mpr_id);
  const slug = [a.line, a.city, a.state_code, a.postal_code].map((v: string | undefined) => String(v ?? '').trim().replace(/\s+/g, '-')).filter(Boolean).join('_');
  return `https://www.realtor.com/realestateandhomes-detail/${slug}_M${id.slice(0, 5)}-${id.slice(5)}`;
}

/** First result for the site from a plain web search (DuckDuckGo, then Google). */
async function search(f: Fetcher, site: Site, addr: string): Promise<string | null> {
  const q = encodeURIComponent(`${addr} site:${HOST[site]}`);
  try {
    const html = await get(f, `https://html.duckduckgo.com/html/?q=${q}`);
    for (const m of html.matchAll(/uddg=([^&"']+)/g)) { const u = decodeURIComponent(m[1]); if (isListing(site, u)) return u; }
  } catch { /* try Google */ }
  try {
    const html = await get(f, `https://www.google.com/search?btnI=1&q=${q}`);
    for (const m of html.matchAll(/(?:url\?q=|href=")(https?:\/\/[^"&]+)/g)) { const u = decodeURIComponent(m[1]); if (isListing(site, u)) return u; }
  } catch { /* give up */ }
  return null;
}

export async function findPropertyUrl(site: Site, addr: string, f: Fetcher = fetch): Promise<string | null> {
  const key = `${site}|${addr.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < DAY) return hit.url;
  let url: string | null = null;
  try { url = await (site === 'redfin' ? redfin(f, addr) : realtor(f, addr)); } catch { url = null; }
  if (!url) url = await search(f, site, addr);
  if (url) { cache.set(key, { url, at: Date.now() }); if (cache.size > 2000) cache.delete(cache.keys().next().value!); }
  return url;
}

propertyLinkRouter.get('/property-link', ah(async (req, res) => {
  const q = z.object({ site: z.enum(['redfin', 'realtor']), addr: z.string().trim().min(3).max(200) }).parse(req.query);
  res.json({ url: await findPropertyUrl(q.site, q.addr) });
}));
