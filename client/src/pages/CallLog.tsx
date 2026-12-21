// Call log: every inbound and outbound Bliss call, searchable by customer, phone number and agent.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, qs } from '../lib/api';
import { type CallResult } from '../lib/domain';
import { dur, fdt } from '../lib/format';
import { useTeam } from '../lib/hooks';
import { useOpenLead } from '../lib/leadLink';
import { Icon } from '../components/Icon';
import { Empty, Loading, PageHead, Pill, ResultPill } from '../components/ui';
import { pretty } from '../components/CallBar';

type Row = { id: string; at: string; direction: 'in' | 'out'; number: string; leadId: string | null; leadName: string | null; agentId: string | null; agentName: string | null; answered: boolean; durationSec: number; reason: string | null; result: CallResult | null };
type Page = { total: number; page: number; perPage: number; rows: Row[] };

const TYPES = [['', 'All calls'], ['in_answered', 'Inbound · answered'], ['in_missed', 'Inbound · missed'], ['out_answered', 'Outbound · answered'], ['out_unanswered', 'Outbound · not answered']] as const;

export function CallLog() {
  const team = useTeam();
  const openLead = useOpenLead();
  const [q, setQ] = useState('');
  const [find, setFind] = useState('');
  const [agent, setAgent] = useState('');
  const [type, setType] = useState('');
  const [page, setPage] = useState(1);
  const log = useQuery({
    queryKey: ['call-log', find, agent, type, page],
    queryFn: () => api<Page>(`/calls/log${qs({ q: find || undefined, agent: agent || undefined, type: type || undefined, page })}`),
    placeholderData: (prev) => prev,
  });
  const rows = log.data?.rows ?? [];
  const total = log.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / (log.data?.perPage ?? 50)));
  const go = (p: number) => setPage(Math.min(Math.max(1, p), pages));
  return (
    <>
      <PageHead title="Call log" sub="Every inbound and outbound call made or taken in Bliss, newest first."
        actions={<Link className="btn" to="/dialer"><Icon name="phone" className="sm" />Back to Dialer</Link>} />
      <form className="filters" style={{ marginBottom: 12 }} onSubmit={(e) => { e.preventDefault(); setFind(q.trim()); setPage(1); }}>
        <input className="input grow" type="search" value={q} onChange={(e) => { setQ(e.target.value); if (!e.target.value) { setFind(''); setPage(1); } }} placeholder="Search customer name or phone number" aria-label="Search customer name or phone number" />
        <select className="input" value={agent} onChange={(e) => { setAgent(e.target.value); setPage(1); }} aria-label="Agent"><option value="">All agents</option>{(team.data ?? []).filter((u) => u.active !== false).sort((a, b) => a.name.localeCompare(b.name)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>
        <select className="input" value={type} onChange={(e) => { setType(e.target.value); setPage(1); }} aria-label="Call type">{TYPES.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select>
        <button className="btn" type="submit"><Icon name="search" className="sm" />Search</button>
      </form>
      <section className="panel"><div className="tbl-wrap"><table className="tbl"><thead><tr><th>Date</th><th>Call</th><th>Customer</th><th>Phone</th><th>Agent</th><th className="r">Length</th><th>Result</th></tr></thead><tbody>
        {rows.map((r) => (
          <tr key={r.id} className={r.leadId ? 'click' : ''} onClick={() => r.leadId && openLead(r.leadId)}>
            <td className="muted">{fdt(r.at)}</td>
            <td>{r.direction === 'in'
              ? <Pill color={r.answered ? '--s6' : '--warn'}>{r.answered ? 'Inbound · answered' : 'Inbound · missed'}</Pill>
              : <Pill color={r.answered ? '--s4' : '--s9'}>{r.answered ? 'Outbound · answered' : 'Outbound · not answered'}</Pill>}</td>
            <td>{r.leadName ?? <span className="muted">Not saved as a lead</span>}</td>
            <td className="mono">{pretty(r.number)}</td>
            <td>{r.agentName ?? '—'}</td>
            <td className="r num">{r.answered ? dur(r.durationSec) : '—'}</td>
            <td>{r.result ? <ResultPill result={r.result} /> : <span className="muted">—</span>}</td>
          </tr>
        ))}
      </tbody></table>{log.isLoading && <Loading />}{log.isSuccess && !rows.length && <Empty>No calls match.</Empty>}</div></section>
      <div className="pager">
        <p className="help">{total > 0 ? <>Showing <b>{((page - 1) * 50 + 1).toLocaleString()}–{((page - 1) * 50 + rows.length).toLocaleString()}</b> of <b>{total.toLocaleString()}</b> calls</> : null}</p>
        {pages > 1 && (
          <div className="row" style={{ gap: 6 }}>
            <button className="btn sm" disabled={page <= 1} onClick={() => go(page - 1)}><Icon name="left" className="sm" />Previous</button>
            <span className="help">Page {page} of {pages.toLocaleString()}</span>
            <button className="btn sm" disabled={page >= pages} onClick={() => go(page + 1)}>Next<Icon name="right" className="sm" /></button>
          </div>
        )}
      </div>
    </>
  );
}
