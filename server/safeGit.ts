// Every git command Crew itself runs on a project's repository goes through here. Crew runs git
// outside any sandbox, while bots can write any file in the project, .git/ included, so the
// repository is untrusted input: its config and attributes can name programs for git to run (an
// fsmonitor, hooks, a filter, a textconv or external diff, a merge driver, a signing program), its
// files can be FIFOs that block git forever, and its .git can point at another repository of the
// user's whose contents would then show up in Crew's diffs. So each call:
//
// - finds the repository itself and refuses one that leads outside the folder: a .git, commondir,
//   object store, alternates or config file (included ones too) elsewhere, or any symlink in the
//   git dir that leaves it (unless git's own backlink shows a linked worktree or a submodule);
//   then pins GIT_DIR, GIT_COMMON_DIR and GIT_WORK_TREE, so neither a later rewrite of .git nor
//   core.worktree can move them;
// - refuses a repository whose own config (.git/config, config.worktree, what they include) sets
//   anything not known to be harmless (SAFE_LOCAL), or a conditional include: git and its helpers
//   keep adding settings that run a program, read a file or reach a host, so this is an allow list;
// - overrides, on the command line (which beats the repository's config), every setting that runs
//   a program or picks a key: fixed ones always (fsmonitor, hooks, external diff, submodule diffs,
//   rerere, signature checks, auto gc), and each driver, program or signing setting the
//   repository's own config sets (RISKY_LOCAL), with the value from the user's own (global/system)
//   config or a harmless default. A filter the user set up globally (git-lfs) keeps working;
// - passes --no-ext-diff --no-textconv --submodule=short to diffs, so their output is git's own;
// - gets an environment without the server's own GIT_* locations, with no pager, editor, prompt
//   or LFS download; no transport at all unless the caller needs the network (a push or fetch the
//   user approved), and then only git's own (https, http, ssh, git, a local path); and a timeout
//   that kills git's process group.
//
// Left open, on purpose or for lack of a cheap fix: a bot rewriting .git/config, or planting a
// symlink, in the milliseconds between the checks and the command; a submodule whose .git points
// at another repository (its HEAD's hash shows in a diff); a partial clone's lazy fetch (refused:
// it would reach the network); the upload-pack of a fetch from the repository itself, which git
// starts without these pins. Repository hooks never run, the user's Commit button included; a
// repository's own filters, textconv, merge drivers and signing settings don't either: a filtered
// file makes git fail with a note saying so rather than being stored unconverted, a conflict is
// left with git's own markers, and LFS files are checked out as pointers.

import { type ExecFileException, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEnv } from './config';

/** How long a git command may run before it is killed. */
export const GIT_TIMEOUT_MS = 30_000;
const LISTING_TIMEOUT_MS = 10_000;
const MAX_BUFFER = 20 * 1024 * 1024;

export interface GitOptions {
  timeout?: number;
  maxBuffer?: number;
  /** The command reaches a remote (a push or fetch the user approved): protocols are not blocked. Callers check the repository's risky settings themselves (drafts.ts). */
  network?: boolean;
}

/** git was not run: the repository leads outside its folder. Carries `stderr` like git's own errors. */
export class GitRefused extends Error {
  stderr: string;
  constructor(message: string) {
    super(message);
    this.stderr = message;
  }
}

// ---------------------------------------------------------------- where the repository is

interface Location {
  gitDir: string;
  commonDir: string;
  workTree: string;
  /** What the repository's own files (config and what it includes, objects, links) must stay inside. */
  root: string;
}

