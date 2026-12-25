import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { useMe } from '../lib/auth';
import { fullName, type Lead } from '../lib/domain';
import { ago, kmoney, money, pct, dur } from '../lib/format';
import { useOpenLead } from '../lib/leadLink';
import { Icon } from '../components/Icon';
import { Avatar, colorFor, Loading, PageHead, StagePill } from '../components/ui';
import { downloadCsv } from '../lib/csv';

type Report = {
  production: { month: string; label: string; premium: number }[];
  bySource: { name: string; premium: number; sold: number }[];
  byCarrier: { name: string; premium: number; sold: number }[];
  roi: { name: string; vendor: boolean; costFrom?: 'meta' | 'source'; leads: number; goodLeads: number; contacted?: number; contactedPct?: number; badLeads: number; costPerLead: number; cost: number; won: number; conversion: number; revenue: number; roi: number | null }[];
  agents: { id: string; name: string; premium: number; sold: number; personal: number; commercial: number; calls: number; contacts: number; goodLeads?: number; contacted?: number; quotes: number; leads: number; conversion: number; talkSec: number; avgCallSec: number }[];
};

const hm = (sec: number) => { const m = Math.round(sec / 60); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
const monthLabel = (m: string) => new Date(`${m}-01T12:00:00`).toLocaleDateString('en-US', { month: 'short' });

function HBars({ rows, onClick }: { rows: { name: string; value: number; color?: string; id?: string }[]; onClick?: (id: string) => void }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.length) return <p className="muted">No sales in this period.</p>;
  return (
    <div className="hbars">{rows.map((r) => (
      <div key={r.name} className={`hbar ${onClick ? 'click' : ''}`} onClick={() => onClick && r.id && onClick(r.id)}>
        <span className="lbl">{r.name}</span><div className="track"><i style={{ width: `${pct(r.value, max)}%`, ['--c' as string]: `var(${r.color ?? '--brand'})` }} /></div><span className="num">{kmoney(r.value)}</span>
      </div>
    ))}</div>
  );
}

/** A target month is named for the month it ends in: "Nov 20 – Dec 19" is December. */
const endMonth = (label: string) => { const m = label.split(' – ')[1]?.split(' ')[0] ?? ''; const full: Record<string, string> = { Jan: 'January', Feb: 'February', Mar: 'March', Apr: 'April', May: 'May', Jun: 'June', Jul: 'July', Aug: 'August', Sep: 'September', Oct: 'October', Nov: 'November', Dec: 'December' }; return full[m] ?? m; };

/** Dates as YYYY-MM-DD in the browser's time zone (the agency's office). */
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const todayIso = () => isoDay(new Date());
const monthStartIso = () => { const d = new Date(); d.setDate(1); return isoDay(d); };

