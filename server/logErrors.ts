// The dev server's output read into errors as it streams: a JavaScript error with its stack, a
// Python traceback, Vite's and Next.js's error lines, a log line marked ERROR. Each error keeps
// the lines it took and the places in the project its stack went through, so the user can open
// them and a bot can be told what broke. The same error again is counted, not listed twice. Pure
// apart from the clock it is given.

import path from 'node:path';
import { SERVER_ERROR_LIMIT } from '../shared/defaults';
import type { ServerError, TestFrame } from '../shared/types';
import { ANSI } from './procs';
import { projectFrames } from './testReport';
import { untrusted } from './untrusted';

/** An optional clock time a tool puts before its lines (Vite: `3:04:12 PM [vite] …`). */
const TIME = String.raw`(?:\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?\s+)?`;
/** A line that starts a JavaScript-style error: `TypeError: …`, `Error [ERR_X]: …`, Next.js's `⨯ Error: …`. */
const JS_ERROR = /^\s*(?:[⨯✖×]\s*)?(?:Uncaught\s+)?(?:[A-Z]\w*(?:Error|Exception)|Error)(?:\s*\[[^\]]*\])?:\s/;
/**
 * A JavaScript error named inside a line, behind the server's own words: `console.error('Failed:', err)`
 * prints `Failed: TypeError: …`. Bounded: the project writes this text. Only an error when a stack follows.
 */