const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function real(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/** A small regular file's text (never a FIFO or device: those would block). */
function smallText(p: string, max = 64 * 1024): string | null {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** core.worktree in a git config file, read without git (no includes): a submodule's backlink. */
function coreWorktree(configFile: string): string | null {
  const text = smallText(configFile);
  if (text === null) return null;
  let section = '';
  let found: string | null = null;
  for (const line of text.split('\n')) {
    const head = line.match(/^\s*\[\s*([A-Za-z0-9.-]+)\s*\]/);
    if (head) section = head[1].toLowerCase();
    else if (section === 'core') {
      const kv = line.match(/^\s*worktree\s*=\s*(.*?)\s*$/i);
      if (kv) found = kv[1].replace(/^"(.*)"$/, '$1');
    }
  }
  return found;
}

const outside = (what: string, dir: string) =>
  new GitRefused(`Crew did not run git in ${dir}: ${what} points outside the folder, at another repository. A bot may have planted it; check it before using git there.`);

/** The object stores a common dir reads: its own, and its alternates (recursively), all inside `root`. */
function checkObjects(commonDir: string, root: string, dir: string) {
  const seen = new Set<string>();
  const visit = (objects: string, depth: number) => {
    const o = real(objects);
    if (!o) return;
    // The repository's own store stays in its git dir; one it borrows from (inside the folder) is checked like it.
    if (!inside(depth === 0 ? commonDir : root, o)) throw outside('its object store', dir);
    if (depth > 0) checkTree([o], [o], dir);
    if (seen.has(o) || depth > 5) return;
    seen.add(o);
    const alternates = smallText(path.join(o, 'info', 'alternates'));
    if (alternates === null) {
      if (fs.existsSync(path.join(o, 'info', 'alternates'))) throw outside('objects/info/alternates', dir);
      return;
    }
    for (const l of alternates.split('\n')) {
      // As git reads it: only an empty line or a # in the first column is skipped, and spaces are part of the path.
      if (!l || l.startsWith('#')) continue;
      // git un-escapes a C-quoted line (\057 is /); Crew doesn't try to read one, nor one with spaces or a CR around it.
      if (l.startsWith('"') || l !== l.trim()) throw outside('objects/info/alternates', dir);
      const alt = real(path.resolve(o, l));
      if (!alt || !inside(root, alt)) throw outside('objects/info/alternates', dir);
      visit(alt, depth + 1);
    }
  };
  visit(path.join(commonDir, 'objects'), 0);
}

/** Deeper than any folder git makes (refs/heads/a/b/… included): past it, the scan refuses rather than stops. */
const MAX_DEPTH = 40;
/** The scan holds the server while it runs: a .git a bot stuffed with files or links is refused, not walked for seconds. */
const MAX_ENTRIES = 100_000;
const MAX_LINKS = 1_000;

/**
 * Every symlink under these folders must resolve inside one of `within` (the git dir and common dir
 * themselves, not the work tree, whose own links are never looked at): git reads through them
 * (another repository's refs, packs or index would show its files) and writes through them (a
 * reflog appends to whatever logs/HEAD points at, worktree prune empties a worktrees/<name>).
 * hooks/ is not looked into: hooks never run.
 */
function checkTree(dirs: string[], within: string[], dir: string) {
  const seen = new Set<string>();
  let count = 0;
  let links = 0;
  const tooMany = () =>
    new GitRefused(
      `Crew did not run git in ${dir}: its .git holds too many files or links to check quickly (over ${MAX_ENTRIES} entries or ${MAX_LINKS} links). A bot may have filled it; check it before using git there.`,
    );
  const scan = (d: string, depth: number) => {
    if (depth > MAX_DEPTH) throw outside(`a folder nested ${MAX_DEPTH} deep in ${path.basename(dirs[0])}`, dir);
    if (seen.has(d)) return;
    seen.add(d);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    count += entries.length;
    if (count > MAX_ENTRIES) throw tooMany();
    // git-lfs's store (lfs/objects/xx/yy/<oid>): its folders are checked, not each object in them.
    const lfsLeaf = /(^|\/)lfs\/objects\/[^/]+$/.test(path.relative(dirs[0], d).split(path.sep).join('/'));
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (depth === 0 && e.name === 'hooks') continue;
      if (e.isSymbolicLink()) {
        if (++links > MAX_LINKS) throw tooMany();
        const r = real(p);
        if (!r || !within.some((w) => inside(w, r))) throw outside(path.relative(path.dirname(dirs[0]), p) || p, dir);
      } else if (e.isDirectory() && !lfsLeaf) scan(p, depth + 1);
    }
  };
  for (const d of dirs) scan(d, 0);
}

/**
 * The repository git would use from `dir`, checked: its git dir (and common dir, object store and
 * alternates) inside the folder that holds .git, or a linked worktree's or submodule's git dir that
 * links back to it. Null when there is no repository; throws GitRefused when it leads elsewhere.
 */
export function locateRepo(dir: string, opts: { here?: boolean } = {}): Location | null {
  let d = real(dir);
  if (!d) return null;
  for (;;) {
    const entry = path.join(d, '.git');
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(entry);
    } catch {
      /* none here */
    }
    if (st) return checkEntry(d, entry, st, dir);
    const up = path.dirname(d);
    if (opts.here || up === d) return null;
    d = up;
  }
}

