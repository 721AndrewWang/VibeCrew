// Code peek: which text in a chat names a project file (and where in it), and whether the file on
// disk still shows what a bot's tool call says it did. Pure functions; the view is CodePeek.tsx.

export interface FileRef {
  /** Relative to the project folder. */
  path: string;
  line?: number;
  endLine?: number;
}

/** A relative path ending in an extension (one with a letter in it: "1.2.3" is a version, not a file). */
const PATH_RE = /^(\.{0,2}\/)?[\w@.-]+(\/[\w@.[\]-]+)*\.(?=[a-zA-Z0-9]{1,8}$)[0-9]*[a-zA-Z][a-zA-Z0-9]*$/;
/** ":12", ":12:5", ":12-20" at the end of a reference. */
const COLON_RE = /:(\d+)(?:-(\d+)|:\d+)?$/;
/** "L12", "L12-L20": a fragment that names lines. */
const FRAGMENT_RE = /^L(\d+)(?:-L?(\d+))?$/;

/** `abs` as a path inside `root`; null when it is not inside it. */
export function relToRoot(abs: string, root: string | undefined): string | null {
  const base = root?.replace(/\/+$/, '');
  if (!base || !abs.startsWith(`${base}/`)) return null;
  return abs.slice(base.length + 1) || null;
}

/** A line number as given, or 0 for what is none (no number, a fraction, more than a file could have). */
function lineNumber(n: unknown): number {
  const v = Number(n);
  return Number.isInteger(v) && v > 0 && v <= 10_000_000 ? v : 0;
}

function withPlace(path: string, a?: string, b?: string): FileRef {
  const from = lineNumber(a);
  const to = lineNumber(b);
  const line = to && to < from ? to : from;
  const endLine = Math.max(from, to);
  return { path, ...(line > 0 && { line }), ...(line > 0 && endLine > line && { endLine }) };
}

/** Splits the place off a reference: "a.ts:12-20" or "a.ts#L12-L20" → ["a.ts", "12", "20"]. Any other fragment is dropped. */
function splitPlace(text: string): [string, string?, string?] {
  const hash = text.indexOf('#');
  if (hash >= 0) {
    const m = text.slice(hash + 1).match(FRAGMENT_RE);
    return [text.slice(0, hash), m?.[1], m?.[2]];
  }
  const m = text.match(COLON_RE);
  return m ? [text.slice(0, m.index), m[1], m[2]] : [text];
}

/**
 * The path inside the project. An absolute path must be under `root`: one that is not names a file
 * somewhere else on the machine, and showing the project's file of that name instead would mislead.
 */
