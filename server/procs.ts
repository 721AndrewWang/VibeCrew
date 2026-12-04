// Long-running shell commands Crew starts itself (the dev server, a full-duplex bot's background
// jobs): each runs in a process group of its own, so stopping it reaches whatever it spawned.

import { type ChildProcess, spawn } from 'node:child_process';
import { type CleanEnvOptions, cleanEnv } from './config';
import { AGENT_VARS, crewModelVars, jailed } from './jail';
import { attachNet } from './jailNet';

/** A colour or cursor code (CSI), or a title or link code (OSC, ended by BEL or ST). An OSC never spans another ESC, which keeps matching linear. */
export const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * `bash -c command` in `cwd`, detached into its own process group, with the cleaned environment.
 * An agent's command passes `envOptions` so it runs without the user's credentials (ADR 007).
 */
export function spawnGroup(command: string, cwd: string, env: Record<string, string | undefined> = {}, envOptions: CleanEnvOptions = {}, opts: { hide?: string[] } = {}): ChildProcess {
  // The project's code, which bots edit: in the jail, without the user's credentials, an agent's
  // socket, the session bus, or Crew's own model connection (server/jail).
  const gone = Object.fromEntries([...AGENT_VARS, ...crewModelVars()].map((k) => [k, undefined]));
  const clean = cleanEnv({ ...gone, ...env }, envOptions);
  for (const k of Object.keys(gone)) if (!(k in env)) delete clean[k];
  const { file, args, net } = jailed(command, cwd, cleanEnv(env, envOptions), opts.hide, { network: true });
  for (const k of net?.unset ?? []) delete clean[k];
  // A jail with a network of its own says where it is on fd 3 and waits on fd 4 until that network is set up (server/jailNet).
  const child = spawn(file, args, { cwd, env: clean, detached: true, stdio: net ? ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'] });
  if (net) attachNet(child, net.tools, net.hostPorts, net.reserved);
  return child;
}

/** SIGTERM to the whole group, SIGKILL after `graceMs` if it has not exited. Resolves once it is gone (or given up on). */
export async function killGroup(child: ChildProcess, graceMs = 3000): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, graceMs);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
  // The leader can be gone while others in its group are still on their way out (or ignore
  // SIGTERM): give them the rest of the grace period, then SIGKILL whatever is left.
  const groupAlive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = Date.now() + graceMs;
  while (groupAlive() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  if (groupAlive()) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}
