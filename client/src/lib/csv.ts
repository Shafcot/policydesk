// CSV helpers for exports and spreadsheet imports.
/** One CSV cell. Text starting with = + - @ (or a tab/CR) is prefixed with ' so Excel shows it instead of running it as a formula. */
export function csvCell(v: string | number | null | undefined) {
  let s = String(v ?? '');
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) && s !== '-') s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
/** CSV text with a byte-order mark so Excel reads accents and symbols correctly. */
export const toCsv = (rows: (string | number | null | undefined)[][]) => '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\n');

export function downloadCsv(name: string, rows: (string | number | null | undefined)[][]) {
  const csv = toCsv(rows);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = name; a.click(); URL.revokeObjectURL(a.href);
}

/** Minimal CSV parser (quoted fields, commas and newlines inside quotes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

