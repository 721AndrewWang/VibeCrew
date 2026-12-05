// The jail the project's own code runs in when Crew starts it outside a bot's sandbox: the dev
// server, the Tests and Problems tabs' runs, a bot's background jobs when it isn't sandboxed.
// Bots edit that code, and hot reload runs an edit as soon as it is saved, so whatever Crew starts
// can't be trusted with the user's credentials, nor with writing where the user's own programs
// live. bubblewrap shows it the filesystem read only, with a home folder of its own: the tools come
// back (read only, but for the caches installs fill), credential files and stores don't, and
// neither do the agents' sockets or the session bus. It writes only to the project it runs in (not
// that project's git folder or editor settings), temp folders of its own and caches of its own,
// and it sees no other process. Where pasta is installed it has a network of its own
// (server/jailNet): the internet, but neither this machine's localhost services nor its abstract
// sockets (the desktop's X11 and ICE); elsewhere it shares this machine's network, and Settings
// says so. Crew's own API wants its access token either way (security.ts). What reaches the user's
// servers is gone. Where bubblewrap can't run (macOS, or a kernel without user namespaces)
// the code runs as the user, as before; the Settings' sandbox status says so (jailAvailable).
// Crew doesn't refuse to run it then: where the jail can't run, neither can a bot's own sandbox
// on Linux, so the bot's own commands could do the same; on macOS refusing would end dev servers.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA, HOME_DIR } from './config';
import { codexAuthFile } from './engines/codex/home';
import { CREDENTIAL_PATHS } from './guard';
import { gitCommonDir } from './hardening/sandboxPolicy';
import { type NetTools, probeNet } from './jailNet';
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
 * What comes back of the home folder, and how. Everything else of home is gone (an allowlist: every
 * list of what to hide has missed a store of tokens somewhere). A folder whose programs the user
 * runs later with their own credentials comes back read only: toolchains, their shims and `bin`
 * folders, user-installed packages. The stores installs fill ('rw') are writable, but they are the
 * jail's own (`cacheHome`), never the user's: a cache holds code the user's own installs and
 * builds run later (a crate's build.rs, a wheel, node-gyp's headers), so one the jail filled would
 * run it outside the jail. 'tmp': an empty folder of the jail's own, gone when it ends (npx's
 * programs). Parents before what overrides them inside.
 */
const TOOLS: [string, 'ro' | 'rw' | 'tmp'][] = [
  ['.npm', 'rw'],
  ['.npm/_npx', 'tmp'],
  ['.pnpm-store', 'rw'],
  ['.local/share/pnpm', 'ro'],
  ['.local/share/pnpm/store', 'rw'],
  ['.local/state/pnpm', 'rw'],
  ['.yarn', 'ro'],
  ['.yarn/berry', 'rw'],
  ['.bun', 'ro'],
  ['.bun/install/cache', 'rw'],
  ['.volta', 'ro'],
  ['.volta/tmp', 'rw'],
  ['.volta/log', 'rw'],
  ['.nvm', 'ro'],
  ['.fnm', 'ro'],
  ['.local/share/fnm', 'ro'],
  ['.deno', 'ro'],
  ['.cargo', 'ro'],
  ['.cargo/registry', 'rw'],
  ['.cargo/git', 'rw'],
  ['.rustup', 'ro'],
  ['go', 'ro'],
  ['go/pkg/mod', 'rw'],
  ['.local/bin', 'ro'],
  ['.local/lib', 'ro'],
  ['.local/share/uv', 'ro'],
  ['.local/share/pipx', 'ro'],
  ['.local/share/virtualenvs', 'ro'],
  ['.local/share/virtualenv', 'ro'],
  ['.local/share/hatch', 'ro'],
  ['.local/share/pdm', 'ro'],
  ['.local/share/pypoetry', 'ro'],
  ['.pyenv', 'ro'],
  ['.poetry', 'ro'],
  ['.local/share/mise', 'ro'],
  ['.asdf', 'ro'],
  ['.rbenv', 'ro'],
  ['.gem', 'ro'],
  ['.bundle', 'ro'],
  ['.bundle/cache', 'rw'],
  ['.gradle', 'rw'],
  ['.m2', 'ro'],
  ['.m2/repository', 'rw'],
  ['.ivy2', 'ro'],
  ['.ivy2/cache', 'rw'],
  ['.sbt', 'ro'],
  ['.sdkman', 'ro'],
  ['.dotnet', 'ro'],
  ['.nuget', 'ro'],
  ['.nuget/packages', 'rw'],
  ['.conda', 'ro'],
  ['miniconda3', 'ro'],
  ['anaconda3', 'ro'],
  ['miniforge3', 'ro'],
  ['.julia', 'ro'],
  ['.platformio', 'ro'],
  ['.composer', 'ro'],
  ['.composer/cache', 'rw'],
  ['.cabal', 'ro'],
  ['.cabal/packages', 'rw'],
  ['.stack', 'ro'],
  ['.ghcup', 'ro'],
  ['.elan', 'ro'],
  ['.opam', 'ro'],
];
/**
 * ~/.cache: what tests read but never write comes back read only (the browsers Playwright,
 * Puppeteer, Cypress and Selenium drive); these download caches are writable and the jail's own, as
 * above; anything else a tool keeps there (pre-commit, bazel, ccache…) starts empty, writable, and
 * is gone when the jail ends.
 */