function checkEntry(top: string, entry: string, st: fs.Stats, dir: string): Location {
  let gitDir: string | null;
  let linked = false;
  if (st.isFile()) {
    const m = (smallText(entry, 4096) || '').match(/^gitdir:\s*(.*?)\s*$/m);
    if (!m) throw new GitRefused(`Crew did not run git in ${dir}: its .git file can't be read.`);
    gitDir = real(path.resolve(top, m[1]));
    if (!gitDir) throw new GitRefused(`Crew did not run git in ${dir}: its .git file points at ${m[1]}, which is not there.`);
    if (!inside(top, gitDir)) {
      // A linked worktree's git dir names the .git file that points at it; a submodule's names its work tree.
      const back = smallText(path.join(gitDir, 'gitdir'), 4096);
      const wt = coreWorktree(path.join(gitDir, 'config'));
      linked = (back !== null && real(path.resolve(gitDir, back.trim())) === real(entry)) || (wt !== null && real(path.resolve(gitDir, wt)) === top);
      if (!linked) throw outside('its .git file', dir);
    }
  } else {
    gitDir = real(entry);
    if (!gitDir || !fs.statSync(gitDir).isDirectory()) throw new GitRefused(`Crew did not run git in ${dir}: its .git can't be read.`);
    if (!inside(top, gitDir)) throw outside('its .git link', dir);
  }
  let commonDir = gitDir;
  const common = smallText(path.join(gitDir, 'commondir'), 4096);
  if (common !== null) {
    const c = real(path.resolve(gitDir, common.trim()));
    if (!c) throw new GitRefused(`Crew did not run git in ${dir}: its commondir can't be read.`);
    // A linked worktree's git dir is <common dir>/worktrees/<name>, and that git dir may itself sit in
    // a folder bots write to (a workspace of a project): its commondir must lead back to its own parent.
    if (linked ? path.dirname(gitDir) !== path.join(c, 'worktrees') : !inside(top, c)) throw outside('.git/commondir', dir);
    commonDir = c;
  } else if (fs.existsSync(path.join(gitDir, 'commondir'))) throw outside('.git/commondir', dir);
  // What the object store, refs and links must stay in: this folder, or a linked worktree's main repository.
  const root = !linked ? top : path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
  checkObjects(commonDir, root, dir);
  checkTree([gitDir, commonDir], [gitDir, commonDir], dir);
  return { gitDir, commonDir, workTree: top, root };
}

// ---------------------------------------------------------------- configuration

/** Settings that always hold for Crew's git, whatever the repository says. */
const FIXED: [string, string][] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['safe.bareRepository', 'explicit'],
  ['diff.external', ''],
  // A submodule's diff in the superproject's: never a child git reading the submodule's own config.
  ['diff.submodule', 'short'],
  ['diff.ignoreSubmodules', 'dirty'],
  // A recorded resolution is read from (and written to) .git/rr-cache: never reused or recorded.
  ['rerere.enabled', 'false'],
  ['rerere.autoUpdate', 'false'],
  ['submodule.recurse', 'false'],
  ['status.submoduleSummary', 'false'],
  ['log.showSignature', 'false'],
  ['merge.verifySignatures', 'false'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
];

