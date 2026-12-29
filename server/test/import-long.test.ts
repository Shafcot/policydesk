import { describe, expect, it } from 'vitest';
import { ADMIN, as, freshPhone } from './helpers.js';

describe('spreadsheet import with messy cells', () => {
  it('cuts over-long cells to fit instead of rejecting the file, and numbers skipped rows across parts', async () => {
    const a = await as(ADMIN);
    const r = await a.post('/api/leads/import', { defaultSource: '', offset: 1000, rows: [
      { name: 'Long '.repeat(60), phone: freshPhone(), notes: 'n'.repeat(9000), address: 'a'.repeat(400), state: 'Minnesota '.repeat(10), zip: '55555-1234-extra-text', line: 'x'.repeat(80) },
      { firstName: '', phone: '' },
    ] });
    expect(r.status).toBe(200);
    expect(r.body.imported).toBe(1);
    expect(r.body.skipped[0].row).toBe(1003);
  });
});