const CACHES_RO = ['ms-playwright', 'puppeteer', 'Cypress', 'selenium', 'google-chrome-for-testing'];
const CACHES_RW = [
  'uv',
  // uvx's tools: uv's own tool folder is read only (its tools run outside the jail too), so uv in the jail gets this one (UV_TOOL_DIR).
  'crew-uv-tools',
  'pip',
  'pnpm',
  'yarn',
  'bun',
  'node-gyp',
  'node/corepack',
  'deno',
  'go-build',
  'pypoetry/cache',
  'pypoetry/artifacts',
  'typescript',
  'prisma',
  'electron',
  'huggingface',
  'torch',
  'matplotlib',
  'fontconfig',
  'composer',
];
/** Tools' settings, read only. Not ~/.npmrc or ~/.docker/config.json: they hold tokens. */
const TOOL_CONFIGS = ['.gitconfig', '.gitignore_global', '.config/git', '.config/pip', '.config/uv', '.config/pnpm', '.condarc', '.yarnrc', '.yarnrc.yml', '.bunfig.toml'];
/** Tokens kept inside a folder that comes back. */
const TOKENS_IN_TOOLS = ['.cache/huggingface/token', '.cache/huggingface/stored_tokens', '.cache/gh', '.local/share/keyrings', '.local/share/uv/credentials', '.local/share/uv/credentials.toml'];

export interface JailOptions {
  home: string;
  /** The folders it may write: the project or worktree it runs in, and what Crew made for its reports. They come back in full, wherever they are. */
  keep: string[];
  /** Folders it may read but not write: the other projects, Crew's other worktrees. */
  readOnly?: string[];
  /** Paths inside a kept folder it may not change: what runs the next time the user runs git or opens an editor there (git hooks and config…). */
  protect?: string[];
  /** Crew's data folder: hidden but for what `keep` and `readOnly` name in it (its worktrees). */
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
  /** The temp folders: the jail gets each as an empty folder of its own (none of the real ones' sockets: tmux's, an agent's, the desktop's), gone when it ends. */
  tmpDirs?: string[];
  /** Devices from the real /dev to bring into the jail's own (GPUs, KVM). */
  devices?: string[];
  /** Where the jail's own caches live (the 'rw' stores above); without it they are the user's real ones. */
  cacheHome?: string;
  /** A process namespace of its own (default): no other process to see (command lines carry tokens) or signal. Off only where bubblewrap can't mount /proc. */
  pidNamespace?: boolean;
  /**
   * A network of its own (server/jailNet), set up by Crew once bubblewrap says where (--info-fd 3)
   * and before the command runs (--block-fd 4): the caller spawns it with those two pipes.
   */
  network?: boolean;
  /**
   * No network of its own (an engine's jail, ADR 111 phase 2): only loopback, and the egress proxy's
   * Unix socket, which a trusted socat forwards to loopback `port`; the proxy settings point there,
   * so the engine and every command it runs reach only what the proxy allows.
   */
  egress?: { proxySocket: string; port: number; socat: string };
}

