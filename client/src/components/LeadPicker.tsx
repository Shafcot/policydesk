// Searchable lead picker: type a name, phone or email and pick from the matches (searches every lead, not a short list).
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { fullName, STG, type Lead } from '../lib/domain';
import { Icon } from './Icon';

export function LeadPicker({ id, value, onChange }: { id?: string; value: string; onChange: (leadId: string) => void }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [deb, setDeb] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { const t = setTimeout(() => setDeb(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  useEffect(() => {
    const h = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', h); return () => document.removeEventListener('mousedown', h);
  }, []);
  const picked = useQuery({ queryKey: ['lead-pick', value], queryFn: () => api<Lead>(`/leads/${value}`), enabled: !!value });
  const res = useQuery({ queryKey: ['lead-search', deb], queryFn: () => api<Lead[]>(`/leads${qs({ q: deb, limit: 25 })}`), enabled: deb.length > 1 });
  const label = picked.data ? `${fullName(picked.data)} · ${picked.data.phone || 'no phone'}` : '';
  return (
    <div className="search lead-picker" ref={box} style={{ maxWidth: 'none' }}>
      <Icon name="search" className="sm" />
      <input id={id} className="input" autoComplete="off" placeholder="Search by name, phone or email…"
        value={open ? q : label} onFocus={() => { setOpen(true); setQ(''); }} onChange={(e) => { setQ(e.target.value); setOpen(true); }} />
      {open && deb.length > 1 && (
        <div className="pop">
          {(res.data ?? []).map((l) => (
            <div key={l.id} className="li click" onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange(l.id); setOpen(false); setQ(''); }}>
              <div className="grow"><b>{fullName(l)}</b><small>{l.phone || 'no phone'} · {STG[l.stage].n}</small></div>
            </div>
          ))}
          {res.isFetching && !res.data && <div className="empty">Searching…</div>}
          {res.data && !res.data.length && <div className="empty">No matches</div>}
        </div>
      )}
      {open && deb.length <= 1 && <div className="pop"><div className="empty">Type at least 2 letters or digits</div></div>}
    </div>
  );
}