/** No transport at all, for the commands that never need one (a lazy fetch of a partial clone included). */
const OFFLINE: [string, string][] = ['', 'file.', 'git.', 'ssh.', 'http.', 'https.', 'ext.'].map((p) => [`protocol.${p}allow`, 'never']);

/**
 * With the network: git's own transports only (a local path runs git's own upload-pack or
 * receive-pack; the callers refuse a repository that renames those), never an ext:: command or a
 * remote helper a repository names (remote.<name>.vcs).
 */
const ONLINE: [string, string][] = [
  // A push sends what the draft names, not also the tags a bot made on the way.
  ['push.followTags', 'false'],
  ['protocol.allow', 'never'],
  ['protocol.ext.allow', 'never'],
  ...['https', 'http', 'ssh', 'git', 'file'].map((p): [string, string] => [`protocol.${p}.allow`, 'always']),
];

/** Keys (as `git config --list` prints them: section and name lower-case) that name a program or a file git reads. */
const RISKY_LOCAL =
  /^(filter\..+\.(clean|smudge|process|required)|diff\..+\.(textconv|command)|diff\.external|merge\..+\.driver|gpg\.program|gpg\.[^.]+\.program|gpg\.ssh\.defaultkeycommand|gpg\.format|user\.signingkey|(commit|tag)\.gpgsign|core\.(attributesfile|excludesfile|sshcommand|askpass|gitproxy|alternaterefscommand|sharedrepository)|remote\..+\.vcs|init\.templatedir|hook\..+\.command)$/;

/**
 * Keys the repository's own config may set without Crew refusing to run git there: ones that run
 * nothing, read no path and reach nothing (core.* that does is pinned, or beaten by the
 * environment), plus RISKY_LOCAL, which is pinned. Anything else, and git or git-lfs may run a
 * program, read a file or reach a host for it (http.cookieFile, mailmap.file, lfs.customtransfer.*,
 * remote.<name>.uploadpack…): new settings keep appearing, so the list says what is known harmless.
 */
const SAFE_LOCAL = new RegExp(
  `^(${[
    'core\\..+',
    'remote\\.[^.].*\\.(url|pushurl|fetch|push|tagopt|prune|prunetags|mirror|skipdefaultupdate|skipfetchall|promisor|partialclonefilter|gh-resolved)',
    // Any branch setting: git's own (remote, merge, rebase, description, mergeoptions) run nothing,
    // and editors keep their own data there (VS Code's vscode-merge-base, GitLens' gk-merge-base…).
    'branch\\..+\\.[a-z0-9-]+',
    'user\\.(name|email)',
    'extensions\\..+',
    'submodule\\..+\\.(url|active|branch|ignore|shallow|fetchrecursesubmodules)',
    'lfs\\.repositoryformatversion',
    // What git-lfs records per server (lfs."<url>".locksverify, .access): flags, never a program, path or host.
    'lfs\\.[a-z][a-z0-9+.-]*://.+\\.(locksverify|access)',
    'maintenance\\.strategy',
    'diff\\..+\\.binary',
    'diff\\.(renames|algorithm|indentheuristic|colormoved|mnemonicprefix)',
    'merge\\.(conflictstyle|ff|renames|log)',
    '(color|advice|gui|i18n)\\..+',
    'pull\\.(rebase|ff)',
    'push\\.(default|autosetupremote|followtags)',
    'rebase\\.(autosquash|autostash|updaterefs)',
    'fetch\\.(prune|prunetags|writecommitgraph)',
    'status\\.(showuntrackedfiles|short|branch|relativepaths)',
    'log\\.(date|decorate|abbrevcommit|follow)',
    'commit\\.(verbose|cleanup|status)',
    'init\\.defaultbranch',
    'gc\\.(auto|autodetach|reflogexpire|reflogexpireunreachable|pruneexpire)',
    'rerere\\.(enabled|autoupdate)',
    '(feature\\.manyfiles|index\\.(version|skiphash|threads)|pack\\.threads|protocol\\.version)',
    'include\\.path',
  ].join('|')})$`,
);