/**
 * The script an engine's jail runs (`egress`): the forwarder to the egress proxy, waited for, then
 * the command (from CREW_JAIL_COMMAND, never spliced into the script), its exit code passed on.
 */
function egressScript(n: NonNullable<JailOptions['egress']>): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return [
    `${q(n.socat)} TCP-LISTEN:${n.port},bind=127.0.0.1,fork,reuseaddr ${q(`UNIX-CONNECT:${n.proxySocket}`)} >/dev/null 2>&1 &`,
    'fwd=$!',
    `for _ in $(seq 100); do (exec 3<>/dev/tcp/127.0.0.1/${n.port}) 2>/dev/null && break; sleep 0.02; done`,
    'bash -c "$CREW_JAIL_COMMAND"',
    'code=$?',
    'kill "$fwd" 2>/dev/null',
    'exit $code',
  ].join('\n');
}

/**
 * Protected folders made empty and read only when missing, so the jail can't create them with
 * something in. Not .git: an empty one would make the folder look like a repository to Crew's own
 * git (safeGit locateRepo) and hide a parent's. So in a project without git, the jail can make a
 * .git of its own; Crew's git ignores its fsmonitor and hooks, the user's own git would not.
 */
const MAKE_EMPTY = ['.claude', '.codex', '.vscode'];

const isLink = (p: string) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

const within = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);
const depth = (p: string) => p.split(path.sep).length;

/**
 * bubblewrap's arguments for `command`: the filesystem read only, a home folder of the jail's own
 * with the tools brought back (read only but for install caches), the projects in `keep` writable,
 * those in `readOnly` not, empty temp folders of its own, and every credential path under `home`,
 * `hide`, Crew's data and the agents' sockets hidden (only those that exist: bwrap can't mount over
 * a missing path). Pure, apart from looking at what exists.
 */
