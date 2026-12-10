import fs from 'node:fs';
import path from 'node:path';
import type { Chat, Project, ProjectSpeculative } from '../shared/types';
import { bus } from './bus';
import { readSmallText } from './confinedRead';
import { PROJECT_TEMPLATES, slugify } from './data/projectTemplates';
import { normalizeGithub } from './github/config';
import { GitRefused, gitText } from './safeGit';
import { cleanDomains } from './sandbox';
import { normalizeProjectSpeculative } from './speculative/config';
import { projects, settings, uid } from './store';
import { checkTestEnv } from './testEnv';

/** Directories that are listed lazily and never watched. */
export const HEAVY_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.output',
  '.cache',
  '.turbo',
  '.vercel',
  'coverage',
  '.parcel-cache',
  'test-results',
  'playwright-report',
  // Python's own caches and environments; most carry no tag (see isToolFolder).
  '__pycache__',
  '.venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.nox',
]);

/** The Cache Directory Tagging Spec's signature (https://bford.info/cachedir/). */
const CACHEDIR_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';

/** A marker file's first bytes, or null: a plain file only, never through a link, never blocking on a FIFO. */
function markerHead(file: string, bytes: number): string | null {
  let fd: number | null = null;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const buf = Buffer.alloc(bytes);
    return buf.subarray(0, fs.readSync(fd, buf, 0, bytes, 0)).toString('latin1');
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** The marker files isToolFolder reads: one appearing or going changes what its folder and those under it are. */
export const TOOL_MARKERS = new Set(['CACHEDIR.TAG', 'pyvenv.cfg', 'activate']);

/** A virtual environment's root: a pyvenv.cfg naming a home, as every venv tool writes it (an example one need not). */
function isVenvRoot(dir: string): boolean {
  const cfg = markerHead(path.join(dir, 'pyvenv.cfg'), 4096);
  return cfg !== null && /^\s*home\s*=/m.test(cfg);
}

/**
 * A folder a tool made for itself, under whatever name a bot gave it: a cache tagged as the spec
 * says (uv, Cargo, pip, pytest, Ruff…), or what a Python virtual environment puts beside its
 * pyvenv.cfg. A venv can be made in a folder that holds code (`python -m venv svc`, or the project
 * itself, whose lib/ or bin/ may be its own), so only the venv's own folders count: its scripts
 * folder (holding `activate`) and its per-Python folders. What changes in a tool's folder is not
 * the project's work: it is not watched, recorded in turns, or listed for search.
 */
export function isToolFolder(abs: string): boolean {
  if (markerHead(path.join(abs, 'CACHEDIR.TAG'), CACHEDIR_SIGNATURE.length) === CACHEDIR_SIGNATURE) return true;
  const name = path.basename(abs);
  const parent = path.dirname(abs);
  if (name === 'bin' || name === 'Scripts') return markerHead(path.join(abs, 'activate'), 0) !== null && isVenvRoot(parent);
  const under = path.basename(parent);
  const perPython =
    ((under === 'lib' || under === 'lib64' || under === 'include') && /^python\d/.test(name)) || (under === 'include' && name === 'site') || (under === 'Lib' && name === 'site-packages');
  return perPython && isVenvRoot(path.dirname(parent));
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function getProject(id: string | null | undefined): Project {
  const p = projects.get(id);
  if (!p) throw new HttpError(404, 'Project not found');
  return p;
}

/** The project a chat's bots work in: its isolated workspace when it has one, otherwise its project. */
export function chatProjectId(chat: Chat | null | undefined): string | null {
  if (!chat) return null;
  if (chat.workspaceId && projects.has(chat.workspaceId)) return chat.workspaceId;
  return chat.projectId;
}

/** Where a project's dev command and static root are configured: a workspace follows its parent. */
/** Where a project's settings live: a workspace uses its parent's. */
export function configOf(project: Project): Project {
  return (project.workspace && projects.get(project.workspace.parentId)) || project;
}

/** Resolves a project-relative path, refusing anything outside the project. */
export function resolveInProject(project: Project, rel: string): string {
  const root = path.resolve(project.path);
  const abs = path.resolve(root, rel.replace(/^[/\\]+/, ''));
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new HttpError(400, 'Path is outside the project folder');
  return abs;
}

export function relInProject(project: Project, abs: string): string | null {
  const root = path.resolve(project.path);
  const full = path.resolve(root, abs);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return path.relative(root, full).split(path.sep).join('/');
}

export function readPackageJson(dir: string): any | null {
  try {
    // Read on every look at the Tests and Problems tabs: whatever the project put there (a pipe) mustn't block.
    return JSON.parse(readSmallText(path.join(dir, 'package.json')));
  } catch {
    return null;
  }
}

export function detectFramework(dir: string): string {
  const pkg = readPackageJson(dir);
  if (pkg) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.next) return 'Next.js';
    if (deps.nuxt) return 'Nuxt';
    if (deps['@sveltejs/kit']) return 'SvelteKit';
    if (deps.astro) return 'Astro';
    if (deps['@remix-run/react'] || (deps['react-router'] && deps['@react-router/dev'])) return 'React Router';
    if (deps.vite) {
      if (deps.react) return 'Vite + React';
      if (deps.vue) return 'Vite + Vue';
      if (deps.svelte) return 'Vite + Svelte';
      if (deps['solid-js']) return 'Vite + Solid';
      return 'Vite';
    }
    if (deps['react-scripts']) return 'Create React App';
    if (deps['@angular/core']) return 'Angular';
    return 'Node.js';
  }
  if (fs.existsSync(path.join(dir, 'index.html'))) return 'Static site';
  return 'Unknown';
}

