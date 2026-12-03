import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Workbook } from '../shared/types';
import { HEAVY_DIRS } from './projects';

/**
 * The text of Word and PowerPoint files, so a change to one can be shown as a text diff.
 *
 * These files are zip archives of XML, and bots write them, so they are untrusted input. They are
 * read in a worker thread that the server ends when it runs out of time: whatever a file does to
 * the parser, the server keeps answering. The parser itself reads the zip by offsets, inflates
 * each part under a hard size limit, and scans the XML for text in one pass, with no XML parser,
 * entity expansion or outside program. Only the body text is read: headers, footers, notes,
 * formatting, images and layout are not part of it.
 */

/** Text of one document: a string, null when the file does not exist, undefined when it can't be read. */
export type DocText = string | null | undefined;

const EXTS = new Set(['.docx', '.pptx', '.xlsx']);

export function isTextDoc(rel: string): boolean {
  const base = path.basename(rel);
  // "~$name.docx" is the lock file Word keeps next to an open document.
  return !base.startsWith('~$') && EXTS.has(path.extname(base).toLowerCase());
}

/** Why a workbook could not be shown. */
export type SheetTrouble = 'missing' | 'link' | 'not-a-file' | 'too-big' | 'unreadable' | 'timeout';

/** Where a walk keeps a copy of each document, by content hash, and how many new bytes it may write. */
type Store = { dir: string; maxBytes: number };
type Job =
  | { kind: 'walk'; root: string; maxFiles: number; ms: number; maxChars: number; heavy: string[]; store?: Store }
  | { kind: 'read'; items: { key: string; abs?: string; buf?: Uint8Array; ext?: string }[] }
  | { kind: 'sheet'; abs: string; sheet: number; maxRows: number; maxCols: number };
/** hash: sha256 of the file's bytes; saved: a copy of exactly those bytes is in the store. */
type Reply =
  | { t: 'doc'; key: string; text: string | null; missing?: boolean; hash?: string; saved?: boolean }
  | { t: 'uncovered'; rel: string }
  | { t: 'sheet'; data?: Workbook; reason?: SheetTrouble }
  | { t: 'done'; complete: boolean };

/**
 * The worker's whole program. It runs from its source text (see `worker()`), so it must not use
 * anything from outside this function: modules come from `process.getBuiltinModule`.
 */
