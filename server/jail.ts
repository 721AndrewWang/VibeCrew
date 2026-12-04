// The jail the project's own code runs in when Crew starts it outside a bot's sandbox: the dev
// server, the Tests and Problems tabs' runs, a bot's background jobs when it isn't sandboxed.
// Bots edit that code, and hot reload runs an edit as soon as it is saved, so whatever Crew starts
// can't be trusted with the user's credentials. bubblewrap leaves the whole filesystem as it is
// but puts an empty folder over each credential folder (~/.ssh, ~/.aws, ~/.gnupg…), /dev/null
// over each credential file (~/.netrc, ~/.git-credentials…) and over Crew's own secrets, and an
// empty folder over the SSH agent's socket, so a key it holds can't be used either. The network is
// left alone (a dev server needs it); what reaches the user's servers is gone. Where bubblewrap
// can't run (macOS, or a kernel without user namespaces) the code runs as before; the Settings'
// sandbox status says so (jailAvailable).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA, HOME_DIR } from './config';
import { CREDENTIAL_PATHS } from './guard';
import { logger } from './log';
import { findTrustedBin } from './sandbox';

const log = logger('jail');

/** Variables that point at an agent holding keys, the session bus (and its keyring), or the desktop: gone from the jail's environment. */
export const AGENT_VARS = ['SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GPG_AGENT_INFO', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY'];

/** Crew's own connection to its model, which project code never gets (it would pay for, or reach, Crew's model). */
export const crewModelVars = (env: NodeJS.ProcessEnv = process.env) => Object.keys(env).filter((k) => /^(ANTHROPIC_|CLAUDE_CODE_)/.test(k));

const kind = (p: string): 'dir' | 'file' | null => {
  try {
    const st = fs.statSync(p);
    return st.isDirectory() ? 'dir' : 'file';
  } catch {
    return null;
  }
};

/**
 * bubblewrap's arguments for `command`: the filesystem as it is, the credential paths under `home`
 * and `secretFiles` hidden (only those that exist: bwrap can't mount over a missing path), and the
 * SSH agent's folder hidden when `env` names one. Pure, apart from looking at what exists.
 */
/** Other programs' stores of secrets in a home folder: keyrings, browser profiles (cookies), editors' and Claude's tokens. */
const STORES = [
  '.local/share/keyrings',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  '.mozilla',
  '.config/Code',
  '.config/Cursor',
  '.vscode-server',
  '.config/rclone',
  '.config/1Password',
  '.thunderbird',
  '.claude.json',
  '.config/Crew',
  '.config/Claude',
];

/**
 * What comes back of the home folder (read and write): the tools the project's code runs with,
 * and their caches. Everything else of home is gone (an allowlist: every list of what to hide has
 * missed a store of tokens somewhere).
 */
const TOOLS = [
  '.cache',
  '.npm',
  '.bun',
  '.yarn',
  '.pnpm-store',
  '.local/share/pnpm',
  '.local/state/pnpm',
  '.volta',
  '.nvm',
  '.fnm',
  '.local/share/fnm',
  '.deno',
  '.cargo',
  '.rustup',
  'go',
  '.local/bin',
  '.local/lib',
  '.local/share/uv',
  '.local/share/pipx',
  '.local/share/virtualenvs',
  '.local/share/virtualenv',
  '.local/share/hatch',
  '.local/share/pdm',
  '.local/share/pypoetry',
  '.pyenv',
  '.poetry',
  '.local/share/mise',
  '.asdf',
  '.rbenv',
  '.gem',
  '.bundle',
  '.gradle',
  '.m2',
  '.ivy2',
  '.sbt',
  '.sdkman',
  '.dotnet',
  '.nuget',
  '.conda',
  'miniconda3',
  'anaconda3',
  'miniforge3',
  '.julia',
  '.platformio',
  '.composer',
  '.cabal',
  '.stack',
  '.ghcup',
  '.elan',
  '.opam',
];
/** Tools' settings, read only. Not ~/.npmrc or ~/.docker/config.json: they hold tokens. */
const TOOL_CONFIGS = ['.gitconfig', '.gitignore_global', '.config/git', '.config/pip', '.config/uv', '.config/pnpm', '.condarc', '.yarnrc', '.yarnrc.yml', '.bunfig.toml'];
/** Tokens kept inside a folder that comes back. */
const TOKENS_IN_TOOLS = ['.cache/huggingface/token', '.cache/huggingface/stored_tokens', '.cache/gh', '.local/share/keyrings', '.local/share/uv/credentials', '.local/share/uv/credentials.toml'];

/** Folders of sockets in the temp folder that drive the user's session: a terminal multiplexer's, an ssh agent's, the desktop's. */
const DRIVING = /^(tmux-\d+|ssh-[\w.-]+|\.X11-unix|\.ICE-unix|\.XIM-unix|screen|\.screen)$/;

export interface JailOptions {
  home: string;
  /** The projects (and Crew's worktrees): they come back in full, wherever they are. */
  keep: string[];
  /** Crew's data folder: hidden but for what `keep` names in it (its worktrees). */
  crewHome?: string;
  env: Record<string, string | undefined>;
  /** The user's runtime folder (/run/user/<uid>): every agent's socket, the session bus, the keyring's. */
  runtimeDir?: string;
  /** The desktop's sockets (/tmp/.X11-unix): typing into the user's terminal would undo the rest. */
  x11Dir?: string;
  /** Sockets of a container engine: mounting the home folder into a container would undo the rest. */
  dockerSockets?: string[];
  /** More files to hide: the project's own secrets, for a run that doesn't need them. */
  hide?: string[];
  /** The temp folder, whose sockets (tmux's, an agent's, an app's) are hidden. */
  tmpDir?: string;
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);

export function jailArgs(command: string, opts: JailOptions): string[] {
  const args = ['--dev-bind', '/', '/'];
  // Hidden where it really is: a link's target (bwrap mounts there anyway; a name through a link would
  // fail), and a link to nothing not at all (bwrap would fail the whole run).
  const hide = (p: string) => {
    let t: string;
    try {
      t = fs.realpathSync(p);
    } catch {
      return;
    }
    const k = kind(t);
    if (k === 'dir') args.push('--tmpfs', t);
    else if (k === 'file') args.push('--ro-bind', '/dev/null', t);
  };
  /** The sockets and socket folders right in a folder (the temp folder, ~/.cache): every one that could drive something. */
  const sockets = (dir: string, folders: RegExp | null) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).slice(0, 5000);
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isSocket()) hide(p);
      else if (folders && e.isDirectory() && folders.test(e.name)) args.push('--tmpfs', p);
    }
  };
  // The home folder: gone, then the tools, their settings and the projects come back.
  const home = kind(opts.home) === 'dir' ? opts.home : null;
  const back: string[] = [];
  const bring = (how: '--bind' | '--ro-bind', p: string) => {
    args.push(how, p, p);
    back.push(p);
  };
  if (home) {
    args.push('--tmpfs', home);
    for (const rel of TOOLS) {
      const p = path.join(home, rel);
      if (kind(p) === 'dir') bring('--bind', p);
    }
    for (const rel of TOOL_CONFIGS) {
      const p = path.join(home, rel);
      if (kind(p)) bring('--ro-bind', p);
    }
    for (const p of opts.keep) if (within(p, home) && p !== home && kind(p) === 'dir') bring('--bind', p);
  }
  // What the jail shows: outside home, or come back in it.
  const shown = (p: string) => !home || !within(p, home) || back.some((b) => within(p, b));
  for (const rel of [...CREDENTIAL_PATHS, ...STORES, ...TOKENS_IN_TOOLS]) {
    const p = path.join(opts.home, rel);
    if (shown(p)) hide(p);
  }
  // Crew's data (its settings and their backups hold tokens): hidden but for its worktrees.
  if (opts.crewHome && kind(opts.crewHome) === 'dir' && shown(opts.crewHome)) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(opts.crewHome);
    } catch {
      /* unreadable: nothing to hide */
    }
    for (const name of names) {
      const p = path.join(opts.crewHome, name);
      if (!opts.keep.some((k) => within(k, p))) hide(p);
    }
  }
  for (const f of [...(opts.dockerSockets ?? []), ...(opts.hide ?? [])]) hide(f);
  if (opts.tmpDir) sockets(opts.tmpDir, DRIVING);
  if (home && shown(path.join(home, '.cache'))) sockets(path.join(home, '.cache'), null);
  for (const d of [opts.runtimeDir, opts.x11Dir]) if (d && kind(d) === 'dir') args.push('--tmpfs', d);
  // The agent's socket lives in a folder of its own (/tmp/ssh-XXXX): that folder goes.
  const sock = opts.env.SSH_AUTH_SOCK;
  if (sock && path.isAbsolute(sock)) {
    const dir = path.dirname(sock);
    const shared = [os.tmpdir(), '/tmp', opts.home, path.dirname(opts.home), '/'].includes(dir) || (opts.runtimeDir !== undefined && within(dir, opts.runtimeDir));
    if (!shared && kind(dir) === 'dir') args.push('--tmpfs', dir);
    else if (kind(sock) && !(opts.runtimeDir && within(sock, opts.runtimeDir))) args.push('--ro-bind', '/dev/null', sock);
  }
  // Not --die-with-parent: a job outlives a crash of Crew, which stops it on restart (ADR 105); its process group reaches the jail too.
  args.push('--', 'bash', '-c', command);
  return args;
}

