// Super Admin: confirm and permanently delete one or more leads.
// The leads leave the screen at once; the server finishes the delete in the background (restored if it fails).
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useToast } from '../lib/toast';
import { Modal } from './ui';

export function DeleteLeadsModal({ ids, label, onClose, onDeleted }: { ids: string[]; label: string; onClose: () => void; onDeleted: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const go = () => {
    const gone = new Set(ids);
    // Take the leads out of every cached list now so the page updates instantly.
    const saved: [QueryKey, unknown][] = qc.getQueriesData({ queryKey: ['leads'] });
    for (const [key, data] of saved) {
      if (Array.isArray(data)) qc.setQueryData(key, (data as { id: string }[]).filter((l) => !gone.has(l.id)));
      else if (data && typeof data === 'object' && typeof (data as { total?: unknown }).total === 'number')
        qc.setQueryData(key, { ...(data as object), total: Math.max(0, (data as { total: number }).total - ids.length) });
    }
    ids.forEach((id) => qc.removeQueries({ queryKey: ['lead', id] }));
    toast(`${ids.length} ${ids.length === 1 ? 'lead' : 'leads'} deleted`);
    onDeleted();
    api<{ deleted: number }>('/leads/delete', { method: 'POST', json: { ids } })
      .then(() => ['leads', 'dashboard', 'queue', 'inbox', 'appointments', 'tasks'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })))
      .catch((e) => {
        for (const [key, data] of saved) qc.setQueryData(key, data);
        toast(e instanceof ApiError ? e.message : 'Could not delete', 'alert');
      });
  };
  return (
    <Modal title={`Delete ${label}?`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary danger-fill" onClick={go}>Delete permanently</button></>}>
      <p>This removes {ids.length === 1 ? 'the lead' : 'these leads'} with all calls, recordings, notes, messages, appointments and tasks. It can’t be undone.</p>
      <p className="muted">Customers and policies already created from a won lead are kept.</p>
    </Modal>
  );
}