export function jailArgs(command: string, opts: JailOptions): string[] {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev'];
  if (opts.pidNamespace !== false) args.push('--unshare-pid', '--proc', '/proc');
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
    if (!k) return;
    // Also where a folder brought back through a link shows it: a mount at the real path doesn't reach that one.
    const at = [t];
    for (const b of back) {
      let rb: string;
      try {
        rb = fs.realpathSync(b);
      } catch {
        continue;
      }
      if (rb !== b && within(t, rb)) at.push(path.join(b, path.relative(rb, t)));
    }
    for (const q of at) {
      if (k === 'dir') args.push('--tmpfs', q);
      else args.push('--ro-bind', '/dev/null', q);
    }
  };
  const home = kind(opts.home) === 'dir' ? opts.home : null;
  // Never the home folder itself (or a folder holding it) as a project or a temp folder: that would bring all of it back.
  const sound = (p: string) => p !== '/' && !(home && within(home, p));
  // Fresh folders first, outermost first: the temp folders and the home folder; one inside another is just made there.
  const fresh = [...new Set((opts.tmpDirs ?? []).filter((p) => p !== '/' && kind(p) === 'dir'))];
  if (home) fresh.push(home);
  fresh.sort((a, b) => depth(a) - depth(b));
  const made: string[] = [];
  for (const p of fresh) {
    if (made.some((m) => within(p, m))) args.push('--dir', p);
    else args.push('--tmpfs', p);
    made.push(p);
  }
  const back: string[] = [];
  const ro: string[] = [];
  const bring = (how: 'ro' | 'rw' | 'tmp', p: string, from = p) => {
    if (how === 'tmp') args.push('--tmpfs', p);
    else args.push(how === 'rw' ? '--bind' : '--ro-bind', from, p);
    back.push(p);
    if (how === 'ro') ro.push(p);
  };
  // A path can be mounted on when it exists, or when what holds it in the jail is writable (bwrap makes it there).
  const mountable = (p: string) => {
    if (kind(p)) return true;
    const holder = back.filter((b) => within(p, b) && b !== p).sort((a, b) => b.length - a.length)[0];
    return !holder || !ro.includes(holder);
  };
  /** A store installs write: the jail's own when there is a cacheHome. */
  const store = (p: string) => {
    const rel = path.relative(home ?? '/', p);
    // Without a cache of its own the store stays out: the user's real one would run what the jail put there.
    if (!opts.cacheHome) return;
    if (!mountable(p)) return;
    const own = path.join(opts.cacheHome, rel);
    try {
      fs.mkdirSync(own, { recursive: true });
    } catch {
      return;
    }
    bring('rw', p, own);
  };
  // The home folder: gone, then the tools, their settings and caches come back.
  if (home) {
    for (const [rel, how] of TOOLS) {
      const p = path.join(home, rel);
      if (how === 'rw') store(p);
      else if (how === 'tmp') {
        if (mountable(p)) bring('tmp', p);
      } else if (kind(p) === 'dir') bring('ro', p);
    }
    for (const rel of TOOL_CONFIGS) {
      const p = path.join(home, rel);
      if (kind(p)) bring('ro', p);
    }
    const cache = path.join(home, '.cache');
    for (const rel of CACHES_RO) {
      const p = path.join(cache, rel);
      if (kind(p) === 'dir') bring('ro', p);
    }
    for (const rel of CACHES_RW) store(path.join(cache, rel));
    if (!opts.env.UV_TOOL_DIR && opts.cacheHome) args.push('--setenv', 'UV_TOOL_DIR', path.join(cache, 'crew-uv-tools'));
    // A temp folder inside home (TMPDIR under ~/.cache): made again over whatever came back there.
    for (const p of fresh) if (p !== home && within(p, home) && mountable(p)) args.push('--tmpfs', p);
  }
  // Devices the project's code may need (GPUs for CUDA tests, KVM for an emulator), when there.
  for (const d of opts.devices ?? []) args.push('--dev-bind-try', d, d);
  // The projects: outermost first, so a writable one inside a read-only one (a worktree's git folder) stays writable.
  const projects = [...(opts.readOnly ?? []).map((p) => ({ p, how: 'ro' as const })), ...opts.keep.map((p) => ({ p, how: 'rw' as const }))].filter(({ p }) => sound(p) && kind(p) === 'dir');
  projects.sort((a, b) => depth(a.p) - depth(b.p) || (a.how === b.how ? 0 : a.how === 'ro' ? -1 : 1));
  for (const { p, how } of projects) bring(how, p);
  for (const p of opts.protect ?? []) {
    // Only inside a project it can write: the one holding it most closely.
    const holder = projects.filter(({ p: k }) => within(p, k)).sort((a, b) => b.p.length - a.p.length)[0];
    if (holder?.how !== 'rw') continue;
    // A link can't be protected by its name (the jail removes the link and puts a folder there): jailed() keeps such a project read only.
    if (isLink(p)) continue;
    if (kind(p)) args.push('--ro-bind', p, p);
    // A settings folder an editor or Claude Code would run from, not there yet: an empty one it can't fill (the folder stays, empty).
    else if (MAKE_EMPTY.includes(path.basename(p))) args.push('--tmpfs', p, '--remount-ro', p);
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
      if (!projects.some(({ p: k }) => within(k, p))) hide(p);
    }
  }
  for (const f of [...(opts.dockerSockets ?? []), ...(opts.hide ?? [])]) hide(f);
  for (const d of [opts.runtimeDir, opts.x11Dir]) if (d && kind(d) === 'dir') args.push('--tmpfs', d);
  // The agent's socket lives in a folder of its own (/tmp/ssh-XXXX): that folder goes.
  const sock = opts.env.SSH_AUTH_SOCK;
  if (sock && path.isAbsolute(sock)) {
    const dir = path.dirname(sock);
    const shared = [os.tmpdir(), '/tmp', opts.home, path.dirname(opts.home), '/'].includes(dir) || (opts.runtimeDir !== undefined && within(dir, opts.runtimeDir));
    if (!shared && kind(dir) === 'dir') args.push('--tmpfs', dir);
    else if (kind(sock) && !(opts.runtimeDir && within(sock, opts.runtimeDir))) args.push('--ro-bind', '/dev/null', sock);
  }
  if (opts.egress) {
    const n = opts.egress;
    const proxy = `http://127.0.0.1:${n.port}`;
    args.push('--unshare-net', '--bind', n.proxySocket, n.proxySocket);
    for (const v of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']) args.push('--setenv', v, proxy);
    args.push('--unsetenv', 'NO_PROXY', '--unsetenv', 'no_proxy', '--setenv', 'CREW_JAIL_COMMAND', command);
    args.push('--', 'bash', '-c', egressScript(n));
    return args;
  }
  if (opts.network) args.push('--unshare-net', '--info-fd', '3', '--block-fd', '4');
  // Not --die-with-parent: a job outlives a crash of Crew, which stops it on restart (ADR 105); its process group reaches the jail too.
  args.push('--', 'bash', '-c', command);
  return args;
}