/** Keys every call pins (FIXED, both transport lists): harmless whatever the repository sets them to. */
const PINNED = new Set([...FIXED, ...OFFLINE, ...ONLINE].map(([k]) => k.toLowerCase()));

/** git's own three-way text merge, as a merge driver: conflict markers in %A and a non-zero exit on a conflict. */
const TEXT_MERGE = 'git merge-file --marker-size=%L %A %O %B';

function xdgGit(name: string): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'git', name);
}

/** What a risky key falls back to when the user's own config does not set it: git's default, or nothing. */
function fallback(key: string, trusted: Map<string, string>): string {
  if (key.endsWith('.required')) return 'true';
  // Signing follows the user's own settings: never a key or format the repository picks.
  if (key.endsWith('.gpgsign')) return 'false';
  if (key === 'core.sharedrepository') return 'umask';
  if (key === 'gpg.format') return 'openpgp';
  // An empty textconv is run as a program named ''; cat is the identity (and diff/show/log pass --no-textconv anyway).
  if (key.endsWith('.textconv')) return 'cat';
  // An empty driver leaves "ours" without markers, which would read as resolved.
  if (key.startsWith('merge.')) return TEXT_MERGE;
  if (key === 'gpg.program' || key === 'gpg.openpgp.program') return trusted.get('gpg.program') || 'gpg';
  if (key === 'gpg.ssh.program') return 'ssh-keygen';
  if (key === 'gpg.x509.program') return 'gpgsm';
  if (key === 'core.excludesfile') return xdgGit('ignore');
  if (key === 'core.attributesfile') return xdgGit('attributes');
  return '';
}

export interface Overrides {
  pairs: [string, string][];
  /** Filters the repository's own config sets that Crew turned off: git now refuses to convert those files rather than store them unfiltered. */
  filters: string[];
}

/**
 * Overrides for the risky keys the repository's own config sets, from `git config --list
 * --show-scope --show-origin -z` run in `cwd`. Throws GitRefused when the repository's config
 * comes from a file outside `root` (an include of another repository's config would show its
 * remotes' credentials) or has a conditional include.
 */
export function repoOverrides(listing: string, root: string, cwd: string): Overrides {
  const parts = listing.split('\0');
  const trusted = new Map<string, string>();
  const local = new Set<string>();
  const unknown = new Set<string>();
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const scope = parts[i];
    const origin = parts[i + 1];
    const nl = parts[i + 2].indexOf('\n');
    const key = nl < 0 ? parts[i + 2] : parts[i + 2].slice(0, nl);
    const value = nl < 0 ? '' : parts[i + 2].slice(nl + 1);
    const repoScope = scope !== 'system' && scope !== 'global' && scope !== 'command';
    if (repoScope && origin.startsWith('file:')) {
      const file = real(path.resolve(cwd, origin.slice(5)));
      if (!file || !inside(root, file)) throw outside(`its git config (through ${origin.slice(5)})`, cwd);
    }
    // A conditional include switches on later (another branch, a new worktree's git dir) with keys this listing never saw.
    if (key.startsWith('includeif.') && repoScope)
      throw new GitRefused(
        `Crew did not run git: this repository's own config has a conditional include (${key}), which can switch on settings that run programs. Remove it from .git/config, or move it to your global git config.`,
      );
    if (repoScope && !RISKY_LOCAL.test(key) && !SAFE_LOCAL.test(key) && !PINNED.has(key)) unknown.add(key);
    if (!RISKY_LOCAL.test(key)) continue;
    if (!repoScope) {
      if (scope !== 'command') trusted.set(key, value);
    } else local.add(key);
  }
  if (unknown.size) {
    const keys = [...unknown];
    throw new GitRefused(
      `Crew did not run git here: this repository's own config (.git/config) sets ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ` and ${keys.length - 5} more` : ''}, which Crew does not know to be harmless (a bot could have set ${keys.length > 1 ? 'them' : 'it'} to make git run a program or read another file). If you set ${keys.length > 1 ? 'them' : 'it'}, move ${keys.length > 1 ? 'them' : 'it'} to your global git config; otherwise remove ${keys.length > 1 ? 'them' : 'it'}:\n${keys
        .slice(0, 5)
        .map((k) => `git config --local --unset-all ${k}`)
        .join('\n')}`,
    );
  }
  const pairs: [string, string][] = [];
  const filters = new Set<string>();
  for (const k of local) {
    if (trusted.has(k)) pairs.push([k, trusted.get(k) as string]);
    else {
      pairs.push([k, fallback(k, trusted)]);
      // A filter without its program: git must fail on those files, never store or check them out unconverted (git-crypt would commit plaintext).
      const m = k.match(/^filter\.(.+)\.(clean|smudge|process)$/);
      if (m) filters.add(m[1]);
    }
  }
  for (const f of filters) pairs.push([`filter.${f}.required`, 'true']);
  return { pairs, filters: [...filters] };
}

