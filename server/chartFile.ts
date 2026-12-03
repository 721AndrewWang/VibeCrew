// A chart of an Excel or CSV file in the project, for a bot's chart tool: the file read as the
// Files tab reads it, the chart the data suits (or the columns and type asked for), each series'
// numbers, and the SVG the tab would draw. What a bot is told quotes the file (column names, x
// values), so it comes as untrusted text.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ChartData, type ChartSpec, type ChartType, chartData, chartSvg, columnKinds, columnNames, statsLines, suggestChart } from '../shared/chart';
import type { Project, Workbook } from '../shared/types';
import { matchingRule } from './agents/permissions';
import { csvPreview } from './csvPreview';
import { sheetPreview } from './docText';
import { type Actor, guardRefusal } from './safety';
import { untrusted } from './untrusted';

const within = (p: string, root: string) => p === root || p.startsWith(root + path.sep);

/**
 * The file a bot asked to chart, as a real path inside the project, or why not. Crew reads it outside
 * any sandbox, so it may read only what the bot's own Read could: inside the project through no link
 * that leads out (realpath), and not blocked by a rule or the guard (a credential file, say).
 */
export function chartPath(project: Project, rel: string, denyRules: string[], actor: Actor = {}): string {
  const root = fs.realpathSync(path.resolve(project.path));
  const abs = path.resolve(root, rel.replace(/^[/\\]+/, ''));
  if (!within(abs, root)) throw new Error('That path is outside the project');
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new Error('There is no such file in the project');
  }
  if (real === root || !within(real, root)) throw new Error('That path is outside the project (through a link)');
  const input = { file_path: real };
  // A rule may be written through the project's own path, a link to where it really is: both are asked.
  const rule = matchingRule(denyRules, 'Read', input, root) ?? matchingRule(denyRules, 'Read', { file_path: path.resolve(project.path, rel) }, path.resolve(project.path));
  if (rule) throw new Error(`Reading this file is blocked (Settings → Defaults → Blocked actions: ${rule}), so it can't be charted either.`);
  const refused = guardRefusal('Read', input, root, project, actor);
  if (refused) throw new Error(refused);
  return real;
}

/**
 * Charts the file at `real` (from chartPath) from a private copy of its bytes, read through one
 * handle that is checked to be inside `root`: a folder swapped for a link after the check can't
 * point the read elsewhere (the readers would otherwise open the path again).
 */
