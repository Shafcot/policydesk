// A small "Delete" link with an inline confirm, for removing one message or call from a lead's history.
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useToast } from '../lib/toast';
import { useMe } from '../lib/auth';

export function DeleteEntry({ path, what, leadId, sep }: { path: string; what: string; leadId?: string; sep?: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [ask, setAsk] = useState(false);
  const { isSuperAdmin } = useMe();
  const del = useMutation({
    mutationFn: () => api(path, { method: 'DELETE' }),
    onSuccess: () => {
      if (leadId) qc.invalidateQueries({ queryKey: ['lead', leadId] });
      qc.invalidateQueries({ queryKey: ['inbox'] });
      toast(`${what[0].toUpperCase()}${what.slice(1)} deleted`);
    },
    onError: (e) => { setAsk(false); toast(e instanceof ApiError ? e.message : `Couldn’t delete the ${what}`, 'alert'); },
  });
  if (!isSuperAdmin) return null;
  if (!ask) return <>{sep ? ' · ' : ''}<button type="button" className="del-entry" onClick={() => setAsk(true)} aria-label={`Delete this ${what}`}>Delete</button></>;
  return (
    <span className="del-entry-ask">{sep ? ' · ' : ''}Delete this {what}?{' '}
      <button type="button" className="del-entry danger" disabled={del.isPending} onClick={() => del.mutate()}>Yes, delete</button>{' '}
      <button type="button" className="del-entry" onClick={() => setAsk(false)}>Cancel</button>
    </span>
  );
}