/** Commands that run no filter, driver, diff or signing program: no need to look at the repository's config first. */
const INERT = new Set(['rev-parse', 'symbolic-ref', 'rev-list', 'merge-base', 'var', 'config']);

/** Commands that write the index, the work tree or history: slow on a big repository, and a kill leaves index.lock behind. */
const WRITES = new Set(['add', 'commit', 'commit-tree', 'merge', 'worktree', 'stash', 'checkout', 'reset', 'apply', 'fetch', 'push', 'init', 'clone']);
const WRITE_TIMEOUT_MS = 10 * 60_000;
/** The blocking variant stops the whole server while it runs. */
const SYNC_TIMEOUT_MS = 5_000;

/** Where the subcommand is in `args`, after git's own options (`-c k=v` pairs and flags). */
function subcommandAt(args: string[]): number {
  let i = 0;
  while (i < args.length && args[i].startsWith('-') && args[i] !== '--version') i += args[i] === '-c' || args[i] === '-C' ? 2 : 1;
  return i;
}

/** The arguments with what a subcommand needs added: diffs as git makes them (no external diff or textconv), no look inside a submodule's work tree. */
function withFlags(args: string[]): string[] {
  const at = subcommandAt(args);
  const sub = args[at];
  const extra =
    sub === 'diff'
      ? ['--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=dirty']
      : sub === 'show' || sub === 'log'
        ? ['--no-ext-diff', '--no-textconv', '--submodule=short']
        : sub === 'status'
          ? ['--ignore-submodules=dirty']
          : [];
  return extra.length ? [...args.slice(0, at + 1), ...extra, ...args.slice(at + 1)] : args;
}

const NETWORK_VARS = /^GIT_(SSH|SSH_COMMAND|SSH_VARIANT|SSL_CAINFO|SSL_CAPATH|SSL_CERT|SSL_KEY|HTTP_[A-Z_]+|PROXY_[A-Z_]+|CURL_[A-Z_]+)$/;
const KEEP_VARS = /^GIT_(CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM|AUTHOR_(NAME|EMAIL|DATE)|COMMITTER_(NAME|EMAIL|DATE))$/;