export function packageManager(dir: string): 'npm' | 'pnpm' | 'yarn' | 'bun' {
  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(dir, 'bun.lockb')) || fs.existsSync(path.join(dir, 'bun.lock'))) return 'bun';
  return 'npm';
}

/** The command that starts the project's dev server, or null for static projects. */
export function devCommand(project: Project): string | null {
  const configured = configOf(project).devCommand;
  if (configured === 'static') return null;
  if (configured) return configured;
  const pkg = readPackageJson(project.path);
  const scripts = pkg?.scripts || {};
  const pm = packageManager(project.path);
  const runCmd = pm === 'npm' ? 'npm run' : pm;
  if (scripts.dev) return `${runCmd} dev`;
  if (scripts.start && !/node\s|nodemon/.test(scripts.start)) return pm === 'npm' ? 'npm start' : `${pm} start`;
  if (scripts.serve) return `${runCmd} serve`;
  return null;
}

export function needsInstall(project: Project): boolean {
  return !!readPackageJson(project.path) && !fs.existsSync(path.join(project.path, 'node_modules'));
}

export function staticRoot(project: Project): string {
  const configured = configOf(project).staticRoot;
  if (configured) return resolveInProject(project, configured);
  if (!fs.existsSync(path.join(project.path, 'index.html')) && fs.existsSync(path.join(project.path, 'public', 'index.html'))) {
    return path.join(project.path, 'public');
  }
  return project.path;
}

/** A project as sent to the browser, with its detected dev command. */
export function decorate(p: Project): Project {
  let dev: string | null = null;
  try {
    dev = devCommand(p);
  } catch {
    /* folder gone */
  }
  return { ...p, devDetected: dev };
}

