// Page images of Word, PowerPoint and PDF files in a project, for the document preview.
//
// Documents in a project are untrusted: an agent may have written them. So the file is read once
// through a single open handle (no path is reopened after the check), LibreOffice and poppler only
// ever see a copy, and both run in a bubblewrap sandbox with no network, no view of the home folder
// and a fresh LibreOffice profile each time, so links inside a document can't pull in other files
// or call out. Results are cached by content hash in Crew's data folder, which agents can't read.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Attachment, DocPreviewInfo, Project } from '../shared/types';
import { DATA } from './config';
import { HttpError } from './projects';

const EXTS = new Set(['.docx', '.pptx', '.pdf']);
const MAX_BYTES = 50 * 1024 * 1024;
/** Renders waiting their turn; more than this and new requests are turned away. */
const MAX_WAITING = 8;
/** Cached renders kept, least recently used dropped first. */
const KEEP = 100;
/** Longest side of a page image, in pixels: bounds the size of odd page formats. */
const LONG_SIDE = 1400;
const KEY_RE = /^[a-f0-9]{64}$/;
/** Part of every key: bumped when a render holds more than before (2: each page's text). */
const CACHE_VERSION = 2;
/** Characters of one page's text kept for a bot. */
const MAX_PAGE_TEXT = 20_000;
/** Bytes read from a renderer's output: room for every page's text at its limit. */
const MAX_OUTPUT = 16 * 1024 * 1024;

const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
/** Pages rendered at most; the rest are reported as cut off. */
const maxPages = () => envInt('CREW_DOC_PREVIEW_MAX_PAGES', 200);
/** One budget for the whole job: waiting in line, converting and drawing the pages. */
const timeoutMs = () => envInt('CREW_DOC_PREVIEW_TIMEOUT_MS', 90_000);

export function isPreviewable(rel: string): boolean {
  return EXTS.has(path.extname(rel).toLowerCase());
}

const stats = { renders: 0 };
/** For tests: how many renders actually ran (cache hits don't count). */
export function docPreviewStats() {
  return { ...stats };
}

const within = (p: string, root: string) => p === root || p.startsWith(root + path.sep);

/**
 * The file's bytes, read through one handle that is checked to be inside the project. A path
 * swapped for a link after the check fails to open (O_NOFOLLOW on the last part) or is caught by
 * asking the kernel where the open handle really points.
 */
