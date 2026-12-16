/**
 * RFC 4180 CSV: quoted fields, doubled quotes, commas and line breaks inside quotes, a UTF-8
 * byte-order mark, CRLF or LF. Returns rows as objects keyed by the header row.
 */
export function parseCsv(text, { maxRows = 100_000 } = {}) {
  const s = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let field = '';
  let row = [];
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      if (rows.length > maxRows) throw Object.assign(new Error(`CSV has more than ${maxRows} rows`), { status: 400 });
    } else field += ch;
  }
  if (quoted) throw Object.assign(new Error('CSV ends inside a quoted field'), { status: 400 });
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  if (!rows.length) return { header: [], rows: [] };
  const header = rows[0].map((h) => h.trim().toLowerCase());
  return { header, rows: rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()]))) };
}
