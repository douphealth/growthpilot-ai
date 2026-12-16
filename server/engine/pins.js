import { q, parseJson } from '../db.js';

/**
 * Pins prepared as manual tasks, as a CSV in Pinterest's bulk-upload layout
 * (Title, Media URL, Pinterest board, Thumbnail, Description, Link, Publish date, Keywords).
 * Publer and Metricool import the same columns. Media URL is the page's own image when it
 * has one; otherwise it is left empty for you to add the pin image. Publish dates are spaced
 * at least two days apart, starting tomorrow, so a bulk upload keeps the site's pace.
 */
const HEAD = ['Title', 'Media URL', 'Pinterest board', 'Thumbnail', 'Description', 'Link', 'Publish date', 'Keywords'];

export const csvCell = (v) => {
  let s = String(v ?? '');
  // Spreadsheet programs run cells starting with these characters as formulas.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function pinsCsv(siteId, { from = new Date(), spacingDays = 2 } = {}) {
  const rows = q.all(
    `SELECT a.id, c.title, c.body, c.link_url, c.meta FROM actions a JOIN contents c ON c.id = a.content_id
     WHERE a.site_id = ? AND a.channel = 'pinterest' AND a.status = 'manual_todo' ORDER BY a.id LIMIT 200`,
    siteId,
  );
  const day = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + 1, 9));
  const lines = [HEAD.join(',')];
  rows.forEach((r, i) => {
    const meta = parseJson(r.meta, {});
    const ex = meta.extras || {};
    const media = /^https:\/\//.test(meta.source?.image || '') ? meta.source.image : '';
    const when = new Date(day.getTime() + i * spacingDays * 86_400_000).toISOString().slice(0, 16).replace('T', ' ');
    lines.push([r.title, media, ex.board || '', '', r.body, r.link_url, when, (meta.tags || []).join(', ')].map(csvCell).join(','));
  });
  return `${lines.join('\n')}\n`;
}