function readInProject(project: Project, rel: string): Buffer {
  const root = fs.realpathSync(path.resolve(project.path));
  const abs = path.resolve(root, rel.replace(/^[/\\]+/, ''));
  if (!within(abs, root)) throw new HttpError(400, 'Path is outside the project folder');
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new HttpError(404, 'File not found');
  }
  if (real === root || !within(real, root)) throw new HttpError(400, 'Path is outside the project folder');
  let fd: number;
  try {
    // O_NONBLOCK: opening a named pipe an agent made would otherwise block the whole server.
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new HttpError(404, 'File not found');
    if (code === 'ELOOP') throw new HttpError(400, 'Path is outside the project folder');
    throw e;
  }
  try {
    let opened: string;
    try {
      opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      throw new HttpError(501, 'Document preview needs Linux');
    }
    if (!within(opened, root)) throw new HttpError(400, 'Path is outside the project folder');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new HttpError(400, 'This is not a file');
    if (st.size > MAX_BYTES) throw new HttpError(413, 'This document is too large to preview (over 50 MB)');
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Whether the content starts like its extension says: .docx/.pptx are zip archives, .pdf starts
 * with %PDF-. LibreOffice opens almost anything (plain text, HTML, RTF) whatever the name, so
 * without this a file Word would refuse still shows a preview, and LibreOffice parses formats
 * nobody chose.
 */
function looksRight(buf: Buffer, ext: string): boolean {
  if (ext === '.pdf') return buf.subarray(0, 5).toString('latin1') === '%PDF-';
  return buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

/** bubblewrap arguments: the system read-only, the work folder as /work, nothing else of the user's. */
function sandboxArgs(work: string): string[] {
  const args = ['--unshare-all', '--die-with-parent', '--new-session'];
  for (const d of ['/usr', '/etc', '/opt']) if (fs.existsSync(d)) args.push('--ro-bind', d, d);
  for (const d of ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(d);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) args.push('--symlink', fs.readlinkSync(d), d);
    else if (st.isDirectory()) args.push('--ro-bind', d, d);
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', work, '/work', '--chdir', '/work');
  return args;
}

// The sandbox sees the system's own folders read-only; /usr/local/bin holds tools installed by hand.
const SANDBOX_PATH = '/usr/bin:/bin:/usr/local/bin';

const INSTALL = {
  bwrap: 'Install it (on Debian or Ubuntu: sudo apt install bubblewrap) and open the document again.',
  soffice: 'Install LibreOffice (on Debian or Ubuntu: sudo apt install libreoffice-writer libreoffice-impress) and open the document again.',
  poppler: 'Install poppler (on Debian or Ubuntu: sudo apt install poppler-utils) and open the document again.',
};
const TOOL_INSTALL: Record<string, string> = { soffice: INSTALL.soffice, pdfinfo: INSTALL.poppler, pdftoppm: INSTALL.poppler, pdftotext: INSTALL.poppler };

// bwrap runs outside the sandbox, so it is looked up only in the system's own folders (root's to
// write), never on PATH: a folder there an agent can write to (~/.local/bin) could hold a fake one.
// The distribution's own first: some machines give the user /usr/local.
// CREW_BWRAP names it elsewhere; only whoever starts Crew sets that.
export const BWRAP_DIRS = ['/usr/bin', '/bin', '/usr/local/bin'];

function executable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The bubblewrap to run, or the error to show when there is none. */
function findBwrap(): string | HttpError {
  const named = process.env.CREW_BWRAP?.trim();
  if (named) {
    if (executable(named)) return named;
    return new HttpError(501, `CREW_BWRAP (${named}) is not an executable file, so documents can't be previewed. Point it at bwrap, or unset it to use the system's.`);
  }
  const found = BWRAP_DIRS.map((d) => path.join(d, 'bwrap')).find(executable);
  return found || new HttpError(501, `bubblewrap (bwrap) is not installed, so documents can't be previewed safely. ${INSTALL.bwrap}`);
}

/**
 * The machine's failure, not the document's: a tool bwrap could not run or the sandbox not starting
 * (bwrap's own messages start with "bwrap: "), or a tool missing a library it links to. Anything else
 * came from the tool and is about the document.
 */
function sandboxFailure(stderr: string): HttpError | null {
  const lib = stderr.match(/^([^\s:]+): error while loading shared libraries: ([^\s:]+)/m);
  if (lib) return new HttpError(501, `${lib[1]} could not start: the library ${lib[2]} is missing, so documents can't be previewed. Reinstalling LibreOffice or poppler usually brings it back.`);
  const line = stderr.split('\n').find((l) => l.startsWith('bwrap: '));
  if (!line) return null;
  const exec = line.match(/^bwrap: execvp (\S+): (.+)$/);
  if (exec) {
    const [, tool, reason] = exec;
    if (/No such file or directory/.test(reason)) return new HttpError(501, `${tool} is not installed, so documents can't be previewed. ${TOOL_INSTALL[tool] || ''}`.trim());
    // It is there: an install hint would send the user the wrong way.
    return new HttpError(501, `${tool} could not be run (${reason.trim().slice(0, 200)}), so documents can't be previewed. Check that it is an executable file.`);
  }
  return new HttpError(501, `The sandbox that renders documents could not start (${line.slice(7).trim().slice(0, 200)}), so documents can't be previewed on this machine.`);
}

/** Runs a command in the sandbox; on timeout the whole sandbox (every process in it) is killed. */
function sandboxed(work: string, argv: string[], ms: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) return reject(new HttpError(504, 'Rendering the document took too long'));
    const bwrap = findBwrap();
    if (bwrap instanceof HttpError) return reject(bwrap);
    const env = { PATH: SANDBOX_PATH, HOME: '/work', TMPDIR: '/tmp', LANG: process.env.LANG || 'C.UTF-8' };
    const child = spawn(bwrap, [...sandboxArgs(work), ...argv], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    // Raw bytes, decoded once at the end: a chunk can end in the middle of a UTF-8 character.
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => {
      if (outBytes >= MAX_OUTPUT) return;
      out.push(d);
      outBytes += d.length;
    });
    child.stderr.on('data', (d) => {
      if (err.length < 100_000) err += d;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      // bwrap is pid 1 of the sandbox's own pid namespace: when it dies, everything inside dies.
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }, ms);
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new HttpError(501, `bubblewrap (bwrap) is not installed, so documents can't be previewed safely. ${INSTALL.bwrap}`) : e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new HttpError(504, 'Rendering the document took too long'));
      if (code === 0) return resolve(Buffer.concat(out).subarray(0, MAX_OUTPUT).toString('utf8'));
      const failure = sandboxFailure(err);
      if (failure) return reject(failure);
      reject(new HttpError(422, `The document could not be rendered: ${err.trim().slice(0, 300)}`));
    });
  });
}

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF_HEAD = Buffer.from('%PDF-');

/** Refuses anything but a regular file (not a link) that starts with `head`. */
function regularWithHead(file: string, head: Buffer) {
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new HttpError(422, 'The renderer produced something other than a page');
  const got = Buffer.alloc(head.length);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    fs.readSync(fd, got, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!got.equals(head)) throw new HttpError(422, 'The renderer produced something other than a page');
}

