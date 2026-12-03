import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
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

const EXTS = new Set(['.docx', '.pptx']);

export function isTextDoc(rel: string): boolean {
  const base = path.basename(rel);
  // "~$name.docx" is the lock file Word keeps next to an open document.
  return !base.startsWith('~$') && EXTS.has(path.extname(base).toLowerCase());
}

/** Where a walk keeps a copy of each document, by content hash, and how many new bytes it may write. */
type Store = { dir: string; maxBytes: number };
type Job =
  | { kind: 'walk'; root: string; maxFiles: number; ms: number; maxChars: number; heavy: string[]; store?: Store }
  | { kind: 'read'; items: { key: string; abs?: string; buf?: Uint8Array; ext?: string }[] };
/** hash: sha256 of the file's bytes; saved: a copy of exactly those bytes is in the store. */
type Reply = { t: 'doc'; key: string; text: string | null; missing?: boolean; hash?: string; saved?: boolean } | { t: 'uncovered'; rel: string } | { t: 'done'; complete: boolean };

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

  function textOf(buf: Buffer, ext: string): string | null {
    try {
      const z = reader(buf);
      const budget = { left: MAX_TEXT };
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

  const isDoc = (name: string) => !name.startsWith('~$') && /\.(docx|pptx)$/i.test(name);
  const post = (r: Reply) => parentPort?.postMessage(r);

  function walk(job: Extract<Job, { kind: 'walk' }>) {
    const t0 = Date.now();
    const heavy = new Set(job.heavy);
    const dirs = [''];
    let found = 0;
    let chars = 0;
    const budget = { left: job.store?.maxBytes ?? 0 };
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
        else if (e.isFile() && isDoc(e.name)) {
          if (found >= job.maxFiles || Date.now() - t0 >= job.ms) return post({ t: 'done', complete: false });
          found++;
          const r = fileText(path.join(job.root, child), job.store, budget);
          // Gone since the folder was listed: it is not there.
          if (r.missing) continue;
          chars += r.text?.length ?? 0;
          // Past the budget the texts would crowd the server's memory: what is left stays unknown.
          if (chars > job.maxChars) return post({ t: 'done', complete: false });
          post({ t: 'doc', key: child, text: r.text, hash: r.hash, saved: r.saved });
        }
      }
    }
    post({ t: 'done', complete: true });
  }

  parentPort?.on('message', (job: Job) => {
    if (job.kind === 'walk') return walk(job);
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