interface Jail {
  bin: string;
  /** Whether bwrap can give the jail its own process namespace here (it can't mount /proc in some containers). */
  pid: boolean;
}
let available: Jail | null | undefined;
/** When the last probe that said nothing (cut off, or bwrap failed to start) ran: probed again a minute later at most. */
let unknownSince = 0;

/** The bubblewrap the jail runs with, when it works here (checked once); null when it doesn't. */
export function jailRuntime(): Jail | null {
  if (available !== undefined) return available;
  if (Date.now() - unknownSince < 60_000) return null;
  const bwrap = findTrustedBin('bwrap');
  available = null;
  if (bwrap) {
    const probe = (pid: boolean) =>
      spawnSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', ...(pid ? ['--unshare-pid', '--proc', '/proc'] : []), '--tmpfs', os.tmpdir(), '--', 'true'], { stdio: 'ignore', timeout: 5000 });
    const full = probe(true);
    if (full.status === 0) available = { bin: bwrap, pid: true };
    // A probe cut off (a busy machine) says nothing: asked again next time.
    else if (full.error) available = undefined;
    else {
      const bare = probe(false);
      if (bare.status === 0) {
        available = { bin: bwrap, pid: false };
        log.warn("bubblewrap can't mount /proc here: the project's code Crew starts sees the user's other processes");
      } else if (bare.error) available = undefined;
      else log.warn("bubblewrap can't run here: the project's code Crew starts reaches the user's credentials and can write anywhere they can");
    }
  }
  if (available === undefined) unknownSince = Date.now();
  return available ?? null;
}

let net: NetTools | null | undefined;
let netUnknownSince = 0;

/** pasta and Python, when they give a jail like this one a network of its own here (checked once; again a minute after a probe cut off); null: it shares this machine's network. */
function netFor(jail: Jail): NetTools | null {
  if (net !== undefined) return net;
  if (Date.now() - netUnknownSince < 60_000) return null;
  const pasta = findTrustedBin('pasta');
  const python = findTrustedBin('python3');
  if (!pasta || !python) {
    log.warn("pasta isn't installed: the project's code Crew starts shares this machine's network (its localhost services, the desktop's sockets); install passt to give it its own");
    net = null;
    return net;
  }
  const tools = { pasta, python };
  const works = probeNet(tools, jail.bin, ['--ro-bind', '/', '/', '--dev', '/dev', ...(jail.pid ? ['--unshare-pid', '--proc', '/proc'] : []), '--tmpfs', os.tmpdir()]);
  if (works === null) {
    netUnknownSince = Date.now();
    return null;
  }
  net = works ? tools : null;
  return net;
}

