import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Project } from '../shared/types';
import { readFileIn, realInProject } from './confinedRead';
import { secretFile, secretPath } from './hardening/paths';
import { HEAVY_DIRS, HttpError, isBinary, isToolFolder } from './projects';
import { gitText, locateRepo } from './safeGit';

// Quick open and project search for the workbench: every file a project keeps (what git tracks or
// would add, else a walk that skips installed packages and builds), and the text in them. Confined
// to the project: a link leading out is never read, nor is a secret file's content.

const MAX_FILES = 50_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_MATCHES = 2000;
const MAX_PER_FILE = 100;
const MAX_MS = 5000;
const TEXT_MAX = 240;

/**
 * Crew's hardened git (server/safeGit.ts): a project's .git/config is anyone's to write (a bot's),
 * and Crew runs this outside any jail. Not forever: a named pipe where git reads an ignore file
 * (a bot can make one) would hang it. A repository it refuses is walked instead.
 */
const gitRun = async (args: string[], cwd: string, maxBuffer?: number) => ({ stdout: await gitText(cwd, args, { timeout: 10_000, ...(maxBuffer && { maxBuffer }) }) });

/** Credential stores the editor's secret names don't cover: search never shows their content either. */
const MORE_SECRETS = /(^|\/)(\.aws\/(credentials|config)|\.docker\/config\.json|\.kube\/config|kubeconfig[^/]*|\.pgpass|[^/]*\.tfvars(\.json)?|\.htpasswd|\.ssh\/[^/]+)$/i;
const isSecret = (rel: string) => secretPath(rel) || secretFile(rel) || MORE_SECRETS.test(rel);
/** At most this many folders walked (empty ones count too). */
const MAX_DIRS = 20_000;

/** The project's files, relative and with forward slashes, sorted. */
export async function listProjectFiles(project: Project): Promise<{ files: string[]; truncated: boolean }> {
  const root = path.resolve(project.path);
  let files = await gitFiles(root);
  if (!files) files = walk(root);
  const truncated = files.length > MAX_FILES;
  return { files: files.slice(0, MAX_FILES).sort(), truncated };
}

async function gitFiles(root: string): Promise<string[] | null> {
  try {
    // Only when the project is the repository's top: a folder inside another repository would list that one's.
    // (Located the way Crew's git locates it, without a git process of its own: search runs twice a second while files change.)
    const repo = locateRepo(root);
    if (!repo || repo.workTree !== fs.realpathSync(root)) return null;
    // Tracked (H, S, M…) and untracked (?) in one listing: each git call costs a config listing too.
    const entries = (await gitRun(['ls-files', '-z', '-t', '--cached', '--others', '--exclude-standard', '--deduplicate'], root, 64 * 1024 * 1024)).stdout.split('\0');
    const out: string[] = [];
    // Each folder of an untracked file asked about once per listing.
    const tool = new Map<string, boolean>();
    const inToolFolder = (f: string) => {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (!tool.has(dir)) tool.set(dir, isToolFolder(path.join(root, dir)));
        if (tool.get(dir)) return true;
      }
      return false;
    };
    for (const entry of entries) {
      const f = entry.slice(2);
      // Untracked: not in an installed-packages or build folder, or a tool's own, the project forgot to ignore.
      if (entry.startsWith('? ') && (f.split('/').some((part) => HEAVY_DIRS.has(part)) || inToolFolder(f))) continue;
      // Git's answer comes from files a bot can write: only plain paths inside the project.
      if (!f || path.isAbsolute(f) || f.split('/').includes('..')) continue;
      // Tracked but deleted from the folder: not there to open.
      const st = fs.lstatSync(path.join(root, f), { throwIfNoEntry: false });
      if (st && !st.isDirectory()) out.push(f);
      if (out.length > MAX_FILES) break;
    }
    return out;
  } catch {
    return null;
  }
}

/** Not a repository: every file, skipping installed packages, builds, tools' own folders and links to folders. */
function walk(root: string): string[] {
  const out: string[] = [];
  const dirs = [''];
  let seen = 0;
  while (dirs.length && out.length <= MAX_FILES && seen++ < MAX_DIRS) {
    const rel = dirs.shift() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!HEAVY_DIRS.has(e.name) && !isToolFolder(path.join(root, child))) dirs.push(child);
      } else if (e.isFile() || e.isSymbolicLink()) out.push(child);
    }
  }
  return out;
}

export interface SearchOptions {
  query: string;
  regex?: boolean;
  matchCase?: boolean;
  wholeWord?: boolean;
}

export interface SearchMatch {
  line: number;
  /** 1-based column of the match in the line. */
  col: number;
  len: number;
  /** The line (trimmed to show the match when it is long). */
  text: string;
  /** Where the match starts in `text`. */
  at: number;
}

export interface SearchResult {
  files: { path: string; matches: SearchMatch[] }[];
  /** Stopped early: too many matches, or out of time. */
  truncated: boolean;
}

/** The search as a regular expression; a malformed one the user typed is a 400. */
export function searchPattern(o: SearchOptions): RegExp {
  let source = o.regex ? o.query : o.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (o.wholeWord) source = `\\b(?:${source})\\b`;
  try {
    return new RegExp(source, `g${o.matchCase ? '' : 'i'}`);
  } catch (e) {
    throw new HttpError(400, `That isn't a valid regular expression: ${(e as Error).message}`);
  }
}

/**
 * Matching runs in a worker thread: a regular expression the user typed can take exponential time
 * on one line, and on the server's own thread that would stop every chat, terminal and bot. The
 * worker is ended when the search runs out of time.
 */