export function Reports() {
  const { isAdmin } = useMe();
  // Period: Today, a number of target months, or custom dates.
  const [period, setPeriod] = useState<'today' | 'custom' | number>(6);
  const [custom, setCustom] = useState(() => ({ from: monthStartIso(), to: todayIso() }));
  const [drill, setDrill] = useState<string | null>(null);
  const range = period === 'today' ? `from=${todayIso()}&to=${todayIso()}` : period === 'custom' ? `from=${custom.from}&to=${custom.to}` : `months=${period}`;
  const badRange = period === 'custom' && (!custom.from || !custom.to || custom.to < custom.from);
  const { data, error } = useQuery({ queryKey: ['reports', range], queryFn: () => api<Report>(`/reports?${range}`), enabled: !badRange });
  const canPrint = (() => { try { return window.self === window.top; } catch { return false; } })();

  const head = (
    <PageHead title="Reports" sub={isAdmin ? 'Click an agent to drill down: agency → agent → lead.' : 'Your performance.'}
      actions={<>
        <div className="seg">{([['today', 'Today'], [1, 'This month'], [3, '3 months'], [6, '6 months'], [12, '12 months'], ['custom', 'Custom']] as const).map(([v, n]) => <button key={v} className={period === v ? 'on' : ''} onClick={() => setPeriod(v)}>{n}</button>)}</div>
        {period === 'custom' && <div className="row report-range">
          <input className="input" type="date" aria-label="From" value={custom.from} max={custom.to || undefined} onChange={(e) => setCustom({ ...custom, from: e.target.value })} />
          <span className="muted">to</span>
          <input className="input" type="date" aria-label="To" value={custom.to} min={custom.from || undefined} onChange={(e) => setCustom({ ...custom, to: e.target.value })} />
        </div>}
        {canPrint && <button className="btn" onClick={() => window.print()}><Icon name="print" className="sm" />Print</button>}
      </>} />
  );
  if (badRange) return <>{head}<p className="muted">Pick a start date and an end date on or after it.</p></>;
  if (error) return <>{head}<p className="muted">{error instanceof Error ? error.message : 'Couldn’t load the report'}</p></>;
  if (!data) return <>{head}<Loading /></>;
  if (drill && isAdmin) return <>{head}<Drill agentId={drill} range={range} name={data.agents.find((a) => a.id === drill)?.name ?? ''} onBack={() => setDrill(null)} /></>;

  const pmax = Math.max(1, ...data.production.map((p) => p.premium));
  const csv = (name: string, rows: (string | number | null)[][]) => <button className="btn sm ghost no-print" onClick={() => downloadCsv(`report-${name}.csv`, rows)}><Icon name="download" className="sm" />CSV</button>;
  return (
    <>
      {head}
      <div className="grid g2">
        {isAdmin && <section className="panel"><div className="panel-h"><h2>Leaderboard · sales by agent</h2>{csv('leaderboard', [['Agent', 'Premium', 'Policies'], ...data.agents.map((a) => [a.name, a.premium, a.sold])])}</div>
          <div className="panel-b"><HBars rows={[...data.agents].sort((a, b) => b.premium - a.premium).map((a) => ({ name: a.name, value: a.premium, color: colorFor(a.id), id: a.id }))} onClick={setDrill} /></div></section>}
        <section className="panel"><div className="panel-h"><h2>Production by month</h2><small className="muted" style={{ marginLeft: 8 }}>{data.production.at(-1)?.label.includes('–') ? `This month: ${endMonth(data.production.at(-1)!.label)} (${data.production.at(-1)?.label})` : ''}</small>{csv('production', [['Month', 'Dates', 'Premium'], ...data.production.map((p) => [p.label.includes('–') ? endMonth(p.label) : monthLabel(p.month), p.label, p.premium])])}</div><div className="panel-b">
          <div className="colchart">{data.production.map((p, i) => <div className="c" key={p.month}><span>{kmoney(p.premium)}</span><i className={i === data.production.length - 1 ? 'cur' : ''} style={{ height: `${pct(p.premium, pmax)}%` }} /></div>)}</div>
          <div className="colchart-x">{data.production.map((p) => <span key={p.month} title={p.label}>{p.label.includes('–') ? <><b>{endMonth(p.label)}</b><br /><small className="muted">{p.label}</small></> : monthLabel(p.month)}</span>)}</div></div></section>
        <section className="panel"><div className="panel-h"><h2>Sales by lead source</h2>{csv('source', [['Source', 'Premium', 'Policies'], ...data.bySource.map((r) => [r.name, r.premium, r.sold])])}</div><div className="panel-b"><HBars rows={data.bySource.map((r) => ({ name: r.name, value: r.premium }))} /></div></section>
        <section className="panel"><div className="panel-h"><h2>Sales by carrier</h2>{csv('carrier', [['Carrier', 'Premium', 'Policies'], ...data.byCarrier.map((r) => [r.name, r.premium, r.sold])])}</div><div className="panel-b"><HBars rows={data.byCarrier.map((r) => ({ name: r.name, value: r.premium, color: '--s4' }))} /></div></section>
      </div>
      <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h2>Lead cost vs revenue · ROI per source</h2><small className="muted">ROI uses 10% of revenue</small>{csv('roi', [['Source', 'Total leads', 'Good leads', 'Contacted leads', 'Contacted %', 'Bad leads', 'Cost per lead', 'Lead cost', 'Won', 'Conversion %', 'Revenue', 'ROI %'], ...data.roi.map((r) => [r.name, r.leads, r.goodLeads, r.contacted ?? 0, r.contactedPct ?? 0, r.badLeads, r.costPerLead, r.cost, r.won, r.conversion, r.revenue, r.roi])])}</div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Source / vendor</th><th className="r">Total leads</th><th className="r">Good leads</th><th className="r" title="Contacted leads: someone talked with them for 1 minute or more">Contacted</th><th className="r" title="Contacted leads ÷ total leads">Contact %</th><th className="r">Bad leads</th><th className="r">Cost per lead</th><th className="r">Lead cost</th><th className="r">Won</th><th className="r">Conversion</th><th className="r">Revenue</th><th className="r" title="Based on 10% of sales revenue, minus lead cost">ROI</th></tr></thead><tbody>
          {data.roi.map((r) => <tr key={r.name}><td>{r.name}{r.vendor && <small className="muted"> · vendor</small>}{r.costFrom === 'meta' && <small className="muted" title="Leads, lead cost and cost per lead are Meta's own numbers for these dates"> · from Meta</small>}</td><td className="r num">{r.leads}</td><td className="r num">{r.goodLeads}</td><td className="r num">{r.contacted ?? 0}</td><td className="r num">{r.contactedPct ?? 0}%</td><td className="r num">{r.badLeads}</td><td className="r num">{money(r.costPerLead)}</td><td className="r num">{money(r.cost)}</td><td className="r num">{r.won}</td><td className="r num">{r.conversion}%</td><td className="r num">{money(r.revenue)}</td>
            <td className="r num" style={{ fontWeight: 600, color: r.roi == null ? 'var(--muted)' : r.roi >= 0 ? 'var(--ok)' : 'var(--bad)' }}>{r.roi == null ? 'Free' : `${r.roi}%`}</td></tr>)}
        </tbody></table></div></section>
      <section className="panel" style={{ marginTop: 16 }}><div className="panel-h"><h2>Agent performance</h2>{csv('performance', [['Agent', 'Calls', 'Time on calls (min)', 'Avg call (min)', 'Good leads', 'Quotes', 'Wins', 'Lead conversion %', 'Premium', 'Personal', 'Commercial'], ...data.agents.map((a) => [a.name, a.calls, Math.round(a.talkSec / 60), Math.round(a.avgCallSec / 6) / 10, a.goodLeads ?? 0, a.quotes, a.sold, a.conversion, a.premium, a.personal, a.commercial])])}</div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Agent</th><th className="r">Calls</th><th className="r">Time on calls</th><th className="r">Avg call</th><th className="r" title="The agent’s leads in these dates that aren’t bad leads">Good leads</th><th className="r">Quotes</th><th className="r">Wins</th><th className="r" title="Won ÷ good leads">Lead conversion</th><th className="r">Premium</th><th style={{ minWidth: 200 }}>Personal vs commercial</th></tr></thead><tbody>
          {data.agents.map((a) => { const t = a.personal + a.commercial; return (
            <tr key={a.id} className={isAdmin ? 'click' : ''} onClick={() => isAdmin && setDrill(a.id)}>
              <td><div className="who"><Avatar name={a.name} color={colorFor(a.id)} /><b>{a.name}</b></div></td>
              <td className="r num">{a.calls}</td><td className="r num">{hm(a.talkSec)}</td><td className="r num">{dur(a.avgCallSec)}</td><td className="r num">{a.goodLeads ?? 0}</td><td className="r num">{a.quotes}</td><td className="r num">{a.sold}</td><td className="r num">{a.conversion}%</td><td className="r num">{money(a.premium)}</td>
              <td><div className="split" title={`Personal ${money(a.personal)} · Commercial ${money(a.commercial)}`}><i style={{ width: `${pct(a.personal, t || 1)}%`, background: 'var(--s1)' }} /><i style={{ width: `${pct(a.commercial, t || 1)}%`, background: 'var(--s5)' }} /></div>
                <small className="muted">{t ? (a.personal >= a.commercial ? 'Stronger in personal' : 'Stronger in commercial') : 'No sales'}</small></td>
            </tr>
          ); })}
        </tbody></table></div>
        <div className="panel-b"><div className="legend"><span style={{ ['--c' as string]: 'var(--s1)' }}>Personal lines</span><span style={{ ['--c' as string]: 'var(--s5)' }}>Commercial lines</span></div></div></section>
    </>
  );
}