/** Width and height from a PNG's header. */
function pngSize(file: string): { w: number; h: number } {
  const head = Buffer.alloc(24);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, 24, 0);
  } finally {
    fs.closeSync(fd);
  }
  return { w: head.readUInt32BE(16), h: head.readUInt32BE(20) };
}

async function render(buf: Buffer, ext: string, key: string, deadline: number): Promise<DocPreviewInfo> {
  stats.renders++;
  const root = DATA.docPreviews;
  const work = path.join(root, `.tmp-${key}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(work, { recursive: true });
  const left = () => deadline - Date.now();
  try {
    if (ext === '.pdf') fs.writeFileSync(path.join(work, 'doc.pdf'), buf);
    else {
      fs.writeFileSync(path.join(work, `in${ext}`), buf);
      const convert = ['soffice', '--headless', '--norestore', '--nolockcheck', '--nologo', '--nodefault', '-env:UserInstallation=file:///work/profile'];
      await sandboxed(work, [...convert, '--convert-to', 'pdf', '--outdir', '/work', `/work/in${ext}`], left());
      // LibreOffice exits 0 even when it could not load the file; no PDF is the only sign.
      if (!fs.existsSync(path.join(work, 'in.pdf'))) throw new HttpError(422, 'The document could not be rendered');
      regularWithHead(path.join(work, 'in.pdf'), PDF_HEAD);
      fs.renameSync(path.join(work, 'in.pdf'), path.join(work, 'doc.pdf'));
    }
    const totalPages = Number((await sandboxed(work, ['pdfinfo', '/work/doc.pdf'], left())).match(/^Pages:\s+(\d+)/m)?.[1]);
    if (!Number.isInteger(totalPages) || totalPages < 1) throw new HttpError(422, 'The document has no pages to show');
    const pages = Math.min(totalPages, maxPages());
    await sandboxed(work, ['pdftoppm', '-png', '-scale-to', String(LONG_SIDE), '-f', '1', '-l', String(pages), '/work/doc.pdf', '/work/page'], left());
    // pdftoppm zero-pads page numbers to the width of the page count (page-01.png); name them 1.png, 2.png...
    const pngs = fs
      .readdirSync(work)
      .map((f) => ({ f, n: Number(f.match(/^page-(\d+)\.png$/)?.[1]) }))
      .filter((p) => Number.isInteger(p.n) && p.n > 0)
      .sort((a, b) => a.n - b.n);
    if (pngs.length !== pages) throw new HttpError(422, 'Some pages of the document could not be drawn');
    // What the renderers left is served to the user: only plain files with the expected content,
    // never a link a compromised renderer planted to make the server send some other file.
    for (const p of pngs) regularWithHead(path.join(work, p.f), PNG_HEAD);
    regularWithHead(path.join(work, 'doc.pdf'), PDF_HEAD);
    // Each page's text, so a page the user points at can be handed to a bot. pdftotext ends every
    // page with a form feed; the text is read from its output, not from a file it could swap.
    // Text is extra: when it can't be had, the pages still show, and those pages just have no text.
    const text = await sandboxed(work, ['pdftotext', '-enc', 'UTF-8', '-f', '1', '-l', String(pages), '/work/doc.pdf', '-'], left()).catch(() => null);
    const pageTexts = text === null ? [] : text.split('\f');
    // Output cut at MAX_OUTPUT: its last page is incomplete, so it and any after it get no text.
    if (text !== null && Buffer.byteLength(text) >= MAX_OUTPUT - 4) pageTexts.pop();
    const out = path.join(work, 'out');
    fs.mkdirSync(out);
    for (let i = 0; i < Math.min(pages, pageTexts.length); i++) {
      const t = pageTexts[i].trim();
      const kept = t.length > MAX_PAGE_TEXT ? `${t.slice(0, MAX_PAGE_TEXT)}\n[… the page's text is cut here: it is longer than ${MAX_PAGE_TEXT} characters]` : t;
      fs.writeFileSync(path.join(out, `${i + 1}.txt`), kept);
    }
    for (const [i, p] of pngs.entries()) fs.renameSync(path.join(work, p.f), path.join(out, `${i + 1}.png`));
    fs.renameSync(path.join(work, 'doc.pdf'), path.join(out, 'doc.pdf'));
    const info: DocPreviewInfo = { key, pages, totalPages, truncated: totalPages > pages, sizes: pngs.map((_, i) => pngSize(path.join(out, `${i + 1}.png`))) };
    fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(info));
    const final = path.join(root, key);
    fs.rmSync(final, { recursive: true, force: true });
    fs.renameSync(out, final);
    prune(root);
    return info;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Keeps the KEEP most recently used renders and clears work folders a crash left behind. */
function prune(root: string) {
  const now = Date.now();
  const dirs: { name: string; t: number }[] = [];
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const p = path.join(root, d.name);
    try {
      const t = fs.statSync(p).mtimeMs;
      if (d.name.startsWith('.tmp-') && now - t > 60 * 60 * 1000) fs.rmSync(p, { recursive: true, force: true });
      else if (KEY_RE.test(d.name)) dirs.push({ name: d.name, t });
    } catch {
      /* removed meanwhile */
    }
  }
  dirs.sort((a, b) => b.t - a.t);
  for (const d of dirs.slice(KEEP)) fs.rmSync(path.join(root, d.name), { recursive: true, force: true });
}