const MATCHER = `
const { parentPort, workerData } = require('node:worker_threads');
const re = new RegExp(workerData.source, workerData.flags);
const TEXT_MAX = ${TEXT_MAX};
function excerpt(line, index) {
  if (line.length <= TEXT_MAX) return { text: line, at: index };
  const start = Math.max(0, index - 40);
  return { text: line.slice(start, start + TEXT_MAX), at: index - start };
}
function matchLines(text, max) {
  const out = [];
  const lines = text.split('\\n');
  for (let n = 0; n < lines.length && out.length < max; n++) {
    const line = lines[n].replace(/\\r$/, '');
    re.lastIndex = 0;
    for (let m = re.exec(line); m && out.length < max; m = re.exec(line)) {
      // An empty match (a regex like x*) would never move on.
      if (m[0].length === 0) { re.lastIndex++; continue; }
      out.push(Object.assign({ line: n + 1, col: m.index + 1, len: m[0].length }, excerpt(line, m.index)));
    }
  }
  return out;
}
parentPort.on('message', ({ files, left }) => {
  const found = [];
  for (const f of files) {
    if (left <= 0) break;
    const room = Math.min(${MAX_PER_FILE}, left);
    const matches = matchLines(f.text, room + 1);
    if (!matches.length) continue;
    found.push({ path: f.path, matches });
    left -= Math.min(room, matches.length);
  }
  parentPort.postMessage(found);
});
`;

/** Text read for one message to the worker, at most. */
const BATCH_BYTES = 2 * 1024 * 1024;
/** Time each batch always gets to match, whatever reading the files took before it. */
const MATCH_MS = 2000;

export async function searchProject(project: Project, o: SearchOptions, gone: () => boolean = () => false): Promise<SearchResult> {
  if (!o.query) return { files: [], truncated: false };
  const re = searchPattern(o);
  const { files } = await listProjectFiles(project);
  const started = Date.now();
  const out: SearchResult = { files: [], truncated: false };
  const worker = new Worker(MATCHER, { eval: true, workerData: { source: re.source, flags: re.flags } });
  // One listener for the worker's whole life: an error with none would take the server down.
  let failed: Error | null = null;
  let waiting: ((r: { path: string; matches: SearchMatch[] }[] | null | Error) => void) | null = null;
  worker.on('error', (e: Error) => {
    failed = e;
    waiting?.(e);
  });
  worker.on('message', (found) => waiting?.(found));
  let total = 0;
  /**
   * Sends a batch; null when it ran out of time (at least MATCH_MS of its own, so a slow disk
   * earlier doesn't look like a pattern that backtracks) or nobody waits for the answer any more.
   */
  const match = (batch: { path: string; text: string }[]) =>
    new Promise<{ path: string; matches: SearchMatch[] }[] | null>((resolve, reject) => {
      if (failed) return reject(failed);
      const until = Date.now() + Math.max(MATCH_MS, MAX_MS - (Date.now() - started));
      const tick = setInterval(() => {
        if (gone() || Date.now() > until) done(null);
      }, 50);
      const done = (r: { path: string; matches: SearchMatch[] }[] | null | Error) => {
        clearInterval(tick);
        waiting = null;
        if (r instanceof Error) reject(r);
        else resolve(r);
      };
      waiting = done;
      worker.postMessage({ files: batch, left: MAX_MATCHES - total });
    });
  try {
    let batch: { path: string; text: string }[] = [];
    let bytes = 0;
    const flush = async () => {
      if (!batch.length) return true;
      const found = await match(batch);
      batch = [];
      bytes = 0;
      if (found === null) {
        if (gone()) return false;
        // Out of time inside one batch: a pattern that backtracks without end, most likely.
        if (o.regex && !out.files.length) throw new HttpError(400, 'That regular expression took too long to run; try a simpler one.');
        out.truncated = true;
        return false;
      }
      for (const f of found) {
        const room = Math.min(MAX_PER_FILE, MAX_MATCHES - total);
        // More in this file than are listed: the list isn't the whole answer.
        if (f.matches.length > room) {
          f.matches.length = room;
          out.truncated = true;
        }
        out.files.push(f);
        total += f.matches.length;
      }
      if (total >= MAX_MATCHES) {
        out.truncated = true;
        return false;
      }
      return true;
    };
    for (let i = 0; i < files.length; i++) {
      const rel = files[i];
      // Never a secret file's content: by its name here, and by where it really is (readText).
      if (isSecret(rel)) continue;
      if (i % 25 === 0) {
        if (gone()) return out;
        if (Date.now() - started > MAX_MS) {
          out.truncated = true;
          break;
        }
        await new Promise((r) => setImmediate(r));
      }
      const text = readText(project.path, rel);
      if (text === null) continue;
      batch.push({ path: rel, text });
      bytes += text.length;
      if (bytes >= BATCH_BYTES && !(await flush())) return out;
    }
    await flush();
    return out;
  } finally {
    void worker.terminate();
  }
}

/** A text file's content, read only where it really is inside the project; null when it can't or shouldn't be. */
function readText(projectPath: string, rel: string): string | null {
  try {
    const { real, root } = realInProject(projectPath, rel);
    // A link with an innocent name to a secret file is that secret file.
    if (isSecret(path.relative(root, real).split(path.sep).join('/'))) return null;
    const { bytes } = readFileIn(real, root, MAX_FILE_BYTES + 1);
    if (bytes.length > MAX_FILE_BYTES || isBinary(bytes)) return null;
    return bytes.toString('utf8');
  } catch {
    return null;
  }
}
