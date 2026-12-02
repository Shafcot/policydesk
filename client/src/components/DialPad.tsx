// Phone keypad: the dial pad for typing a number, and in-call touch tones (press 1 for sales…).
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { fullName, type Lead } from '../lib/domain';
import { useTeam } from '../lib/hooks';
import { prettyNumber as pretty } from './NumberPicker';
import { Icon } from './Icon';

const KEYS: [string, string][] = [['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', '']];

export function Keypad({ onKey, compact }: { onKey: (k: string) => void; compact?: boolean }) {
  return (
    <div className={`keypad ${compact ? 'compact' : ''}`}>
      {KEYS.map(([k, sub]) => (
        <button key={k} type="button" className="key" onClick={() => onKey(k)} aria-label={k === '*' ? 'star' : k === '#' ? 'pound' : k}>
          <span>{k}</span>{!compact && <small>{sub || ' '}</small>}
        </button>
      ))}
    </div>
  );
}

/** Formats as the agent types: (512) 555-0123, or leaves +international numbers alone. */
export const formatTyped = (v: string) => {
  if (v.startsWith('+') && !v.startsWith('+1')) return v;
  const d = v.replace(/\D/g, '').replace(/^1(?=\d{10})/, '');
  if (d.length <= 3) return d;
  if (d.length <= 6) return `(${d.slice(0, 3)}) ${d.slice(3)}`;
  if (d.length <= 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  return v;
};

/** Number entry + keypad + call button. Typing on the keyboard works too; typing a name finds leads and teammates to call. */
export function DialPad({ onCall, onCallLead, busy, error, callingFrom }: { onCall: (number: string) => void; onCallLead?: (l: Lead) => void; busy?: boolean; error?: string; callingFrom?: string | null }) {
  const [v, setV] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const term = v.trim();
  const searching = /[a-z@]/i.test(term) && term.length >= 2;
  const digits = searching ? '' : v.replace(/[^\d+]/g, '');
  const valid = digits.replace(/\D/g, '').length >= 10 || (digits.startsWith('+') && digits.length >= 9);
  const press = (k: string) => { setV((x) => (/[a-z]/i.test(x) ? k : k === '+' ? (x ? x : '+') : x + k)); input.current?.focus(); };
  const team = useTeam();
  const leadsQ = useQuery({ queryKey: ['dial-search', term], queryFn: () => api<Lead[]>(`/leads?q=${encodeURIComponent(term)}&limit=6`), enabled: searching, staleTime: 15_000 });
  const staff = searching ? (team.data ?? []).filter((u) => u.active !== false && u.name.toLowerCase().includes(term.toLowerCase())).slice(0, 4) : [];
  const leadHits = searching ? (leadsQ.data ?? []).filter((l) => l.phone).slice(0, 6) : [];
  return (
    <form className="dialpad" onSubmit={(e) => { e.preventDefault(); if (searching) { if (leadHits[0] && onCallLead) onCallLead(leadHits[0]); return; } if (valid && !busy) onCall(digits); }}>
      <div className="dial-display">
        <input ref={input} className={searching ? '' : 'mono'} autoComplete="off" placeholder="Number, lead or teammate" value={searching || /[a-z]/i.test(v) ? v : formatTyped(v)} aria-label="Phone number, lead or teammate"
          onChange={(e) => { const x = e.target.value; setV(/[a-z@]/i.test(x) ? x.slice(0, 60) : x.replace(/[^\d+*#]/g, '')); }} />
        {v && <button type="button" className="icon-btn sm" onClick={() => setV((x) => x.slice(0, -1))} onDoubleClick={() => setV('')} aria-label="Delete" title="Delete (double-click to clear)"><Icon name="left" className="sm" /></button>}
      </div>
      {searching ? (
        <div className="dial-results" role="list">
          {staff.length > 0 && <small className="muted dial-results-h">Team</small>}
          {staff.map((u) => {
            const num = u.phone || u.twilioNumber;
            return <button type="button" role="listitem" key={u.id} className="dial-hit" disabled={!num || busy} onClick={() => num && onCall(num)}>
              <span className="av">{u.name.split(' ').map((x) => x[0]).join('').slice(0, 2)}</span>
              <span className="grow"><b>{u.name}</b><small>{num ? pretty(num) : 'No phone number saved'}</small></span><Icon name="phone" className="sm" /></button>;
          })}
          {leadHits.length > 0 && <small className="muted dial-results-h">Leads</small>}
          {leadHits.map((l) => (
            <button type="button" role="listitem" key={l.id} className="dial-hit" disabled={busy} onClick={() => (onCallLead ? onCallLead(l) : onCall(l.phone))}>
              <span className="av">{(l.firstName[0] ?? '') + (l.lastName[0] ?? '')}</span>
              <span className="grow"><b>{fullName(l)}</b><small>{pretty(l.phone)} · {l.line}</small></span><Icon name="phone" className="sm" /></button>
          ))}
          {!staff.length && !leadHits.length && <p className="muted" style={{ textAlign: 'center' }}>{leadsQ.isFetching ? 'Searching…' : 'Nobody found'}</p>}
        </div>
      ) : <Keypad onKey={(k) => press(k === '0' && v === '' ? '0' : k)} />}
      {error && <p className="optout" role="alert">{error}</p>}
      {!searching && <button className="btn accent lg dial-call" disabled={!valid || busy} aria-label="Call"><Icon name="phone" className="sm" />{busy ? 'Checking…' : 'Call'}</button>}
      {callingFrom !== undefined && <small className="help" style={{ textAlign: 'center' }}>{callingFrom ? `Calling from ${callingFrom}` : 'Calling from the agency’s default number'}</small>}
    </form>
  );
}
