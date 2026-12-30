import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import { db, pool } from './client.js';
import { CALL_RESULTS } from '../domain.js';

const CHARSET = 'utf8mb4', COLLATION = 'utf8mb4_unicode_ci';

/**
 * Some hosts (cPanel's MariaDB among them) create databases as latin1, which rejects arrows, emoji and most
 * non-Western letters. Make the database default utf8mb4 and convert any table that isn't yet.
 * Converting latin1 → utf8mb4 keeps existing text intact.
 */
export async function ensureUtf8mb4() {
  const conn = await pool.getConnection();
  try {
    const [[dbRow]] = await conn.query('SELECT DATABASE() AS name, @@character_set_database AS cs') as unknown as [{ name: string; cs: string }[]];
    if (!dbRow?.name) return;
    if (dbRow.cs !== CHARSET) await conn.query(`ALTER DATABASE \`${dbRow.name}\` CHARACTER SET ${CHARSET} COLLATE ${COLLATION}`);
    const [tables] = await conn.query(
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_collation NOT LIKE 'utf8mb4%'",
    ) as unknown as [{ t: string }[]];
    if (!tables.length) return;
    // MariaDB refuses to change a column's charset while a foreign key uses it, so drop the keys,
    // convert, then put the same keys back.
    const [fkRows] = await conn.query(`
      SELECT k.table_name AS tbl, k.constraint_name AS name, k.column_name AS col, k.referenced_table_name AS rtbl,
             k.referenced_column_name AS rcol, k.ordinal_position AS pos, r.delete_rule AS del, r.update_rule AS upd
      FROM information_schema.key_column_usage k
      JOIN information_schema.referential_constraints r ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name
      WHERE k.table_schema = DATABASE() AND k.referenced_table_name IS NOT NULL
      ORDER BY k.table_name, k.constraint_name, k.ordinal_position`) as unknown as [{ tbl: string; name: string; col: string; rtbl: string; rcol: string; del: string; upd: string }[]];
    const fks = new Map<string, { tbl: string; name: string; cols: string[]; rtbl: string; rcols: string[]; del: string; upd: string }>();
    for (const r of fkRows) {
      const key = `${r.tbl}.${r.name}`;
      const fk = fks.get(key) ?? { tbl: r.tbl, name: r.name, cols: [], rtbl: r.rtbl, rcols: [], del: r.del, upd: r.upd };
      fk.cols.push(r.col); fk.rcols.push(r.rcol); fks.set(key, fk);
    }
    const q = (s: string) => `\`${s}\``;
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    try {
      for (const fk of fks.values()) await conn.query(`ALTER TABLE ${q(fk.tbl)} DROP FOREIGN KEY ${q(fk.name)}`);
      for (const { t } of tables) {
        await conn.query(`ALTER TABLE ${q(t)} CONVERT TO CHARACTER SET ${CHARSET} COLLATE ${COLLATION}`);
        console.log(`Converted table ${t} to ${CHARSET}`);
      }
      for (const fk of fks.values()) {
        await conn.query(`ALTER TABLE ${q(fk.tbl)} ADD CONSTRAINT ${q(fk.name)} FOREIGN KEY (${fk.cols.map(q).join(', ')}) REFERENCES ${q(fk.rtbl)} (${fk.rcols.map(q).join(', ')}) ON DELETE ${fk.del} ON UPDATE ${fk.upd}`);
      }
    } finally { await conn.query('SET FOREIGN_KEY_CHECKS = 1'); }
  } finally { conn.release(); }
}

/** Applies pending SQL migrations from server/drizzle (works from src/ and dist/). */
export async function runMigrations() {
  await ensureUtf8mb4();
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)) });
  await ensureColumns();
  await ensureUtf8mb4();
}

/**
 * Columns added after the last migration file. Updates ship only the built code (not the migrations folder),
 * so these are added here, once, if missing.
 */
