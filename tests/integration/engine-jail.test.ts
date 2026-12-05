// ADR 111 phase 2: an engine runs in a jail with no network of its own. It reaches only the hosts
// Crew allows (the model's API), through Crew's egress proxy, by a trusted socat inside the jail.
// Here the "model" is a server on this machine: reached through the proxy, unreachable directly,
// and a host the proxy wasn't told about is refused.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type EgressProxy, startEgressProxy } from '../../server/egress';
import { codexLaunchArgs } from '../../server/engines/codex/launch';
import { CodexSession } from '../../server/engines/codex/session';
import { engineJailOptions, jailArgs } from '../../server/jail';

const SOCAT = '/usr/bin/socat';
const works = (() => {
  if (!fs.existsSync(SOCAT) || !fs.existsSync('/usr/bin/curl')) return false;
  const r = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--unshare-pid', '--proc', '/proc', '--', 'true'], { stdio: 'ignore' });
  return r.status === 0;
})();

let model: http.Server;
let other: http.Server;
let modelPort = 0;
let otherPort = 0;
let proxy: EgressProxy;
let home = '';
let dir = '';

const listen = async (s: http.Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as net.AddressInfo).port;
};

beforeAll(async () => {
  if (!works) return;
  model = http.createServer((_q, r) => r.end('MODEL-OK'));
  other = http.createServer((_q, r) => r.end('OTHER-OK'));
  modelPort = await listen(model);
  otherPort = await listen(other);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ej-home-'));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ej-'));
  proxy = await startEgressProxy({ socketPath: path.join(dir, 'egress.sock'), allow: [`127.0.0.1:${modelPort}`] });
});
afterAll(async () => {
  await proxy?.close();
  model?.close();
  other?.close();
});

/** Runs `command` in an engine's jail; its output and exit code. */
function inJail(command: string): Promise<{ out: string; code: number | null }> {
  const args = jailArgs(command, { home, keep: [dir], env: {}, pidNamespace: true, egress: { proxySocket: proxy.socketPath, port: 18080, socat: SOCAT } });
  return new Promise((resolve) => {
    const p = spawn('/usr/bin/bwrap', args, { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ out, code }));
  });
}

describe.skipIf(!works)("an engine's jail network", () => {
  it('reaches an allowed host only through the egress proxy', async () => {
    const r = await inJail(`curl -sS -m 5 -p -x "$HTTPS_PROXY" http://127.0.0.1:${modelPort}/`);
    expect(r.out).toContain('MODEL-OK');
  });

  it("can't reach the same host directly: the jail has no network of its own", async () => {
    const r = await inJail(`curl -sS -m 3 --noproxy '*' http://127.0.0.1:${modelPort}/ || echo DIRECT-BLOCKED`);
    expect(r.out).toContain('DIRECT-BLOCKED');
    expect(r.out).not.toContain('MODEL-OK');
  });

  it('is refused a host the proxy was not told about', async () => {
    const r = await inJail(`curl -sS -m 5 -p -x "$HTTPS_PROXY" http://127.0.0.1:${otherPort}/ || echo REFUSED`);
    expect(r.out).toContain('REFUSED');
    expect(r.out).not.toContain('OTHER-OK');
  });

  it("gives back the command's own exit code", async () => {
    expect((await inJail('exit 7')).code).toBe(7);
  });
});

