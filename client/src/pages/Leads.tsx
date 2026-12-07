import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, qs } from '../lib/api';
import { useMe } from '../lib/auth';
import { BAD, BAD_REASONS, LINES, STAGES, STG, fullName, isBlockingBad, type BadReason, type Lead, type Stage } from '../lib/domain';
import { ago, fdt } from '../lib/format';
import { useLookups, useTeam } from '../lib/hooks';
import { useToast } from '../lib/toast';
import { Icon } from '../components/Icon';
import { Avatar, colorFor, Empty, Loading, PageHead, Pill, StagePill } from '../components/ui';
import { NewLeadModal } from '../components/NewLeadModal';
import { ImportLeads } from '../components/ImportLeads';
import { DeleteLeadsModal } from '../components/DeleteLeads';

type Filters = { q: string; stage: string; source: string; agent: string; line: string; type: string; days: string; bad: string; from: string; to: string };
const PER_PAGE = 100;
const EMPTY: Filters = { q: '', stage: '', source: '', agent: '', line: '', type: '', days: '', bad: 'none', from: '', to: '' };
/** Date filter as sent to the server: the custom range's local date-times become exact instants. */
const apiFilters = (f: Filters) => ({ ...f, bad: f.bad === 'all' ? '' : f.bad, days: f.days === 'custom' ? '' : f.days, from: f.days === 'custom' && f.from ? new Date(f.from).toISOString() : '', to: f.days === 'custom' && f.to ? new Date(f.to).toISOString() : '' });