function Drill({ agentId, name, range, onBack }: { agentId: string; name: string; range: string; onBack: () => void }) {
  const openLead = useOpenLead();
  const leads = useQuery({ queryKey: ['leads', 'drill', agentId], queryFn: () => api<Lead[]>(`/leads${qs({ agent: agentId, limit: 500 })}`) });
  const rep = useQuery({ queryKey: ['reports', range, agentId], queryFn: () => api<Report>(`/reports?${range}&agent=${agentId}`) });
  const a = rep.data?.agents[0];
  return (
    <>
      <div className="crumbs" style={{ marginBottom: 10 }}><a onClick={onBack}>Agency</a><Icon name="right" className="sm" /><span>{name}</span><Icon name="right" className="sm" /><span className="faint">select a lead</span></div>
      {a && <div className="kpis">{([['Premium', kmoney(a.premium)], ['Policies', a.sold], ['Calls', a.calls], ['Time on calls', hm(a.talkSec)], ['Good leads', a.goodLeads ?? 0], ['Quotes', a.quotes], ['Lead conversion', `${a.conversion}%`]] as const).map(([k, v]) => <div className="kpi" key={k}><div className="eyebrow">{k}</div><b>{v}</b></div>)}</div>}
      <section className="panel"><div className="panel-h"><h2>{name}’s leads</h2><button className="btn sm" onClick={onBack}><Icon name="left" className="sm" />Back to agency</button></div>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Lead</th><th>Stage</th><th>Line</th><th>Source</th><th className="r">Attempts</th><th>Last contact</th></tr></thead><tbody>
          {(leads.data ?? []).map((l) => <tr key={l.id} className="click" onClick={() => openLead(l.id)}><td><b>{fullName(l)}</b></td><td><StagePill stage={l.stage} /></td><td>{l.line}</td><td>{l.source}</td><td className="r num">{l.attempts}</td><td>{ago(l.lastContactAt)}</td></tr>)}
        </tbody></table>{leads.isLoading && <Loading />}</div></section>
    </>
  );
}