const EXTRA_COLUMNS: [table: string, column: string, ddl: string][] = [
  ['live_calls', 'ring_legs', 'json'],
  ['live_calls', 'digits_at', 'datetime(3) NULL'],
  ['leads', 'locked_at', 'datetime(3) NULL'],
  ['leads', 'sms_consent', 'tinyint(1) NULL'],
  ['appointments', 'remind_customer', 'tinyint(1) NOT NULL DEFAULT 1'],
  ['lead_sources', 'hidden', 'tinyint(1) NOT NULL DEFAULT 0'],
  ['leads', 'meta_campaign_id', 'varchar(40) NULL'],
  ['leads', 'meta_campaign_name', 'varchar(255) NULL'],
  ['leads', 'meta_adset_id', 'varchar(40) NULL'],
  ['leads', 'meta_ad_id', 'varchar(40) NULL'],
  ['leads', 'meta_ad_name', 'varchar(255) NULL'],
  ['messages', 'opened_at', 'datetime(3) NULL'],
  ['automations', 'owner_id', 'varchar(36) NULL'],
  ['campaigns', 'owner_id', 'varchar(36) NULL'],
  ['leads', 'from_inbound', 'tinyint(1) NOT NULL DEFAULT 0'],
  ['users', 'care', 'tinyint(1) NOT NULL DEFAULT 0'],
  ['messages', 'media', 'text NULL'],
];

/** Indexes added after the last migration file (same reason as EXTRA_COLUMNS). */
const EXTRA_INDEXES: [table: string, name: string, columns: string][] = [
  ['calls', 'calls_twilio_sid_idx', 'twilio_sid'],
  ['live_calls', 'live_calls_status_created_idx', 'status, created_at'],
  ['live_calls', 'live_calls_customer_created_idx', 'customer_number, created_at'],
];

/** Tables added after the last migration file (same reason as EXTRA_COLUMNS). */
const EXTRA_TABLES = [
  `CREATE TABLE IF NOT EXISTS meta_ad_stats (
    agency_id varchar(36) NOT NULL, day date NOT NULL, ad_id varchar(40) NOT NULL,
    ad_name varchar(255) NULL, adset_id varchar(40) NULL, adset_name varchar(255) NULL, campaign_id varchar(40) NULL, campaign_name varchar(255) NULL,
    spend decimal(12,2) NOT NULL DEFAULT 0, impressions int NOT NULL DEFAULT 0, reach int NOT NULL DEFAULT 0, clicks int NOT NULL DEFAULT 0, leads int NOT NULL DEFAULT 0,
    updated_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (agency_id, day, ad_id), KEY meta_ad_stats_campaign (agency_id, campaign_id)
  ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS meta_campaigns (
    agency_id varchar(36) NOT NULL, campaign_id varchar(40) NOT NULL, name varchar(255) NULL, status varchar(30) NULL, effective_status varchar(40) NULL,
    objective varchar(60) NULL, daily_budget decimal(12,2) NULL, lifetime_budget decimal(12,2) NULL, updated_at datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (agency_id, campaign_id)
  ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];
export async function ensureColumns() {
  for (const ddl of EXTRA_TABLES) await pool.query(ddl);
  for (const [table, column, ddl] of EXTRA_COLUMNS) {
    const [rows] = await pool.query('SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]) as unknown as [unknown[]];
    // Two app processes can start together after an update: if the other one added the column first, that's fine.
    if (!rows.length) await pool.query(`ALTER TABLE \`${table}\` ADD \`${column}\` ${ddl}`).catch((e) => { if (e?.code !== 'ER_DUP_FIELDNAME') throw e; });
  }
  for (const [table, name, columns] of EXTRA_INDEXES) {
    const [rows] = await pool.query('SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1', [table, name]) as unknown as [unknown[]];
    // An index only makes things faster: if two app processes start together and both try, carry on.
    if (!rows.length) await pool.query(`CREATE INDEX \`${name}\` ON \`${table}\` (${columns})`).catch((e) => console.warn(`index ${name} not created:`, e?.message));
  }
  // Call results added after the first migration (enum values).
  const [res] = await pool.query("SELECT column_type AS t FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'calls' AND column_name = 'result'") as unknown as [{ t: string }[]];
  if (res.length && CALL_RESULTS.some((r) => !res[0].t.includes(`'${r}'`))) {
    await pool.query(`ALTER TABLE calls MODIFY result ENUM(${CALL_RESULTS.map((r) => `'${r}'`).join(',')}) NOT NULL`);
  }
}
