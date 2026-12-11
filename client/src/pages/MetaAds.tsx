import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { ago, kmoney, money, pct } from '../lib/format';
import { downloadCsv } from '../lib/csv';
import { useToast } from '../lib/toast';
import { Icon } from '../components/Icon';
import { Loading, PageHead } from '../components/ui';

type Outcome = { leads: number; good: number; bad: number; reached: number; quoted: number; sold: number; revenue: number };
type Metrics = { spend: number; impressions: number; reach: number; clicks: number; leads: number };
type Ad = Metrics & { id: string; name: string; adset: string; bliss: Outcome };
type Camp = Metrics & { id: string; name: string; status: string | null; dailyBudget: number | null; lifetimeBudget: number | null; bliss: Outcome; ads: Ad[] };
type Data = {
  connected: boolean; adAccountId: string | null; lastSync: string | null; syncing: boolean; error: string | null; hasData: boolean;
  totals: Metrics & { bliss: Outcome }; daily: { day: string; spend: number; leads: number; clicks: number }[]; campaigns: Camp[];
};

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return iso(d); };
const PRESETS = [
  ['today', 'Today', () => [daysAgo(0), daysAgo(0)]],
  ['yesterday', 'Yesterday', () => [daysAgo(1), daysAgo(1)]],
  ['7', 'Last 7 days', () => [daysAgo(6), daysAgo(0)]],
  ['month', 'This month', () => { const d = new Date(); d.setDate(1); return [iso(d), daysAgo(0)]; }],
  ['30', 'Last 30 days', () => [daysAgo(29), daysAgo(0)]],
  ['custom', 'Custom', () => [daysAgo(29), daysAgo(0)]],
] as const;
type Preset = (typeof PRESETS)[number][0];

const usd2 = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const per = (spend: number, n: number) => (n && spend ? usd2(spend / n) : '–');
const roas = (rev: number, spend: number) => (spend ? `${(rev / spend).toFixed(1)}×` : '–');
const ctr = (clicks: number, imp: number) => (imp ? `${((clicks / imp) * 100).toFixed(2)}%` : '–');
const STATUS: Record<string, [string, string]> = { ACTIVE: ['Active', 'on'], PAUSED: ['Paused', 'off'], CAMPAIGN_PAUSED: ['Paused', 'off'], ARCHIVED: ['Archived', 'off'], DELETED: ['Deleted', 'off'], WITH_ISSUES: ['Has issues', 'warn'], IN_PROCESS: ['Processing', 'warn'] };