/** The server's environment without its own GIT_* (a GIT_DIR from wherever Crew was started included), plus ours. */
function baseEnv(opts: GitOptions, loc: Location | null, pairs: [string, string][]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(cleanEnv())) {
    if (k.startsWith('GIT_') && !KEEP_VARS.test(k) && !(opts.network && NETWORK_VARS.test(k))) continue;
    env[k] = v;
  }
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_PAGER: 'cat', PAGER: 'cat', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' });
  if (!opts.network) env.GIT_NO_LAZY_FETCH = '1';
  // git-lfs's smudge downloads, from a URL .lfsconfig (a file bots write) can name, with the user's credentials.
  env.GIT_LFS_SKIP_SMUDGE = '1';
  if (loc) Object.assign(env, { GIT_DIR: loc.gitDir, GIT_COMMON_DIR: loc.commonDir, GIT_WORK_TREE: loc.workTree });
  // Later pairs win: the repository's pins after the fixed ones.
  const all = [...FIXED, ...(opts.network ? ONLINE : OFFLINE), ...pairs];
  all.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  env.GIT_CONFIG_COUNT = String(all.length);
  return env;
}

const LISTING = ['config', '--list', '--show-scope', '--show-origin', '-z'];

interface Plan {
  args: string[];
  sub: string;
  location: Location | null;
  needsListing: boolean;
  /** Pairs this command needs on top of the repository's. */
  extra: [string, string][];
}

function plan(dir: string, args: string[]): Plan {
  const sub = args[subcommandAt(args)] || '';
  if (sub === '--version' || sub === 'version') return { args, sub, location: null, needsListing: false, extra: [] };
  // init makes (or re-makes) the repository here: git must not be pointed anywhere, but a repository
  // around it that leads outside still refuses (Crew's commit button inits when there is "no repository").
  if (sub === 'init') {
    locateRepo(dir);
    return { args, sub, location: null, needsListing: true, extra: [] };
  }
  const p: Plan = { args: withFlags(args), sub, location: locateRepo(dir), needsListing: !INERT.has(sub), extra: [] };
  // A fetch from the repository itself (a workspace merge into a base branch that is not checked out) reads nothing else.
  const positional = args.slice(subcommandAt(args) + 1).filter((a) => !a.startsWith('-'));
  if (sub === 'fetch' && positional[0] === '.') p.extra.push(['protocol.file.allow', 'always']);
  return p;
}

const timeoutOf = (p: Plan, opts: GitOptions) => opts.timeout ?? (WRITES.has(p.sub) ? WRITE_TIMEOUT_MS : GIT_TIMEOUT_MS);
/** Where the repository's own config files must be: its root, or (no repository found, git init) the folder itself. */
const rootOf = (p: Plan, dir: string) => p.location?.root ?? real(dir) ?? dir;
const listingTimeout = (timeout: number) => Math.min(LISTING_TIMEOUT_MS, timeout);

/** Says, in git's error, which of the repository's own filters Crew would not run. */
function explain(e: { message: string; stderr?: string }, o: Overrides) {
  if (!o.filters.length) return;
  const note = `Crew does not run the filter ${o.filters.map((f) => `"${f}"`).join(', ')} that this repository's own config sets (.git/config): a bot could have planted it. Run this git command yourself, or set the filter up in your global git config.`;
  e.stderr = `${e.stderr || ''}${e.stderr ? '\n' : ''}${note}`;
  e.message = `${e.message}\n${note}`;
}

/** What a command runs with: its plan, and the overrides read from the repository's config. */
async function prepare(dir: string, args: string[], opts: GitOptions): Promise<{ p: Plan; o: Overrides; env: Record<string, string>; timeout: number }> {
  const p = plan(dir, args);
  const timeout = timeoutOf(p, opts);
  // Without the listing the repository's drivers can't be overridden: no listing, no command.
  const o = p.needsListing
    ? repoOverrides((await exec(dir, LISTING, baseEnv(opts, p.location, p.extra), listingTimeout(timeout), MAX_BUFFER)).stdout.toString('utf8'), rootOf(p, dir), dir)
    : { pairs: [], filters: [] };
  return { p, o, env: baseEnv(opts, p.location, [...o.pairs, ...p.extra]), timeout };
}

// ---------------------------------------------------------------- running it

