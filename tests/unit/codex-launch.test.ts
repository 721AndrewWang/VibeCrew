import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CODEX_HOSTS, codexConfig, codexLaunchArgs } from '../../server/engines/codex/launch';

// ADR 111 phase 4: how Crew starts `codex app-server`. In the engine jail (no network but Crew's
// egress proxy, which allows only Codex's model hosts), with the configuration Crew wrote for it read
// only, every call asking first, hosted web search, analytics and the self-updating daemon off, and
// no credential anywhere in its command line or configuration (the login goes over the protocol).

const setup = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cx-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cx-proj-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cx-state-'));
  const sock = path.join(stateDir, 'egress.sock');
  fs.writeFileSync(sock, '');
  return { home, project, stateDir, sock };
};

describe("Crew's way of starting Codex", () => {
  it('writes a configuration that Codex accepts, sends nothing off the machine, and leaves asking to the thread', () => {
    const c = codexConfig();
    // Codex 0.154 refuses to start with approval_policy = "untrusted" in its configuration ("no longer
    // supported"): the thread asks for it instead (thread/start's approvalPolicy, CodexSession).
    expect(c).not.toContain('approval_policy');
    expect(c).toContain('approvals_reviewer = "user"');
    expect(c).toContain('web_search = "disabled"');
    expect(c).toMatch(/\[analytics\]\s*\nenabled = false/);
    expect(c).toContain('daemon_auto_start = false');
    expect(c).toContain('daemon_updates = false');
    // The sign-in Crew hands it lives in its memory only: never a file in its state folder (an API key would be).
    expect(c).toContain('cli_auth_credentials_store = "ephemeral"');
  });

  it("turns off what Crew doesn't gate: sub-agents (their threads would take Codex's own approvals), browser and computer use, apps and plugins", () => {
    const features = codexConfig().split('[features]')[1] ?? '';
    for (const f of [
      'multi_agent',
      'browser_use',
      'browser_use_external',
      'computer_use',
      'in_app_browser',
      'apps',
      'plugins',
      'remote_plugin',
      'image_generation',
      'skill_mcp_dependency_install',
      'tool_suggest',
    ])
      expect(features, f).toMatch(new RegExp(`^${f} = false$`, 'm'));
  });

  it('runs it in the engine jail: no network but the egress proxy, its configuration read only, Codex home its own', () => {
    const { home, project, stateDir, sock } = setup();
    const { args, env } = codexLaunchArgs({ home, project, stateDir, proxySocket: sock, port: 18090, socat: '/usr/bin/socat', codex: '/usr/local/bin/codex' });
    expect(args).toContain('--unshare-net');
    const codexHome = path.join(stateDir, '.codex');
    // Everything in its home that changes what it does later is there, and read only.
    for (const name of ['config.toml', 'rules', 'skills', 'prompts', 'AGENTS.md', 'AGENTS.override.md', 'hooks.json']) {
      const p = fs.realpathSync(path.join(codexHome, name));
      expect(
        args.some((a, i) => a === '--ro-bind' && args[i + 1] === p),
        name,
      ).toBe(true);
    }
    expect(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8')).toBe(codexConfig());
    const command = args[args.findIndex((a, i) => a === '--setenv' && args[i + 1] === 'CREW_JAIL_COMMAND') + 2];
    expect(command).toMatch(/^'\/usr\/local\/bin\/codex' app-server/);
    // Named .codex, so Crew's gate refuses any approved patch or command that writes in it.
    expect(env.CODEX_HOME).toBe(codexHome);
    expect(path.basename(env.CODEX_HOME)).toBe('.codex');
    expect(JSON.stringify({ args, env })).not.toMatch(/OPENAI_API_KEY|sk-|access_token/i);
  });

  it("lets the proxy reach only Codex's own hosts", () => {
    expect(CODEX_HOSTS).toEqual(['chatgpt.com:443', 'api.openai.com:443']);
  });
});