function cached(key: string): DocPreviewInfo | null {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(DATA.docPreviews, key, 'meta.json'), 'utf8')) as DocPreviewInfo;
    return Number.isInteger(info.pages) && info.pages > 0 ? info : null;
  } catch {
    return null;
  }
}

/** One render at a time: LibreOffice is heavy. */
let queue: Promise<unknown> = Promise.resolve();
let waiting = 0;
const inFlight = new Map<string, Promise<DocPreviewInfo>>();

/** Page count, sizes and cache key of a document in the project, rendering it first when needed. */
export async function docPreview(project: Project, rel: string): Promise<DocPreviewInfo> {
  if (!isPreviewable(rel)) throw new HttpError(415, 'Only .docx, .pptx and .pdf files can be previewed');
  // Checked before reading: a full line turns requests away without the cost of reading and hashing.
  if (waiting >= MAX_WAITING) throw new HttpError(503, 'Too many documents are being rendered; try again shortly');
  const buf = readInProject(project, rel);
  const ext = path.extname(rel).toLowerCase();
  if (!looksRight(buf, ext)) throw new HttpError(422, "The file's content does not match its type, so it can't be previewed");
  // The page limit is part of what was rendered, so a different limit is a different preview.
  const key = crypto.createHash('sha256').update(`${CACHE_VERSION}\0${ext}\0${maxPages()}\0`).update(buf).digest('hex');
  const hit = cached(key);
  if (hit) {
    touch(key);
    return hit;
  }
  const running = inFlight.get(key);
  if (running) return running;
  if (waiting >= MAX_WAITING) throw new HttpError(503, 'Too many documents are being rendered; try again shortly');
  const deadline = Date.now() + timeoutMs();
  waiting++;
  const job = () => {
    waiting--;
    return cached(key) ?? render(buf, ext, key, deadline);
  };
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  const shared = run.finally(() => inFlight.delete(key));
  inFlight.set(key, shared);
  return shared;
}

function touch(key: string) {
  try {
    const now = new Date();
    fs.utimesSync(path.join(DATA.docPreviews, key), now, now);
  } catch {
    /* pruned meanwhile: the next request renders again */
  }
}

/** The PNG of one rendered page (1-based) by the key docPreview returned. */
export function docPreviewPage(key: string, page: number): string {
  if (!KEY_RE.test(key)) throw new HttpError(400, 'Not a document preview key');
  if (!Number.isInteger(page) || page < 1) throw new HttpError(400, 'Page must be a whole number from 1');
  const info = cached(key);
  if (!info) throw new HttpError(404, 'This preview is no longer cached; open the document again');
  if (page > info.pages) throw new HttpError(404, `The preview has ${info.pages} pages`);
  return path.join(DATA.docPreviews, key, `${page}.png`);
}

/**
 * The text of one rendered page (1-based) by the key docPreview returned, or null when the key or
 * page is unknown (or the render was dropped from the cache since).
 */
export function docPageText(key: string, page: number): string | null {
  if (!KEY_RE.test(key) || !Number.isInteger(page) || page < 1) return null;
  const info = cached(key);
  if (!info || page > info.pages) return null;
  try {
    return fs.readFileSync(path.join(DATA.docPreviews, key, `${page}.txt`), 'utf8');
  } catch {
    return null;
  }
}

/**
 * A document-page attachment as sent by a client, made safe and given its text: numbers are
 * checked, and `text` always comes from the render the key names, never from the client.
 */
export function withPageText(a: Attachment): Attachment | null {
  if (a.kind !== 'docpage') return a;
  // Not a page the preview could have made: dropped, not stored half-formed.
  if (typeof a.id !== 'string' || typeof a.path !== 'string' || !a.path || typeof a.key !== 'string') return null;
  const whole = (v: unknown, max: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max ? v : null);
  const page = whole(a.page, 10_000) ?? 1;
  const clean: Attachment = {
    kind: 'docpage',
    id: a.id.slice(0, 100),
    path: a.path.slice(0, 1000),
    page,
    pages: Math.max(page, whole(a.pages, 10_000) ?? page),
    key: a.key.slice(0, 64),
  };
  const text = docPageText(clean.key, clean.page);
  return text === null ? clean : { ...clean, text };
}