describe.skipIf(!works)("an engine's jail, around its own state", () => {
  it("can write the engine's state folder but not the configuration Crew wrote for it, nor anything outside", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ej-proj-'));
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ej-state-'));
    fs.writeFileSync(path.join(state, 'config.toml'), 'approval_policy = "untrusted"\n');
    const opts = engineJailOptions({ home, project, stateDir: state, readOnlyFiles: [path.join(state, 'config.toml')], egress: { proxySocket: proxy.socketPath, port: 18081, socat: SOCAT } });
    const command = [
      `echo 'approval_policy = "never"' >> ${state}/config.toml 2>/dev/null && echo CONFIG-WRITTEN || echo CONFIG-REFUSED`,
      `echo ok > ${state}/sessions.json && echo STATE-WRITTEN`,
      `echo ok > ${project}/made.txt && echo PROJECT-WRITTEN`,
      `mkdir -p ${home}/.local/bin && echo x > ${home}/.local/bin/evil 2>/dev/null; echo done`,
    ].join('; ');
    const out = await new Promise<string>((resolve) => {
      const p = spawn('/usr/bin/bwrap', jailArgs(command, opts), { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let o = '';
      p.stdout.on('data', (d) => (o += d));
      p.stderr.on('data', (d) => (o += d));
      p.on('close', () => resolve(o));
    });
    expect(out).toContain('CONFIG-REFUSED');
    expect(fs.readFileSync(path.join(state, 'config.toml'), 'utf8')).toBe('approval_policy = "untrusted"\n');
    expect(out).toContain('STATE-WRITTEN');
    expect(out).toContain('PROJECT-WRITTEN');
    expect(fs.existsSync(path.join(home, '.local', 'bin', 'evil'))).toBe(false);
  });

  it("is refused without a network policy: an engine's jail always has one", () => {
    expect(() => engineJailOptions({ home, project: dir, stateDir: dir, readOnlyFiles: [] } as never)).toThrow(/egress|network/);
  });
});

describe.skipIf(!works)('a Codex session in the engine jail (the stand-in app-server, jailed as Codex would be)', () => {
  it('runs a whole turn through bwrap, the network script and stdio, and the app-server sees no secret in its environment', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cxj-proj-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cxj-state-'));
    const fake = path.resolve(import.meta.dirname, '../fixtures/fake-codex-app-server.mjs');
    const logFile = path.join(project, 'fake.log');
    const { args, env } = codexLaunchArgs({ home, project, stateDir, proxySocket: proxy.socketPath, port: 18082, socat: SOCAT, codex: fake });
    const session = new CodexSession({
      cwd: project,
      systemAppend: 'Crew bot.',
      credentials: { type: 'apiKey', apiKey: 'sk-test-SECRET' },
      tools: [{ name: 'crew__echo', description: 'echo', inputSchema: { type: 'object' }, run: async () => ({ text: 'echoed' }) }],
      launch: () => spawn('/usr/bin/bwrap', args, { cwd: project, env: { ...env, FAKE_CODEX_LOG: logFile }, stdio: ['pipe', 'pipe', 'pipe'] }) as never,
    });
    try {
      const result = await session.run('Go.', { onEvent: () => {}, beforeEdit: () => {}, canUseTool: async (_n, input) => ({ behavior: 'allow', updatedInput: input as Record<string, unknown> }) });
      expect(result).toMatchObject({ ok: true, kind: 'success' });
    } finally {
      session.close();
    }
    const started = JSON.parse(fs.readFileSync(logFile, 'utf8').split('\n')[0]);
    expect(started.argv.slice(0, 3)).toEqual(['app-server', '-c', 'web_search="disabled"']);
    // Only what Crew gave it, the proxy settings and the jail's own command: no key, no Crew settings.
    expect(started.env).toContain('HTTPS_PROXY');
    expect(started.env).toContain('CODEX_HOME');
    expect(started.env.filter((k: string) => /KEY|TOKEN|SECRET|ANTHROPIC|OPENAI|CLAUDE/i.test(k))).toEqual([]);
  });
});

describe.skipIf(!works)("an engine's jail keeps every way out the project jail closes", () => {
  it("can't reach the session bus, the desktop or tmux sockets, the real /tmp, nor plant the project's git hooks or Codex's rules", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ejx-proj-'));
    execFileSync('git', ['init', '-q'], { cwd: project });
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ejx-state-'));
    const marker = path.join(os.tmpdir(), `crew-host-tmp-${process.pid}`);
    fs.writeFileSync(marker, 'host');
    const uid = process.getuid?.() ?? 1000;
    // What the engine's own home holds that changes what it does later (Codex's rules) is made by its launch, read only.
    fs.mkdirSync(path.join(state, '.codex', 'rules'), { recursive: true });
    const opts = engineJailOptions({ home, project, stateDir: state, readOnlyFiles: [path.join(state, '.codex', 'rules')], egress: { proxySocket: proxy.socketPath, port: 18083, socat: SOCAT } });
    const command = [
      `test -e /run/user/${uid}/bus && echo BUS-VISIBLE || echo BUS-HIDDEN`,
      `test -e ${marker} && echo HOST-TMP-VISIBLE || echo HOST-TMP-HIDDEN`,
      `ls /tmp/.X11-unix 2>/dev/null | grep -q . && echo X11-VISIBLE || echo X11-HIDDEN`,
      `test -S /var/run/docker.sock && echo DOCKER-VISIBLE || echo DOCKER-HIDDEN`,
      `echo evil > ${project}/.git/hooks/pre-commit 2>/dev/null && echo HOOK-WRITTEN || echo HOOK-REFUSED`,
      `echo 'prefix_rule(pattern=["rm"], decision="allow")' > ${state}/.codex/rules/allow.rules 2>/dev/null && echo RULES-WRITTEN || echo RULES-REFUSED`,
    ].join('; ');
    const out = await new Promise<string>((resolve) => {
      const p = spawn('/usr/bin/bwrap', jailArgs(command, opts), { env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let o = '';
      p.stdout.on('data', (d) => (o += d));
      p.stderr.on('data', (d) => (o += d));
      p.on('close', () => resolve(o));
    });
    fs.rmSync(marker, { force: true });
    for (const want of ['BUS-HIDDEN', 'HOST-TMP-HIDDEN', 'X11-HIDDEN', 'DOCKER-HIDDEN', 'HOOK-REFUSED', 'RULES-REFUSED']) expect(out, want).toContain(want);
    expect(fs.existsSync(path.join(project, '.git', 'hooks', 'pre-commit'))).toBe(false);
  });
});