function projectPath(p: string, root?: string): string | null {
  const rel = p.startsWith('/') ? relToRoot(p, root) : p.replace(/^\.\//, '');
  // "a/../b" would be read as b while being watched as something else: a path is given plainly or not taken.
  return rel?.split('/').some((seg) => seg === '..' || seg === '.') ? null : rel;
}

/** Inline code that reads as a file of the project ("src/a.ts:12"), or null. */
export function parseFileRef(text: string, root?: string): FileRef | null {
  const [raw, a, b] = splitPlace(text);
  if (text.includes('#') && !a) return null;
  const path = projectPath(raw, root);
  if (!path || !PATH_RE.test(path)) return null;
  return withPlace(path, a, b);
}

/**
 * A Markdown link's target as a file of the project, or null for a web link. In a chat a relative
 * link can only mean a file: "[app.ts:12](src/app.ts#L12)" is how coding agents cite code.
 */
export function parseFileHref(href: string, root?: string): FileRef | null {
  let h = href.trim();
  if (/^file:\/\//i.test(h)) h = h.slice(7);
  // "scheme:…" is an address, unless it is a file name and a line ("app.ts:12").
  else if (/^[a-z][a-z0-9+.-]*:/i.test(h) && !/^[^/:]*\.[^/:]*:\d+(-\d+|:\d+)?$/.test(h)) return null;
  if (!h || h.startsWith('#') || h.startsWith('//') || h.startsWith('?')) return null;
  const [raw, a, b] = splitPlace(h);
  const path = decoded(raw.replace(/\?.*$/, ''));
  if (path === null) return null;
  const rel = projectPath(path, root);
  if (!rel || rel.endsWith('/') || rel.includes('\0')) return null;
  return withPlace(rel, a, b);
}

function decoded(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

export type Verdict = 'match' | 'differs';

export interface Located {
  line?: number;
  endLine?: number;
  /** Whether the file as it is now shows what the tool call did; unset when that can't be told. */
  verdict?: Verdict;
}

/**
 * As compared. A tool's input and the file it made differ in ways that are not a different edit:
 * the file may have Windows line ends and a byte order mark, and Claude Code keeps the file's own
 * style of quotes (straight ones in the input find curly ones in the file, which stay curly) and
 * drops spaces at the ends of the lines it writes, except in Markdown. Seen with Claude Code
 * 2.1.334: there the input Crew is given already has those spaces dropped, so either way the two
 * agree once line ends are trimmed on both sides.
 */
function plain(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"');
}

/**
 * The lines `text` takes up in `content`, when it is there exactly once. Found several times, any
 * of them may be the one meant, so none is pointed at.
 */
function linesOf(content: string, text: string): { line: number; endLine?: number } | null {
  // Blank lines around the text are not what it points at.
  const body = text.replace(/^\n+/, '').replace(/\n+$/, '');
  if (!body) return null;
  const at = content.indexOf(body);
  if (at < 0 || content.indexOf(body, at + 1) >= 0) return null;
  let line = 1;
  for (let i = content.indexOf('\n'); i >= 0 && i < at; i = content.indexOf('\n', i + 1)) line++;
  let span = 0;
  for (let i = body.indexOf('\n'); i >= 0; i = body.indexOf('\n', i + 1)) span++;
  return { line, ...(span > 0 && { endLine: line + span }) };
}

/**
 * One edit against the file. 'differs': the edit's new text is not in the file. 'match': it is, and
 * the text it replaced is not. Both there (and neither part of the other) says nothing: the old
 * text may be the edit undone, or the same words written somewhere else since. Then no verdict is
 * given, and no line either, since the new text may have been there before the edit.
 */
function locateEdit(content: string, edit: unknown): Located {
  const e = (edit ?? {}) as { old_string?: unknown; new_string?: unknown };
  if (typeof e.new_string !== 'string') return {};
  const text = plain(e.new_string);
  const old = typeof e.old_string === 'string' ? plain(e.old_string) : '';
  const oldThere = !!old && content.includes(old);
  if (!text.trim()) return oldThere ? { verdict: 'differs' } : { verdict: 'match' };
  if (!content.includes(text)) return { verdict: 'differs' };
  if (oldThere && !text.includes(old)) return {};
  return { ...linesOf(content, text), verdict: 'match' };
}

/**
 * Where a file tool's call (Claude Code's names, Crew's canonical ones) touched the file, and
 * whether `content`, the file as it is now, still shows it.
 */
export function locateTool(name: string, input: unknown, file: string): Located {
  const i = (input ?? {}) as Record<string, unknown>;
  const content = plain(file);
  switch (name) {
    case 'Read': {
      const from = lineNumber(i.offset);
      const count = lineNumber(i.limit);
      if (from < 1) return {};
      return { line: from, ...(count > 1 && { endLine: from + count - 1 }) };
    }
    case 'Edit':
      return locateEdit(content, i);
    case 'MultiEdit': {
      const all = (Array.isArray(i.edits) ? i.edits : []).map((e) => locateEdit(content, e));
      if (!all.length) return {};
      const line = all.find((l) => l.line)?.line;
      // A later edit of the same call may have rewritten an earlier one, so a miss proves nothing.
      return { ...(line && { line }), ...(all.every((l) => l.verdict === 'match') && { verdict: 'match' as const }) };
    }
    case 'Write':
      return typeof i.content === 'string' ? { verdict: plain(i.content) === content ? 'match' : 'differs' } : {};
    default:
      return {};
  }
}

/**
 * The project file a tool call names: Claude Code gives an absolute path, which must be inside the
 * project folder; Codex may give one relative to it.
 */
export function toolFile(filePath: unknown, root: string | undefined): string | null {
  if (typeof filePath !== 'string' || !filePath || !root) return null;
  return projectPath(filePath, root) || null;
}

/**
 * A file larger than an editor takes (2 MB), or with more lines than this, is shown in part. Up to
 * there a peek shows the whole file, to scroll and search through.
 */
const WHOLE_CHARS = 2 * 1024 * 1024;
const WHOLE_LINES = 100_000;
/** That part: this many lines before and after the place. */
const AROUND = 1000;
/** A longer line is cut: an editor draws a line whole, and a minified file is one line. */
const LINE_CHARS = 2000;

export interface PeekWindow {
  /** The text to show. */
  text: string;
  /** The file's line number of the text's first line. */
  first: number;
  /** The file's lines, as a person counts them: the line break ending the last line starts no new one. */
  total: number;
  /** Only a part of the file is shown. */
  partial: boolean;
  /** Some lines were cut short. */
  cut: boolean;
}

/** What a peek shows of a file: all of it, or for a very long one the lines around the place. */
export function windowOf(content: string, line: number | undefined, endLine?: number): PeekWindow {
  // Lines as the editor and the line numbers of an edit count them: a lone "\r" ends a line too.
  const lines = content.split(/\r\n?|\n/);
  const total = content === '' ? 0 : /[\r\n]$/.test(content) ? lines.length - 1 : lines.length;
  let cut = false;
  const short = (l: string) => {
    if (l.length <= LINE_CHARS) return l;
    cut = true;
    return `${l.slice(0, LINE_CHARS)} …`;
  };
  if (total <= WHOLE_LINES && content.length <= WHOLE_CHARS) {
    const text = lines.some((l) => l.length > LINE_CHARS) ? lines.map(short).join('\n') : content;
    return { text, first: 1, total, partial: false, cut };
  }
  const start = Math.min(line || 1, total);
  const end = Math.min(Math.max(endLine || start, start), total);
  const from = line ? Math.max(1, start - (AROUND - 1)) : 1;
  // A place that spans more than the part shown (a range of a million lines) is shown from its start.
  const to = Math.min(total, line ? end + AROUND : 2 * AROUND, from + 4 * AROUND - 1);
  return {
    text: lines
      .slice(from - 1, to)
      .map(short)
      .join('\n'),
    first: from,
    total,
    partial: true,
    cut,
  };
}
