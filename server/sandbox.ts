// Claude Code's command sandbox, the boundary the deny list cannot be: commands a bot runs are
// confined by bubblewrap, and their network only reaches the domains allowed here. The bot
// cannot switch it off for a command (allowUnsandboxedCommands: false), and Claude Code never
// auto-allows a command just because it is sandboxed, so Crew's own gate still decides.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SandboxStatus } from '../shared/types';
import { DATA, HOME_DIR } from './config';
import { CREDENTIAL_PATHS } from './guard';
import { gitCommonDir, sandboxHardening } from './hardening/sandboxPolicy';
import { logger } from './log';

const log = logger('sandbox');

/** Reachable whatever the lists say: the preview, dev servers and anything else on this machine. */
export const ALWAYS_ALLOWED = ['localhost', '127.0.0.1', '[::1]'];

/** The list a new install starts with: where dependencies come from. */
export const DEFAULT_ALLOWED = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'github.com', '*.githubusercontent.com', 'codeload.github.com'];

const DOMAIN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?$/;
const IPV6 = /^\[[0-9a-f:]+\](:\d{1,5})?$/i;

/**
 * Domains as the sandbox accepts them: a host, `*.host`, an IPv4, or a bracketed IPv6, with an
 * optional port. A pasted URL is reduced to its host; anything else is dropped.
 */
export function cleanDomains(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    let d = raw.trim().toLowerCase();
    if (!d || d.startsWith('#')) continue;
    d = d
      .replace(/^[a-z]+:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/^\*$/, '*.');
    if (d === '*.') continue;
    if (DOMAIN.test(d) || IPV4.test(d) || IPV6.test(d)) out.add(d);
  }
  return [...out].slice(0, 200);
}

// bwrap and socat run outside the sandbox (bwrap builds it; socat bridges its network to Claude
// Code's proxy), so a fake one is a way out: they are looked up only in the system's own folders
// (root's to write), never on PATH, where a folder an agent can write to (~/.local/bin) could hold
// one. The distribution's own first: some machines give the user /usr/local. CREW_BWRAP and
// CREW_SOCAT name them elsewhere; only whoever starts Crew sets those (cleanEnv strips CREW_*
// from everything Crew starts).
export const BWRAP_DIRS = ['/usr/bin', '/bin', '/usr/local/bin'];

type TrustedBin = 'bwrap' | 'socat';
const OVERRIDE: Record<TrustedBin, string> = { bwrap: 'CREW_BWRAP', socat: 'CREW_SOCAT' };
/** What the jail's own network takes (server/jailNet): not on the sandbox's PATH. */
type JailBin = 'pasta' | 'python3';
const JAIL_OVERRIDE: Record<JailBin, string> = { pasta: 'CREW_PASTA', python3: 'CREW_PYTHON' };

function executableFile(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The bwrap or socat the sandbox may run: the override's (an absolute path to an executable file)
 * when it is set, else the first in `dirs`; null when there is none. PATH is never consulted.
 */
export function findTrustedBin(bin: TrustedBin | JailBin, env: NodeJS.ProcessEnv = process.env, dirs: string[] = BWRAP_DIRS): string | null {
  const named = env[bin === 'pasta' || bin === 'python3' ? JAIL_OVERRIDE[bin] : OVERRIDE[bin]]?.trim();
  if (named) return path.isAbsolute(named) && executableFile(named) ? named : null;
  return dirs.map((d) => path.join(d, bin)).find(executableFile) ?? null;
}

/**
 * Claude Code finds bwrap and socat on its own PATH: its `sandbox.bwrapPath` and `socatPath` are
 * honored only from managed settings (/etc/claude-code), which Crew cannot write. So every session's
 * PATH starts with this folder of links to the binaries found above. It is in Crew's data folder,
 * which no agent may write (the guard, and the sandbox's own denyWrite).
 */
export const SANDBOX_BIN = path.join(HOME_DIR, 'sandbox-bin');

/**
 * Makes `dir` hold links named after `bins` to their paths, replacing any other file or link of
 * those names or of the binaries' names. Dot-files (another Crew's link being made) and folders stay.
 */
export function linkTrustedBins(dir: string, bins: Partial<Record<TrustedBin, string>>): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const want = new Map(Object.entries(bins).filter((e): e is [string, string] => !!e[1]));
  for (const name of Object.keys(OVERRIDE)) {
    if (want.has(name)) continue;
    const p = path.join(dir, name);
    try {
      if (!fs.lstatSync(p).isDirectory()) fs.rmSync(p, { force: true });
    } catch {
      /* not there */
    }
  }
  for (const [name, target] of want) {
    const link = path.join(dir, name);
    try {
      if (fs.lstatSync(link).isSymbolicLink() && fs.readlinkSync(link) === target) continue;
    } catch {
      /* not there yet */
    }
    // A new link renamed over the old entry: there is never a moment without one.
    const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
    fs.rmSync(tmp, { force: true });
    fs.symlinkSync(target, tmp);
    fs.renameSync(tmp, link);
  }
}

