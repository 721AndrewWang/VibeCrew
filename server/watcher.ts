import fs from 'node:fs';
import path from 'node:path';
import chokidar, { type ChokidarOptions, type FSWatcher } from 'chokidar';
import type { ServerEvent } from '../shared/types';
import { bus, internal } from './bus';
import { logger } from './log';
import { decorate, detectFramework, HEAVY_DIRS, isToolFolder, TOOL_MARKERS } from './projects';
import { projects } from './store';

const log = logger('watch');

interface Watch {
  name: string;
  tree: TreeWatch;
  pending: Set<string>;
  timer: NodeJS.Timeout | null;
  gitLog: string;
  gitSize: number;
}

const watches = new Map<string, Watch>();
// Out of inotify: the error code, and the projects too large to poll (their changes go unseen).
const fallback: { code: string; untracked: Set<string> } = { code: '', untracked: new Set() };
// Files and folders polled across all projects; each costs a stat per second and some memory.
const POLL_BUDGET = 10_000;
let polledTotal = 0;

/** The warning about watching without inotify, or null while inotify works. */
export function fallbackNotice(): Extract<ServerEvent, { t: 'notify' }> | null {
  if (!fallback.code) return null;
  const untracked = [...fallback.untracked];
  return {
    t: 'notify',
    key: `watch-fallback:${untracked.join('\n')}`,
    level: 'warn',
    title: 'File changes may show up late',
    body: [
      `Crew could not watch files for changes (${fallback.code}, usually the system's inotify limit), so it checks project files every second instead.`,
      untracked.length && `Too large to check that way, so changes made outside Crew are not shown for: ${untracked.join(', ')}.`,
      'Raising fs.inotify.max_user_instances (or max_user_watches) and restarting Crew fixes it.',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/** Records a project's fallback and tells connected browsers when the notice changes. */
export function noteFallback(name: string, code: string, polled: boolean) {
  log.warn(`${name}: out of inotify (${code}), ${polled ? 'polling its files instead' : 'too large to poll, changes go unseen'}`);
  const changed = !fallback.code || (!polled && !fallback.untracked.has(name));
  fallback.code ||= code;
  if (!polled) fallback.untracked.add(name);
  const notice = fallbackNotice();
  if (changed && notice) bus.emit(notice);
}

/** A project no longer watched leaves the list of untracked ones. */
export function forgetFallback(name: string) {
  fallback.untracked.delete(name);
}

const COUNT_MS = 200;

/**
 * Counts the files and folders polling would watch (heavy folders skipped, symlinks not followed),
 * stopping one past `max`. It runs on the event loop, so it reads one entry at a time (a single huge
 * folder stops early too) and gives up after `ms`, answering `max + 1`: a tree that slow to list is too
 * large to poll.
 */
export function countEntries(root: string, max: number, ms = COUNT_MS): number {
  const start = Date.now();
  let n = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop() as string;
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(dir);
    } catch {
      continue;
    }
    try {
      for (let e = handle.readSync(); e; e = handle.readSync()) {
        if (Date.now() - start >= ms) return max + 1;
        if (HEAVY_DIRS.has(e.name) || e.name === '.DS_Store') continue;
        if (++n > max) return n;
        if (e.isDirectory() && !isToolFolder(path.join(dir, e.name))) stack.push(path.join(dir, e.name));
      }
    } catch {
      // unreadable mid-listing: count what was read
    } finally {
      handle.closeSync();
    }
  }
  return Date.now() - start >= ms ? max + 1 : n;
}

const MAX_REMEMBERED = 20_000;

/**
 * Which paths are in (or are) a folder a tool made for itself (isToolFolder). A path's folders are
 * asked about on every change under them, so each verdict is remembered: a folder only turns into a
 * tool's, or stops being one, when a marker file appears or goes in it (or beside it), and the
 * watcher reports that (markerChanged), which forgets the verdicts of that folder and everything
 * under it. The path itself, when it is a folder, is always read afresh: the watcher decides once,
 * as a folder appears, whether to watch it, and a folder made again where a cache was must not
 * inherit its verdict. A tool folder that is gone still counts, so its removal is not reported either.
 */
export function toolFolders(root: string) {
  const known = new Map<string, boolean>();
  const isTool = (rel: string, fresh: boolean) => {
    const m = known.get(rel);
    if (m === false && !fresh) return false;
    const abs = path.join(root, rel);
    if (m === true && (!fresh || !fs.existsSync(abs))) return true;
    const tool = isToolFolder(abs);
    if (known.size >= MAX_REMEMBERED) known.clear();
    known.set(rel, tool);
    return tool;
  };
  return {
    /** rel is relative with forward slashes; `dir` false when it is surely not a folder itself. */
    has(rel: string, dir: boolean): boolean {
      const parts = rel.split('/');
      let folder = '';
      for (let i = 0; i < parts.length - 1; i++) {
        folder = i ? `${folder}/${parts[i]}` : parts[i];
        if (isTool(folder, false)) return true;
      }
      return dir && isTool(rel, true);
    },
    /** A file changed: if it is a marker, what its folder and those under it are is read again. */
    changed(rel: string) {
      const cut = rel.lastIndexOf('/');
      if (!TOOL_MARKERS.has(rel.slice(cut + 1))) return;
      const folder = cut < 0 ? '' : rel.slice(0, cut);
      for (const k of known.keys()) if (!folder || k === folder || k.startsWith(`${folder}/`)) known.delete(k);
    },
  };
}

function ignored(root: string, tools: ReturnType<typeof toolFolders>) {
  return (p: string, stats?: fs.Stats) => {
    const rel = path.relative(root, p);
    if (!rel || rel.startsWith('..')) return false;
    const parts = rel.split(path.sep);
    if (parts.some((seg) => HEAVY_DIRS.has(seg) || seg === '.DS_Store')) return true;
    // Asked without stats, chokidar asks again with them before it watches a folder: only then is
    // the path read as a possible tool folder (reading every file as one doubled a large project's first scan).
    return tools.has(parts.join('/'), !!stats?.isDirectory());
  };
}

export interface TreeWatch {
  /** 'polling' once out of inotify; 'off' when the folder was too large to poll. */
  readonly mode: 'native' | 'polling' | 'off';
  /** Files and folders being polled (0 unless polling). */
  readonly polled: number;
  close(): Promise<void>;
}

export interface TreeWatchOptions {
  /** Test seam: stands in for chokidar.watch. */
  watch?: (root: string, options: ChokidarOptions) => FSWatcher;
  /** Names the project in log lines. */
  label?: string;
  /** How often polling checks each file, in ms. */
  pollMs?: number;
  /** Most files and folders to poll, read when the fallback happens; above it the watcher stops instead. */
  maxPolled?: number | (() => number);
  /** How long counting may take before the folder counts as too large to poll, in ms. */
  countMs?: number;
  /** Called once, out of inotify: `polled` false means the folder was too large and is not watched. */
  onFallback?: (e: Error, polled: boolean) => void;
}

// fs.watch fails with these when the system is out of inotify instances (EMFILE) or watches (ENOSPC).
// chokidar only reports them as an 'error' and the watcher then sees nothing: switch to polling.
const OUT_OF_INOTIFY = new Set(['EMFILE', 'ENOSPC']);
const POLL_MS = 1000;
const MAX_POLLED = 10_000;

/**
 * Watches a folder (heavy folders skipped) and reports each changed path, relative with forward
 * slashes. Falls back to polling when the system has no inotify left.
 */
export function watchTree(root: string, onPath: (rel: string) => void, opts: TreeWatchOptions = {}): TreeWatch {
  const watch = opts.watch || chokidar.watch;
  const pollMs = opts.pollMs || POLL_MS;
  let closed = false;
  let mode: TreeWatch['mode'] = 'native';
  let polled = 0;
  const tools = toolFolders(root);
  const start = (usePolling: boolean): FSWatcher => {
    const options: ChokidarOptions = { ignored: ignored(root, tools), ignoreInitial: true, persistent: true };
    // Not following symlinks, as countEntries does not: a linked folder would be polled uncounted.
    if (usePolling) Object.assign(options, { usePolling: true, interval: pollMs, binaryInterval: pollMs, followSymlinks: false });
    const watcher = watch(root, options);
    watcher.on('all', (event, p) => {
      if (closed || (mode !== 'native' && !usePolling)) return;
      const rel = path.relative(root, p).split(path.sep).join('/');
      if (!rel) return;
      tools.changed(rel);
      // A folder watched before its tool tagged it: what changes in it from then on is left out here.
      if (!tools.has(rel, event === 'addDir' || event === 'unlinkDir')) onPath(rel);
    });
    watcher.on('error', (e) => {
      if (!usePolling && mode !== 'native') return; // the native watcher's other directories, after the switch
      const code = (e as NodeJS.ErrnoException).code;
      if (!usePolling && !closed && code && OUT_OF_INOTIFY.has(code)) {
        const maxPolled = typeof opts.maxPolled === 'function' ? opts.maxPolled() : (opts.maxPolled ?? MAX_POLLED);
        const count = countEntries(root, maxPolled, opts.countMs);
        watcher.close().catch(() => {});
        if (count > maxPolled) {
          mode = 'off';
        } else {
          mode = 'polling';
          polled = count;
          current = start(true);
        }
        opts.onFallback?.(e as Error, mode === 'polling');
        return;
      }
      log.warn(`${opts.label || root}:`, (e as Error).message);
    });
    return watcher;
  };
  let current = start(false);
  return {
    get mode() {
      return mode;
    },
    get polled() {
      return polled;
    },
    close: () => {
      closed = true;
      return current.close();
    },
  };
}

/** Starts watching a project's files (idempotent). */
export function ensureWatch(projectId: string) {
  if (watches.has(projectId)) return;
  const project = projects.get(projectId);
  if (!project || !fs.existsSync(project.path)) return;
  const root = path.resolve(project.path);
  const w: Watch = { name: project.name, tree: { mode: 'native', polled: 0, close: async () => {} }, pending: new Set(), timer: null, gitLog: path.join(root, '.git', 'logs', 'HEAD'), gitSize: -1 };
  watches.set(projectId, w);

  const flush = () => {
    w.timer = null;
    const paths = [...w.pending];
    w.pending.clear();
    if (!paths.length) return;
    if (paths.includes('package.json')) {
      // The dev command and framework may have changed.
      const p = projects.get(projectId);
      if (p) {
        p.framework = detectFramework(p.path);
        projects.save();
        bus.emit({ t: 'project', project: decorate(p) });
      }
    }
    internal.emit('files', projectId, paths);
    bus.emit({ t: 'files_changed', projectId, paths });
  };
  w.tree = watchTree(
    root,
    (rel) => {
      w.pending.add(rel);
      if (!w.timer) w.timer = setTimeout(flush, 120);
    },
    {
      label: project.name,
      // The budget left when this project falls back, not now: projects watched at startup fall back together.
      maxPolled: () => Math.max(0, POLL_BUDGET - polledTotal),
      onFallback: (e, polled) => {
        if (polled) polledTotal += w.tree.polled;
        noteFallback(project.name, (e as NodeJS.ErrnoException).code || 'EMFILE', polled);
      },
    },
  );

  // Commits append a "commit:" line to the reflog.
  try {
    w.gitSize = fs.statSync(w.gitLog).size;
  } catch {
    w.gitSize = -1;
  }
  fs.watchFile(w.gitLog, { interval: 2000 }, (cur) => {
    const grew = cur.size > w.gitSize && w.gitSize >= 0;
    const prev = w.gitSize;
    w.gitSize = cur.size;
    if (!grew && !(prev < 0 && cur.size > 0)) return;
    try {
      const lines = fs.readFileSync(w.gitLog, 'utf8').trim().split('\n');
      if (/\tcommit/.test(lines[lines.length - 1] || '')) internal.emit('commit', projectId);
    } catch {
      /* ignore */
    }
  });
}

export async function stopWatch(projectId: string) {
  const w = watches.get(projectId);
  if (!w) return;
  watches.delete(projectId);
  polledTotal -= w.tree.polled;
  if (w.tree.mode === 'off') forgetFallback(w.name);
  fs.unwatchFile(w.gitLog);
  await w.tree.close();
}

export async function stopAllWatches() {
  await Promise.all([...watches.keys()].map(stopWatch));
}
