// Starting `codex app-server` the way Crew must (ADR 111 phase 4, Phase 0 findings): in the engine
// jail, whose only network is Crew's egress proxy allowing Codex's model hosts; with a Codex home of
// the session's own whose configuration Crew wrote and the jail keeps read only (every call asks;
// no reviewer but the user; no hosted web search, analytics or self-updating daemon); and no
// credential in its command line, environment or configuration (the login goes over the protocol).

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startEgressProxy } from '../../egress';
import { engineJailOptions, jailArgs } from '../../jail';

/** The hosts Codex reaches: its ChatGPT-plan backend and the API. Nothing else gets through the proxy. */
export const CODEX_HOSTS = ['chatgpt.com:443', 'api.openai.com:443'];

/** The configuration Crew writes into the session's Codex home (read only in the jail). */
export function codexConfig(): string {
  return [
    '# Written by Crew for this session; the jail keeps it read only (ADR 111).',
    'approval_policy = "untrusted"',
    'approvals_reviewer = "user"',
    'sandbox_mode = "workspace-write"',
    'web_search = "disabled"',
    'daemon_auto_start = false',
    'daemon_updates = false',
    '',
    '[analytics]',
    'enabled = false',
    '',
  ].join('\n');
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** bubblewrap's arguments and environment for one session's app-server. Writes the configuration into `stateDir`. Pure apart from that. */
export function codexLaunchArgs(o: { home: string; project: string; stateDir: string; proxySocket: string; port: number; socat: string; codex: string }): {
  args: string[];
  env: Record<string, string>;
} {
  const config = path.join(o.stateDir, 'config.toml');
  fs.writeFileSync(config, codexConfig());
  const command = [q(o.codex), 'app-server', '-c', q('web_search="disabled"'), '-c', q('analytics.enabled=false'), '-c', q('approvals_reviewer="user"')].join(' ');
  const opts = engineJailOptions({ home: o.home, project: o.project, stateDir: o.stateDir, readOnlyFiles: [config], network: { proxySocket: o.proxySocket, port: o.port, socat: o.socat } });
  return { args: jailArgs(command, opts), env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: o.home, CODEX_HOME: o.stateDir, LANG: 'C.UTF-8' } };
}

/**
 * Starts the jailed app-server for one session: its egress proxy first, then bwrap, spawned with only
 * the environment above (bwrap's own environment is readable as PID 1's in the jail).
 */
export async function codexLaunch(o: {
  project: string;
  stateDir: string;
  bwrap: string;
  socat: string;
  codex: string;
}): Promise<{ launch: () => ChildProcessWithoutNullStreams; close: () => Promise<void> }> {
  fs.mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  const proxy = await startEgressProxy({ socketPath: path.join(o.stateDir, 'egress.sock'), allow: CODEX_HOSTS });
  const port = 18000 + Math.floor(Math.random() * 2000);
  const { args, env } = codexLaunchArgs({ home: os.homedir(), project: o.project, stateDir: o.stateDir, proxySocket: proxy.socketPath, port, socat: o.socat, codex: o.codex });
  return {
    launch: () => spawn(o.bwrap, args, { cwd: o.project, env, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams,
    close: () => proxy.close(),
  };
}
