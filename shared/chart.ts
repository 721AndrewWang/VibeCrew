// Charts of a sheet or a CSV file: what each column holds, the chart that suits it, each series'
// numbers, and the picture as SVG. The Files tab draws it; a bot's chart tool gets the same SVG as
// an image (rendered by Crew's headless Chrome) with the numbers. Every piece of text in the SVG
// comes from the file, so it is escaped: the SVG is put into the page as markup. Pure.

export type ChartType = 'line' | 'bar' | 'scatter';

/** Columns by index; x is -1 for the row number. */
export interface ChartSpec {
  type: ChartType;
  x: number;
  ys: number[];
}

export type ColumnKind = 'number' | 'date' | 'text';

export interface ChartPoint {
  x: string;
  y: number;
}

export interface SeriesStats {
  name: string;
  count: number;
  min: number;
  max: number;
  mean: number;
  sum: number;
  first: number;
  last: number;
  minAt: string;
  maxAt: string;
}

export interface ChartData {
  type: ChartType;
  xLabel: string;
  series: { name: string; points: ChartPoint[] }[];
  /** Of all the points, before any were left out to draw. */
  stats: SeriesStats[];
  /** Points were left out (evenly) to keep the chart drawable. */
  sampled: boolean;
}

/** Points one series draws; more are sampled evenly, the first and last kept. */
export const MAX_POINTS = 2000;
/** Series one chart draws. */
export const MAX_SERIES = 5;
/** Share of a column's filled cells that must read as numbers (or dates) for it to count as such. */
const MOST = 0.8;