/** `envPath` with `dir` first (and nowhere else). */
export function withTrustedPath(envPath: string | undefined, dir: string): string {
  return [dir, ...(envPath || '').split(':').filter((p) => p && p !== dir)].join(':');
}

/**
 * A Claude Code session's environment on Linux: PATH starts with SANDBOX_BIN, freshly linked to the
 * trusted bwrap and socat, so what Claude Code runs is what Crew checked. Every session gets it
 * (cheap, and whatever runs bwrap finds the right one). A sandboxed session (`sandboxed`) fails
 * closed: if both cannot be linked it throws, rather than leave Claude Code to search PATH.
 */
export function sandboxEnv(
  env: Record<string, string>,
  sandboxed: boolean,
  opts: { dir?: string; find?: (bin: TrustedBin) => string | null; platform?: NodeJS.Platform } = {},
): Record<string, string> {
  const { dir = SANDBOX_BIN, find = (bin: TrustedBin) => findTrustedBin(bin), platform = process.platform } = opts;
  if (platform !== 'linux') return env;
  const bwrap = find('bwrap') ?? undefined;
  const socat = find('socat') ?? undefined;
  if (sandboxed && (!bwrap || !socat)) throw new Error(`The sandbox cannot start: no trusted ${!bwrap ? 'bwrap' : 'socat'} in ${BWRAP_DIRS.join(', ')} (or ${OVERRIDE[!bwrap ? 'bwrap' : 'socat']}).`);
  if (!bwrap && !socat) return env;
  try {
    linkTrustedBins(dir, { bwrap, socat });
  } catch (e) {
    const why = `cannot link bwrap and socat into ${dir}: ${(e as Error).message}`;
    if (sandboxed) throw new Error(`The sandbox cannot start: ${why}`);
    log.warn(why);
    return env;
  }
  return { ...env, PATH: withTrustedPath(env.PATH, dir) };
}

let cached: SandboxStatus | null = null;

/** Whether the sandbox can run here (bubblewrap and socat present and working). Cached; refresh to re-check. */
export function sandboxStatus(refresh = false): SandboxStatus {
  if (cached && !refresh) return cached;
  cached = probe();
  return cached;
}

/** Runs a probe command; throws when it fails (execFileSync's contract). */
export type ProbeExec = (file: string, args: string[]) => void;

const execProbe: ProbeExec = (file, args) => {
  execFileSync(file, args, { stdio: 'ignore', timeout: 5000 });
};

const RESTRICTED_HINT =
  "bubblewrap can't create a sandbox on this machine (user namespaces may be restricted). On Ubuntu, try: sudo apt install bubblewrap, and check that /etc/apparmor.d/bwrap-userns-restrict exists.";

/**
 * Claude Code applies its seccomp filter from a user namespace nested inside bubblewrap's. Ubuntu
 * 24.04's AppArmor userns restriction lets bwrap itself start but strips the capabilities of what
 * runs inside it, so that nested namespace cannot be set up and every sandboxed command fails
 * ("apply-seccomp: write /proc/self/setgroups ... Permission denied"). Reported as unavailable.
 */
const NESTED_HINT =
  "bubblewrap starts, but cannot set up the nested user namespace Claude Code's sandbox needs, so every sandboxed command would fail. On Ubuntu 24.04 this is AppArmor's restriction on unprivileged user namespaces: run sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0 (or give bwrap an AppArmor profile that allows it), then check again.";

/** Why a missing binary is missing: the override names something that is not one, or the system has none. */
function missingHint(missing: TrustedBin[], env: NodeJS.ProcessEnv): string {
  const named = missing.filter((bin) => env[OVERRIDE[bin]]?.trim());
  if (named.length)
    return named.map((bin) => `${OVERRIDE[bin]} (${env[OVERRIDE[bin]]?.trim()}) is not an absolute path to an executable file. Point it at ${bin}, or unset it to use the system's.`).join(' ');
  const pkgs = missing.map((bin) => (bin === 'bwrap' ? 'bubblewrap' : bin));
  return `Missing ${pkgs.join(' and ')} in ${BWRAP_DIRS.join(', ')} (PATH is not searched: a copy there could be planted). On Ubuntu, run: sudo apt install ${pkgs.join(' ')}`;
}