export const jailBin = () => jailRuntime()?.bin ?? null;

/** The jail for one run: when the probe was cut off, the jail anyway (a run that fails beats one unconfined). */
function jailForRun(): Jail | null {
  const j = jailRuntime();
  if (j || available === null) return j;
  // Not known yet: in the jail all the same, with what bwrap can do almost everywhere.
  const bwrap = findTrustedBin('bwrap');
  return bwrap ? { bin: bwrap, pid: true } : null;
}

/** The GPUs and KVM, when there. */
const devices = () => {
  let names: string[] = [];
  try {
    names = fs.readdirSync('/dev').filter((n) => /^(nvidia[\w-]*|kvm|dri)$/.test(n));
  } catch {
    /* no /dev */
  }
  return names.map((n) => path.join('/dev', n));
};

/** The system bus: polkit grants an active desktop session's user actions (networks, disks) through it. */
const SYSTEM_SOCKETS = ['/run/dbus/system_bus_socket'];

const DOCKER_SOCKETS = () => [
  '/run/docker.sock',
  '/var/run/docker.sock',
  '/run/podman/podman.sock',
  path.join(os.homedir(), '.docker', 'run', 'docker.sock'),
  path.join(os.homedir(), '.docker', 'desktop', 'docker.sock'),
];

/** The projects (set at startup, server/index): readable in the jail, writable only for the one the code runs in. */
let roots: () => string[] = () => [];
export function setJailRoots(fn: () => string[]) {
  roots = fn;
}

/** The ports on this machine's loopback the code run at `top` may reach where its jail has a network of its own (set at startup, server/index). */
let ports: (top: string) => number[] = () => [];
export function setJailPorts(fn: (top: string) => number[]) {
  ports = fn;
}

/**
 * Ports here a jail's listener never comes out on, even when free: Crew's own (while it is down
 * after a crash a job's jail lives on, and the desktop app would take what answers there for Crew)
 * and the preview's. It comes out on another port instead (jailNet hostPort).
 */
let reservedPorts: () => number[] = () => [];
export function setJailReservedPorts(fn: () => number[]) {
  reservedPorts = fn;
}

const PROXY_VARS = ['http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'FTP_PROXY'];

/** Proxy variables naming a proxy on this machine's loopback, but for one at a port in `allowed`: the jail's own network has no such proxy, so its tools go direct. */
export function loopbackProxies(env: Record<string, string | undefined>, allowed: number[]): string[] {
  return PROXY_VARS.filter((k) => {
    const v = env[k];
    if (!v) return false;
    try {
      const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `http://${v}`);
      const h = u.hostname.replace(/^\[|\]$/g, '');
      const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
      return (h === 'localhost' || h === '::1' || /^127\./.test(h)) && !allowed.includes(port);
    } catch {
      return false;
    }
  });
}

/** Folders Crew made for a project's jailed runs to write (a report's folder in the temp folder), by project: writable in that project's jail while they exist. */
const madeForJail = new Map<string, string>();
export function allowJailWrites(dir: string, project: string) {
  madeForJail.set(path.resolve(dir), path.resolve(project));
}

/** The repository's top holding `dir` (its git work tree), or `dir` when it is in none; never the home folder or above. */
export function repoTop(dir: string, home = os.homedir()): string {
  for (let d = dir; d !== home && d !== path.dirname(d); d = path.dirname(d)) if (fs.existsSync(path.join(d, '.git'))) return d;
  return dir;
}

