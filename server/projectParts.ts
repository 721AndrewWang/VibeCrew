// A project's parts: the folders under it that are projects of their own, with a package.json or
// a pyproject.toml (a frontend/ beside a Python backend; apps/* and packages/* in a monorepo). The
// Tests and Problems tabs run each part's runners and checkers in its folder, as if it were the
// project, and name its files from the project's root. A runner the root has already covers the
// whole tree (a workspace config, pytest's own discovery): the parts add only the ones it lacks.

import fs from 'node:fs';
import path from 'node:path';
import type { Project } from '../shared/types';
import { packageManager } from './projects';

/** Folders that are never a part: installed packages, builds, caches, environments. */
const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'venv', 'env', 'target', '__pycache__', 'site-packages', 'bower_components']);
const MAX_PARTS = 30;
/** How many entries of a folder are looked at, and how many of its folders kept: a folder of data mustn't cost each look at the tabs much. */
const MAX_ENTRIES = 5000;
const MAX_FOLDERS = 300;

const isPart = (dir: string) => ['package.json', 'pyproject.toml'].some((f) => fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.isFile());

/**
 * The project's folders at one level, in name order: real folders, not links, not hidden, and
 * never one a command would read as an option (-x). Read entry by entry, up to MAX_ENTRIES.
 */
function folders(dir: string): string[] {
  const out: string[] = [];
  let d: fs.Dir | undefined;
  try {
    d = fs.opendirSync(dir);
    for (let i = 0; i < MAX_ENTRIES; i++) {
      const e = d.readSync();
      if (!e) break;
      if (e.isDirectory() && !/^[.-]/.test(e.name) && !SKIP.has(e.name)) out.push(e.name);
    }
  } catch {
    /* not a folder Crew can read */
  } finally {
    d?.closeSync();
  }
  return out.sort().slice(0, MAX_FOLDERS);
}

/** The project's own folders just below its root (the same that can be parts). */
export const subfolders = (root: string) => folders(root);

/**
 * The project's parts, as folders relative to it (posix): a folder one level down that is a
 * part, or else one two levels down (apps/web). A part's own subfolders are its own business.
 */
export function findParts(root: string): string[] {
  const out: string[] = [];
  for (const a of folders(root)) {
    if (out.length >= MAX_PARTS) break;
    if (isPart(path.join(root, a))) {
      out.push(a);
      continue;
    }
    for (const b of folders(path.join(root, a))) {
      if (out.length >= MAX_PARTS) break;
      if (isPart(path.join(root, a, b))) out.push(`${a}/${b}`);
    }
  }
  return out;
}

/** Where a part sits: the project's root folder, and the part's folder in it. */
const parts = new WeakMap<Project, { root: string; dir: string }>();

/** The project as seen from one of its parts: the same project, at the part's folder. */
export function partOf(project: Project, dir: string): Project {
  if (!dir) return project;
  const part = { ...project, path: path.join(project.path, dir) };
  parts.set(part, { root: project.path, dir });
  return part;
}

/** The root folder of the project a part (or the project itself) belongs to, and the part's folder in it. */
export const rootOf = (project: Project): { root: string; dir: string } => parts.get(project) ?? { root: project.path, dir: '' };

/**
 * A command run in a part's folder, saying so with the folder in full: the user, and the bot's
 * gate (which follows each cd across the steps of a run), read where each one runs.
 */
export const inPart = (project: Project, dir: string, command: string, quote: (s: string) => string) => (dir ? `cd ${quote(path.join(project.path, dir))} && ${command}` : command);

/**
 * The node_modules a JavaScript part resolves its packages from: its own, or one of a folder above
 * it in the project (a workspace installs them at its root). Undefined when there is none.
 */
export function nodeModulesOf(project: Project): string | undefined {
  const { root } = rootOf(project);
  for (let at = project.path; ; at = path.dirname(at)) {
    const nm = path.join(at, 'node_modules');
    if (fs.statSync(nm, { throwIfNoEntry: false })?.isDirectory()) return nm;
    if (at === root || path.dirname(at) === at || !at.startsWith(root)) return undefined;
  }
}

/** Whether a JavaScript project or part has dependencies to install first: a package.json, and no node_modules it can use. */
export const jsNeedsInstall = (project: Project) => !!fs.statSync(path.join(project.path, 'package.json'), { throwIfNoEntry: false })?.isFile() && !nodeModulesOf(project);

const LOCKS = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

/** The package manager a project or part installs with: its own lockfile's, else its workspace's (at the root). */
export function pmOf(project: Project): ReturnType<typeof packageManager> {
  const own = LOCKS.some((f) => fs.existsSync(path.join(project.path, f)));
  return packageManager(own ? project.path : rootOf(project).root);
}

/** A path named from a part's folder, named from the project's root instead. */
export const fromRoot = (dir: string, file: string) => (dir ? `${dir}/${file}` : file);

/** The part a project-relative file is in: the deepest of `dirs` it lies under ('' for the root). */
export function partOfFile(dirs: string[], file: string): string | undefined {
  let best: string | undefined;
  for (const d of dirs) if ((d === '' || file.startsWith(`${d}/`)) && (best === undefined || d.length > best.length)) best = d;
  return best;
}
