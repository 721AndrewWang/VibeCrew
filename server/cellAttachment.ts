import { CELLS_LIMIT } from '../shared/defaults';
import type { Attachment } from '../shared/types';

// Cells from the spreadsheet preview, attached to a message. The values are the ones the user's own
// grid showed, so they come from the client; what the server does is keep the shape honest and the
// size bounded, since they go into every later prompt of the chat. Pure.

const CELL = '[A-Z]{1,3}[1-9]\\d{0,6}';
const RANGE = new RegExp(`^${CELL}(:${CELL})?$`);

/** "B2:D5" and not "D5:B2": the prompt labels the table from the first corner. */
function topLeftFirst(range: string): boolean {
  const [a, b] = range.split(':');
  if (!b) return true;
  const at = (s: string) => {
    const m = /^([A-Z]+)(\d+)$/.exec(s) as RegExpExecArray;
    return { col: [...m[1]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0), row: Number(m[2]) };
  };
  const p = at(a);
  const q = at(b);
  return p.col <= q.col && p.row <= q.row;
}

/** A cells attachment as a client sent it, checked and capped, or null when it is not one the grid could have made. */
export function cleanCells(a: Attachment): Attachment | null {
  if (a.kind !== 'cells') return a;
  const { id, path, sheet, range, rows } = a as Record<string, unknown>;
  if (typeof id !== 'string' || typeof path !== 'string' || !path || typeof sheet !== 'string') return null;
  if (typeof range !== 'string' || !RANGE.test(range) || !Array.isArray(rows) || !topLeftFirst(range)) return null;
  let cut = a.cut === true || rows.length > CELLS_LIMIT.rows;
  let left: number = CELLS_LIMIT.chars;
  const kept: string[][] = [];
  for (const row of rows.slice(0, CELLS_LIMIT.rows)) {
    const list = Array.isArray(row) ? row : [];
    if (list.length > CELLS_LIMIT.cols) cut = true;
    const out = list.slice(0, CELLS_LIMIT.cols).map((v) => {
      const s = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
      if (s.length > CELLS_LIMIT.cellChars) cut = true;
      return s.slice(0, CELLS_LIMIT.cellChars);
    });
    const size = out.reduce((n, v) => n + v.length, 0);
    if (size > left) {
      cut = true;
      break;
    }
    left -= size;
    kept.push(out);
  }
  const clean: Attachment = { kind: 'cells', id: id.slice(0, 100), path: path.slice(0, 1000), sheet: sheet.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').slice(0, 100), range, rows: kept };
  return cut ? { ...clean, cut: true } : clean;
}
