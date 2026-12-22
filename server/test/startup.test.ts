// Two app processes starting at the same moment after an update must both come up.
import { describe, expect, it } from 'vitest';
import { pool } from '../src/db/client.js';
import { ensureColumns } from '../src/db/migrations.js';

describe('startup', () => {
  it('several processes can add the same new column and indexes at once', async () => {
    for (let i = 0; i < 5; i++) {
      await pool.query('ALTER TABLE live_calls DROP COLUMN digits_at');
      await pool.query('DROP INDEX calls_twilio_sid_idx ON calls');
      await Promise.all([ensureColumns(), ensureColumns(), ensureColumns()]);
      const [c] = await pool.query("SHOW COLUMNS FROM live_calls LIKE 'digits_at'") as unknown as [unknown[]];
      const [x] = await pool.query("SHOW INDEX FROM calls WHERE Key_name = 'calls_twilio_sid_idx'") as unknown as [unknown[]];
      expect([c.length, x.length]).toEqual([1, 1]);
    }
  });
});