/** The user's projects, without the chats' isolated workspaces. */
export function listProjects(): Project[] {
  return projects
    .all()
    .filter((p) => !p.workspace)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Everything the browser needs to know about, workspaces included. */
export function allProjects(): Project[] {
  return projects.all().sort((a, b) => b.updatedAt - a.updatedAt);
}

export function touchProject(id: string) {
  const p = projects.get(id);
  if (!p) return;
  p.updatedAt = Date.now();
  projects.save();
}

export function openExistingProject(dir: string, name?: string): Project {
  const abs = path.resolve(dir.replace(/^~(?=$|\/)/, process.env.HOME || '~'));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new HttpError(400, `Folder doesn't exist: ${abs}`);
  const existing = listProjects().find((p) => path.resolve(p.path) === abs);
  if (existing) return existing;
  const now = Date.now();
  const project: Project = {
    id: uid('p_'),
    name: name?.trim() || path.basename(abs),
    path: abs,
    createdAt: now,
    updatedAt: now,
    framework: detectFramework(abs),
  };
  projects.set(project);
  bus.emit({ t: 'project', project: decorate(project) });
  return project;
}

export async function createProject(input: { name: string; template: string; parentDir?: string; folder?: string }): Promise<Project> {
  const tpl = PROJECT_TEMPLATES.find((t) => t.id === input.template) || PROJECT_TEMPLATES[0];
  const title = input.name.trim() || 'My site';
  const root = path.resolve(input.parentDir || settings.get().projectsRoot);
  fs.mkdirSync(root, { recursive: true });
  const base = slugify(input.folder || '') || slugify(title) || `site-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  let dir = path.join(root, base);
  for (let i = 2; fs.existsSync(dir); i++) dir = path.join(root, `${base}-${i}`);
  for (const [rel, content] of Object.entries(tpl.files(title))) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  try {
    await gitText(dir, ['init', '-q']);
    await gitText(dir, ['add', '-A']);
    await gitText(dir, ['commit', '-q', '-m', 'Initialize project (Crew)']);
  } catch {
    /* git missing or no identity configured; the project still works */
  }
  return openExistingProject(dir, title);
}

type ProjectPatch = Partial<
  Pick<
    Project,
    | 'name'
    | 'devCommand'
    | 'staticRoot'
    | 'setupCommand'
    | 'testCommand'
    | 'testReport'
    | 'testEnv'
    | 'testEnvFromDotenv'
    | 'checkCommand'
    | 'checkReport'
    | 'commitGuide'
    | 'noAttribution'
    | 'askRules'
    | 'allowedDomains'
    | 'requireChallenge'
    | 'autoChallenge'
    | 'skillFamilies'
    | 'passEnv'
    | 'localPorts'
    | 'github'
  >
> & { speculative?: Partial<Omit<ProjectSpeculative, 'signals'>> & { signals?: Partial<ProjectSpeculative['signals']> } };

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) || undefined : undefined);

export function updateProject(id: string, patch: ProjectPatch): Project {
  const p = getProject(id);
  if (p.workspace) throw new HttpError(400, "Workspaces use the original project's settings; change them in the original project");
  if (patch.name !== undefined) p.name = patch.name.trim() || p.name;
  if (patch.devCommand !== undefined) p.devCommand = patch.devCommand.trim() || undefined;
  if (patch.staticRoot !== undefined) p.staticRoot = patch.staticRoot.trim() || undefined;
  if (patch.setupCommand !== undefined) p.setupCommand = text(patch.setupCommand, 2000);
  if (patch.testCommand !== undefined || patch.testReport !== undefined) {
    const command = patch.testCommand !== undefined ? text(patch.testCommand, 2000) : p.testCommand;
    const rel = patch.testReport !== undefined ? text(patch.testReport, 500) : p.testReport;
    // A file in the project: the run reads it (server/testRunner, through confinedRead).
    if (rel && (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..'))) throw new HttpError(400, 'The test report must be a file in the project (a relative path)');
    // One without the other would be ignored, and the detected runners run instead: refused.
    if (!command !== !rel) throw new HttpError(400, 'Set both the test command and the report file it writes, or neither');
    p.testCommand = command;
    p.testReport = rel;
  }
  if (patch.testEnv !== undefined) {
    const problem = checkTestEnv(patch.testEnv);
    if (problem) throw new HttpError(400, `Test environment: ${problem}`);
    p.testEnv = patch.testEnv.trim() ? patch.testEnv.slice(0, 8000) : undefined;
  }
  if (patch.testEnvFromDotenv !== undefined) p.testEnvFromDotenv = patch.testEnvFromDotenv === true || undefined;
  if (patch.checkCommand !== undefined || patch.checkReport !== undefined) {
    const command = patch.checkCommand !== undefined ? text(patch.checkCommand, 2000) : p.checkCommand;
    const rel = patch.checkReport !== undefined ? text(patch.checkReport, 500) : p.checkReport;
    // A file in the project: the run reads it (server/checkRunner, through confinedRead).
    if (rel && (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..'))) throw new HttpError(400, 'The check report must be a file in the project (a relative path)');
    if (!command !== !rel) throw new HttpError(400, 'Set both the check command and the SARIF file it writes, or neither');
    p.checkCommand = command;
    p.checkReport = rel;
  }
  if (patch.commitGuide !== undefined) p.commitGuide = text(patch.commitGuide, 2000);
  if (patch.noAttribution !== undefined) p.noAttribution = patch.noAttribution === true || undefined;
  if (patch.requireChallenge !== undefined) p.requireChallenge = patch.requireChallenge === true || undefined;
  if (patch.autoChallenge !== undefined) {
    const paths = [...new Set(patch.autoChallenge.paths.map((x) => x.trim()).filter(Boolean))];
    p.autoChallenge = { enabled: patch.autoChallenge.enabled, paths, minLines: patch.autoChallenge.minLines };
  }
  if (patch.askRules !== undefined) {
    const rules = Array.isArray(patch.askRules) ? patch.askRules.map((r) => text(r, 300)).filter((r): r is string => !!r) : [];
    p.askRules = rules.length ? [...new Set(rules)].slice(0, 50) : undefined;
  }
  if (patch.allowedDomains !== undefined) {
    const domains = cleanDomains(patch.allowedDomains);
    p.allowedDomains = domains.length ? domains : undefined;
  }
  // Speculative runs (ADR 008): a partial patch keeps the rest; all off and default reads as never set.
  if (patch.speculative !== undefined) {
    const cur = normalizeProjectSpeculative(p.speculative);
    const next = normalizeProjectSpeculative({ ...cur, ...patch.speculative, signals: { ...cur.signals, ...patch.speculative.signals } });
    p.speculative = next.enabled || next.checkCommand ? next : undefined;
  }
  if (patch.skillFamilies !== undefined) p.skillFamilies = patch.skillFamilies.length ? [...new Set(patch.skillFamilies)] : undefined;
  if (patch.localPorts !== undefined) {
    // Never Crew's own: its API wants the token anyway, but the jail has no business there.
    if (patch.localPorts.includes(settings.get().port)) throw new HttpError(400, `Port ${settings.get().port} is Crew's own: the project's code can't be let in there`);
    const ports = [...new Set(patch.localPorts)].sort((a, b) => a - b);
    p.localPorts = ports.length ? ports : undefined;
  }
  if (patch.passEnv !== undefined) {
    const names = [...new Set(patch.passEnv.map((n) => n.trim()).filter(Boolean))];
    p.passEnv = names.length ? names : undefined;
  }
  if (patch.github !== undefined) p.github = normalizeGithub(patch.github);
  p.framework = detectFramework(p.path);
  p.updatedAt = Date.now();
  projects.set(p);
  bus.emit({ t: 'project', project: decorate(p) });
  // Workspaces use their parent's dev command and static root.
  for (const w of projects.all()) if (w.workspace?.parentId === p.id) bus.emit({ t: 'project', project: decorate(w) });
  return p;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size?: number;
  heavy?: boolean;
}