/**
 * Whether the sandbox can start here, by running what it runs. Pure apart from `exec` and `find`
 * (where the trusted bwrap and socat are).
 */
export function probeSandbox(
  platform: NodeJS.Platform,
  exec: ProbeExec = execProbe,
  find: (bin: TrustedBin) => string | null = (bin) => findTrustedBin(bin),
  env: NodeJS.ProcessEnv = process.env,
): SandboxStatus {
  if (platform !== 'linux' && platform !== 'darwin') return { available: false, missing: [], hint: 'The sandbox only supports Linux and macOS.' };
  if (platform !== 'linux') return { available: true, missing: [] };
  const bwrap = find('bwrap');
  const absent = (['bwrap', 'socat'] as const).filter((bin) => (bin === 'bwrap' ? !bwrap : !find(bin)));
  // What to install: not a binary whose override names something else (the hint says so).
  const missing = absent.filter((bin) => !env[OVERRIDE[bin]]?.trim()).map((bin) => (bin === 'bwrap' ? 'bubblewrap' : bin));
  if (!bwrap || absent.length) return { available: false, missing, hint: missingHint([...absent], env) };
  // User namespaces may be restricted (Ubuntu 24.04 does unless bwrap has its AppArmor profile).
  try {
    exec(bwrap, ['--ro-bind', '/', '/', '--unshare-all', '--', '/bin/true']);
  } catch (e) {
    log.warn('bwrap cannot create a sandbox:', (e as Error).message);
    return { available: false, missing, hint: RESTRICTED_HINT };
  }
  // The nested namespace, set up the way Claude Code's seccomp helper does (it writes setgroups and
  // the id maps). Without util-linux's unshare there is nothing to try it with; bwrap alone decides.
  // (unshare runs inside bwrap, so finding it on PATH is safe.)
  let hasUnshare = true;
  try {
    exec('which', ['unshare']);
  } catch {
    hasUnshare = false;
  }
  if (hasUnshare) {
    try {
      exec(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-all', '--die-with-parent', '--', 'unshare', '--user', '--map-root-user', '/bin/true']);
    } catch (e) {
      log.warn('bwrap cannot create a nested user namespace:', (e as Error).message);
      return { available: false, missing, hint: NESTED_HINT };
    }
  }
  return { available: true, missing: [] };
}

function probe(): SandboxStatus {
  return probeSandbox(process.platform);
}

/**
 * The SDK's sandbox settings for a session, or undefined when the sandbox is off or unavailable
 * (the caller tells the user; the deny list and the approval gate still apply). `cwd`, the
 * session's folder, adds its git hooks and config and its tool settings to what may not be written
 * (ADR 104).
 */
export function sandboxOptions(enabled: boolean, allowedDomains: string[], projectDomains: string[] = [], cwd?: string) {
  if (!enabled || !sandboxStatus().available) return undefined;
  return sandboxSettings(allowedDomains, projectDomains, cwd);
}

/** The settings themselves, once the sandbox is known to be on and available. */
export function sandboxSettings(allowedDomains: string[], projectDomains: string[] = [], cwd?: string) {
  return {
    enabled: true,
    // Checked by sandboxStatus() already; a surprise at start should not strand the turn silently.
    failIfUnavailable: true,
    // Crew's gate decides what runs; sandboxing a command is not a reason to skip asking.
    autoAllowBashIfSandboxed: false,
    // The bot cannot retry a blocked command outside the sandbox.
    allowUnsandboxedCommands: false,
    network: {
      allowedDomains: [...new Set([...ALWAYS_ALLOWED, ...cleanDomains(allowedDomains), ...cleanDomains(projectDomains)])],
      // Unlisted hosts are refused outright, never turned into a prompt the gate might wave through.
      strictAllowlist: true,
      allowLocalBinding: true,
    },
    // Credential stores unreadable, configuration that runs later unwritable, and the model's
    // own variables unset, for every command, scripts included (ADR 104).
    ...sandboxHardening({
      home: os.homedir(),
      crewHome: HOME_DIR,
      settingsFile: DATA.settings,
      worktrees: DATA.worktrees,
      credentialPaths: CREDENTIAL_PATHS,
      cwd,
      gitCommonDir: cwd ? gitCommonDir(cwd) : undefined,
    }),
  };
}
