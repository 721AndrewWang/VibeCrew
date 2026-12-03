// CSV and TSV as rows of values, for showing them as a table (the Files tab parses small files in
// the browser, the server the first part of large ones). Follows RFC 4180 and forgives what Excel
// and others write: any line ending, a byte order mark, an unclosed quote, text after a closing
// quote. Linear in the input: every search starts where the last one stopped. Pure.

export interface CsvTable {
  /** The rows read, each with at most `maxCols` values; short rows are not padded. */
  rows: string[][];
  /** The widest row read, values past `maxCols` included. */
  colCount: number;
  /** True when the text goes on past the rows read. */
  more: boolean;
  delimiter: string;
}

export interface CsvOptions {
  /** Found from the text when not given (sniffDelimiter). */
  delimiter?: string;
  maxRows?: number;
  maxCols?: number;
  /** A longer value is cut, ending in "…". */
  maxCell?: number;
  /** The text is the start of a longer file: a last row without its line break may be cut, so it is dropped. */
  partial?: boolean;
}

// In a tie the earlier wins: a comma comes last, since commas also sit inside values (decimal
// commas, addresses) where tabs, semicolons and bars rarely do.
const CANDIDATES = ['\t', ';', '|', ','];

/**
 * The separator the first lines agree on most: the one found the same number of times on most
 * lines (outside quotes), then the one found more often. A comma when none is found.
 */
export function sniffDelimiter(text: string): string {
  const sample = text.slice(0, 64 * 1024);
  const lines: Record<string, number>[] = [];
  let counts: Record<string, number> = {};
  let quoted = false;
  for (let i = 0; i < sample.length && lines.length < 20; i++) {
    const ch = sample[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) {
      if (Object.keys(counts).length || sample[i - 1] !== '\r') lines.push(counts);
      counts = {};
    } else if (!quoted && CANDIDATES.includes(ch)) counts[ch] = (counts[ch] ?? 0) + 1;
  }
  // A last line the sample cut short could miscount; a whole text's last line is fine.
  if (sample.length === text.length && Object.keys(counts).length) lines.push(counts);
  let best = ',';
  let bestScore = [0, 0];
  for (const d of CANDIDATES) {
    const per = lines.map((l) => l[d] ?? 0);
    const tally = new Map<number, number>();
    for (const n of per) if (n > 0) tally.set(n, (tally.get(n) ?? 0) + 1);
    let mode = 0;
    let agree = 0;
    for (const [n, times] of tally) if (times > agree || (times === agree && n > mode)) [mode, agree] = [n, times];
    if (agree > bestScore[0] || (agree === bestScore[0] && mode > bestScore[1])) {
      best = d;
      bestScore = [agree, mode];
    }
  }
  return best;
}

export function parseCsv(input: string, opts: CsvOptions = {}): CsvTable {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const d = opts.delimiter || sniffDelimiter(text);
  const maxRows = opts.maxRows ?? 1000;
  const maxCols = opts.maxCols ?? 100;
  const maxCell = Math.max(1, opts.maxCell ?? 32_000);
  const n = text.length;

  // The next delimiter, line feed, carriage return and quote at or after a position. Positions only
  // grow, so each is searched again only once passed: the whole parse reads the text a few times at most.
  const next = { d: -1, lf: -1, cr: -1, q: -1 };
  const find = (key: keyof typeof next, ch: string, from: number) => {
    if (next[key] < from) {
      const at = text.indexOf(ch, from);
      next[key] = at === -1 ? n : at;
    }
    return next[key];
  };
  const fieldEnd = (from: number) => Math.min(find('d', d, from), find('lf', '\n', from), find('cr', '\r', from));
  const cut = (v: string) => {
    if (v.length <= maxCell) return v;
    // Not between the two halves of a character outside the BMP (an emoji).
    let k = maxCell - 1;
    if (k > 0 && v.charCodeAt(k - 1) >= 0xd800 && v.charCodeAt(k - 1) <= 0xdbff) k--;
    return `${v.slice(0, k)}…`;
  };

  const rows: string[][] = [];
  let colCount = 0;
  let more = false;
  let i = 0;
  while (i < n) {
    if (rows.length >= maxRows) {
      more = true;
      break;
    }
    const row: string[] = [];
    let width = 0;
    let ended = false; // by a line break, not by the end of the text
    for (;;) {
      let value: string;
      if (text[i] === '"') {
        const parts: string[] = [];
        let j = i + 1;
        let open = true;
        for (;;) {
          const q = find('q', '"', j);
          parts.push(text.slice(j, q));
          if (q >= n) {
            j = n;
            break;
          }
          if (text[q + 1] === '"') {
            parts.push('"');
            j = q + 2;
            continue;
          }
          j = q + 1;
          open = false;
          break;
        }
        i = j;
        if (!open) {
          const end = fieldEnd(i);
          parts.push(text.slice(i, end));
          i = end;
        }
        value = parts.join('');
      } else {
        const end = fieldEnd(i);
        value = text.slice(i, end);
        i = end;
      }
      width++;
      if (row.length < maxCols) row.push(cut(value));
      if (i >= n) break;
      if (text[i] === d) {
        i++;
        continue;
      }
      i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;
      ended = true;
      break;
    }
    if (opts.partial && !ended) {
      more = true;
      break;
    }
    rows.push(row);
    colCount = Math.max(colCount, width);
  }
  return { rows, colCount, more, delimiter: d };
}