/**
 * What runs when the user next runs git or opens an editor in `top`, kept read only in the jail (as
 * a sandboxed command's denyWrite, server/hardening/sandboxPolicy): the whole git folder, or a
 * worktree's .git file, mounted over so it can't be renamed and replaced either (a new .git with a
 * core.fsmonitor, a worktree's commondir pointing elsewhere); and the editors' and Claude Code's
 * settings. Git in the jail still reads; what it would write (its index) it can't.
 */
export function protectedIn(top: string): { protect: string[]; gitFolders: string[]; linked: string[] } {
  const protect = ['.git', '.claude', '.codex', '.mcp.json', '.vscode', '.idea', '.envrc'].map((rel) => path.join(top, rel));
  // Of those, the links: their names can't be protected, so the project comes back read only.
  const linked = protect.filter(isLink);
  const gitFolders: string[] = [];
  const common = gitCommonDir(top);
  if (common) {
    gitFolders.push(common);
    try {
      const own = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(top, '.git'), 'utf8'))?.[1]?.trim();
      if (own) gitFolders.push(path.resolve(top, own));
    } catch {
      /* .git is a folder */
    }
  }
  return { protect, gitFolders, linked };
}

/** The jail's own caches for the project at `top`: one set per repository (its worktrees share it), never the user's. */
export function jailCacheHome(top: string): string {
  const common = gitCommonDir(top);
  let key = common ? path.dirname(common) : top;
  try {
    key = fs.realpathSync(key);
  } catch {
    /* as given */
  }
  return path.join(HOME_DIR, 'jail-cache', createHash('sha256').update(key).digest('hex').slice(0, 16));
}

/** How Crew starts `command` in `cwd` as the project's code: in the jail when it can, else in bash as before. `hide`: more files it may not see. */
export function jailed(
  command: string,
  cwd: string,
  env: Record<string, string | undefined>,
  hide: string[] = [],
  // A network of its own only for a caller that spawns bwrap with the pipes it then needs (procs.spawnGroup): without them it would wait for ever.
  opts: { network?: boolean } = {},
): { file: string; args: string[]; net?: { tools: NetTools; hostPorts: number[]; reserved: number[]; unset: string[] } } {
  const jail = jailForRun();
  if (!jail) return { file: 'bash', args: ['-c', command] };
  const tools = opts.network ? netFor(jail) : null;
  const hostPorts = tools ? ports(repoTop(path.resolve(cwd))) : [];
  return {
    file: jail.bin,
    // A proxy on this machine's loopback, which a network of its own can't reach: gone from the environment bwrap starts with, so its tools go direct.
    net: tools ? { tools, hostPorts, reserved: reservedPorts(), unset: loopbackProxies(env, hostPorts) } : undefined,
    args: jailArgs(command, { ...projectJailOptions(cwd, env, hide, jail.pid), network: !!tools }),
  };
}

/**
 * The jail for code run at `cwd` in a project: its folders writable but for what runs later (git
 * hooks and config, editor and agents' settings), the other projects and Crew's worktrees read only,
 * caches and temp folders its own, and the user's credentials, runtime folder, desktop, container
 * and system sockets out of reach. The base of every jail Crew builds, an engine's too.
 */