function workerMain() {
  const { parentPort } = process.getBuiltinModule('node:worker_threads');
  const fs = process.getBuiltinModule('node:fs');
  const path = process.getBuiltinModule('node:path');
  const zlib = process.getBuiltinModule('node:zlib');
  const crypto = process.getBuiltinModule('node:crypto');

  /** Bigger files are not read at all. */
  const MAX_FILE = 50 * 1024 * 1024;
  /** What one XML part may inflate to, and all parts of one file together. */
  const MAX_PART = 20 * 1024 * 1024;
  const MAX_TOTAL = 60 * 1024 * 1024;
  /** Longer text is not kept: it would bloat every turn record that holds it. */
  const MAX_TEXT = 2 * 1024 * 1024;
  const MAX_SLIDES = 2000;
  /** The worker keeps texts it has read, keyed by the file's identity, up to this many characters. */
  const CACHE_CHARS = 40 * 1024 * 1024;

  type Entry = { method: number; compSize: number; offset: number };

  /** The archive's table of contents; throws if this isn't a zip we can read. */
  function entries(buf: Buffer): Map<string, Entry> {
    // The end record sits in the last 22 bytes plus a comment of up to 64 KB.
    let end = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw new Error('not a zip');
    const count = buf.readUInt16LE(end + 10);
    let p = buf.readUInt32LE(end + 16);
    const out = new Map<string, Entry>();
    for (let i = 0; i < count; i++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad directory');
      const nameLen = buf.readUInt16LE(p + 28);
      const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
      out.set(name, { method: buf.readUInt16LE(p + 10), compSize: buf.readUInt32LE(p + 20), offset: buf.readUInt32LE(p + 42) });
      p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
    return out;
  }

  function reader(buf: Buffer) {
    const files = entries(buf);
    let used = 0;
    const read = (name: string): string => {
      const e = files.get(name);
      if (!e) throw new Error(`missing ${name}`);
      const h = e.offset;
      if (h + 30 > buf.length || buf.readUInt32LE(h) !== 0x04034b50) throw new Error('bad header');
      const start = h + 30 + buf.readUInt16LE(h + 26) + buf.readUInt16LE(h + 28);
      const data = buf.subarray(start, start + e.compSize);
      if (data.length !== e.compSize) throw new Error('truncated');
      const limit = Math.min(MAX_PART, MAX_TOTAL - used);
      let raw: Buffer;
      if (e.method === 0) raw = data;
      // The size in the header can't be trusted, so the limit applies to what actually comes out.
      else if (e.method === 8) raw = zlib.inflateRawSync(data, { maxOutputLength: limit });
      else throw new Error(`compression method ${e.method}`);
      if (raw.length > limit) throw new Error('too big');
      used += raw.length;
      return raw.toString('utf8');
    };
    return { files, read };
  }

  const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  function decode(s: string): string {
    if (!s.includes('&')) return s;
    return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (m, e: string) => {
      if (e[0] !== '#') return NAMED[e];
      const n = e[1] === 'x' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    });
  }

  /**
   * Calls `on` for each tag, in one pass: every step moves past the next '>', so no input makes
   * it slower than linear. Comments are skipped; text between tags goes to `text`.
   */
  function scan(xml: string, on: (name: string, close: boolean, self: boolean, attrs: string) => void, text?: (s: string) => void) {
    let i = 0;
    while (i < xml.length) {
      const lt = xml.indexOf('<', i);
      if (text && (lt < 0 ? xml.length : lt) > i) text(xml.slice(i, lt < 0 ? xml.length : lt));
      if (lt < 0) return;
      if (xml.startsWith('<!--', lt)) {
        const e = xml.indexOf('-->', lt + 4);
        if (e < 0) return;
        i = e + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const e = xml.indexOf(']]>', lt + 9);
        if (e < 0) return;
        text?.(
          xml
            .slice(lt + 9, e)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;'),
        );
        i = e + 3;
        continue;
      }
      const gt = xml.indexOf('>', lt + 1);
      if (gt < 0) return;
      let j = lt + 1;
      const close = xml.charCodeAt(j) === 47; // '/'
      if (close) j++;
      let k = j;
      while (k < gt) {
        const c = xml.charCodeAt(k);
        if (c === 47 || c <= 32) break;
        k++;
      }
      const self = !close && xml.charCodeAt(gt - 1) === 47;
      on(xml.slice(j, k), close, self, xml.slice(k, gt));
      i = gt + 1;
    }
  }

  /**
   * Paragraph text of one XML part: `ns` is the prefix of its text elements (w for Word, a for
   * slides). Nested paragraphs, as in text boxes, come out as their own lines.
   */
  function paragraphs(xml: string, ns: 'w' | 'a', budget: { left: number }): string[] {
    const lines: string[] = [];
    const stack: string[] = [];
    let inText = false;
    // Word keeps a second copy of text boxes and shapes for older versions; read only one.
    let fallback = 0;
    const P = `${ns}:p`;
    const T = `${ns}:t`;
    const add = (s: string) => {
      budget.left -= s.length;
      if (budget.left < 0) throw new Error('text too long');
      stack[stack.length - 1] += s;
    };
    scan(
      xml,
      (name, close, self) => {
        if (name === 'mc:Fallback') {
          if (!close && !self) fallback++;
          else if (close && fallback) fallback--;
          return;
        }
        if (fallback) return;
        if (name === P) {
          if (self) return;
          if (!close) stack.push('');
          else if (stack.length) {
            const line = stack.pop() as string;
            if (line.trim()) lines.push(line);
          }
          inText = false;
        } else if (name === T) inText = !close && !self;
        else if (!close && stack.length) {
          if (ns === 'w' && name === 'w:tab') add('\t');
          else if (name === `${ns}:br` || name === 'w:cr') add('\n');
        }
      },
      (s) => {
        if (inText && !fallback && stack.length) add(decode(s));
      },
    );
    return lines;
  }

  const attr = (attrs: string, name: string) => {
    const at = attrs.indexOf(`${name}="`);
    if (at < 0 || (at > 0 && attrs.charCodeAt(at - 1) > 32)) return undefined;
    const from = at + name.length + 2;
    const to = attrs.indexOf('"', from);
    return to < 0 ? undefined : decode(attrs.slice(from, to));
  };

  /** Slide parts in the order the presentation shows them, each once. */
  function slideOrder(z: ReturnType<typeof reader>): string[] {
    const listed: string[] = [];
    try {
      const target = new Map<string, string>();
      scan(z.read('ppt/_rels/presentation.xml.rels'), (name, close, _self, attrs) => {
        if (close || name !== 'Relationship') return;
        const id = attr(attrs, 'Id');
        const t = attr(attrs, 'Target');
        if (id && t) target.set(id, t.startsWith('/') ? t.slice(1) : path.posix.normalize(`ppt/${t}`));
      });
      const seen = new Set<string>();
      scan(z.read('ppt/presentation.xml'), (name, close, _self, attrs) => {
        if (close || name !== 'p:sldId') return;
        const t = target.get(attr(attrs, 'r:id') ?? '');
        if (!t || seen.has(t) || !z.files.has(t)) return;
        if (listed.length >= MAX_SLIDES) throw new Error('too many slides');
        seen.add(t);
        listed.push(t);
      });
    } catch (e) {
      if ((e as Error).message === 'too many slides') throw e;
      /* fall back to the file names */
    }
    if (listed.length) return listed;
    const num = (n: string) => Number(/slide(\d+)\.xml$/.exec(n)?.[1]);
    const named = [...z.files.keys()].filter((n) => /^ppt\/slides\/slide\d{1,6}\.xml$/.test(n)).sort((x, y) => num(x) - num(y));
    if (named.length > MAX_SLIDES) throw new Error('too many slides');
    return named;
  }

  // --- Excel. Tags are matched by their local name: Excel writes <c>, others <x:c>. ---

  const local = (name: string) => name.slice(name.indexOf(':') + 1);
  const MAX_SHEETS = 500;
  /** Cells one read may hold, whatever the sheets claim their size is. */
  const MAX_CELLS = 400_000;
  const BUILTIN_FORMATS: Record<number, string> = {
    1: '0',
    2: '0.00',
    3: '#,##0',
    4: '#,##0.00',
    9: '0%',
    10: '0.00%',
    11: '0.00E+00',
    14: 'yyyy-mm-dd',
    15: 'd-mmm-yy',
    16: 'd-mmm',
    17: 'mmm-yy',
    18: 'h:mm AM/PM',
    19: 'h:mm:ss AM/PM',
    20: 'h:mm',
    21: 'h:mm:ss',
    22: 'm/d/yyyy h:mm',
    37: '#,##0 ;(#,##0)',
    38: '#,##0 ;[Red](#,##0)',
    39: '#,##0.00;(#,##0.00)',
    40: '#,##0.00;[Red](#,##0.00)',
    44: '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
    45: 'mm:ss',
    46: '[h]:mm:ss',
    47: 'mmss.0',
    48: '##0.0E+0',
    49: '@',
  };

  /** Column number (1-based) and row of a reference like "B12"; null if it isn't one. */
  function cellRef(ref: string): { col: number; row: number } | null {
    const m = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(ref);
    if (!m) return null;
    let col = 0;
    for (const ch of m[1].toUpperCase()) col = col * 26 + ch.charCodeAt(0) - 64;
    return { col, row: Number(m[2]) };
  }

  /** "_x000D_" and the like: how Excel writes control characters in text. */
  const unescapeX = (s: string) => (s.includes('_x') ? s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16))) : s);

  /** The sections of a format code (positive;negative;zero;text), split outside quotes and brackets. */
  function sections(code: string): string[] {
    const out: string[] = [];
    let cur = '';
    let quoted = false;
    let bracket = false;
    for (let i = 0; i < code.length; i++) {
      const ch = code[i];
      if (ch === '\\' && !quoted && i + 1 < code.length) {
        cur += ch + code[++i];
        continue;
      }
      if (ch === '"' && !bracket) quoted = !quoted;
      else if (ch === '[' && !quoted) bracket = true;
      else if (ch === ']' && !quoted) bracket = false;
      if (ch === ';' && !quoted && !bracket) {
        out.push(cur);
        cur = '';
      } else cur += ch;
    }
    out.push(cur);
    return out;
  }

  /** Rounds half away from zero at `d` decimals, without binary noise (1.005 → 1.01). */
  function roundTo(n: number, d: number): number {
    const s = String(Math.abs(n));
    if (s.includes('e')) return Number(n.toFixed(Math.min(d, 100)));
    return Math.sign(n) * Number(`${Math.round(Number(`${s}e${d}`))}e-${d}`);
  }

  /** A number laid out by one section's digit pattern: placeholders, thousands, scaling, exponent. */
  /** n with exactly `d` decimals, Excel's 15 significant digits, and no exponent however large. */
  function plain(n: number, d: number): string {
    const v = Number(roundTo(n, d).toPrecision(15));
    return new Intl.NumberFormat('en-US', { useGrouping: false, minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
  }

  function digits(n: number, core: string): string {
    const exp = /[eE]([+-])([0#]+)$/.exec(core);
    let mant = exp ? core.slice(0, exp.index) : core;
    // Commas after the last placeholder scale by a thousand each, wherever they sit; others separate thousands.
    const scale = /,+$/.exec(mant)?.[0].length ?? 0;
    mant = mant.slice(0, mant.length - scale);
    const dot = mant.indexOf('.');
    const int = dot < 0 ? mant : mant.slice(0, dot);
    const frac = dot < 0 ? '' : mant.slice(dot + 1);
    const thousands = int.includes(',');
    // 0 always shows a digit; # and ? only when there is one to show.
    const decimals = (frac.match(/[0#?]/g) || []).length;
    const required = (frac.match(/0/g) || []).length;
    const minInt = (int.match(/0/g) || []).length;
    let v = n / 1000 ** scale;
    let suffix = '';
    if (exp) {
      const e = v === 0 ? 0 : Math.floor(Math.log10(Math.abs(v)));
      v = roundTo(v / 10 ** e, decimals);
      let e2 = e;
      if (Math.abs(v) >= 10) {
        v /= 10;
        e2++;
      }
      const sign = e2 < 0 ? '-' : exp[1] === '+' ? '+' : '';
      suffix = `E${sign}${String(Math.abs(e2)).padStart(exp[2].length, '0')}`;
    }
    const [i, full = ''] = plain(v, decimals).split('.');
    let f = full;
    while (f.length > required && f.endsWith('0')) f = f.slice(0, -1);
    let intPart = i === '0' && minInt === 0 ? '' : i.padStart(minInt, '0');
    if (thousands) intPart = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return intPart + (f ? `.${f}` : '') + suffix;
  }

  /**
   * An integer poured into a pattern of several digit groups, like 000-00-0000 or (###) ###-####:
   * digits fill the placeholders from the right; any left over go before the first.
   */
  function mask(n: number, sec: string): string {
    let ds = plain(Math.abs(n), 0);
    const parts: { text: string; slot?: string }[] = [];
    for (let i = 0; i < sec.length; i++) {
      const ch = sec[i];
      if (ch === '"') {
        const end = sec.indexOf('"', i + 1);
        parts.push({ text: sec.slice(i + 1, end < 0 ? sec.length : end) });
        i = end < 0 ? sec.length : end;
      } else if (ch === '\\' && i + 1 < sec.length) parts.push({ text: sec[++i] });
      else if (ch === '_' || ch === '*') i++;
      else if (ch === '[') {
        const end = sec.indexOf(']', i);
        const inner = sec.slice(i + 1, end < 0 ? sec.length : end);
        if (inner.startsWith('$')) parts.push({ text: inner.slice(1).split('-')[0] });
        i = end < 0 ? sec.length : end;
      } else if (/[#0?]/.test(ch)) parts.push({ text: '', slot: ch });
      else if (ch !== ',') parts.push({ text: ch });
    }
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      if (!p.slot) continue;
      if (ds) {
        p.text = ds[ds.length - 1];
        ds = ds.slice(0, -1);
      } else p.text = p.slot === '0' ? '0' : '';
    }
    const first = parts.findIndex((p) => p.slot);
    if (ds && first >= 0) parts[first].text = ds + parts[first].text;
    return parts
      .map((p) => p.text)
      .join('')
      .trim();
  }

  const pad2 = (n: number) => String(n).padStart(2, '0');

  /** A serial day number as a date and/or time, the way the section asks for. */
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  type Moment = { y: number; mo: number; d: number; wd: number; h: number; mi: number; s: number };

  /** A moment laid out by a date/time section: y, m, d, h, s tokens, AM/PM, and its literal text. */
  function layoutDate(sec: string, t: Moment): string {
    type Tok = { k: 'lit'; s: string } | { k: 'y' | 'm' | 'd' | 'h' | 's'; n: number } | { k: 'ampm'; short: boolean };
    const toks: Tok[] = [];
    for (let i = 0; i < sec.length; ) {
      const ch = sec[i];
      const low = ch.toLowerCase();
      if (ch === '"') {
        const end = sec.indexOf('"', i + 1);
        toks.push({ k: 'lit', s: sec.slice(i + 1, end < 0 ? sec.length : end) });
        i = end < 0 ? sec.length : end + 1;
      } else if (ch === '\\' && i + 1 < sec.length) {
        toks.push({ k: 'lit', s: sec[i + 1] });
        i += 2;
      } else if (ch === '_' || ch === '*') i += 2;
      else if (ch === '[') {
        const end = sec.indexOf(']', i);
        i = end < 0 ? sec.length : end + 1;
      } else if (/^am\/pm/i.test(sec.slice(i, i + 5))) {
        toks.push({ k: 'ampm', short: false });
        i += 5;
      } else if (/^a\/p/i.test(sec.slice(i, i + 3))) {
        toks.push({ k: 'ampm', short: true });
        i += 3;
      } else if ('ymdhs'.includes(low)) {
        let j = i;
        while (j < sec.length && sec[j].toLowerCase() === low) j++;
        toks.push({ k: low as 'y' | 'm' | 'd' | 'h' | 's', n: j - i });
        i = j;
      } else {
        toks.push({ k: 'lit', s: ch });
        i++;
      }
    }
    const twelve = toks.some((x) => x.k === 'ampm');
    const parts = toks.filter((x) => x.k !== 'lit');
    const H = t.h;
    return toks
      .map((x) => {
        if (x.k === 'lit') return x.s;
        if (x.k === 'ampm') return x.short ? (H < 12 ? 'A' : 'P') : H < 12 ? 'AM' : 'PM';
        const at = parts.indexOf(x);
        const pad = (v: number) => (x.n >= 2 ? pad2(v) : String(v));
        if (x.k === 'y') return x.n <= 2 ? pad2(t.y % 100) : String(t.y);
        if (x.k === 'd') return x.n >= 4 ? DAYS[t.wd] : x.n === 3 ? DAYS[t.wd].slice(0, 3) : pad(t.d);
        if (x.k === 'h') return pad(twelve ? H % 12 || 12 : H);
        if (x.k === 's') return pad(t.s);
        // m is minutes right after an hour or right before seconds; a month otherwise.
        const minutes = parts[at - 1]?.k === 'h' || parts[at + 1]?.k === 's';
        if (minutes && x.n <= 2) return pad(t.mi);
        const month = t.mo;
        return x.n >= 5 ? MONTHS[month][0] : x.n === 4 ? MONTHS[month] : x.n === 3 ? MONTHS[month].slice(0, 3) : pad(month + 1);
      })
      .join('')
      .trim();
  }

  /** A serial day number as a date and/or time, the way the section asks for. */
  function dateTime(n: number, sec: string, bare: string, date1904: boolean): string | null {
    const elapsed = /\[(h+|m+|s+)\]/i.exec(bare)?.[1][0].toLowerCase();
    const total = Math.round(n * 86400);
    if (elapsed && n >= 0) {
      const ss = pad2(total % 60);
      if (elapsed === 'h') return `${Math.floor(total / 3600)}:${pad2(Math.floor(total / 60) % 60)}${/s/i.test(bare) ? `:${ss}` : ''}`;
      if (elapsed === 'm') return `${String(Math.floor(total / 60)).padStart(/\[mm/i.test(bare) ? 2 : 1, '0')}:${ss}`;
      return String(total);
    }
    if (n < 0 || n >= 2958466) return null;
    // Day 0 is 1899-12-30, but Excel counts a 29 February 1900 that never was: days before it are one later.
    let day = date1904 ? n + 1462 : n;
    if (!date1904 && n < 60) day += 1;
    const t = new Date(Math.round((day - 25569) * 86400) * 1000);
    const m: Moment = { y: t.getUTCFullYear(), mo: t.getUTCMonth(), d: t.getUTCDate(), wd: t.getUTCDay(), h: t.getUTCHours(), mi: t.getUTCMinutes(), s: t.getUTCSeconds() };
    // Excel's day 60 is 29 February 1900, a day that never was (a Wednesday, by Excel's count).
    if (!date1904 && Math.floor(n) === 60) Object.assign(m, { y: 1900, mo: 1, d: 29, wd: 3 });
    return layoutDate(sec, m);
  }

  const general = (n: number) => String(Number(n.toPrecision(15)));

  /** A cell's number as its format code shows it; raw when the format isn't one this follows. */
  function showNumber(raw: string, code: string | undefined, date1904: boolean): string {
    const n = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(n)) return raw;
    if (!code) return general(n);
    const secs = sections(code);
    let sec = secs[0];
    let v = n;
    let sign = '';
    // A negative section, even an empty one (which hides the number), takes negatives.
    if (n < 0 && secs.length >= 2) {
      sec = secs[1];
      v = -n;
    } else if (n === 0 && secs.length >= 3) sec = secs[2];
    else if (n < 0) {
      sign = '-';
      v = -n;
    }
    // What the pattern is made of, with quoted text, escapes, padding and fill taken out.
    const bare = sec
      .replace(/"[^"]*"/g, '')
      .replace(/\\./g, '')
      .replace(/[_*]./g, '')
      .replace(/\[(?![hms]+\])[^\]]*\]/gi, '');
    if (!bare.trim() || /^\s*general\s*$/i.test(bare)) {
      if (!/general/i.test(sec)) return render(sec, '');
      return render(sec.replace(/general/i, '\u0000'), sign + general(v));
    }
    if (bare.trim() === '@') return raw;
    if (/[ymdhs]/i.test(bare.replace(/[eE][+-]/g, ''))) {
      const d = dateTime(n, sec, bare, date1904);
      return d ?? general(n);
    }
    // Fractions and other patterns this doesn't lay out: the number as General shows it.
    if (/[?]\/|\/[?#0]/.test(bare)) return general(n);
    const core = /[#0?][#0?,.]*(?:[eE][+-][#0]+)?|\.[#0?]+/.exec(bare.replace(/%/g, ''))?.[0];
    if (!core) return render(sec, '');
    if (bare.includes('%')) v *= 100;
    // The minus goes in front of the whole section, currency symbols included (-$5).
    const lead = (text: string) => (sign && /[1-9]/.test(text) ? sign : '');
    const groups = bare.replace(/[,%]/g, '').match(/[#0?]+/g) || [];
    if (groups.length > 1 && !/[.eE]/.test(bare)) {
      const text = mask(v, sec);
      return lead(text) + text;
    }
    const text = digits(v, core);
    return lead(text) + render(sec, text, core);
  }

  /**
   * A section's literal text around its number: quoted text and escaped characters kept, padding
   * (_x) and fill (*x) and [color] dropped, [$€-407] as its symbol. The first digit pattern (or the
   * \u0000 marker) becomes `number`.
   */
  function render(sec: string, number: string, core?: string): string {
    let out = '';
    let placed = false;
    let i = 0;
    while (i < sec.length) {
      const ch = sec[i];
      if (ch === '"') {
        const end = sec.indexOf('"', i + 1);
        out += sec.slice(i + 1, end < 0 ? sec.length : end);
        i = end < 0 ? sec.length : end + 1;
      } else if (ch === '\\' && i + 1 < sec.length) {
        out += sec[i + 1];
        i += 2;
      } else if (ch === '_' || ch === '*') i += 2;
      else if (ch === '[') {
        const end = sec.indexOf(']', i);
        const inner = sec.slice(i + 1, end < 0 ? sec.length : end);
        if (inner.startsWith('$')) out += inner.slice(1).split('-')[0];
        i = end < 0 ? sec.length : end + 1;
      } else if (ch === '\u0000') {
        out += number;
        placed = true;
        i++;
      } else if (core && !placed && /[#0?.,]/.test(ch)) {
        // The digit pattern, however it is spread out: replaced once, as a whole.
        let j = i;
        while (j < sec.length && /[#0?.,%eE+-]/.test(sec[j]) && !(sec[j] === '%' && j > i && !/[#0?]/.test(sec[j - 1]))) {
          if ((sec[j] === '+' || sec[j] === '-') && !/[eE]/.test(sec[j - 1] ?? '')) break;
          if ((sec[j] === 'e' || sec[j] === 'E') && !/[+-]/.test(sec[j + 1] ?? '')) break;
          if (sec[j] === '%') break;
          j++;
        }
        out += number;
        placed = true;
        i = j;
      } else {
        out += ch;
        i++;
      }
    }
    if (!placed && number) out += number;
    return out.trim();
  }

  type Sheet = { name: string; target: string; hidden: boolean };
  type Book = { sheets: Sheet[]; strings: string[]; codeOf: (style: number) => string | undefined; date1904: boolean };

  /** Text inside <t> elements by <si> index (shared strings), without phonetic runs. */
  function sharedStrings(xml: string): string[] {
    const out: string[] = [];
    let cur: string | null = null;
    let inT = false;
    let phonetic = 0;
    let left = MAX_PART;
    scan(
      xml,
      (name, close, self) => {
        const n = local(name);
        if (n === 'si') {
          if (!close && !self) cur = '';
          else if (close && cur !== null) {
            out.push(unescapeX(cur));
            cur = null;
          } else if (self) out.push('');
          if (out.length > MAX_CELLS * 4) throw new Error('too many strings');
        } else if (n === 'rPh') {
          if (!close && !self) phonetic++;
          else if (close && phonetic) phonetic--;
        } else if (n === 't') inT = !close && !self;
      },
      (text) => {
        if (inT && !phonetic && cur !== null) {
          const t = decode(text);
          left -= t.length;
          if (left < 0) throw new Error('text too long');
          cur += t;
        }
      },
    );
    return out;
  }

  /** The workbook's sheets, strings and number formats, from the parts its relationships name. */
  function openBook(z: ReturnType<typeof reader>): Book {
    const rel = new Map<string, { target: string; type: string }>();
    scan(z.read('xl/_rels/workbook.xml.rels'), (name, close, _self, attrs) => {
      if (close || local(name) !== 'Relationship') return;
      const id = attr(attrs, 'Id');
      const t = attr(attrs, 'Target');
      if (id && t) rel.set(id, { target: t.startsWith('/') ? t.slice(1) : path.posix.normalize(`xl/${t}`), type: attr(attrs, 'Type') ?? '' });
    });
    const part = (kind: string, fallback: string) => [...rel.values()].find((r) => r.type.endsWith(`/${kind}`) && z.files.has(r.target))?.target ?? (z.files.has(fallback) ? fallback : undefined);
    const sheets: Sheet[] = [];
    let date1904 = false;
    scan(z.read('xl/workbook.xml'), (name, close, _self, attrs) => {
      if (close) return;
      const n = local(name);
      if (n === 'workbookPr') date1904 = /^(1|true)$/i.test(attr(attrs, 'date1904') ?? '');
      if (n !== 'sheet') return;
      const r = rel.get(attr(attrs, 'r:id') ?? '');
      // Chart sheets and dialog sheets hold no cells.
      if (!r || !z.files.has(r.target) || (r.type && !r.type.endsWith('/worksheet'))) return;
      // A part listed twice is one sheet: reading it again would only repeat it.
      if (sheets.some((x) => x.target === r.target)) return;
      if (sheets.length >= MAX_SHEETS) throw new Error('too many sheets');
      sheets.push({ name: attr(attrs, 'name') ?? `Sheet${sheets.length + 1}`, target: r.target, hidden: /hidden/i.test(attr(attrs, 'state') ?? '') });
    });
    const sst = part('sharedStrings', 'xl/sharedStrings.xml');
    const strings = sst ? sharedStrings(z.read(sst)) : [];
    const custom = new Map<number, string>();
    const styleFormat: number[] = [];
    const st = part('styles', 'xl/styles.xml');
    if (st) {
      let inXfs = false;
      scan(z.read(st), (name, close, self, attrs) => {
        const n = local(name);
        if (n === 'numFmt' && !close) custom.set(Number(attr(attrs, 'numFmtId')), attr(attrs, 'formatCode') ?? '');
        else if (n === 'cellXfs') inXfs = !close && !self;
        else if (n === 'xf' && !close && inXfs) styleFormat.push(Number(attr(attrs, 'numFmtId') ?? 0));
      });
    }
    const codeOf = (style: number) => {
      const id = styleFormat[style];
      return id === undefined ? undefined : (custom.get(id) ?? BUILTIN_FORMATS[id]);
    };
    return { sheets, strings, codeOf, date1904 };
  }

  /**
   * The non-empty cells of a sheet inside maxRows × maxCols, sorted, and the sheet's real size.
   * Only cells that hold something are kept: a sheet's claimed size costs nothing.
   */
  function sheetCells(z: ReturnType<typeof reader>, book: Book, sh: Sheet, maxRows: number, maxCols: number, budget: { left: number; cells: number }) {
    const cells: { row: number; col: number; value: string }[] = [];
    let rowCount = 0;
    let colCount = 0;
    let row = 0;
    let col = 0;
    let cell: { row: number; col: number; type: string; style: number; v: string; hasV: boolean; f: string; is: string } | null = null;
    let into: 'v' | 'f' | 'is' | null = null;
    let inIs = false;
    let phonetic = 0;
    let full = false;
    scan(
      z.read(sh.target),
      (name, close, self, attrs) => {
        const n = local(name);
        if (n === 'row' && !close) {
          const r = Number(attr(attrs, 'r'));
          row = Number.isInteger(r) && r > 0 ? r : row + 1;
          col = 0;
        } else if (n === 'c') {
          if (!close) {
            const ref = cellRef(attr(attrs, 'r') ?? '');
            if (ref) ({ row, col } = ref);
            else col++;
            cell = { row: row || 1, col, type: attr(attrs, 't') ?? 'n', style: Number(attr(attrs, 's') ?? 0), v: '', hasV: false, f: '', is: '' };
          }
          if (close || self) {
            const c = cell;
            cell = null;
            if (!c) return;
            let value: string;
            if (c.type === 's') value = book.strings[Number(c.v)] ?? '';
            else if (c.type === 'inlineStr') value = unescapeX(c.is);
            else if (c.type === 'b') value = c.v === '1' ? 'TRUE' : c.v === '0' ? 'FALSE' : c.v;
            else if (c.type === 'str') value = unescapeX(c.v);
            else if (c.type === 'e') value = c.v;
            else value = c.v ? showNumber(c.v, book.codeOf(c.style), book.date1904) : '';
            // A formula whose result was never saved (openpyxl and similar) shows the formula; one
            // whose saved result is empty stays empty.
            if (!value && c.f && !c.hasV) value = `=${c.f}`;
            if (!value) return;
            rowCount = Math.max(rowCount, c.row);
            colCount = Math.max(colCount, c.col);
            if (c.row > maxRows || c.col > maxCols || full) return;
            budget.left -= value.length + 8;
            budget.cells--;
            if (budget.left < 0 || budget.cells < 0) {
              full = true;
              return;
            }
            cells.push({ row: c.row, col: c.col, value });
          }
        } else if (n === 'v') {
          if (!close && cell) cell.hasV = true;
          into = !close && !self && cell ? 'v' : null;
        } else if (n === 'f') into = !close && !self && cell ? 'f' : null;
        else if (n === 'is') inIs = !close && !self;
        else if (n === 'rPh') {
          if (!close && !self) phonetic++;
          else if (close && phonetic) phonetic--;
        } else if (n === 't' && inIs) into = !close && !self && cell ? 'is' : null;
      },
      (text) => {
        if (!cell || !into || phonetic) return;
        const t = decode(text);
        if (cell[into].length + t.length > MAX_TEXT) throw new Error('text too long');
        cell[into] += t;
      },
    );
    cells.sort((a, b) => a.row - b.row || a.col - b.col);
    return { cells, rowCount, colCount, full };
  }

  /** One sheet's top left as a grid, and the names of all sheets: what the preview shows. */
  function readWorkbook(z: ReturnType<typeof reader>, index: number, maxRows: number, maxCols: number): Workbook {
    const book = openBook(z);
    const sheets = book.sheets.map((s) => ({ name: s.name, ...(s.hidden ? { hidden: true } : {}) }));
    const at = book.sheets[index]
      ? index
      : Math.max(
          0,
          book.sheets.findIndex((s) => !s.hidden),
        );
    const sh = book.sheets[at];
    if (!sh) return { sheets, shown: { index: 0, rows: [], rowCount: 0, colCount: 0, truncated: false } };
    const { cells, rowCount, colCount, full } = sheetCells(z, book, sh, maxRows, maxCols, { left: MAX_TEXT * 2, cells: MAX_CELLS });
    // The grid spans only as far as the cells kept: never the size the sheet claims.
    const h = cells.reduce((m, c) => Math.max(m, c.row), 0);
    const w = cells.reduce((m, c) => Math.max(m, c.col), 0);
    const rows = Array.from({ length: h }, () => Array<string>(w).fill(''));
    for (const c of cells) rows[c.row - 1][c.col - 1] = c.value;
    return { sheets, shown: { index: at, rows, rowCount, colCount, truncated: full || rowCount > h || colCount > w } };
  }

  /**
   * A workbook as text: a heading per sheet, then a line per row with its cells joined by " | ".
   * What doesn't fit (far rows and columns, or past the text budget) is said to be left out.
   */
  function workbookText(z: ReturnType<typeof reader>): string {
    const book = openBook(z);
    const budget = { left: MAX_TEXT, cells: MAX_CELLS };
    const out: string[] = [];
    for (const sh of book.sheets) {
      if (budget.left <= 0) {
        out.push(`## ${sh.name}\n… (not compared: the workbook is too large)`);
        continue;
      }
      const { cells, rowCount, colCount, full } = sheetCells(z, book, sh, 20_000, 500, budget);
      const lines = [`## ${sh.name}`];
      let at = 0;
      for (let r = 1; at < cells.length; r++) {
        const row: string[] = [];
        while (at < cells.length && cells[at].row === r) {
          const c = cells[at++];
          while (row.length < c.col - 1) row.push('');
          row.push(c.value);
        }
        const line = row.join(' | ');
        // The whole line counts, gaps between far-apart cells included, and so do empty rows.
        budget.left -= line.length + 1;
        if (budget.left < 0) break;
        lines.push(line);
      }
      const lastRow = cells.length ? cells[cells.length - 1].row : 0;
      if (full || budget.left < 0 || rowCount > lastRow || colCount > 500) lines.push('… (the rest of this sheet is not compared)');
      out.push(lines.join('\n'));
    }
    return out.join('\n\n');
  }

  function textOf(buf: Buffer, ext: string): string | null {
    try {
      const z = reader(buf);
      const budget = { left: MAX_TEXT };
      if (ext === '.xlsx') return workbookText(z);
      if (ext === '.docx') return paragraphs(z.read('word/document.xml'), 'w', budget).join('\n');
      if (ext !== '.pptx') return null;
      const slides = slideOrder(z);
      if (!slides.length) return null;
      return slides.map((s, i) => [`## Slide ${i + 1}`, ...paragraphs(z.read(s), 'a', budget)].join('\n')).join('\n\n');
    } catch {
      return null;
    }
  }

  /**
   * Texts already read, by the hash of the file's bytes. Keyed by content, not by name and time:
   * a file rewritten with the same size and time (cp -p, rsync -t) must not pass for the old one,
   * because its hash also decides which copy an undo restores.
   */
  const cache = new Map<string, string | null>();
  let cached = 0;

  /** Keeps a copy of buf under its hash, unless one is there or the budget is spent. */
  function keep(buf: Buffer, hash: string, store: Store, budget: { left: number }): boolean {
    const dest = path.join(store.dir, hash);
    try {
      // Already kept, and whole: fresh again, so a clean-up running meanwhile sees it as in use.
      if (fs.statSync(dest).size === buf.length) {
        const now = new Date();
        fs.utimesSync(dest, now, now);
        return true;
      }
    } catch {
      /* not there yet */
    }
    if (buf.length > budget.left) return false;
    fs.mkdirSync(store.dir, { recursive: true });
    const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
    budget.left -= buf.length;
    return true;
  }

  /**
   * A file's text and hash: `missing` when there is no such file; text null when it can't be read.
   * With a store, a copy of the bytes is kept there too (saved).
   */
  function fileText(abs: string, store?: Store, budget?: { left: number }): { text: string | null; missing?: boolean; hash?: string; saved?: boolean } {
    let st: import('node:fs').Stats;
    try {
      // A link could point anywhere, outside the project too: links are not read.
      st = fs.lstatSync(abs);
    } catch {
      return { text: null, missing: true };
    }
    if (!st.isFile() || st.size > MAX_FILE) return { text: null };
    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      return { text: null };
    }
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    let text: string | null;
    const textKey = `${path.extname(abs).toLowerCase()}:${hash}`;
    if (cache.has(textKey)) {
      text = cache.get(textKey) ?? null;
      // Most recently used last, so the oldest go first below.
      cache.delete(textKey);
      cache.set(textKey, text);
    } else {
      try {
        text = textOf(buf, path.extname(abs).toLowerCase());
      } catch {
        text = null;
      }
      cache.set(textKey, text);
      cached += text?.length ?? 0;
      for (const [k, v] of cache) {
        if (cached <= CACHE_CHARS) break;
        cache.delete(k);
        cached -= v?.length ?? 0;
      }
    }
    let saved: boolean | undefined;
    if (store && budget) {
      try {
        saved = keep(buf, hash, store, budget);
      } catch {
        saved = false;
      }
    }
    return { text, hash, saved };
  }

  const isDoc = (name: string) => !name.startsWith('~$') && /\.(docx|pptx|xlsx)$/i.test(name);
  const post = (r: Reply) => parentPort?.postMessage(r);

  function walk(job: Extract<Job, { kind: 'walk' }>) {
    const t0 = Date.now();
    const heavy = new Set(job.heavy);
    const dirs = [''];
    const found: string[] = [];
    // First the names, then the reading: Word and PowerPoint before Excel, so a folder of data
    // sheets can't use up the time and text budget the documents need.
    while (dirs.length) {
      if (Date.now() - t0 >= job.ms) return post({ t: 'done', complete: false });
      const rel = dirs.pop() as string;
      let list: import('node:fs').Dirent[];
      try {
        list = fs.readdirSync(path.join(job.root, rel), { withFileTypes: true });
      } catch {
        post({ t: 'uncovered', rel });
        continue;
      }
      for (const e of list) {
        const child = rel ? `${rel}/${e.name}` : e.name;
        // Links are not followed and heavy folders are not read: what is in them stays unknown.
        if (e.isSymbolicLink() || (e.isDirectory() && heavy.has(e.name))) post({ t: 'uncovered', rel: child });
        else if (e.isDirectory()) dirs.push(child);
        else if (e.isFile() && isDoc(e.name)) found.push(child);
      }
    }
    const sheetsLast = (n: string) => (/\.xlsx$/i.test(n) ? 1 : 0);
    found.sort((x, y) => sheetsLast(x) - sheetsLast(y));
    let chars = 0;
    const budget = { left: job.store?.maxBytes ?? 0 };
    for (let i = 0; i < found.length; i++) {
      if (i >= job.maxFiles || Date.now() - t0 >= job.ms) return post({ t: 'done', complete: false });
      const r = fileText(path.join(job.root, found[i]), job.store, budget);
      // Gone since the folder was listed: it is not there.
      if (r.missing) continue;
      chars += r.text?.length ?? 0;
      // Past the budget the texts would crowd the server's memory: what is left stays unknown.
      if (chars > job.maxChars) return post({ t: 'done', complete: false });
      post({ t: 'doc', key: found[i], text: r.text, hash: r.hash, saved: r.saved });
    }
    post({ t: 'done', complete: true });
  }

  parentPort?.on('message', (job: Job) => {
    if (job.kind === 'walk') return walk(job);
    if (job.kind === 'sheet') {
      let st: import('node:fs').Stats | null = null;
      try {
        st = fs.lstatSync(job.abs);
      } catch {
        /* not there */
      }
      if (!st) post({ t: 'sheet', reason: 'missing' });
      else if (st.isSymbolicLink()) post({ t: 'sheet', reason: 'link' });
      else if (!st.isFile()) post({ t: 'sheet', reason: 'not-a-file' });
      else if (st.size > MAX_FILE) post({ t: 'sheet', reason: 'too-big' });
      else {
        try {
          post({ t: 'sheet', data: readWorkbook(reader(fs.readFileSync(job.abs)), job.sheet, job.maxRows, job.maxCols) });
        } catch {
          post({ t: 'sheet', reason: 'unreadable' });
        }
      }
      return post({ t: 'done', complete: true });
    }
    for (const it of job.items) {
      if (it.buf) post({ t: 'doc', key: it.key, text: it.buf.length > MAX_FILE ? null : textOf(Buffer.from(it.buf.buffer, it.buf.byteOffset, it.buf.byteLength), it.ext ?? '') });
      else if (it.abs) post({ t: 'doc', key: it.key, ...fileText(it.abs) });
    }
    post({ t: 'done', complete: true });
  });
}

// --- The server's side: one worker, jobs one at a time, each with a deadline. ---

let current: Worker | null = null;
let queue: Promise<unknown> = Promise.resolve();

function worker(): Worker {
  if (current) return current;
  // tsx adds __name() calls to named functions when it compiles them; give it a no-op here.
  const w = new Worker(`var __name = (f) => f; (${workerMain.toString()})()`, { eval: true });
  w.unref();
  w.on('error', () => {
    if (current === w) current = null;
  });
  w.on('exit', () => {
    if (current === w) current = null;
  });
  current = w;
  return w;
}

/** Runs a job; past `deadlineMs` the worker is ended and the job returns what it had. */
function run(job: Job, deadlineMs: number, onReply: (r: Reply) => void): Promise<boolean> {
  // The deadline counts from now, time spent waiting behind other jobs included: the caller gets
  // its answer by then, whether the job has finished, is still running or has not started.
  let settled = false;
  let answer!: (complete: boolean) => void;
  const result = new Promise<boolean>((resolve) => {
    answer = (complete) => {
      if (settled) return;
      settled = true;
      resolve(complete);
    };
  });
  let running: Worker | null = null;
  const timer = setTimeout(() => {
    // A job past its time is ended with its worker; the next job gets a fresh one.
    if (running) {
      if (current === running) current = null;
      void running.terminate();
    }
    answer(false);
  }, deadlineMs);
  timer.unref();
  const step = queue.then(
    () =>
      new Promise<void>((release) => {
        if (settled) return release();
        const w = worker();
        running = w;
        const done = (complete: boolean) => {
          clearTimeout(timer);
          w.off('message', onMessage);
          w.off('exit', onExit);
          answer(complete);
          release();
        };
        const onMessage = (r: Reply) => {
          if (r.t === 'done') done(r.complete);
          else if (!settled) onReply(r);
        };
        // Also how a job ended for running out of time lets the next one start.
        const onExit = () => done(false);
        w.on('message', onMessage);
        w.on('exit', onExit);
        w.postMessage(job);
      }),
  );
  queue = step.catch(() => undefined);
  return result;
}

/** How long a single read may take before its worker is ended. */
const READ_DEADLINE_MS = 5000;

/** A file read in the worker: its text, and the hash of its bytes (null when there is no such file). */
export type DocRead = { text: DocText; hash?: string | null };

/** Each file (keyed by its absolute path), read in the worker. */
export async function readDocInfo(abs: string[], deadlineMs = READ_DEADLINE_MS): Promise<Map<string, DocRead>> {
  const out = new Map<string, DocRead>();
  if (!abs.length) return out;
  await run({ kind: 'read', items: abs.map((a) => ({ key: a, abs: a })) }, deadlineMs, (r) => {
    if (r.t === 'doc') out.set(r.key, r.missing ? { text: null, hash: null } : { text: r.text ?? undefined, hash: r.hash });
  });
  return out;
}

/** The text of each file (keyed by its absolute path), read in the worker. */
export async function readDocs(abs: string[], deadlineMs = READ_DEADLINE_MS): Promise<Map<string, DocText>> {
  const info = await readDocInfo(abs, deadlineMs);
  return new Map([...info].map(([k, v]) => [k, v.text]));
}

/** The text of a .docx or .pptx file: null if there is no such file, undefined if it can't be read. */
export async function documentText(abs: string): Promise<DocText> {
  return (await readDocs([abs])).get(abs);
}

/**
 * An Excel file's sheets as grids, at most maxRows × maxCols of each: null if there is no such
 * file, undefined if it can't be read.
 */
export async function readSheets(abs: string, opts: { sheet?: number; maxRows?: number; maxCols?: number } = {}): Promise<Workbook | null | undefined> {
  const r = await sheetPreview(abs, opts);
  return 'workbook' in r ? r.workbook : r.reason === 'missing' ? null : undefined;
}

/** One sheet of a workbook for the preview (the first shown sheet unless `sheet` says which), or why not. */
export async function sheetPreview(abs: string, opts: { sheet?: number; maxRows?: number; maxCols?: number } = {}): Promise<{ workbook: Workbook } | { reason: SheetTrouble }> {
  let out: { workbook: Workbook } | { reason: SheetTrouble } = { reason: 'timeout' };
  await run({ kind: 'sheet', abs, sheet: opts.sheet ?? -1, maxRows: opts.maxRows ?? 1000, maxCols: opts.maxCols ?? 100 }, READ_DEADLINE_MS, (r) => {
    if (r.t === 'sheet') out = r.data ? { workbook: r.data } : { reason: r.reason ?? 'unreadable' };
  });
  return out;
}

/** Text from bytes, for versions that only exist in git. */
async function documentTextOf(buf: Buffer, rel: string): Promise<DocText> {
  let text: DocText;
  await run({ kind: 'read', items: [{ key: 'b', buf, ext: path.extname(rel).toLowerCase() }] }, READ_DEADLINE_MS, (r) => {
    if (r.t === 'doc') text = r.text ?? undefined;
  });
  return text;
}

/**
 * The text of a document as git keeps it at `rev`, with `rel` relative to the top of the repo in
 * `dir`: null if it is not there, undefined if it can't be read.
 */
export function gitDocText(dir: string, rev: string, rel: string): Promise<DocText> {
  if (rev.startsWith('-') || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile('git', ['show', `${rev}:${rel}`], { cwd: dir, encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 + 1 }, (err, out, stderr) => {
      // Only git saying the path isn't in that revision means "not there"; anything else, too big included, is unknown.
      if (err) return resolve(/does not exist in|exists on disk, but not in/.test(String(stderr)) ? null : undefined);
      documentTextOf(out, rel).then(resolve, () => resolve(undefined));
    });
  });
}

/** All the texts one snapshot may hold together. */
const SNAPSHOT_CHARS = 32 * 1024 * 1024;

export type DocSnapshot = {
  texts: Map<string, string | null>;
  /** Documents with a copy in the store, by the hash it is kept under. */
  saved: Map<string, string>;
  /** Folders and links the walk did not go into: what is under them is not known. */
  uncovered: string[];
  complete: boolean;
};

/**
 * The text of every Word and PowerPoint file under root (text null: can't be read), taken
 * before a bot's turn so the turn's changes to them can be shown. Stops at maxFiles documents or
 * after ms; `complete` says whether a document missing from the map, outside `uncovered`, really
 * did not exist.
 */
export async function snapshotDocs(root: string, opts: { maxFiles?: number; ms?: number; maxChars?: number; store?: { dir: string; maxBytes: number } } = {}): Promise<DocSnapshot> {
  const ms = opts.ms ?? 1000;
  const texts = new Map<string, string | null>();
  const saved = new Map<string, string>();
  const uncovered: string[] = [];
  const complete = await run({ kind: 'walk', root, maxFiles: opts.maxFiles ?? 300, ms, maxChars: opts.maxChars ?? SNAPSHOT_CHARS, heavy: [...HEAVY_DIRS], store: opts.store }, ms + 1000, (r) => {
    if (r.t === 'doc') {
      texts.set(r.key, r.text);
      if (r.saved && r.hash) saved.set(r.key, r.hash);
    } else if (r.t === 'uncovered') uncovered.push(r.rel);
  });
  return { texts, saved, uncovered, complete };
}

/** Whether rel is inside a folder or link the snapshot did not go into. */
export function isUncovered(s: DocSnapshot, rel: string): boolean {
  return s.uncovered.some((u) => u === '' || rel === u || rel.startsWith(`${u}/`));
}

/**
 * A document's text in the last commit and on disk, for a project whose changes git lists from
 * the top of the repo. `file` is as git status names it: "old -> new" for a rename.
 */
export async function headDocDiff(projectDir: string, file: string): Promise<{ before: DocText; after: DocText }> {
  const [from, to] = file.includes(' -> ') ? file.split(' -> ', 2) : [file, file];
  let top: string;
  try {
    top = await new Promise<string>((resolve, reject) => execFile('git', ['rev-parse', '--show-toplevel'], { cwd: projectDir }, (err, out) => (err ? reject(err) : resolve(String(out).trim()))));
  } catch {
    return { before: undefined, after: undefined };
  }
  const abs = path.resolve(top, to);
  if (path.relative(top, abs).split(path.sep).includes('..')) return { before: undefined, after: undefined };
  const [before, after] = await Promise.all([gitDocText(top, 'HEAD', from), fs.existsSync(abs) ? documentText(abs) : Promise.resolve(null)]);
  return { before, after };
}