let available: string | null | undefined;

/** The bubblewrap the jail runs with, when it works here (checked once); null when it doesn't. */
export function jailBin(): string | null {
  if (available !== undefined) return available;
  const bwrap = findTrustedBin('bwrap');
  available = null;
  if (bwrap) {
    const r = spawnSync(bwrap, ['--dev-bind', '/', '/', '--tmpfs', os.tmpdir(), '--', 'true'], { stdio: 'ignore', timeout: 5000 });
    if (r.status === 0) available = bwrap;
    // A probe cut off (a busy machine) says nothing: asked again next time.
    else if (r.error) available = undefined;
    else log.warn("bubblewrap can't run here: the project's code Crew starts reaches the user's credentials");
  }
  return available ?? null;
}

const DOCKER_SOCKETS = () => [
  '/run/docker.sock',
  '/var/run/docker.sock',
  '/run/podman/podman.sock',
  path.join(os.homedir(), '.docker', 'run', 'docker.sock'),
  path.join(os.homedir(), '.docker', 'desktop', 'docker.sock'),
];

/** The folders that come back in the jail besides the command's own: the projects (set at startup, server/index). */
let roots: () => string[] = () => [];
export function setJailRoots(fn: () => string[]) {
  roots = fn;
}

/** How Crew starts `command` in `cwd` as the project's code: in the jail when it can, else in bash as before. `hide`: more files it may not see. */
export function jailed(command: string, cwd: string, env: Record<string, string | undefined>, hide: string[] = []): { file: string; args: string[] } {
  const bwrap = jailBin();
  if (!bwrap) return { file: 'bash', args: ['-c', command] };
  const uid = process.getuid?.();
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return '';
    }
  };
  return {
    file: bwrap,
    args: jailArgs(command, {
      home: os.homedir(),
      // CREW_JAIL_KEEP: more folders, set by whoever starts Crew (Crew strips CREW_* from what it starts).
      keep: [...new Set([cwd, DATA.worktrees, ...roots(), ...(process.env.CREW_JAIL_KEEP ?? '').split(':').filter(Boolean)].map((p) => path.resolve(p)))],
      crewHome: HOME_DIR,
      env,
      runtimeDir: uid === undefined ? undefined : `/run/user/${uid}`,
      x11Dir: '/tmp/.X11-unix',
      tmpDir: '/tmp',
      // Through a link (/var/run is /run): bwrap mounts on the real path.
      dockerSockets: [...new Set(DOCKER_SOCKETS().map(real).filter(Boolean))],
      hide,
    }),
  };
}

/** Whether the project's code Crew starts runs in the jail here (for the sandbox status). */
export const jailAvailable = () => jailBin() !== null;