/** git in `dir`, hardened; stdout as a Buffer. Rejects like execFile (the error carries stderr). */
export async function gitRaw(dir: string, args: string[], opts: GitOptions = {}): Promise<{ stdout: Buffer; stderr: string }> {
  const { p, o, env, timeout } = await prepare(dir, args, opts);
  return exec(dir, p.args, env, timeout, opts.maxBuffer ?? MAX_BUFFER).catch((e) => {
    explain(e, o);
    throw e;
  });
}

/** git in `dir`, hardened; stdout as text. */
export async function gitText(dir: string, args: string[], opts: GitOptions = {}): Promise<string> {
  return (await gitRaw(dir, args, opts)).stdout.toString('utf8');
}

/**
 * The environment for a program that runs git itself in `dir` (gh): the same pins, from the same
 * listing, as Crew's own git. Throws GitRefused like the git calls.
 */
export async function gitEnv(dir: string, opts: GitOptions = {}): Promise<Record<string, string>> {
  return (await prepare(dir, ['status'], opts)).env;
}

/** Kills git and whatever it started (its own process group): a program that keeps the output pipe open would hold the call past its timeout. */
function killGroup(child: { pid?: number; kill(signal: NodeJS.Signals): boolean }) {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function exec(cwd: string, args: string[], env: Record<string, string>, timeout: number, maxBuffer: number): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let why = '';
    const stop = (reason: string) => {
      if (!why) why = reason;
      killGroup(child);
    };
    const timer = setTimeout(() => stop(`git ${args[subcommandAt(args)] || ''} was stopped after ${Math.round(timeout / 1000)} s`), timeout);
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > maxBuffer) stop('stdout maxBuffer length exceeded');
      else out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(Object.assign(e, { stderr: '', stdout: '' }));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      let stderr = Buffer.concat(err).toString('utf8');
      if (!why && code === 0) return resolve({ stdout, stderr });
      if (why) stderr = `${stderr}${stderr ? '\n' : ''}${why}`;
      const e = new Error(`Command failed: git ${args.join(' ')}\n${stderr}`) as ExecFileException & { stderr: string; stdout: string };
      Object.assign(e, { code: code ?? undefined, signal, killed: !!why, stderr, stdout: stdout.toString('utf8') });
      reject(e);
    });
  });
}

/** git in `dir`, hardened, blocking the whole server while it runs: only small, quick reads (5 s unless told). Throws on failure. */
export function gitTextSync(dir: string, args: string[], opts: GitOptions = {}): string {
  const p = plan(dir, args);
  const timeout = opts.timeout ?? SYNC_TIMEOUT_MS;
  const run = (argv: string[], env: Record<string, string>, ms: number, maxBuffer: number) =>
    execFileSync('git', argv, { cwd: dir, env, timeout: ms, killSignal: 'SIGKILL', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer });
  const o = p.needsListing ? repoOverrides(run(LISTING, baseEnv(opts, p.location, p.extra), listingTimeout(timeout), MAX_BUFFER), rootOf(p, dir), dir) : { pairs: [], filters: [] };
  try {
    return run(p.args, baseEnv(opts, p.location, [...o.pairs, ...p.extra]), timeout, opts.maxBuffer ?? MAX_BUFFER);
  } catch (e) {
    explain(e as Error, o);
    throw e;
  }
}

/** git with `input` on stdin, hardened; the exit code is returned, not thrown (check-ignore exits 1 when nothing matches). Rejects when it times out. */
export async function gitWithInput(dir: string, args: string[], input: string, opts: GitOptions = {}): Promise<{ code: number; stdout: string }> {
  const { p, env, timeout } = await prepare(dir, args, opts);
  return new Promise((resolve, reject) => {
    const child = spawn('git', p.args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    let stdout = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      killGroup(child);
    }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (stdout += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) reject(Object.assign(new Error(`git ${p.sub} was stopped after ${Math.round(timeout / 1000)} s`), { stderr: '' }));
      else resolve({ code: code ?? 1, stdout });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