const JS_ERROR_INSIDE = /(?:^|[\s:(])(?:[A-Z]\w{0,60}(?:Error|Exception)|Error)(?:\s*\[[^\]]{0,60}\])?:\s/;
/** A JavaScript stack frame: `    at fn (file:1:2)`. */
const JS_FRAME = /^\s+at\s/;
const TRACEBACK = /^Traceback \(most recent call last\):\s*$/;
/** Vite's error lines: `[vite] Internal server error: …`, `[vite] error: …`, not `[vite] hmr update /src/error.ts`. */
const VITE = new RegExp(String.raw`^\s*${TIME}\[vite\]\s+(?:\S+\s+)?(?:internal server error|(?:\w+\s)?error):`, 'i');
/** A log line marked as an error by its level: `[ERROR] …`, `ERROR: …`, `FATAL …`. */
const LEVEL = /^\s*(?:\[(?:ERROR|FATAL|CRITICAL)\]|(?:ERROR|FATAL|CRITICAL)\b[:\s])/;
/** The line naming a Python exception at the end of a traceback (`KeyError: 'x'`), not a log line (`INFO: …`). */
const PY_LAST = /^[A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Iteration|Warning|Fault)\b(?::|$)/;
const PY_CHAIN = /^(?:During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:)\s*$/;
const PY_FRAME = /File "([^"]+)", line (\d+)/g;
/** Lines that go on a JavaScript error: stack frames, a cause, an object's fields, a code frame and its caret. */
const JS_MORE = /^\s+(?:at\s|\[cause\]|[\w$-]+: |[{}[\]|>^]|\d+\s*\||\.\.\.)|^\s*[{}]\s*,?$/;
/** What concurrently (`[server] `) and turbo (`api:dev: `) put before each line; a level in brackets, or Vite's tag, is not one. */
const PREFIX = /^(?:\[(?!(?:ERROR|FATAL|CRITICAL|WARN|WARNING|INFO|DEBUG|TRACE|vite)\])[\w@./:-]{1,40}\]\s|[\w@./-]{1,40}:[\w-]{1,20}:\s)/;
/** Next.js's frames, relative to the project: `webpack-internal:///(rsc)/./app/x.ts:1:2`, `(./app/x.ts:1:2)`. */
// Every part is bounded: the project writes this text, and an unbounded part would let it make each match scan the rest of the line.
const RELATIVE_FRAME = /(?:webpack-internal:\/\/\/(?:\([^)\s]{0,40}\)\/)?|(?<=[\s(]))\.\/([^\s:()'"]{1,300}):(\d{1,7}):(\d{1,7})/g;
/** A line longer than this is cut: output with no line breaks must not grow without end. */
const MAX_LINE = 64 * 1024;
/** Lines kept from the start of a long error; the rest come from its end, where Python names the exception. */
const HEAD = 20;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

interface Open {
  python: boolean;
  /** For Python: in the frames, after the exception line, or between chained tracebacks. */
  phase: 'body' | 'end' | 'chain';
  lines: string[];
  left: number;
  /** Blank lines after a Python exception line, kept if a chained traceback follows. */
  blanks: number;
  title?: string;
}

/** A JSON log line at error level (pino: level ≥ 50; winston and others: "error", "fatal"), as a title and its text. */
function jsonError(line: string): { title: string; text: string } | null {
  const t = line.trim();
  if (!t.startsWith('{') || !t.endsWith('}') || t.length > 20_000) return null;
  let o: unknown;
  try {
    o = JSON.parse(t);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  const level = r.level;
  const bad = (typeof level === 'number' && level >= 50) || (typeof level === 'string' && /^(error|fatal|critical|crit|alert|emerg)$/i.test(level));
  if (!bad) return null;
  const err = r.err && typeof r.err === 'object' ? (r.err as Record<string, unknown>) : r.error && typeof r.error === 'object' ? (r.error as Record<string, unknown>) : null;
  const msg = typeof r.msg === 'string' ? r.msg : typeof r.message === 'string' ? r.message : '';
  const detail = err && typeof err.message === 'string' && err.message !== msg ? err.message : '';
  const title = [msg, detail].filter(Boolean).join(': ') || t.slice(0, 200);
  const stack = err && typeof err.stack === 'string' ? `\n${err.stack}` : '';
  return { title, text: t + stack };
}

export class ErrorCollector {
  private errors: ServerError[] = [];
  private partial = '';
  private open: Open | null = null;
  /** The last line, when it names an error behind other words: the error's first line if a stack frame follows. */
  private named: string | null = null;
  private next = 0;
  /** Called when an error is added or counted again. */
  onChange?: () => void;

  constructor(
    private root: string,
    private now: () => number = Date.now,
  ) {}

  /** Output as it arrives: any piece of it, colour codes and all (a code split between pieces is joined first). */
  feed(chunk: string) {
    const lines = (this.partial + chunk).split(/\r?\n|\r(?!\n)/);
    this.partial = (lines.pop() ?? '').slice(0, MAX_LINE);
    for (const line of lines) this.line(line.slice(0, MAX_LINE).replace(ANSI, ''));
  }

  /** The output went quiet: an error still open (the last thing printed) is complete. */
  flush() {
    if (this.partial) {
      const last = this.partial;
      this.partial = '';
      this.line(last.replace(ANSI, ''));
    }
    this.named = null;
    this.close();
  }

  /** True while an error may still be printing (a line or an error not closed yet). */
  busy(): boolean {
    return !!this.open || !!this.partial || !!this.named;
  }

  list(): ServerError[] {
    return [...this.errors];
  }

  /** Errors seen (first or again) after `t`. */
  since(t: number): ServerError[] {
    return this.errors.filter((e) => e.lastAt > t);
  }

  clear() {
    this.errors = [];
    this.open = null;
    this.named = null;
    this.partial = '';
    this.onChange?.();
  }

  private line(raw: string) {
    const line = raw.replace(PREFIX, '');
    const named = this.named;
    this.named = null;
    if (!this.open && named && JS_FRAME.test(line)) {
      this.open = { python: false, phase: 'body', lines: [named, line], left: 0, blanks: 0 };
      return;
    }
    const o = this.open;
    if (o?.python) {
      if (o.phase === 'body') {
        if (/^\s/.test(line) && line.trim()) return this.add(line);
        if (PY_LAST.test(line)) {
          this.add(line);
          o.title = line;
          o.phase = 'end';
          return;
        }
      } else if (o.phase === 'end') {
        if (!line.trim()) {
          o.blanks++;
          return;
        }
        if (PY_CHAIN.test(line)) {
          for (; o.blanks > 0; o.blanks--) this.add('');
          this.add(line);
          o.phase = 'chain';
          return;
        }
      } else {
        if (!line.trim()) return this.add(line);
        if (TRACEBACK.test(line)) {
          this.add(line);
          o.phase = 'body';
          return;
        }
      }
      this.close();
    } else if (o) {
      // uvicorn and Flask log a line, then the traceback: one error, named by the exception.
      if (TRACEBACK.test(line) && o.lines.length === 1 && LEVEL.test(o.lines[0])) {
        o.python = true;
        o.phase = 'body';
        return this.add(line);
      }
      if (!this.starts(line) && JS_MORE.test(line)) return this.add(line);
      this.close();
    }
    const json = jsonError(line);
    if (json) {
      this.open = { python: false, phase: 'body', lines: json.text.split('\n'), left: 0, blanks: 0, title: json.title };
      return this.close();
    }
    if (TRACEBACK.test(line)) this.open = { python: true, phase: 'body', lines: [line], left: 0, blanks: 0 };
    else if (this.starts(line)) this.open = { python: false, phase: 'body', lines: [line], left: 0, blanks: 0 };
    else if (JS_ERROR_INSIDE.test(line)) this.named = line;
  }

  private starts(line: string) {
    return JS_ERROR.test(line) || VITE.test(line) || LEVEL.test(line);
  }

  /** Adds a line to the open error; a long one keeps its first lines and its last. */
  private add(line: string) {
    const o = this.open;
    if (!o) return;
    o.lines.push(line);
    if (o.lines.length > SERVER_ERROR_LIMIT.lines) {
      o.lines.splice(HEAD, 1);
      o.left++;
    }
  }

  private close() {
    const o = this.open;
    this.open = null;
    if (!o) return;
    const lines = o.left ? [...o.lines.slice(0, HEAD), `… (${o.left} lines left out)`, ...o.lines.slice(HEAD)] : o.lines;
    const all = lines.join('\n').trimEnd();
    // A long error keeps its end: a Python traceback names the exception last.
    const text = all.length > SERVER_ERROR_LIMIT.text ? `…${all.slice(-SERVER_ERROR_LIMIT.text)}` : all;
    const first = o.title ?? o.lines[0];
    const title = cut(first.trim().replace(/^[⨯✖×]\s*/, ''), SERVER_ERROR_LIMIT.title);
    const frames = this.frames(lines.join('\n'));
    // Errors that differ only in a number (an id, a port, a line) are the same error.
    const keyOf = (t: string, f?: TestFrame) => `${t.replace(/\d+/g, '#')}\n${f ? f.file : ''}`;
    const key = keyOf(title, frames[0]);
    const at = this.now();
    const same = this.errors.find((e) => keyOf(e.title, e.frames?.[0]) === key);
    if (same) {
      same.count++;
      same.lastAt = at;
      same.title = title;
      same.text = text;
      if (frames.length) same.frames = frames;
      // The newest occurrence goes last, so a list shows what broke most recently at the end.
      this.errors = [...this.errors.filter((e) => e !== same), same];
      this.onChange?.();
      return;
    }
    this.errors.push({ id: `se_${(++this.next).toString(36)}`, title, text, ...(frames.length && { frames }), count: 1, firstAt: at, lastAt: at });
    if (this.errors.length > SERVER_ERROR_LIMIT.errors) this.errors.splice(0, this.errors.length - SERVER_ERROR_LIMIT.errors);
    this.onChange?.();
  }

  /** Frames in the project, not in its dependencies: JavaScript's (path:line:col, Next.js's ./path), Python's (File "path", line N). */
  private frames(text: string): TestFrame[] {
    const out = projectFrames(text, this.root);
    const keep = (rel: string) => {
      const parts = rel.split('/');
      return !!rel && !rel.startsWith('/') && !parts.includes('..') && !parts.some((p) => p === 'node_modules' || p === 'site-packages' || p === '.venv' || p === 'venv' || p === '.next');
    };
    for (const m of text.matchAll(RELATIVE_FRAME)) if (keep(m[1])) out.push({ file: m[1], line: Number(m[2]), column: Number(m[3]) });
    for (const m of text.matchAll(PY_FRAME)) {
      if (/^<.*>$/.test(m[1])) continue;
      const rel = path.relative(this.root, path.resolve(this.root, m[1])).split(path.sep).join('/');
      if (keep(rel)) out.push({ file: rel, line: Number(m[2]) });
    }
    const seen = new Set<string>();
    return out.filter((f) => !seen.has(`${f.file}:${f.line}:${f.column ?? ''}`) && seen.add(`${f.file}:${f.line}:${f.column ?? ''}`)).slice(0, 20);
  }
}

/** Errors a bot is shown at once, and how much of each. */
const SHOWN = 10;
const SHOWN_TEXT = 1500;

/**
 * Server errors as a bot reads them (dev_server errors, and the errors printed during a browser
 * call): the newest few, oldest first, each as the server's own output in an untrusted block.
 */
export function serverErrorsText(errors: ServerError[], what = "in the dev server's output"): string {
  if (!errors.length) return `No errors ${what}.`;
  const shown = errors.slice(-SHOWN);
  const lines = [`${errors.length} error${errors.length === 1 ? '' : 's'} ${what}, ${errors.length > SHOWN ? `the ${SHOWN} newest` : 'newest last'}:`];
  shown.forEach((e, i) => {
    lines.push(`${i + 1}.${e.count > 1 ? ` (${e.count} times)` : ''}`, untrusted('server-output', cut(e.text, SHOWN_TEXT)));
  });
  return lines.join('\n');
}
