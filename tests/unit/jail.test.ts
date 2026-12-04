import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { globNamesSecret } from '../../server/hardening/paths';
import { jailArgs } from '../../server/jail';

// The jail the project's own code runs in when Crew starts it (the dev server, test and check
// runs, a bot's unsandboxed jobs): the user's home is hidden but for the projects and the tools
// code needs, the user's runtime folder and desktop are out of reach (server/jail.ts). Bots edit
// that code, so it can't be trusted with anything else.

const home = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
  for (const d of ['.ssh', '.codex', '.cache/pip', '.cargo/bin', '.config/onedrive', 'src/app', '.crew/worktrees/ws1']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  for (const f of ['.ssh/id_ed25519', '.codex/auth.json', '.cargo/credentials.toml', '.gitconfig', '.crew/settings.json', '.crew/settings.json.bak']) fs.writeFileSync(path.join(dir, f), 'x');
  return dir;
};
const binds = (args: string[], flag: '--bind' | '--ro-bind') => args.flatMap((a, i) => (a === flag && args[i + 1] !== '/dev/null' ? [args[i + 1]] : []));
const nulled = (args: string[]) => args.flatMap((a, i) => (a === '--ro-bind' && args[i + 1] === '/dev/null' ? [args[i + 2]] : []));
const tmpfs = (args: string[]) => args.flatMap((a, i) => (a === '--tmpfs' ? [args[i + 1]] : []));

describe("the jail's home", () => {
  it('is hidden whole, then only the projects, the tools and their caches come back: no store of secrets is left to find', () => {
    const h = home();
    const args = jailArgs('npm run dev', { home: h, keep: [path.join(h, 'src', 'app')], crewHome: path.join(h, '.crew'), env: {} });
    expect(args.slice(0, 3)).toEqual(['--dev-bind', '/', '/']);
    expect(tmpfs(args)[0]).toBe(h);
    expect(binds(args, '--bind')).toEqual(expect.arrayContaining([path.join(h, 'src', 'app'), path.join(h, '.cache'), path.join(h, '.cargo')]));
    expect(binds(args, '--ro-bind')).toContain(path.join(h, '.gitconfig'));
    const back = [...binds(args, '--bind'), ...binds(args, '--ro-bind')];
    for (const hidden of ['.ssh', '.codex', '.config', '.crew'])
      expect(
        back.some((b) => b === path.join(h, hidden) || b.startsWith(path.join(h, hidden) + path.sep)),
        hidden,
      ).toBe(false);
    // A credential inside a folder that comes back stays hidden.
    expect(nulled(args)).toContain(path.join(h, '.cargo', 'credentials.toml'));
    expect(args.slice(-4)).toEqual(['--', 'bash', '-c', 'npm run dev']);
  });

  it("keeps Crew's worktrees (a chat's workspace lives there) but nothing else of Crew's data, wherever that is", () => {
    const h = home();
    const crew = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-data-'));
    fs.mkdirSync(path.join(crew, 'worktrees'));
    fs.writeFileSync(path.join(crew, 'settings.json'), '{}');
    fs.writeFileSync(path.join(crew, 'settings.json.bak-1'), '{}');
    const args = jailArgs('x', { home: h, keep: [path.join(crew, 'worktrees')], crewHome: crew, env: {} });
    expect(nulled(args)).toEqual(expect.arrayContaining([path.join(crew, 'settings.json'), path.join(crew, 'settings.json.bak-1')]));
    expect(nulled(args)).not.toContain(path.join(crew, 'worktrees'));
    expect(tmpfs(args)).not.toContain(path.join(crew, 'worktrees'));
  });
});

describe('the jail, against what else holds keys', () => {
  it("hides the user's runtime folder (every agent's socket, the session bus), the desktop's sockets, and the Docker socket", () => {
    const h = home();
    const run = fs.mkdtempSync(path.join(os.tmpdir(), 'run-user-'));
    const x11 = fs.mkdtempSync(path.join(os.tmpdir(), 'x11-'));
    const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-'));
    const sock = path.join(sockDir, 'docker.sock');
    fs.writeFileSync(sock, '');
    const args = jailArgs('x', { home: h, keep: [], env: {}, runtimeDir: run, x11Dir: x11, dockerSockets: [sock] });
    expect(tmpfs(args)).toEqual(expect.arrayContaining([run, x11]));
    expect(nulled(args)).toContain(sock);
  });

  it("hides the project's secret files too, for a run that doesn't need them (tests, checks, jobs)", () => {
    const h = home();
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    fs.writeFileSync(path.join(proj, '.env'), 'KEY=x');
    fs.mkdirSync(path.join(proj, '.env.d'));
    const args = jailArgs('x', { home: h, keep: [proj], env: {}, hide: [path.join(proj, '.env'), path.join(proj, '.env.d')] });
    expect(nulled(args)).toContain(path.join(proj, '.env'));
    expect(tmpfs(args)).toContain(path.join(proj, '.env.d'));
  });
});

describe('the jail, against sockets that drive the user', () => {
  it("hides a terminal multiplexer's sockets, other ssh agents and loose sockets in the temp folder", () => {
    const h = home();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmproot-'));
    for (const d of ['tmux-1000', 'ssh-abc123', 'other']) fs.mkdirSync(path.join(tmp, d));
    const args = jailArgs('x', { home: h, keep: [], env: {}, tmpDir: tmp });
    expect(tmpfs(args)).toEqual(expect.arrayContaining([path.join(tmp, 'tmux-1000'), path.join(tmp, 'ssh-abc123')]));
    expect(tmpfs(args)).not.toContain(path.join(tmp, 'other'));
  });

  it("hides uv's credentials inside the folder that comes back", () => {
    const h = home();
    fs.mkdirSync(path.join(h, '.local', 'share', 'uv'), { recursive: true });
    fs.writeFileSync(path.join(h, '.local', 'share', 'uv', 'credentials.toml'), 'x');
    expect(nulled(jailArgs('x', { home: h, keep: [], env: {} }))).toContain(path.join(h, '.local', 'share', 'uv', 'credentials.toml'));
  });

  it('hides what a link to a secret points at, and skips a link to nothing (bwrap would fail the whole run)', () => {
    const h = home();
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    fs.writeFileSync(path.join(proj, '.env'), 'x');
    fs.symlinkSync(path.join(proj, '.env'), path.join(proj, 'link.env'));
    fs.symlinkSync(path.join(proj, 'gone'), path.join(proj, 'dangling.env'));
    const args = jailArgs('x', { home: h, keep: [proj], env: {}, hide: [path.join(proj, 'link.env'), path.join(proj, 'dangling.env')] });
    expect(nulled(args)).toContain(path.join(proj, '.env'));
    expect(nulled(args)).not.toContain(path.join(proj, 'link.env'));
    expect(args.join(' ')).not.toContain('dangling');
  });
});

describe('a glob naming secret files', () => {
  it("is one whose words name a secret, not one that shares a secret file's extension", () => {
    for (const g of ['.env*', '.e?v', '.e*', '*.{env,yml}', 'secrets.*', '*credentials*', '*.pem', 'id_*']) expect(globNamesSecret(g, true), g).toBe(true);
    for (const g of ['*.json', '*.yaml', '*.yml', 'k8s/*.yml', 'src/**/*.json', '.*', '*', '*.md', '.eslintrc*', '.editorconfig*']) expect(globNamesSecret(g, true), g).toBe(false);
  });
});