export function MetaAds() {
  const [preset, setPreset] = useState<Preset>('month');
  const [custom, setCustom] = useState(() => ({ from: daysAgo(29), to: daysAgo(0) }));
  const [open, setOpen] = useState<string | null>(null);
  const qc = useQueryClient();
  const toast = useToast();
  const [from, to] = preset === 'custom' ? [custom.from, custom.to] : PRESETS.find((p) => p[0] === preset)![2]();
  const bad = !from || !to || to < from;
  const { data, error } = useQuery({ queryKey: ['meta-ads', from, to], queryFn: () => api<Data>(`/meta-ads?from=${from}&to=${to}`), enabled: !bad, refetchInterval: 5 * 60_000 });
  const refresh = useMutation({
    mutationFn: () => api('/meta-ads/refresh', { method: 'POST' }),
    onSuccess: () => { toast('Refreshing from Meta. New numbers appear within a minute.'); setTimeout(() => qc.invalidateQueries({ queryKey: ['meta-ads'] }), 45_000); },
    onError: (e) => toast(e instanceof Error ? e.message : 'Could not refresh', 'alert'),
  });

  const head = (
    <PageHead title="Meta Ads" sub="Facebook & Instagram ad results from Meta, next to what those leads became in Bliss. Read-only: nothing here changes your ads."
      actions={<>
        <div className="seg">{PRESETS.map(([k, n]) => <button key={k} className={preset === k ? 'on' : ''} onClick={() => setPreset(k)}>{n}</button>)}</div>
        {preset === 'custom' && <div className="row report-range">
          <input className="input" type="date" aria-label="From" value={custom.from} max={custom.to || undefined} onChange={(e) => setCustom({ ...custom, from: e.target.value })} />
          <span className="muted">to</span>
          <input className="input" type="date" aria-label="To" value={custom.to} min={custom.from || undefined} onChange={(e) => setCustom({ ...custom, to: e.target.value })} />
        </div>}
      </>} />
  );
  if (bad) return <>{head}<p className="muted">Pick a start date and an end date on or after it.</p></>;
  if (error) return <>{head}<p className="muted">{error instanceof Error ? error.message : 'Couldn’t load Meta Ads'}</p></>;
  if (!data) return <>{head}<Loading /></>;

  const t = data.totals, b = t.bliss;
  const sync = (
    <div className="meta-sync">
      {data.connected
        ? <><span className={`dot ${data.error ? 'offline' : 'available'}`} /><span>{data.error ? <>Meta sync problem: {data.error}</> : data.lastSync ? <>Ad account {data.adAccountId} · updated {ago(data.lastSync)}</> : data.syncing ? 'Loading your ad results from Meta…' : <>Ad account {data.adAccountId} · first update in a few minutes</>}</span>
          <button className="btn sm ghost" disabled={refresh.isPending} onClick={() => refresh.mutate()}><Icon name="clock" className="sm" />Refresh now</button></>
        : <><span className="dot offline" /><span>Meta ad results aren’t connected yet, so spend and cost per lead are empty. The Bliss side below already works from your Facebook leads.</span>
          <Link className="btn sm" to="/settings">Connect in Settings → Integrations</Link></>}
    </div>
  );
  const tiles: [string, string, string][] = [
    ['Spend', usd2(t.spend), data.connected || data.hasData ? `${t.impressions.toLocaleString()} impressions` : 'Not connected'],
    ['Meta leads', String(t.leads), `Cost per lead ${per(t.spend, t.leads)}`],
    ['Clicks', t.clicks.toLocaleString(), `CTR ${ctr(t.clicks, t.impressions)} · CPM ${t.impressions ? usd2((t.spend / t.impressions) * 1000) : '–'}`],
    ['Leads in Bliss', String(b.leads), `${b.good} good · ${b.bad} bad · cost per good lead ${per(t.spend, b.good)}`],
    ['Reached / quoted', `${b.reached} / ${b.quoted}`, `${pct(b.reached, b.leads)}% reached · ${pct(b.quoted, b.leads)}% quoted`],
    ['Sold', String(b.sold), `Cost per sale ${per(t.spend, b.sold)}`],
    ['Revenue', money(b.revenue), `Return on ad spend ${roas(b.revenue, t.spend)}`],
  ];
  const dmax = Math.max(1, ...data.daily.map((d) => d.spend));
  const csvRows = [['Campaign', 'Ad', 'Status', 'Spend', 'Impressions', 'Clicks', 'Meta leads', 'CPL', 'Bliss leads', 'Good', 'Bad', 'Reached', 'Quoted', 'Sold', 'Revenue', 'Cost per sale', 'ROAS'],
    ...data.campaigns.flatMap((c) => [[c.name, '', c.status ?? '', c.spend, c.impressions, c.clicks, c.leads, c.leads ? +(c.spend / c.leads).toFixed(2) : '', c.bliss.leads, c.bliss.good, c.bliss.bad, c.bliss.reached, c.bliss.quoted, c.bliss.sold, c.bliss.revenue, c.bliss.sold ? +(c.spend / c.bliss.sold).toFixed(2) : '', c.spend ? +(c.bliss.revenue / c.spend).toFixed(2) : ''],
      ...c.ads.map((a) => [c.name, a.name, '', a.spend, a.impressions, a.clicks, a.leads, a.leads ? +(a.spend / a.leads).toFixed(2) : '', a.bliss.leads, a.bliss.good, a.bliss.bad, a.bliss.reached, a.bliss.quoted, a.bliss.sold, a.bliss.revenue, a.bliss.sold ? +(a.spend / a.bliss.sold).toFixed(2) : '', a.spend ? +(a.bliss.revenue / a.spend).toFixed(2) : ''])])];

  return (
    <>
      {head}
      {sync}
      <div className="kpis k7">{tiles.map(([l, v, s]) => <div className="kpi" key={l}><div className="eyebrow">{l}</div><b>{v}</b><small>{s}</small></div>)}</div>
      {data.daily.length > 1 && <section className="panel"><div className="panel-h"><h2>Spend by day</h2><small className="muted">bar = spend · number = Meta leads</small></div><div className="panel-b">
        <div className="colchart meta-days">{data.daily.map((d) => <div className="c" key={d.day} title={`${d.day}: ${usd2(d.spend)}, ${d.leads} leads, ${d.clicks} clicks`}><span>{d.leads || ''}</span><i style={{ height: `${pct(d.spend, dmax)}%` }} /></div>)}</div>
        <div className="colchart-x meta-days">{data.daily.map((d, i) => <span key={d.day}>{i % Math.ceil(data.daily.length / 10) === 0 ? new Date(d.day + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''}</span>)}</div>
      </div></section>}
      <section className="panel">
        <div className="panel-h"><h2>By campaign</h2><small className="muted">Click a campaign to see its ads</small>
          <button className="btn sm ghost" onClick={() => downloadCsv(`meta-ads-${from}-to-${to}.csv`, csvRows)}><Icon name="download" className="sm" />CSV</button></div>
        <div className="tbl-wrap"><table className="tbl meta-table">
          <thead><tr><th>Campaign</th><th className="r">Spend</th><th className="r">Clicks</th><th className="r">CTR</th><th className="r">Meta leads</th><th className="r">CPL</th><th className="r">Bliss leads</th><th className="r">Good / bad</th><th className="r">Sold</th><th className="r">Cost per sale</th><th className="r">Revenue</th><th className="r">ROAS</th></tr></thead>
          <tbody>
            {data.campaigns.map((c) => {
              const [label, cls] = c.status ? STATUS[c.status] ?? [c.status.toLowerCase(), 'off'] : ['', ''];
              return (
                <Fragment key={c.id}>
                  <tr className="clickable" onClick={() => setOpen(open === c.id ? null : c.id)}>
                    <td><div className="meta-name"><Icon name={open === c.id ? 'down' : 'right'} className="sm muted" /><b>{c.name}</b>{label && <span className={`chip meta-st ${cls}`}>{label}</span>}</div>
                      {(c.dailyBudget || c.lifetimeBudget) && <small className="muted">{c.dailyBudget ? `${usd2(c.dailyBudget)}/day` : `${usd2(c.lifetimeBudget!)} lifetime`}</small>}</td>
                    <td className="r num">{usd2(c.spend)}</td><td className="r num">{c.clicks.toLocaleString()}</td><td className="r num">{ctr(c.clicks, c.impressions)}</td>
                    <td className="r num">{c.leads}</td><td className="r num">{per(c.spend, c.leads)}</td>
                    <td className="r num">{c.bliss.leads}</td><td className="r num">{c.bliss.good} / {c.bliss.bad}</td><td className="r num">{c.bliss.sold}</td>
                    <td className="r num">{per(c.spend, c.bliss.sold)}</td><td className="r num">{kmoney(c.bliss.revenue)}</td><td className="r num">{roas(c.bliss.revenue, c.spend)}</td>
                  </tr>
                  {open === c.id && c.ads.map((a) => (
                    <tr key={a.id} className="meta-ad">
                      <td><div className="meta-name sub">{a.name}</div>{a.adset && <small className="muted">Ad set: {a.adset}</small>}</td>
                      <td className="r num">{usd2(a.spend)}</td><td className="r num">{a.clicks.toLocaleString()}</td><td className="r num">{ctr(a.clicks, a.impressions)}</td>
                      <td className="r num">{a.leads}</td><td className="r num">{per(a.spend, a.leads)}</td>
                      <td className="r num">{a.bliss.leads}</td><td className="r num">{a.bliss.good} / {a.bliss.bad}</td><td className="r num">{a.bliss.sold}</td>
                      <td className="r num">{per(a.spend, a.bliss.sold)}</td><td className="r num">{kmoney(a.bliss.revenue)}</td><td className="r num">{roas(a.bliss.revenue, a.spend)}</td>
                    </tr>
                  ))}
                  {open === c.id && !c.ads.length && <tr className="meta-ad"><td colSpan={12} className="muted">{data.connected ? 'No ad results from Meta for this campaign in these dates.' : 'Ad-level results appear once Meta is connected.'}</td></tr>}
                </Fragment>
              );
            })}
            {!data.campaigns.length && <tr><td colSpan={12} className="muted">No Facebook or Instagram leads or ad spend in these dates.</td></tr>}
          </tbody>
        </table></div>
        <p className="help" style={{ padding: '0 16px 14px' }}>Meta leads and cost per lead are Meta’s own counts. Bliss leads are the Facebook/Instagram leads that arrived in Bliss in these dates; sold and revenue come from Mark won. Meta can take a few hours to finalise spend.</p>
      </section>
    </>
  );
}