const NUMBER = /^(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;

/** A cell as a sheet would read it as a number: `1,234`, `$5`, `-3.5`, `12.5%` (12.5), `(42)` (-42), `1e3`; null for anything else. */
export function parseNumber(cell: string): number | null {
  let t = cell.trim();
  if (!t) return null;
  // One sign at most, however written: -5, $-5, -$5 or (5). --5 or (-5) is not a number.
  let signs = 0;
  if (t.startsWith('(') && t.endsWith(')')) {
    signs++;
    t = t.slice(1, -1).trim();
  }
  if (t.startsWith('-')) {
    signs++;
    t = t.slice(1);
  }
  t = t.replace(/^[$€£¥]\s?/, '');
  if (t.startsWith('-')) {
    signs++;
    t = t.slice(1);
  }
  if (signs > 1) return null;
  t = t.replace(/%$/, '');
  if (!NUMBER.test(t)) return null;
  const n = Number(t.replace(/,/g, ''));
  return Number.isFinite(n) ? (signs ? -n : n) : null;
}

const DATE = /^(?:\d{4}-\d{1,2}(?:-\d{1,2})?(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{4}\/\d{1,2}\/\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})$/;

export const isDate = (cell: string) => DATE.test(cell.trim());

/** Whether the first row names the columns, and what each column holds (by most of its filled cells). */
export function columnKinds(rows: string[][]): { header: boolean; kinds: ColumnKind[] } {
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const first = rows[0] ?? [];
  const header = rows.length > 1 && first.some((c) => c.trim()) && first.every((c) => !c.trim() || (parseNumber(c) === null && !isDate(c)));
  const data = header ? rows.slice(1) : rows;
  const kinds: ColumnKind[] = [];
  for (let c = 0; c < width; c++) {
    const cells = data.map((r) => r[c] ?? '').filter((v) => v.trim());
    if (!cells.length) {
      kinds.push('text');
      continue;
    }
    const share = (test: (v: string) => boolean) => cells.filter(test).length / cells.length;
    kinds.push(share((v) => isDate(v)) >= MOST ? 'date' : share((v) => parseNumber(v) !== null) >= MOST ? 'number' : 'text');
  }
  return { header, kinds };
}

/** The chart that suits the rows: a line over dates, bars over categories, a scatter of two number columns; null with no numbers. */
export function suggestChart(rows: string[][], kindsOf: { header: boolean; kinds: ColumnKind[] } = columnKinds(rows)): ChartSpec | null {
  if (!rows.length) return null;
  const { kinds, header } = kindsOf;
  const numbers = kinds.flatMap((k, i) => (k === 'number' ? [i] : []));
  const date = kinds.indexOf('date');
  const text = kinds.indexOf('text');
  if (!numbers.length) return null;
  if (date >= 0) return { type: 'line', x: date, ys: numbers.slice(0, MAX_SERIES) };
  // A text column with something in it names the categories.
  const data = header ? rows.slice(1) : rows;
  const label = kinds.findIndex((k, i) => k === 'text' && data.some((r) => (r[i] ?? '').trim()));
  if (label >= 0 && text >= 0) return { type: 'bar', x: label, ys: numbers.slice(0, MAX_SERIES) };
  if (numbers.length >= 2) return { type: 'scatter', x: numbers[0], ys: numbers.slice(1, 1 + MAX_SERIES) };
  return { type: 'line', x: -1, ys: numbers };
}

/**
 * Each column's name as the Files tab and the chart tool give it: its header; "Column B" when the
 * header is empty (or there is none); a later column with the same header as "Total (D)". All
 * different, so a column can be named back (server/chartFile columnIndex).
 */
export function columnNames(rows: string[][], header: boolean): string[] {
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const seen = new Set<string>();
  return Array.from({ length: width }, (_, i) => {
    const h = header ? (rows[0][i] ?? '').trim() : '';
    let n = h || `Column ${letter(i)}`;
    if (seen.has(n.toLowerCase())) n = `${n} (${letter(i)})`;
    seen.add(n.toLowerCase());
    return n;
  });
}

export const letter = (n: number) => {
  let s = '';
  for (let c = n + 1; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s;
  return s;
};

function stats(name: string, points: ChartPoint[]): SeriesStats {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let sum = 0;
  let minAt = '';
  let maxAt = '';
  for (const p of points) {
    sum += p.y;
    if (p.y < min) {
      min = p.y;
      minAt = p.x;
    }
    if (p.y > max) {
      max = p.y;
      maxAt = p.x;
    }
  }
  const n = points.length;
  return n
    ? { name, count: n, min, max, mean: sum / n, sum, first: points[0].y, last: points[n - 1].y, minAt, maxAt }
    : { name, count: 0, min: 0, max: 0, mean: 0, sum: 0, first: 0, last: 0, minAt: '', maxAt: '' };
}

/** Evenly chosen points, the first and last among them. */
function sample(points: ChartPoint[], m: number): ChartPoint[] {
  if (points.length <= m) return points;
  return Array.from({ length: m }, (_, i) => points[Math.round((i * (points.length - 1)) / (m - 1))]);
}

/** Each series as points from its column (cells that are not numbers left out), and its numbers. */
export function chartData(rows: string[][], spec: ChartSpec, kindsOf: { header: boolean } = columnKinds(rows)): ChartData {
  const { header } = kindsOf;
  const names = columnNames(rows, header);
  const data = header ? rows.slice(1) : rows;
  const name = (c: number) => (c < 0 ? 'Row' : (names[c] ?? `Column ${letter(c)}`));
  let sampled = false;
  const full = spec.ys.slice(0, MAX_SERIES).map((c) => ({
    name: name(c),
    points: data.flatMap((r, i): ChartPoint[] => {
      const y = parseNumber(r[c] ?? '');
      return y === null ? [] : [{ x: spec.x < 0 ? String(i + 1) : (r[spec.x] ?? '').trim(), y }];
    }),
  }));
  const series = full.map((s) => {
    if (s.points.length > MAX_POINTS) sampled = true;
    return { name: s.name, points: sample(s.points, MAX_POINTS) };
  });
  return { type: spec.type, xLabel: name(spec.x), series, stats: full.map((s) => stats(s.name, s.points)), sampled };
}

export function chartStats(data: ChartData): SeriesStats[] {
  return data.stats;
}

const n2 = (v: number) => (Number.isInteger(v) ? String(v) : String(Number(v.toFixed(2))));

/** A chart's numbers as lines, for a bot (the chart tool, an attached chart): the x axis, then each series. */
export function statsLines(data: ChartData): string[] {
  return [
    `x axis: ${data.xLabel}`,
    ...data.stats.map((s) =>
      s.count
        ? `${s.name}: ${s.count} values, from ${n2(s.min)} (at ${s.minAt}) to ${n2(s.max)} (at ${s.maxAt}), mean ${n2(s.mean)}, first ${n2(s.first)}, last ${n2(s.last)}, total ${shortNumber(s.sum)}`
        : `${s.name}: no numbers`,
    ),
  ];
}

// ---------------------------------------------------------------- the picture

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const LIGHT = { text: '#3f3f46', muted: '#71717a', grid: '#e4e4e7', bg: '#ffffff', series: ['#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed'] };
const DARK = { text: '#e4e4e7', muted: '#a1a1aa', grid: '#3f3f46', bg: '#18181b', series: ['#60a5fa', '#f87171', '#34d399', '#fbbf24', '#a78bfa'] };

/** A number short enough for an axis: 1.2k, 3.4M, 0.25. */
export function shortNumber(n: number): string {
  const a = Math.abs(n);
  const trim = (v: number) => String(Number(v.toFixed(2)));
  if (a >= 1e9) return `${trim(n / 1e9)}B`;
  if (a >= 1e6) return `${trim(n / 1e6)}M`;
  if (a >= 1e4) return `${trim(n / 1e3)}k`;
  return trim(n);
}

/**
 * About `count` round values covering [lo, hi], each computed from its index (adding the step again
 * and again stops moving once the step is below what a float can tell apart at that size). A range
 * too narrow to split is widened; one too wide for floats, or too many ticks, falls back to its ends.
 */
function ticks(lo: number, hi: number, count = 5): number[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1];
  const scale = Math.max(Math.abs(lo), Math.abs(hi));
  if (hi - lo <= scale * 1e-9) {
    const pad = scale * 0.01 || 1;
    lo = Math.max(lo - pad, -Number.MAX_VALUE);
    hi = Math.min(hi + pad, Number.MAX_VALUE);
  }
  const span = hi / 2 - lo / 2;
  const raw = (span * 2) / count;
  if (!Number.isFinite(raw) || raw <= 0) return [lo, hi];
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((st) => st >= raw) ?? 10 * mag;
  const start = Math.floor(lo / step) * step;
  const n = Math.ceil((hi - start) / step);
  if (!Number.isFinite(step) || !Number.isFinite(start) || !Number.isFinite(n) || n < 1 || n > 50) return [lo, hi];
  const out = Array.from({ length: n + 1 }, (_, i) => Number((start + i * step).toPrecision(12)));
  return Number.isFinite(out[out.length - 1]) ? out : [lo, hi];
}

/** Labels for axis values, each different: short ones when they differ, else with as many decimals as it takes. */
function tickLabels(values: number[]): string[] {
  const distinct = (l: string[]) => new Set(l).size === l.length;
  const short = values.map(shortNumber);
  if (distinct(short)) return short;
  for (let d = 0; d <= 12; d++) {
    const l = values.map((v) => v.toFixed(d));
    if (distinct(l)) return l;
  }
  return values.map((v) => v.toExponential(6));
}

/** Where `v` falls between `a` and `b`, 0 to 1, without overflowing on the largest floats. */
const frac = (v: number, a: number, b: number) => {
  const d = b / 2 - a / 2;
  return d > 0 && Number.isFinite(d) ? (v / 2 - a / 2) / d : 0.5;
};

/** The chart as SVG, `width` × `height`; every text from the file escaped. */
export function chartSvg(data: ChartData, opts: { width: number; height: number; dark?: boolean }): string {
  const { width: W, height: H } = opts;
  const c = opts.dark ? DARK : LIGHT;
  const open = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, -apple-system, sans-serif" font-size="11">`;
  const bg = `<rect width="${W}" height="${H}" fill="${c.bg}"/>`;
  const all = data.series.flatMap((s) => s.points);
  if (!all.length) return `${open}${bg}<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="${c.muted}">No numbers to draw</text></svg>`;

  const L = 56;
  const R = 16;
  const T = 28;
  const B = 44;
  const pw = Math.max(10, W - L - R);
  const ph = Math.max(10, H - T - B);
  const ys = all.map((p) => p.y);
  let lo = Math.min(...ys);
  let hi = Math.max(...ys);
  if (data.type === 'bar') {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  const yt = ticks(lo, hi);
  const y0 = yt[0];
  const y1 = yt[yt.length - 1];
  const sy = (v: number) => T + ph - frac(v, y0, y1) * ph;
  const parts: string[] = [open, bg];

  const yLabels = tickLabels(yt);
  yt.forEach((v, i) => {
    parts.push(
      `<line x1="${L}" x2="${L + pw}" y1="${sy(v).toFixed(1)}" y2="${sy(v).toFixed(1)}" stroke="${c.grid}"/>`,
      `<text x="${L - 6}" y="${(sy(v) + 4).toFixed(1)}" text-anchor="end" fill="${c.muted}">${esc(yLabels[i])}</text>`,
    );
  });

  if (data.type === 'scatter') {
    const xs = all.map((p) => parseNumberLoose(p.x));
    const xlo = Math.min(...xs.filter(Number.isFinite));
    const xhi = Math.max(...xs.filter(Number.isFinite));
    const xt = Number.isFinite(xlo) ? ticks(xlo, xhi) : [0, 1];
    const sx = (v: number) => L + frac(v, xt[0], xt[xt.length - 1]) * pw;
    const xLabels = tickLabels(xt);
    xt.forEach((v, i) => {
      parts.push(`<text x="${sx(v).toFixed(1)}" y="${T + ph + 16}" text-anchor="middle" fill="${c.muted}">${esc(xLabels[i])}</text>`);
    });
    data.series.forEach((s, i) => {
      for (const p of s.points) {
        const x = parseNumberLoose(p.x);
        if (Number.isFinite(x)) parts.push(`<circle cx="${sx(x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="3" fill="${c.series[i % c.series.length]}" fill-opacity="0.75"/>`);
      }
    });
  } else {
    // Categories in the order the rows give them.
    const cats: string[] = [];
    const index = new Map<string, number>();
    for (const p of all)
      if (!index.has(p.x)) {
        index.set(p.x, cats.length);
        cats.push(p.x);
      }
    const n = cats.length;
    const band = pw / n;
    const cx = (k: number) => L + band * (k + 0.5);
    const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(pw / 70))));
    cats.forEach((label, k) => {
      if (k % every === 0) parts.push(`<text x="${cx(k).toFixed(1)}" y="${T + ph + 16}" text-anchor="middle" fill="${c.muted}">${esc(cut(label, 14))}</text>`);
    });
    if (data.type === 'bar') {
      const m = data.series.length;
      const bw = Math.max(1, (band * 0.8) / m);
      const base = sy(0);
      data.series.forEach((s, i) => {
        for (const p of s.points) {
          const k = index.get(p.x) ?? 0;
          const x = L + band * k + band * 0.1 + bw * i;
          const top = Math.min(sy(p.y), base);
          parts.push(`<rect class="bar" x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.abs(sy(p.y) - base).toFixed(1)}" fill="${c.series[i % c.series.length]}"/>`);
        }
      });
    } else {
      data.series.forEach((s, i) => {
        const pts = s.points.map((p) => `${cx(index.get(p.x) ?? 0).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
        parts.push(`<polyline points="${pts}" fill="none" stroke="${c.series[i % c.series.length]}" stroke-width="2" stroke-linejoin="round"/>`);
      });
    }
  }

  parts.push(`<text x="${L + pw / 2}" y="${H - 8}" text-anchor="middle" fill="${c.text}">${esc(cut(data.xLabel, 60))}</text>`);
  let lx = L;
  data.series.forEach((s, i) => {
    const label = esc(cut(s.name, 24));
    parts.push(`<rect x="${lx}" y="10" width="10" height="10" rx="2" fill="${c.series[i % c.series.length]}"/>`, `<text x="${lx + 14}" y="19" fill="${c.text}">${label}</text>`);
    lx += 24 + Math.min(24, s.name.length) * 6.5;
  });
  parts.push('</svg>');
  return parts.join('');
}

/** An x value of a scatter as a number (NaN when it isn't one). */
function parseNumberLoose(x: string): number {
  return parseNumber(x) ?? Number.NaN;
}
