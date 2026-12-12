import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { LeadDetail } from '../lib/domain';
import { useToast } from '../lib/toast';
import { Icon } from './Icon';

/** The lead's address as one line, e.g. "31937 Huntersville Rd, Sebeka, MN 56477". Empty when no street address is on file. */
export function leadAddress(l: Pick<LeadDetail, 'custom'>): string {
  const c = l.custom ?? {};
  const street = (c.address ?? '').trim();
  if (!street) return '';
  const stateZip = [c.state, c.zip].map((v) => (v ?? '').trim()).filter(Boolean).join(' ');
  return [street, (c.city ?? '').trim(), stateZip].filter(Boolean).join(', ');
}

const enc = encodeURIComponent;
/** DuckDuckGo's "I'm feeling ducky": jumps straight to the top result for that site (Google's version stops on a "Redirect Notice" page). */
const lucky = (addr: string, site: string) => `https://duckduckgo.com/?q=${enc(`!ducky ${addr} site:${site}`)}`;

/** `find`: Bliss looks the listing up first so the page opens directly (no Google "Redirect Notice"); `url` is the fallback. */
export const PROPERTY_LINKS: { label: string; url: (addr: string) => string; find?: 'redfin' | 'realtor' }[] = [
  { label: 'Property Lookup - Google Maps', url: (a) => `https://www.google.com/maps/search/?api=1&query=${enc(a)}` },
  { label: 'Property Lookup - Redfin', url: (a) => lucky(a, 'redfin.com'), find: 'redfin' },
  { label: 'Zillow Property Lookup', url: (a) => `https://www.zillow.com/homes/${enc(a.replace(/\s+/g, '-'))}_rb/` },
  { label: 'realtor.com', url: (a) => lucky(a, 'realtor.com'), find: 'realtor' },
];

/** "Quick links" menu on the lead card: start a Farmers quote and look the property up on Google Maps, Redfin, Zillow or realtor.com. */
export function QuickLinks({ lead }: { lead: LeadDetail }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const toast = useToast();
  const addr = leadAddress(lead);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);

  const farmers = useMutation({
    mutationFn: async () => {
      if (!['ready', 'quoted', 'won'].includes(lead.stage)) await api(`/leads/${lead.id}`, { method: 'PATCH', json: { stage: 'ready' } });
      await api(`/leads/${lead.id}/notes`, { method: 'POST', json: { body: 'Started a Farmers quote.' } });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['lead', lead.id] }); qc.invalidateQueries({ queryKey: ['leads'] });
      toast(lead.stage === 'quoted' || lead.stage === 'won' ? 'Farmers quote noted on the lead' : 'Farmers quote started: lead moved to Ready to Quote');
    },
    onError: (e) => toast(e instanceof Error ? e.message : 'Could not start the quote', 'alert'),
  });

  const openLink = (p: (typeof PROPERTY_LINKS)[number]) => {
    setOpen(false);
    const fallback = p.url(addr);
    if (!p.find) { window.open(fallback, '_blank', 'noopener,noreferrer'); return; }
    // Open the tab now (browsers block tabs opened after a wait), then send it to the listing once Bliss finds it.
    const w = window.open('', '_blank');
    if (!w) { window.open(fallback, '_blank', 'noopener,noreferrer'); return; }
    w.opener = null;
    w.document.title = 'Opening…';
    w.document.body.innerHTML = '<p style="font:15px system-ui,sans-serif;padding:24px;color:#53678A">Opening the property page…</p>';
    api<{ url: string | null }>(`/property-link?site=${p.find}&addr=${enc(addr)}`)
      .then((r) => { w.location.replace(r.url || fallback); })
      .catch(() => { w.location.replace(fallback); });
  };

  return (
    <div className="quick-links" ref={ref}>
      <button className="btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}><Icon name="home" className="sm" />Quick links</button>
      {open && (
        <div className="pop" role="menu">
          <button className="li" role="menuitem" disabled={farmers.isPending} onClick={() => { farmers.mutate(); setOpen(false); }}>Start Farmers Quote</button>
          {PROPERTY_LINKS.map((p) => (
            <button key={p.label} className="li" role="menuitem" disabled={!addr} onClick={() => openLink(p)}>{p.label}</button>
          ))}
          <small className="muted ql-addr">{addr ? <>Looks up: {addr}</> : 'No address on file. Add the street address under Location address to use the property lookups.'}</small>
        </div>
      )}
    </div>
  );
}