function exportCsv(rows: Lead[], team: Map<string, string>) {
  const head = ['Name', 'Company', 'Phone', 'Email', 'Stage', 'Source', 'Line', 'Type', 'Agent', 'Received', 'Last contact', 'Attempts', 'Bad lead'];
  const lines = rows.map((l) => [fullName(l), l.company, l.phone, l.email, STG[l.stage].n, l.source, l.line, l.type, l.agentId ? team.get(l.agentId) : 'Unassigned', fdt(l.createdAt), lastTouch(l)?.slice(0, 10), l.attempts, l.badReason ? BAD[l.badReason].n : '']);
  const csv = [head, ...lines].map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `leads-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click(); URL.revokeObjectURL(a.href);
}

export function Leads() {
  const { isAdmin, isSuperAdmin } = useMe();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'intake' ? 'intake' : 'all';
  // ?bad=<reason> opens the list already filtered (links from the Bad leads report).
  const [f, setF] = useState<Filters>(() => ({ ...EMPTY, bad: params.get('bad') ?? 'none', source: params.get('source') ?? '' }));
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  const [newLead, setNewLead] = useState(false);
  const [importing, setImporting] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const lookups = useLookups();
  const team = useTeam();
  const [deleting, setDeleting] = useState(false);
  const [deleteOne, setDeleteOne] = useState<{ id: string; name: string } | null>(null);
  const agents = team.data ?? [];
  const names = useMemo(() => new Map((team.data ?? []).map((u) => [u.id, u.name])), [team.data]);

  const query = useQuery({
    queryKey: ['leads', tab, f, page],
    queryFn: () => api<Lead[]>(`/leads${qs({ ...apiFilters(f), intake: tab === 'intake' || undefined, limit: PER_PAGE, page })}`),
    placeholderData: (prev) => prev,
  });
  const rows = query.data ?? [];
  // The list loads one page at a time; the total counts every lead matching the same filters.
  const total = useQuery({
    queryKey: ['leads', 'count', tab, f],
    queryFn: () => api<{ total: number }>(`/leads/count${qs({ ...apiFilters(f), intake: tab === 'intake' || undefined })}`),
    placeholderData: (prev) => prev,
  });
  const totalN = total.data?.total;
  const overall = useQuery({ queryKey: ['leads', 'count', 'all'], queryFn: () => api<{ total: number }>('/leads/count') });
  const overallTxt = overall.data ? ` ${overall.data.total.toLocaleString()} ${overall.data.total === 1 ? 'lead' : 'leads'} in total.` : '';
  const intakeCount = useQuery({ queryKey: ['leads', 'intake-count'], queryFn: () => api<Lead[]>('/leads?intake=true&bad=none') });

  const done = (msg: string) => { setSel(new Set()); qc.invalidateQueries({ queryKey: ['leads'] }); qc.invalidateQueries({ queryKey: ['dashboard'] }); toast(msg); };
  const onErr = (e: unknown) => toast(e instanceof ApiError ? e.message : 'Something went wrong', 'alert');
  const bulk = useMutation({ mutationFn: (body: { agentId?: string; stage?: Stage; badReason?: BadReason | null }) => api<{ updated: number }>('/leads/bulk', { method: 'POST', json: { ids: [...sel], ...body } }),
    onSuccess: (r, b) => done(`${r.updated} ${r.updated === 1 ? 'lead' : 'leads'} ${b.agentId ? `assigned to ${names.get(b.agentId)}` : b.stage ? `moved to ${STG[b.stage].n}` : b.badReason ? `marked as ${BAD[b.badReason].n}` : 'cleared of the bad-lead flag'}`), onError: onErr });
  const assignOne = useMutation({ mutationFn: ({ id, agentId }: { id: string; agentId: string | null }) => api(`/leads/${id}`, { method: 'PATCH', json: { agentId } }), onSuccess: (_r, v) => done(v.agentId ? `Assigned to ${names.get(v.agentId)}` : 'Lead unassigned'), onError: onErr });

  const set = (k: keyof Filters) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setSel(new Set()); setPage(1); };
  const pages = Math.max(1, Math.ceil((totalN ?? 0) / PER_PAGE));
  const goTo = (p: number) => { setPage(Math.min(Math.max(1, Math.round(p) || 1), pages)); setSel(new Set()); window.scrollTo({ top: 0, behavior: 'smooth' }); document.getElementById('view')?.scrollTo({ top: 0, behavior: 'smooth' }); };
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allSel = rows.length > 0 && rows.every((r) => sel.has(r.id));
  const openLead = (id: string) => setParams((p) => { p.set('lead', id); return p; });
  const setTab = (t: string) => { setSel(new Set()); setPage(1); setParams((p) => { if (t === 'intake') p.set('tab', 'intake'); else p.delete('tab'); return p; }); };

  return (
    <>
      <PageHead title="Leads" sub={(isAdmin ? 'Every lead in the agency. New leads land in intake, tagged by source, then auto-assign.' : 'Every lead in the agency. You can call, text and assign any of them.') + overallTxt}
        actions={<>{isAdmin && <button className="btn" onClick={() => setImporting(true)}><Icon name="upload" className="sm" />Import</button>}<button className="btn" onClick={() => exportCsv(rows, names)}><Icon name="download" className="sm" />Export</button><button className="btn primary" onClick={() => setNewLead(true)}><Icon name="plus" className="sm" />New lead</button></>} />
      <div className="tabs" style={{ marginBottom: 14 }}>
        <button className={tab === 'all' ? 'on' : ''} onClick={() => setTab('all')}>All leads</button>
        <button className={tab === 'intake' ? 'on' : ''} onClick={() => setTab('intake')}>Lead intake {<span className="badge">{(intakeCount.data ?? []).filter((l) => !l.agentId).length}</span>}</button>
      </div>
      <div className="filters" style={{ marginBottom: 12 }}>
        <input className="input grow" placeholder="Search name, phone, email" value={f.q} onChange={set('q')} aria-label="Search leads" />
        <select className="input" value={f.stage} onChange={set('stage')} aria-label="Stage"><option value="">All stages</option>{STAGES.map((s) => <option key={s.k} value={s.k}>{s.n}</option>)}</select>
        <select className="input" value={f.source} onChange={set('source')} aria-label="Source"><option value="">All sources</option>{(lookups.data?.sources ?? []).map((s) => <option key={s.id}>{s.name}</option>)}</select>
        {<select className="input" value={f.agent} onChange={set('agent')} aria-label="Agent"><option value="">All agents</option><option value="none">Unassigned</option>{agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>}
        <select className="input" value={f.line} onChange={set('line')} aria-label="Line"><option value="">All lines</option>{LINES.map((l) => <option key={l}>{l}</option>)}</select>
        <select className="input" value={f.type} onChange={set('type')} aria-label="Type"><option value="">Personal & commercial</option><option value="personal">Personal</option><option value="commercial">Commercial</option></select>
        <select className="input" value={f.days} onChange={set('days')} aria-label="Date"><option value="">Any date</option><option value="1">Today</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="custom">Custom date & time…</option></select>
        {f.days === 'custom' && <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
          <label className="muted" htmlFor="lf-from" style={{ fontSize: 12.5 }}>From</label><input id="lf-from" className="input" type="datetime-local" value={f.from} onChange={set('from')} />
          <label className="muted" htmlFor="lf-to" style={{ fontSize: 12.5 }}>To</label><input id="lf-to" className="input" type="datetime-local" value={f.to} onChange={set('to')} />
        </div>}
        <select className="input" value={f.bad} onChange={set('bad')} aria-label="Bad leads"><option value="none">Leads (bad leads hidden)</option><option value="all">Good & bad leads</option><option value="any">Bad leads only</option>{BAD_REASONS.map((r) => <option key={r.k} value={r.k}>Bad: {r.n}</option>)}</select>
      </div>
      {isAdmin && sel.size > 0 && (
        <div className="bulk"><b>{sel.size} selected</b>
          <select value="" onChange={(e) => e.target.value && bulk.mutate({ agentId: e.target.value })} aria-label="Assign to"><option value="">Assign to…</option>{agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
          <select value="" onChange={(e) => e.target.value && bulk.mutate({ stage: e.target.value as Stage })} aria-label="Change stage"><option value="">Change stage…</option>{STAGES.filter((s) => s.k !== 'won').map((s) => <option key={s.k} value={s.k}>{s.n}</option>)}</select>
          <select value="" onChange={(e) => { const v = e.target.value; if (!v) return; if (v === 'clear') bulk.mutate({ badReason: null }); else if (!isBlockingBad(v as BadReason) || window.confirm(`Mark ${sel.size} leads as ${BAD[v as BadReason].n}? Calls, texts and emails to them will be blocked.`)) bulk.mutate({ badReason: v as BadReason }); }} aria-label="Mark as bad lead"><option value="">Mark as bad…</option>{BAD_REASONS.map((r) => <option key={r.k} value={r.k}>{r.n}</option>)}<option value="clear">Clear bad-lead flag</option></select>
          <button className="btn sm" onClick={() => exportCsv(rows.filter((r) => sel.has(r.id)), names)}><Icon name="download" className="sm" />Export</button>
          {isSuperAdmin && <button className="btn sm danger" onClick={() => setDeleting(true)}><Icon name="trash" className="sm" />Delete</button>}
          <button className="btn sm" onClick={() => setSel(new Set())}>Clear</button>
        </div>
      )}
      {deleteOne && <DeleteLeadsModal ids={[deleteOne.id]} label={deleteOne.name} onClose={() => setDeleteOne(null)} onDeleted={() => { setDeleteOne(null); setSel((x) => { const n = new Set(x); n.delete(deleteOne.id); return n; }); }} />}
      {deleting && <DeleteLeadsModal ids={[...sel]} label={sel.size === 1 ? '1 lead' : `${sel.size} leads`} onClose={() => setDeleting(false)} onDeleted={() => { setDeleting(false); setSel(new Set()); }} />}
      <div className="panel"><div className="tbl-wrap"><table className="tbl">
        <thead><tr>
          {isAdmin && <th style={{ width: 36 }}><input type="checkbox" checked={allSel} onChange={() => setSel(allSel ? new Set() : new Set(rows.map((r) => r.id)))} aria-label="Select all" /></th>}
          <th>Lead</th><th>Stage</th><th>Source</th><th>Line</th><th>Agent</th><th>Received</th>{tab !== 'intake' && <th>Last contact</th>}<th>Follow-up</th><th>Flags</th>{isSuperAdmin && <th aria-label="Actions" />}
        </tr></thead>
        <tbody>
          {rows.map((l) => {
            const overdue = l.followUpAt && +new Date(l.followUpAt) < Date.now() && !['won', 'lost', 'recycled'].includes(l.stage);
            return (
              <tr key={l.id} className={`click ${sel.has(l.id) ? 'sel' : ''}`} onClick={() => openLead(l.id)}>
                {isAdmin && <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.has(l.id)} onChange={() => toggle(l.id)} aria-label={`Select ${fullName(l)}`} /></td>}
                <td><div className="who"><Avatar name={fullName(l)} color={STG[l.stage].c} /><div><b>{fullName(l)}</b><small>{l.company ? `${l.company} · ` : ''}{l.phone}</small></div></div></td>
                <td><StagePill stage={l.stage} /></td>
                <td><span className="tag">{l.source}</span></td>
                <td>{l.line}<small className="muted" style={{ display: 'block' }}>{l.type === 'commercial' ? 'Commercial' : 'Personal'}</small></td>
                <td onClick={(e) => tab === 'intake' && e.stopPropagation()}>
                  {tab === 'intake'
                    ? <select className="input" style={{ padding: '4px 6px', width: 'auto' }} value={l.agentId ?? ''} onChange={(e) => assignOne.mutate({ id: l.id, agentId: e.target.value || null })} aria-label="Assign">
                      <option value="">Unassigned</option>{agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
                    : l.agentId ? <div className="who"><Avatar name={names.get(l.agentId) ?? '?'} color={colorFor(l.agentId)} size="sm" /><span>{(names.get(l.agentId) ?? '').split(' ')[0]}</span></div>
                      : <Pill color="--warn">Unassigned</Pill>}
                </td>
                <td className="muted" title={fdt(l.createdAt)}><span style={{ display: 'grid', lineHeight: 1.25 }}>{fdt(l.createdAt)}<small>{ago(l.createdAt)}</small></span></td>
                {tab !== 'intake' && <td className="muted"><LastContact l={l} /></td>}
                <td style={overdue ? { color: 'var(--bad)', fontWeight: 600 } : undefined} className={overdue ? '' : 'muted'}>{['won', 'lost', 'recycled'].includes(l.stage) ? '—' : fdt(l.followUpAt)}</td>
                <td><div className="row" style={{ gap: 4 }}>{l.badReason && <Pill color={BAD[l.badReason].c}>{BAD[l.badReason].n}</Pill>}{(l.flags ?? []).map((x) => <Pill key={x} color="--warn">{x === 'duplicate' ? 'Duplicate' : x === 'missing_phone' ? 'No phone' : 'No email'}</Pill>)}</div></td>
                {isSuperAdmin && <td className="r" onClick={(e) => e.stopPropagation()}><button className="icon-btn sm danger-icon" onClick={() => setDeleteOne({ id: l.id, name: fullName(l) })} aria-label={`Delete ${fullName(l)}`} title="Delete lead"><Icon name="trash" className="sm" /></button></td>}
              </tr>
            );
          })}
        </tbody>
      </table></div>
        {query.isLoading && <Loading />}
        {query.isSuccess && !rows.length && <Empty>No leads match these filters.</Empty>}
      </div>
      <div className="pager">
        <p className="help">
          {totalN === undefined ? `${rows.length.toLocaleString()} leads`
            : totalN > PER_PAGE ? <>Showing <b>{((page - 1) * PER_PAGE + (rows.length ? 1 : 0)).toLocaleString()}–{((page - 1) * PER_PAGE + rows.length).toLocaleString()}</b> of <b>{totalN.toLocaleString()}</b> leads, newest first</>
            : <><b>{totalN.toLocaleString()}</b> {totalN === 1 ? 'lead' : 'leads'}</>}
        </p>
        {pages > 1 && (
          <div className="row" style={{ gap: 6 }}>
            <button className="btn sm" disabled={page <= 1} onClick={() => goTo(1)} aria-label="First page">First</button>
            <button className="btn sm" disabled={page <= 1} onClick={() => goTo(page - 1)}><Icon name="left" className="sm" />Previous</button>
            <span className="help">Page <input className="input sm page-input" type="number" min={1} max={pages} key={page} defaultValue={page} aria-label="Page number"
              onKeyDown={(e) => { if (e.key === 'Enter') goTo(Number((e.target as HTMLInputElement).value)); }} onBlur={(e) => Number(e.target.value) !== page && goTo(Number(e.target.value))} /> of {pages.toLocaleString()}</span>
            <button className="btn sm" disabled={page >= pages} onClick={() => goTo(page + 1)}>Next<Icon name="right" className="sm" /></button>
            <button className="btn sm" disabled={page >= pages} onClick={() => goTo(pages)} aria-label="Last page">Last</button>
          </div>
        )}
      </div>
      {newLead && <NewLeadModal onClose={() => setNewLead(false)} />}
      {importing && <ImportLeads onClose={() => setImporting(false)} />}
    </>
  );
}

/** Latest call attempt (answered or not); Last contact used to change only when someone picked up. */
const lastTouch = (l: Lead) => [l.lastAttemptAt, l.lastContactAt].filter(Boolean).sort().at(-1) ?? null;
function LastContact({ l }: { l: Lead }) {
  const t = lastTouch(l);
  if (!t) return <>Never</>;
  return <span style={{ display: 'grid', lineHeight: 1.25 }}>{ago(t)}<small>{l.attempts} call{l.attempts === 1 ? '' : 's'}{l.lastContactAt ? '' : ' · not reached'}</small></span>;
}