export async function chartConfined(real: string, root: string, req: ChartRequest = {}): Promise<FileChart> {
  let fd: number;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    throw new Error('The file is not there, or not a file Crew may read');
  }
  let bytes: Buffer;
  try {
    let opened = real;
    try {
      opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      /* no /proc (not Linux): the realpath check stands */
    }
    if (!within(fs.realpathSync(opened), fs.realpathSync(root))) throw new Error('That path is outside the project (through a link)');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('That is not a file');
    if (st.size > MAX_BYTES) throw new Error('The file is too large to chart (over 50 MB)');
    bytes = Buffer.alloc(st.size);
    let off = 0;
    while (off < bytes.length) {
      const n = fs.readSync(fd, bytes, off, bytes.length - off, off);
      if (!n) break;
      off += n;
    }
    bytes = bytes.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-chart-'));
  try {
    const copy = path.join(dir, `data${path.extname(real).toLowerCase()}`);
    fs.writeFileSync(copy, bytes, { mode: 0o600 });
    return await chartOfFile(copy, req, path.basename(real));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const MAX_BYTES = 50 * 2 ** 20;

/** Rows a chart reads: more than the preview shows, still bounded. */
const MAX_ROWS = 20_000;
const CSV = /\.(csv|tsv)$/i;
const SHEET = /\.xlsx$/i;

const letterIndex = (s: string) => [...s.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/**
 * A column a bot named: as the Files tab names it (its header, "Column B", "Total (D)" for a second
 * Total: shared/chart columnNames), its letter (B), or "row" for the row number (-1). `header` is
 * the header row's cells, empty for a sheet without one.
 */
export function columnIndex(name: string, header: string[]): number {
  const t = name.trim();
  if (!t) throw new Error('Name a column: its header, its letter, or "row"');
  if (/^row$/i.test(t)) return -1;
  const shown = columnNames(
    [header],
    header.some((h) => h.trim()),
  );
  const byName = shown.findIndex((h) => h.toLowerCase() === t.toLowerCase());
  if (byName >= 0) return byName;
  const lettered = /^(?:column\s+)?([A-Za-z]{1,3})$/i.exec(t);
  if (lettered && letterIndex(lettered[1]) < header.length) return letterIndex(lettered[1]);
  throw new Error(`There is no column ${t.slice(0, 60)}; the columns are:\n${untrusted('chart-data', shown.join(', ').slice(0, 400))}`);
}

export interface ChartRequest {
  sheet?: string;
  type?: ChartType;
  x?: string;
  y?: string[];
}

export interface FileChart {
  spec: ChartSpec;
  data: ChartData;
  svg: string;
  text: string;
  sheets?: string[];
}

async function rows(abs: string, sheet: string | undefined): Promise<{ wb: Workbook; sheets?: string[] }> {
  const why = { missing: 'is not there', unreadable: "can't be read", timeout: 'took too long to read', tooLarge: 'is too large to read' } as Record<string, string>;
  if (CSV.test(abs)) {
    const r = await csvPreview(abs, { maxRows: MAX_ROWS, maxCols: 100 });
    if ('reason' in r) throw new Error(`The file ${why[r.reason] ?? "can't be read"}`);
    return { wb: r.workbook };
  }
  if (!SHEET.test(abs)) throw new Error('Only Excel or CSV files (.xlsx, .csv, .tsv) can be charted');
  let index: number | undefined;
  if (sheet !== undefined) {
    const first = await sheetPreview(abs, { maxRows: 1, maxCols: 1 });
    if ('reason' in first) throw new Error(`The file ${why[first.reason] ?? "can't be read"}`);
    index = first.workbook.sheets.findIndex((s) => s.name.toLowerCase() === sheet.trim().toLowerCase());
    if (index < 0)
      throw new Error(
        `There is no sheet ${sheet.slice(0, 60)}; the sheets are:\n${untrusted(
          'chart-data',
          first.workbook.sheets
            .map((s) => s.name)
            .join(', ')
            .slice(0, 400),
        )}`,
      );
  }
  const r = await sheetPreview(abs, { sheet: index, maxRows: MAX_ROWS, maxCols: 100 });
  if ('reason' in r) throw new Error(`The file ${why[r.reason] ?? "can't be read"}`);
  return { wb: r.workbook, sheets: r.workbook.sheets.map((s) => s.name) };
}

/** The chart of the file at `abs` (absolute), as asked or as the data suits. */
export async function chartOfFile(abs: string, req: ChartRequest = {}, fileName = path.basename(abs)): Promise<FileChart> {
  const { wb, sheets } = await rows(abs, req.sheet);
  const table = wb.shown.rows;
  const kindsOf = columnKinds(table);
  const { header } = kindsOf;
  const width = table.reduce((m, r) => Math.max(m, r.length), 0);
  const names = header ? Array.from({ length: width }, (_, i) => table[0][i] ?? '') : Array.from({ length: width }, () => '');
  const suggested = suggestChart(table, kindsOf);
  if (!suggested && !req.y?.length) throw new Error('This sheet has no column of numbers to chart');
  const spec: ChartSpec = {
    type: req.type ?? suggested?.type ?? 'line',
    x: req.x !== undefined ? columnIndex(req.x, names) : (suggested?.x ?? -1),
    ys: req.y?.length ? req.y.map((y) => columnIndex(y, names)) : (suggested?.ys ?? []),
  };
  const data = chartData(table, spec, kindsOf);
  const svg = chartSvg(data, { width: 800, height: 450 });
  // Outside the block only what Crew vouches for: the kind of chart, a plain file name, the row count.
  // Names of columns and sheets and the x values are the file's: they come in the block.
  const file = fileName;
  const shownFile = /^[\w.@+-]{1,120}$/.test(file) ? file : 'the file';
  const rowCount = table.length - (header ? 1 : 0);
  const lines = [
    ...(sheets ? [`sheet: ${wb.sheets[wb.shown.index]?.name ?? ''}`] : []),
    ...statsLines(data),
    ...(sheets && sheets.length > 1 ? [`other sheets: ${sheets.filter((_, i) => i !== wb.shown.index).join(', ')}`] : []),
  ];
  const notes = [
    wb.shown.more || wb.shown.rowCount > wb.shown.rows.length ? `Only the first ${rowCount} rows were read.` : '',
    wb.shown.colCount > (wb.shown.rows[0]?.length ?? 0) ? `Only the first ${wb.shown.rows[0]?.length ?? 0} columns were read.` : '',
    data.sampled ? 'Long series are drawn from evenly chosen points; the numbers above use all of them.' : '',
    sheets && sheets.length > 1 ? 'Ask for another sheet with sheet.' : '',
  ].filter(Boolean);
  const text = [`A ${spec.type} chart of ${shownFile}, ${rowCount} rows. Its series and their numbers:`, untrusted('chart-data', lines.join('\n')), ...notes].join('\n');
  return { spec, data, svg, text, ...(sheets && { sheets }) };
}