export function listDir(project: Project, rel = ''): TreeEntry[] {
  const abs = resolveInProject(project, rel);
  const entries = fs.readdirSync(abs, { withFileTypes: true });
  const out: TreeEntry[] = [];
  for (const e of entries) {
    if (e.name === '.git' || e.name === '.DS_Store') continue;
    const childRel = rel ? `${rel.replace(/\/$/, '')}/${e.name}` : e.name;
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      try {
        isDir = fs.statSync(path.join(abs, e.name)).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) out.push({ name: e.name, path: childRel, type: 'dir', heavy: HEAVY_DIRS.has(e.name) || undefined });
    else {
      let size: number | undefined;
      try {
        size = fs.statSync(path.join(abs, e.name)).size;
      } catch {
        /* broken link */
      }
      out.push({ name: e.name, path: childRel, type: 'file', size });
    }
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}

export function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** What tells one state of a file from the next: when it was written, its size and which file it is. */
function stampOf(st: fs.Stats): string {
  return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
}

function statInProject(abs: string): fs.Stats | undefined {
  try {
    return fs.statSync(abs, { throwIfNoEntry: false });
  } catch (e) {
    // A path through a file (a/b where a is a file) isn't there either.
    if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
  }
}

/** A file's stamp without reading it, or null when there is no such file: cheap enough to ask again and again. */
export function projectFileStamp(project: Project, rel: string): string | null {
  const st = statInProject(resolveInProject(project, rel));
  return st?.isFile() ? stampOf(st) : null;
}

/** Files larger than this are not read into an editor. */
const MAX_EDITED = 2 * 1024 * 1024;
/** A peek only looks, so it reads more (and shows the part in question). */
export const MAX_PEEKED = 20 * 1024 * 1024;

export function readProjectFile(project: Project, rel: string, max = MAX_EDITED): { path: string; content?: string; binary?: boolean; size: number; tooLarge?: boolean; stamp: string } {
  const abs = resolveInProject(project, rel);
  const st = statInProject(abs);
  if (!st) throw new HttpError(404, 'File not found');
  if (st.isDirectory()) throw new HttpError(400, 'This is a folder');
  // A pipe or a device has no end to read to.
  if (!st.isFile()) throw new HttpError(400, 'This is not a file');
  const stamp = stampOf(st);
  if (st.size > max) return { path: rel, size: st.size, tooLarge: true, stamp };
  const buf = fs.readFileSync(abs);
  if (isBinary(buf)) return { path: rel, size: st.size, binary: true, stamp };
  return { path: rel, content: buf.toString('utf8'), size: st.size, stamp };
}

export function writeProjectFile(project: Project, rel: string, content: string) {
  const abs = resolveInProject(project, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

export function projectTemplates() {
  return PROJECT_TEMPLATES.map(({ id, name, description, needsInstall }) => ({ id, name, description, needsInstall }));
}

export async function git(project: Project, args: string[]): Promise<string> {
  return gitIn(project.path, args);
}

/** git in `dir`, hardened against what a bot may have planted in the repository (server/safeGit.ts). */
export async function gitIn(dir: string, args: string[]): Promise<string> {
  return gitText(dir, args);
}

/**
 * The project's branch, changes and last commits. A repository Crew won't run git in is not "no
 * repository" (the commit button would make one inside it): `refused` says why, and how to fix it.
 */
export async function gitStatus(project: Project) {
  try {
    return await readGitStatus(project);
  } catch (e) {
    if (e instanceof GitRefused) return { repo: false as const, refused: e.message };
    throw e;
  }
}

async function readGitStatus(project: Project) {
  try {
    const inside = (await git(project, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true';
    if (!inside) return { repo: false as const };
  } catch (e) {
    if (e instanceof GitRefused) throw e;
    return { repo: false as const };
  }
  const branch = (await git(project, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
  // -z: names come unquoted, whatever they contain; a rename is "XY new" followed by the old name.
  const entries = (await git(project, ['status', '--porcelain=v1', '-z', '-uall'])).split('\0');
  const files: { code: string; path: string }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const l = entries[i];
    if (!l) continue;
    const code = l.slice(0, 2);
    // The R or C is in the first column for a staged rename, the second for one only in the worktree.
    if (/[RC]/.test(code)) files.push({ code, path: `${entries[++i]} -> ${l.slice(3)}` });
    else files.push({ code, path: l.slice(3) });
  }
  const log = await git(project, ['log', '-8', '--pretty=format:%h%x09%s%x09%cr']).catch(() => '');
  const commits = log
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [hash, subject, when] = l.split('\t');
      return { hash, subject, when };
    });
  return { repo: true as const, branch, files, commits };
}
