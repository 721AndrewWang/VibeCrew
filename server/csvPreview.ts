import fs from 'node:fs';
import path from 'node:path';
import { parseCsv } from '../shared/csv';
import type { Workbook } from '../shared/types';
import type { SheetTrouble } from './docText';

// CSV and TSV files as a one-sheet workbook for the preview, read here when the browser can't: the
// file is over the size the Files tab sends as text, or is not UTF-8 (Excel saves CSV in the
// system's code page, GB18030 on a Chinese system, and "Unicode text" as UTF-16).

/** How much of a file is read: enough for the first rows of nearly any table, quick to parse. */
export const CSV_READ_BYTES = 4 * 1024 * 1024;

const letter = (b: number | undefined) => b !== undefined && ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a));

/**
 * The text in `buf`, by its byte order mark, else UTF-8 if it is valid UTF-8, else the code page
 * Excel would have saved it in: GB18030 on a Chinese system, Windows-1252 on a Western one.
 *
 * Read as GB18030, every high byte starts a character, with the byte after it if that can follow.
 * In Western text such a "character" is an accented letter (or two: "çã", "öß") inside a word: a
 * plain letter before it, and a plain letter in it or right after it ("Rémy", "Situação",
 * "Größe"). Chinese characters follow other characters or punctuation far more than Latin letters,
 * and a letter that ends another character doesn't count ("說明" is not "A體"). So: Windows-1252 when
 * most characters sit inside words, or when the bytes aren't valid GB18030 at all ("café,").
 */
export function decodeCsv(buf: Buffer, partial: boolean): string {
  const even = (b: Buffer) => b.subarray(0, b.length - (b.length % 2));
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(even(buf.subarray(2)));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(even(buf.subarray(2)));
  // Streaming: a character the read cut in two at the end is left out, not taken for invalid text.
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf, { stream: partial });
  } catch {}
  let units = 0;
  let inWords = 0;
  let trail = -1; // the last byte read as a character's second byte
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] < 0x80) continue;
    units++;
    const paired = buf[i + 1] >= 0x40;
    const before = letter(buf[i - 1]) && trail !== i - 1;
    if (before && ((paired && letter(buf[i + 1])) || letter(buf[i + (paired ? 2 : 1)]))) inWords++;
    if (paired) trail = ++i;
  }
  if (inWords * 2 <= units) {
    try {
      return new TextDecoder('gb18030', { fatal: true }).decode(buf, { stream: partial });
    } catch {}
  }
  return new TextDecoder('windows-1252').decode(buf);
}

export async function csvPreview(abs: string, opts: { maxRows?: number; maxCols?: number } = {}): Promise<{ workbook: Workbook } | { reason: SheetTrouble }> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(abs);
  } catch (e) {
    return { reason: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (st.isSymbolicLink()) return { reason: 'link' };
  if (!st.isFile()) return { reason: 'not-a-file' };
  let buf: Buffer;
  try {
    // No following a link, and no waiting on a pipe, if the file was swapped since the check.
    const fh = await fs.promises.open(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!(await fh.stat()).isFile()) return { reason: 'not-a-file' };
      // One byte past the limit says whether the file goes on, whatever its size was a moment ago.
      buf = Buffer.alloc(CSV_READ_BYTES + 1);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      buf = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch (e) {
    return { reason: (e as NodeJS.ErrnoException).code === 'ELOOP' ? 'link' : 'unreadable' };
  }
  const partial = buf.length > CSV_READ_BYTES;
  if (partial) buf = buf.subarray(0, CSV_READ_BYTES);
  const maxCols = opts.maxCols ?? 100;
  const t = parseCsv(decodeCsv(buf, partial), { delimiter: /\.tsv$/i.test(abs) ? '\t' : undefined, maxRows: opts.maxRows ?? 1000, maxCols, partial });
  // A read that stopped early says so even when the text it got ends with a whole row.
  const more = t.more || partial;
  const name = path.basename(abs).replace(/\.(csv|tsv)$/i, '');
  return {
    workbook: {
      sheets: [{ name }],
      shown: { index: 0, rows: t.rows, rowCount: t.rows.length, colCount: t.colCount, truncated: more || t.colCount > maxCols, ...(more && { more: true }) },
    },
  };
}