export function projectJailOptions(cwd: string, env: Record<string, string | undefined>, hide: string[] = [], pidNamespace = true): JailOptions {
  const uid = process.getuid?.();
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return '';
    }
  };
  const top = repoTop(path.resolve(cwd));
  const uniq = (ps: string[]) => [...new Set(ps.filter(Boolean).map((p) => path.resolve(p)))];
  const { protect, gitFolders, linked } = protectedIn(top);
  if (linked.length) log.warn(`${linked.join(', ')} is a link: the project's code Crew runs there can't write the project`);
  const project = uniq([top, path.resolve(cwd)]);
  for (const d of madeForJail.keys()) if (!fs.existsSync(d)) madeForJail.delete(d);
  const reports = [...madeForJail].filter(([, owner]) => within(owner, top) || within(top, owner)).map(([d]) => d);
  const tmpDirs = uniq(['/tmp', '/var/tmp', os.tmpdir(), env.TMPDIR ?? ''].filter((p) => path.isAbsolute(p)).map(real));
  return {
    home: os.homedir(),
    // CREW_JAIL_KEEP: more writable folders, set by whoever starts Crew (Crew strips CREW_* from what it starts).
    keep: uniq([...(linked.length ? [] : project), ...reports, ...(process.env.CREW_JAIL_KEEP ?? '').split(':')]),
    readOnly: uniq([DATA.worktrees, ...roots(), ...gitFolders, ...(linked.length ? project : [])]),
    cacheHome: jailCacheHome(top),
    protect,
    crewHome: HOME_DIR,
    env,
    runtimeDir: uid === undefined ? undefined : `/run/user/${uid}`,
    x11Dir: '/tmp/.X11-unix',
    tmpDirs,
    pidNamespace,
    devices: devices(),
    // Through a link (/var/run is /run): bwrap mounts on the real path.
    dockerSockets: [...new Set([...DOCKER_SOCKETS(), ...SYSTEM_SOCKETS].map(real).filter(Boolean))],
    // Codex's sign-in, wherever CODEX_HOME puts it (at home it is a credential path already).
    hide: [...hide, codexAuthFile()],
  };
}

/** Whether the project's code Crew starts runs in the jail here (for the sandbox status). */
export const jailAvailable = () => jailRuntime() !== null;

/** Whether that jail has a network of its own here (pasta installed): neither this machine's localhost services nor the desktop's sockets. */
export const jailNetworkAvailable = () => {
  const j = jailRuntime();
  return !!j && !!netFor(j);
};

/**
 * The jail for an engine's whole process (ADR 111 phase 2): it may write the project it works on
 * and its own state folder (its sessions, its caches) but not the configuration Crew wrote for it
 * there (`readOnlyFiles`: Codex's config.toml and hooks, so a command it runs can't turn its
 * approvals off); no other process to see; no network of its own, only the egress proxy. An engine
 * never runs without that network policy: this refuses to build a jail that lacks one.
 */
export function engineJailOptions(o: {
  home?: string;
  project: string;
  stateDir: string;
  /** The folder holding every session's state folder: the others in it are hidden. */
  statesDir?: string;
  readOnlyFiles: string[];
  egress: NonNullable<JailOptions['egress']>;
  env?: Record<string, string | undefined>;
}): JailOptions {
  if (!o.egress?.proxySocket || !o.egress.socat) throw new Error("An engine's jail needs its egress policy (the egress proxy and a trusted socat)");
  if (/[,:!\s]/.test(o.egress.proxySocket)) throw new Error("The egress proxy's socket path can't hold commas, colons or spaces (socat would read them as options)");
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  // The other state folders in `statesDir` (other chats' and bots'): hidden, even where Crew's data folder shows (outside home).
  const own = real(o.stateDir);
  let beside: string[] = [];
  const home = real(o.home ?? os.homedir());
  // Inside home they are hidden already (the jail's home starts empty); only elsewhere do they show.
  if (o.statesDir && !within(real(o.statesDir), home)) {
    const dir = real(o.statesDir);
    try {
      beside = fs
        .readdirSync(dir)
        .map((n) => real(path.join(dir, n)))
        .filter((p) => p !== own);
    } catch {
      /* not there yet: nothing beside it */
    }
  }
  const base = projectJailOptions(o.project, o.env ?? {}, beside, true);
  return {
    ...base,
    ...(o.home ? { home: o.home } : {}),
    keep: [...base.keep, own],
    protect: [...(base.protect ?? []), ...o.readOnlyFiles.map(real)],
    pidNamespace: true,
    egress: o.egress,
  };
}
