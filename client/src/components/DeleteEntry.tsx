// A small "Delete" link with an inline confirm, for removing one message or call from a lead's history.
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useToast } from '../lib/toast';

export function DeleteEntry({ path, what, leadId }: { path: string; what: string; leadId?: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [ask, setAsk] = useState(false);
  const del = useMutation({
    mutationFn: () => api(path, { method: 'DELETE' }),
    onSuccess: () => {
      if (leadId) qc.invalidateQueries({ queryKey: ['lead', leadId] });
      qc.invalidateQueries({ queryKey: ['inbox'] });
      toast(`${what[0].toUpperCase()}${what.slice(1)} deleted`);
    },
    onError: (e) => { setAsk(false); toast(e instanceof ApiError ? e.message : `Couldn’t delete the ${what}`, 'alert'); },
  });
  if (!ask) return <button type="button" className="del-entry" onClick={() => setAsk(true)} aria-label={`Delete this ${what}`}>Delete</button>;
  return (
    <span className="del-entry-ask">Delete this {what}?{' '}
      <button type="button" className="del-entry danger" disabled={del.isPending} onClick={() => del.mutate()}>Yes, delete</button>{' '}
      <button type="button" className="del-entry" onClick={() => setAsk(false)}>Cancel</button>
    </span>
  );
}
