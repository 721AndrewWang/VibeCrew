// The sandbox's half of ADR 104: the guard reads command text, bubblewrap confines what actually
// runs (scripts included). When the sandbox is on, a session's options also deny reading every
// credential store, deny writing the files that decide what runs later, and unset the model
// connection's variables for commands, so not even the broker's or the gateway's token reaches one.

import fs from 'node:fs';
import path from 'node:path';
import { secretFileName } from './paths';

/** Variables a command never needs: Claude Code keeps them for itself. */
export const MODEL_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

/**
 * Shell start-up files in the home folder (run later, outside Crew), and the files that set the
 * variables of the next login (PATH, LD_PRELOAD, CREW_BWRAP for the next Crew launch).
 */
const HOME_STARTUP = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.gitconfig',
  '.bash_aliases',
  '.config/environment.d',
  '.pam_environment',
  '.xprofile',
  '.xsessionrc',
  '.config/plasma-workspace/env',
];

export interface PolicyInput {
  home: string;
  /** Crew's data folder, and the folder of its settings file. */
  crewHome: string;
  settingsFile: string;
  /** Where chat workspaces and Workers' worktrees live. */
  worktrees: string;
  /** Credential stores relative to home (the guard's CREDENTIAL_PATHS). */
  credentialPaths: string[];
  /** The session's folder. */
  cwd?: string;
  /** The session repository's shared git folder (a worktree's main .git), when known. */
  gitCommonDir?: string;
}

export interface SandboxHardening {
  filesystem: { denyRead: string[]; denyWrite: string[] };
  credentials: { envVars: { name: string; mode: 'deny' }[]; files?: { path: string; mode: 'deny' }[] };
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.venv', 'venv', '__pycache__', 'coverage', 'target', '.cache', '.next', '.nuxt', '.pytest_cache', '.ruff_cache', '.mypy_cache']);
const MAX_ENTRIES = 2000;

const kindOf = (p: string): 'file' | 'dir' | null => {
  try {
    return fs.statSync(p).isDirectory() ? 'dir' : 'file';
  } catch {
    return null;
  }
};

/**
 * The project's secret files (secretFileName: .env, keys, credentials JSON) in its folder and the
 * four levels below it (hidden ones too, not installed packages, builds or caches), as absolute paths: what a session's sandbox makes unreadable, so code a bot
 * runs there gets none of their keys. Not in installed packages or builds.
 */
export function projectSecretFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let d: fs.Dir | undefined;
    try {
      d = fs.opendirSync(dir);
      for (let i = 0; i < MAX_ENTRIES; i++) {
        const e = d.readSync();
        if (!e) break;
        const abs = path.join(dir, e.name);
        // A link to a shared .env counts too, and a folder of them (.env.d) whole.
        const file = e.isFile() || (e.isSymbolicLink() && kindOf(abs) === 'file');
        if ((file || e.isDirectory()) && secretFileName(e.name)) out.push(abs);
        else if (e.isDirectory() && depth < 4 && !SKIP.has(e.name)) walk(abs, depth + 1);
      }
    } catch {
      /* a folder Crew can't read */
    } finally {
      d?.closeSync();
    }
  };
  walk(root, 0);
  return out.slice(0, 200);
}

/** The filesystem and credential rules for a session's sandbox. Pure. */
export function sandboxHardening(p: PolicyInput): SandboxHardening {
  // The page images of previewed documents: any project's pages, so no agent reads them. The backups hold copies of the settings.
  const denyRead = [...p.credentialPaths.map((rel) => path.join(p.home, rel)), p.settingsFile, path.join(p.crewHome, 'doc-previews'), path.join(p.crewHome, 'backups')];
  const denyWrite = new Set<string>();
  // Crew's data: every file and folder in it but the worktrees.
  for (const name of crewEntries(p.crewHome)) {
    const abs = path.join(p.crewHome, name);
    if (abs !== p.worktrees) denyWrite.add(abs);
  }
  for (const f of HOME_STARTUP) denyWrite.add(path.join(p.home, f));
  denyWrite.add(path.join(p.home, '.claude'));
  denyWrite.add(path.join(p.home, '.config', 'git'));
  if (p.cwd) {
    for (const rel of ['.claude', '.mcp.json', '.vscode', '.idea', path.join('.git', 'hooks'), path.join('.git', 'config')]) denyWrite.add(path.join(p.cwd, rel));
  }
  if (p.gitCommonDir) {
    denyWrite.add(path.join(p.gitCommonDir, 'hooks'));
    denyWrite.add(path.join(p.gitCommonDir, 'config'));
  }
  // The project's .env and key files: deny, never mask (a masked value is swapped back in on the way to an allowed host).
  const files = p.cwd ? projectSecretFiles(p.cwd).map((f) => ({ path: f, mode: 'deny' as const })) : [];
  return {
    filesystem: { denyRead: [...new Set(denyRead)], denyWrite: [...denyWrite] },
    credentials: { envVars: MODEL_VARS.map((name) => ({ name, mode: 'deny' as const })), ...(files.length && { files }) },
  };
}

/** What sits in Crew's data folder now, plus what it will hold (so a file made later is covered too). */
function crewEntries(crewHome: string): string[] {
  const known = [
    'settings.json',
    'bots.json',
    'chats.json',
    'projects.json',
    'routines.json',
    'messages',
    'skills',
    'uploads',
    'turns',
    'memory',
    'triggers',
    'workers.json',
    'jobs',
    'watchdog',
    'gateway',
    'drafts.json',
    'audit.jsonl',
    'improvements.json',
    'routing.json',
    'friction.jsonl',
    'update.json',
    'backups',
    'logs',
    'doc-previews',
    'sandbox-bin',
  ];
  let present: string[] = [];
  try {
    present = fs.readdirSync(crewHome);
  } catch {
    /* not there yet */
  }
  return [...new Set([...known, ...present])];
}

/** The shared git folder of the repository at `cwd` (a worktree's main .git), or undefined. */
export function gitCommonDir(cwd: string): string | undefined {
  const dotGit = path.join(cwd, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    // A worktree: ".git" is a file "gitdir: <main>/.git/worktrees/<name>", whose commondir points back.
    const gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1]?.trim();
    if (!gitdir) return undefined;
    const abs = path.resolve(cwd, gitdir);
    const common = fs.readFileSync(path.join(abs, 'commondir'), 'utf8').trim();
    return path.resolve(abs, common);
  } catch {
    return undefined;
  }
}
