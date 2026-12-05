// Starting `codex app-server` the way Crew must (ADR 111 phase 4, Phase 0 findings): in the engine
// jail, whose only network is Crew's egress proxy allowing Codex's model hosts; with a Codex home of
// the session's own whose configuration Crew wrote and the jail keeps read only (every call asks;
// no reviewer but the user; no hosted web search, analytics or self-updating daemon); and no
// credential in its command line, environment or configuration (the login goes over the protocol).

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { egressSocketPath, startEgressProxy } from '../../egress';
import { engineJailOptions, jailArgs } from '../../jail';

/** The hosts Codex reaches: its ChatGPT-plan backend and the API. Nothing else gets through the proxy. */
export const CODEX_HOSTS = ['chatgpt.com:443', 'api.openai.com:443'];

/** The configuration Crew writes into the session's Codex home (read only in the jail). */
export function codexConfig(): string {
  return [
    '# Written by Crew for this session; the jail keeps it read only (ADR 111).',
    '# No approval setting here: Codex 0.154 refuses "untrusted" in this file; the thread asks for it (thread/start).',
    'approvals_reviewer = "user"',
    'sandbox_mode = "workspace-write"',
    'web_search = "disabled"',
    'daemon_auto_start = false',
    'daemon_updates = false',
    '# The sign-in Crew hands it over stdin stays in its memory: never a file in its state folder.',
    'cli_auth_credentials_store = "ephemeral"',
    '',
    '[analytics]',
    'enabled = false',
    '',
    "# What Crew's gate doesn't see: sub-agents (threads of their own, which would take Codex's own",
    '# approvals), driving a browser or the desktop, apps and plugins, installing dependencies.',
    '[features]',
    ...[
      'multi_agent',
      'browser_use',
      'browser_use_external',
      'browser_use_full_cdp_access',
      'computer_use',
      'in_app_browser',
      'apps',
      'plugins',
      'remote_plugin',
      'plugin_sharing',
      'image_generation',
      'skill_mcp_dependency_install',
      'tool_suggest',
    ].map((f) => `${f} = false`),
    '',
  ].join('\n');
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * What Codex reads from its home that changes what it does later: its configuration, command rules
 * (an allow rule would skip Crew's approval), skills, prompts, instructions and hooks. Crew makes each
 * one (empty) so the jail can keep it read only; the rest of the home (sessions, logs) Codex writes.
 */
const CODEX_READ_ONLY: [name: string, content: string | null][] = [
  ['config.toml', ''],
  ['rules', null],
  ['skills', null],
  ['prompts', null],
  ['AGENTS.md', ''],
  ['AGENTS.override.md', ''],
  ['hooks.json', '{"hooks":{}}\n'],
];

/**
 * bubblewrap's arguments and environment for one session's app-server. Codex's home is
 * `<stateDir>/.codex`: under that name Crew's gate refuses every approved patch or command that would
 * write in it, and the jail keeps CODEX_READ_ONLY read only. Writes those into it; pure apart from that.
 */
export function codexLaunchArgs(o: { home: string; project: string; stateDir: string; statesDir?: string; proxySocket: string; port: number; socat: string; codex: string }): {
  args: string[];
  env: Record<string, string>;
} {
  const codexHome = path.join(o.stateDir, '.codex');
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const readOnly = CODEX_READ_ONLY.map(([name, content]) => {
    const p = path.join(codexHome, name);
    if (content === null) fs.mkdirSync(p, { recursive: true });
    else fs.writeFileSync(p, name === 'config.toml' ? codexConfig() : content);
    return p;
  });
  const command = [q(o.codex), 'app-server', '-c', q('web_search="disabled"'), '-c', q('analytics.enabled=false'), '-c', q('approvals_reviewer="user"')].join(' ');
  const opts = engineJailOptions({
    home: o.home,
    project: o.project,
    stateDir: o.stateDir,
    statesDir: o.statesDir,
    readOnlyFiles: readOnly,
    egress: { proxySocket: o.proxySocket, port: o.port, socat: o.socat },
  });
  return { args: jailArgs(command, opts), env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: o.home, CODEX_HOME: codexHome, LANG: 'C.UTF-8' } };
}

/**
 * Starts the jailed app-server for one session: its egress proxy first, then bwrap, spawned with only
 * the environment above (bwrap's own environment is readable as PID 1's in the jail).
 */
export async function codexLaunch(o: {
  project: string;
  stateDir: string;
  /** The folder of every session's state: the others are hidden from this one. */
  statesDir?: string;
  bwrap: string;
  socat: string;
  codex: string;
}): Promise<{ launch: () => ChildProcessWithoutNullStreams; close: () => Promise<void> }> {
  fs.mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  const proxy = await startEgressProxy({ socketPath: egressSocketPath(), allow: CODEX_HOSTS });
  const port = 18000 + Math.floor(Math.random() * 2000);
  let launch: ReturnType<typeof codexLaunchArgs>;
  try {
    launch = codexLaunchArgs({ home: os.homedir(), project: o.project, stateDir: o.stateDir, statesDir: o.statesDir, proxySocket: proxy.socketPath, port, socat: o.socat, codex: o.codex });
  } catch (e) {
    // Not left listening until Crew restarts.
    await proxy.close();
    throw e;
  }
  const { args, env } = launch;
  return {
    launch: () => spawn(o.bwrap, args, { cwd: o.project, env, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams,
    close: () => proxy.close(),
  };
}
