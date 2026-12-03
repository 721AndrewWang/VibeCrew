import { CELLS_LIMIT } from '../../../../shared/defaults';

// Cells picked in the spreadsheet preview (SheetPreview): their names and values. Pure.

/** "A", "B", … "Z", "AA", … for a 1-based column number. */
export function columnName(n: number): string {
  let s = '';
  for (let c = n; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s;
  return s;
}

/** A block of cells by 0-based row and column, corners included. */
export interface Bounds {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

/** Excel's name for a block of cells: "B2:D5", or "B2" for one. */
export function rangeName(b: Bounds): string {
  const tl = `${columnName(b.c0 + 1)}${b.r0 + 1}`;
  return b.r0 === b.r1 && b.c0 === b.c1 ? tl : `${tl}:${columnName(b.c1 + 1)}${b.r1 + 1}`;
}

/**
 * The values in a block as the grid shows them, blank where a row is short, cut at CELLS_LIMIT the
 * way the server cuts them (server/cellAttachment), so a draft never holds more than gets sent.
 */
export function cellsIn(rows: string[][], b: Bounds): { rows: string[][]; cut: boolean } {
  const r1 = Math.min(b.r1, b.r0 + CELLS_LIMIT.rows - 1);
  const c1 = Math.min(b.c1, b.c0 + CELLS_LIMIT.cols - 1);
  let cut = r1 < b.r1 || c1 < b.c1;
  let left: number = CELLS_LIMIT.chars;
  const out: string[][] = [];
  for (let r = b.r0; r <= r1; r++) {
    const row = Array.from({ length: c1 - b.c0 + 1 }, (_, i) => {
      const v = rows[r]?.[b.c0 + i] ?? '';
      if (v.length > CELLS_LIMIT.cellChars) cut = true;
      return v.slice(0, CELLS_LIMIT.cellChars);
    });
    const size = row.reduce((n, v) => n + v.length, 0);
    if (size > left) {
      cut = true;
      break;
    }
    left -= size;
    out.push(row);
  }
  return { rows: out, cut };
}

/** The values as tab-separated lines, the way a spreadsheet pastes them. */
export const asTsv = (rows: string[][]) => rows.map((r) => r.map((v) => v.replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');

export interface Cell {
  r: number;
  c: number;
}
export const boundsOf = (a: Cell, b: Cell): Bounds => ({ r0: Math.min(a.r, b.r), c0: Math.min(a.c, b.c), r1: Math.max(a.r, b.r), c1: Math.max(a.c, b.c) });

/** Cells the user picked, as FilesTab attaches them to the message. */
export interface PickedCells {
  sheet: string;
  range: string;
  rows: string[][];
  cut: boolean;
}
