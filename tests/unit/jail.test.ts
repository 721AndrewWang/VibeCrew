import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { globNamesSecret } from '../../server/hardening/paths';
import { engineJailOptions, jailArgs, jailed, projectJailOptions, protectedIn } from '../../server/jail';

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
const within = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);
const tmpfs = (args: string[]) => args.flatMap((a, i) => (a === '--tmpfs' ? [args[i + 1]] : []));

describe("the jail's home", () => {
  it('is hidden whole, then only the projects, the tools and their caches come back: no store of secrets is left to find', () => {
    const h = home();
    const args = jailArgs('npm run dev', { home: h, keep: [path.join(h, 'src', 'app')], crewHome: path.join(h, '.crew'), env: {} });
    expect(tmpfs(args)).toContain(h);
    expect(binds(args, '--bind')).toContain(path.join(h, 'src', 'app'));
    expect(binds(args, '--ro-bind')).toContain(path.join(h, '.cargo'));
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
  it('gives the jail temp folders of its own: nothing in the real ones (tmux, an ssh agent, the desktop) is there, and a project inside one still comes back', () => {
    const h = home();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tmproot-'));
    const proj = path.join(tmp, 'proj');
    fs.mkdirSync(proj);
    const args = jailArgs('x', { home: h, keep: [proj], env: {}, tmpDirs: [tmp] });
    expect(tmpfs(args)).toContain(tmp);
    // The project is bound after its temp folder is emptied.
    expect(args.lastIndexOf(proj)).toBeGreaterThan(args.indexOf(tmp));
    expect(binds(args, '--bind')).toContain(proj);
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

// What the jail may write: the project it runs in, a temp folder of its own and the caches that
// installs fill; never a folder whose programs the user runs later with their credentials
// (~/.local/bin, a toolchain's shims), another project, or the project's git hooks and config.
describe("the jail's writes", () => {
  const toolHome = () => {
    const h = home();
    for (const d of ['.local/bin', '.cargo/registry', '.nvm/versions', '.cache/uv', '.cache/ms-playwright', 'other/proj', 'src/app/.git/hooks']) fs.mkdirSync(path.join(h, d), { recursive: true });
    fs.writeFileSync(path.join(h, '.cargo/bin/cargo'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(h, 'src/app/.git/config'), '[core]\n');
    return h;
  };

  it('starts from a read-only filesystem with its own /dev, /proc and process namespace', () => {
    const args = jailArgs('x', { home: toolHome(), keep: [], env: {} });
    expect(args.slice(0, 3)).toEqual(['--ro-bind', '/', '/']);
    expect(args).not.toContain('--dev-bind');
    expect(args.join(' ')).toContain('--dev /dev');
    expect(args.join(' ')).toContain('--proc /proc');
    expect(args).toContain('--unshare-pid');
  });

  it("brings toolchains and their bin folders back read only, and installs' stores writable but the jail's own", () => {
    const h = toolHome();
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jcache-'));
    const args = jailArgs('x', { home: h, keep: [], env: {}, cacheHome: own });
    const dests = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 2]] : []));
    for (const p of ['.local/bin', '.cargo', '.nvm', '.cache/ms-playwright']) {
      expect(dests('--bind'), p).not.toContain(path.join(h, p));
      expect(dests('--ro-bind'), p).toContain(path.join(h, p));
    }
    for (const p of ['.cargo/registry', '.cache/uv']) {
      const i = args.findIndex((a, j) => a === '--bind' && args[j + 2] === path.join(h, p));
      expect(args[i + 1], p).toBe(path.join(own, p));
    }
    // Never the user's real cache folder, whole or in part.
    expect(binds(args, '--bind').some((b) => within(b, path.join(h, '.cache')) || within(b, path.join(h, '.cargo')))).toBe(false);
    // Without a cache of its own, a store doesn't come back at all.
    expect(binds(jailArgs('x', { home: h, keep: [], env: {} }), '--bind')).not.toContain(path.join(h, '.cache', 'uv'));
  });

  it("makes other projects read only, and the project's git hooks and config read only inside it", () => {
    const h = toolHome();
    const app = path.join(h, 'src', 'app');
    const other = path.join(h, 'other', 'proj');
    const args = jailArgs('x', { home: h, keep: [app], readOnly: [other], protect: [path.join(app, '.git', 'hooks'), path.join(app, '.git', 'config')], env: {} });
    expect(binds(args, '--ro-bind')).toEqual(expect.arrayContaining([other, path.join(app, '.git', 'hooks'), path.join(app, '.git', 'config')]));
    expect(binds(args, '--bind')).not.toContain(other);
    expect(args.lastIndexOf(path.join(app, '.git', 'hooks'))).toBeGreaterThan(args.indexOf(app));
  });
});

const bwrap = ['/usr/bin/bwrap', '/usr/local/bin/bwrap'].find((b) => fs.existsSync(b));
const bwrapWorks = !!bwrap && spawnSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--', 'true']).status === 0;

describe.skipIf(!bwrapWorks)('code in the real jail', () => {
  it("can't write a program the user runs later, another project, or the project's git hooks, but can write the project, its temp folder and caches", () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jhome-'));
    for (const d of ['.local/bin', '.cargo/bin', '.cache/uv', 'other', 'app/.git/hooks']) fs.mkdirSync(path.join(h, d), { recursive: true });
    fs.writeFileSync(path.join(h, '.cargo/bin/cargo'), 'REAL\n');
    // Outside the temp folders (the jail's are its own): a folder of the real home, which the jail's home is not.
    const outside = fs.mkdtempSync(path.join(os.homedir(), '.crew-jail-outside-'));
    const app = path.join(h, 'app');
    const command = [
      `echo evil > ${h}/.local/bin/evil`,
      `echo evil >> ${h}/.cargo/bin/cargo`,
      `echo evil > ${h}/other/planted`,
      `echo evil > ${outside}/planted`,
      `echo evil > ${app}/.git/hooks/pre-commit`,
      `echo ok > ${app}/built`,
      `echo ok > ${h}/.cache/uv/entry`,
      `echo ok > /tmp/${path.basename(h)}-scratch && cat /tmp/${path.basename(h)}-scratch > /dev/null && echo tmp-ok`,
    ]
      .map((c) => `(${c}) 2>/dev/null;`)
      .join(' ');
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jcache-'));
    const args = jailArgs(command, { home: h, keep: [app], readOnly: [path.join(h, 'other')], protect: [path.join(app, '.git', 'hooks')], env: {}, tmpDirs: ['/tmp'], cacheHome: own });
    const r = spawnSync(bwrap!, args, { encoding: 'utf8' });
    expect(r.stdout).toContain('tmp-ok');
    expect(fs.existsSync(path.join(h, '.local/bin/evil'))).toBe(false);
    expect(fs.readFileSync(path.join(h, '.cargo/bin/cargo'), 'utf8')).toBe('REAL\n');
    expect(fs.existsSync(path.join(h, 'other/planted'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'planted'))).toBe(false);
    fs.rmSync(outside, { recursive: true, force: true });
    expect(fs.existsSync(path.join(app, '.git/hooks/pre-commit'))).toBe(false);
    expect(fs.readFileSync(path.join(app, 'built'), 'utf8')).toBe('ok\n');
    expect(fs.existsSync(path.join(h, '.cache/uv/entry'))).toBe(false);
    expect(fs.readFileSync(path.join(own, '.cache/uv/entry'), 'utf8')).toBe('ok\n');
    expect(fs.existsSync(`/tmp/${path.basename(h)}-scratch`)).toBe(false);
  });

  it("can't see another process: not its environment, its command line (tokens are passed there too), nor signal it", async () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jhome-'));
    const other = spawn('bash', ['-c', 'sleep 30; true', 'SECRET-CMDLINE-7f3a'], { env: { PATH: process.env.PATH, JAIL_PROBE: 'SECRET-ENVIRON-7f3a' }, stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const probe = `cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -c 'SECRET[-]'; kill -0 ${other.pid} 2>/dev/null && echo signalled; true`;
      const r = spawnSync(bwrap!, jailArgs(probe, { home: h, keep: [], env: {} }), { encoding: 'utf8' });
      expect(r.stdout.trim()).toBe('0');
    } finally {
      other.kill();
    }
  });
});

describe.skipIf(!bwrapWorks)('the real jail, against what runs later outside it', () => {
  const git = (cwd: string, ...a: string[]) =>
    spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const repo = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jrepo-'));
    const main = path.join(root, 'main');
    fs.mkdirSync(main);
    git(main, 'init', '-q');
    fs.writeFileSync(path.join(main, 'a'), 'a');
    git(main, 'add', '.');
    git(main, 'commit', '-qm', 'a');
    git(main, 'worktree', 'add', '-q', path.join(root, 'wt'));
    return { root, main, wt: path.join(root, 'wt') };
  };
  const run = (top: string, command: string, extra: Partial<Parameters<typeof jailArgs>[1]> = {}) => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jhome-'));
    const { protect, gitFolders } = protectedIn(top);
    return spawnSync(bwrap!, jailArgs(command, { home: h, keep: [top], readOnly: gitFolders, protect, env: {}, ...extra }), { encoding: 'utf8', cwd: top });
  };

  it("can't swap the project's git folder for one of its own, nor point a worktree's git at another", () => {
    const { main, wt } = repo();
    run(main, 'mv .git .git-old; mkdir -p .git; echo x > .git/HEAD; true');
    expect(fs.existsSync(path.join(main, '.git-old'))).toBe(false);
    expect(git(main, 'status', '--short').status).toBe(0);
    const gitdir = fs.readFileSync(path.join(wt, '.git'), 'utf8').replace('gitdir:', '').trim();
    const commondir = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8');
    run(wt, `echo /tmp > ${gitdir}/commondir; echo 'gitdir: /tmp' > .git; true`);
    expect(fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8')).toBe(commondir);
    expect(fs.readFileSync(path.join(wt, '.git'), 'utf8')).toContain(gitdir);
  });

  it("can't create Claude Code's or the editor's settings in the project", () => {
    const { main } = repo();
    run(main, 'mkdir -p .claude .vscode; echo hook > .claude/settings.json; echo task > .vscode/tasks.json; true');
    expect(fs.existsSync(path.join(main, '.claude', 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(main, '.vscode', 'tasks.json'))).toBe(false);
  });

  it("can't create Codex's settings in the project either, nor change existing ones (ADR 111)", () => {
    const { main } = repo();
    run(main, 'mkdir -p .codex; echo \'approval_policy = "never"\' > .codex/config.toml; true');
    expect(fs.existsSync(path.join(main, '.codex', 'config.toml'))).toBe(false);
    const { main: other } = repo();
    fs.mkdirSync(path.join(other, '.codex'));
    fs.writeFileSync(path.join(other, '.codex', 'hooks.json'), '{}');
    run(other, 'echo \'{"hooks":1}\' > .codex/hooks.json; true');
    expect(fs.readFileSync(path.join(other, '.codex', 'hooks.json'), 'utf8')).toBe('{}');
  });

  it("fills caches of its own, never the user's, which their own installs and builds would run", () => {
    const { main } = repo();
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jhome-'));
    for (const d of ['.cache/uv', '.cargo/registry']) fs.mkdirSync(path.join(h, d), { recursive: true });
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jcache-'));
    const r = spawnSync(
      bwrap!,
      jailArgs(`echo w > ${h}/.cache/uv/entry; echo w > ${h}/.cargo/registry/entry; echo w > ${h}/.npm/entry && echo npm-ok`, { home: h, keep: [main], env: {}, cacheHome: own }),
      { encoding: 'utf8' },
    );
    expect(r.stdout).toContain('npm-ok');
    expect(fs.existsSync(path.join(h, '.cache/uv/entry'))).toBe(false);
    expect(fs.existsSync(path.join(h, '.cargo/registry/entry'))).toBe(false);
    for (const rel of ['.cache/uv/entry', '.cargo/registry/entry', '.npm/entry']) expect(fs.readFileSync(path.join(own, rel), 'utf8'), rel).toBe('w\n');
  });

  it("hides a project's secret where the project shows through a link too, and keeps a temp folder inside ~/.cache writable", () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jhome-'));
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jdata-'));
    fs.mkdirSync(path.join(data, 'proj'));
    fs.writeFileSync(path.join(data, 'proj', '.env'), 'SECRET-DOTENV');
    fs.symlinkSync(path.join(data, 'proj'), path.join(h, 'proj'));
    fs.mkdirSync(path.join(h, '.cache', 'uv'), { recursive: true });
    const tmp = path.join(h, '.cache', 'tmp');
    fs.mkdirSync(tmp);
    const r = spawnSync(
      bwrap!,
      jailArgs(`cat ${h}/proj/.env; echo x > ${tmp}/t && echo tmp-ok`, {
        home: h,
        keep: [path.join(h, 'proj')],
        hide: [path.join(h, 'proj', '.env')],
        env: {},
        tmpDirs: [tmp],
        cacheHome: fs.mkdtempSync(path.join(os.tmpdir(), 'crew-jcache-')),
      }),
      { encoding: 'utf8' },
    );
    expect(r.stdout).not.toContain('SECRET');
    expect(r.stdout).toContain('tmp-ok');
  });

  // Through jailed() itself, as Crew runs the project's code.
  const viaCrew = (top: string, command: string) => {
    const { file, args } = jailed(command, top, {});
    return spawnSync(file, args, { encoding: 'utf8', cwd: top });
  };

  it("keeps a project whose .git or .claude is a link read only (a link's name can't be protected), and a dangling one doesn't stop the run", () => {
    const { main } = repo();
    fs.renameSync(path.join(main, '.git'), path.join(main, '.gitreal'));
    fs.symlinkSync('.gitreal', path.join(main, '.git'));
    const r = viaCrew(main, 'rm .git 2>/dev/null; mkdir .git 2>/dev/null; echo w > built 2>/dev/null; echo ran');
    expect(r.stdout).toContain('ran');
    expect(fs.lstatSync(path.join(main, '.git')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(main, 'built'))).toBe(false);
    const other = repo().main;
    fs.symlinkSync('missing-target', path.join(other, '.claude'));
    const r2 = viaCrew(other, 'mkdir -p missing-target 2>/dev/null; echo hook > missing-target/settings.json 2>/dev/null; echo ran');
    expect(r2.stdout).toContain('ran');
    expect(fs.existsSync(path.join(other, 'missing-target', 'settings.json'))).toBe(false);
  });
});

describe("an engine's jail, without a network of its own (ADR 111 phase 2)", () => {
  it('gets no network but loopback, the egress socket, a forwarder to it and the proxy settings', () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
    const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-egress-')), 'egress.sock');
    fs.writeFileSync(sock, '');
    const args = jailArgs('codex app-server', { home: h, keep: [], env: {}, egress: { proxySocket: sock, port: 18080, socat: '/usr/bin/socat' } });
    expect(args).toContain('--unshare-net');
    const bind = args.findIndex((a, i) => (a === '--bind' || a === '--ro-bind') && args[i + 1] === sock);
    expect(bind).toBeGreaterThan(-1);
    const env = (name: string) => {
      const i = args.findIndex((a, j) => a === '--setenv' && args[j + 1] === name);
      return i >= 0 ? args[i + 2] : undefined;
    };
    for (const v of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy']) expect(env(v), v).toBe('http://127.0.0.1:18080');
    const script = args.at(-1) as string;
    expect(args.slice(-4, -1)).toEqual(['--', 'bash', '-c']);
    expect(script).toContain('/usr/bin/socat');
    expect(script).toContain(`UNIX-CONNECT:${sock}`);
    expect(script).toContain('TCP-LISTEN:18080,bind=127.0.0.1');
    // The command itself is passed apart from the script, not spliced into it.
    expect(script).not.toContain('codex app-server');
    expect(env('CREW_JAIL_COMMAND')).toBe('codex app-server');
  });

  it('keeps the network as it was when no egress is given', () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-home-'));
    expect(jailArgs('x', { home: h, keep: [], env: {} })).not.toContain('--unshare-net');
  });
});

describe("an engine's jail and the other engines' state", () => {
  it("hides the state folders beside its own (other chats' and bots' threads), wherever Crew keeps its data", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-states-'));
    const own = path.join(parent, 'c_1-b_1');
    const other = path.join(parent, 'c_2-b_1');
    fs.mkdirSync(own);
    fs.mkdirSync(other);
    const sock = path.join(parent, 's.sock');
    fs.writeFileSync(sock, '');
    const o = engineJailOptions({ project: own, stateDir: own, statesDir: parent, readOnlyFiles: [], egress: { proxySocket: sock, port: 18100, socat: '/usr/bin/socat' } });
    expect(o.hide).toContain(fs.realpathSync(other));
    expect(o.hide).toContain(fs.realpathSync(sock));
    expect(o.hide).not.toContain(fs.realpathSync(own));
  });
});

describe("the project jail and Codex's sign-in", () => {
  it('hides it wherever CODEX_HOME puts it, not only at home', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-codex-home-'));
    const was = process.env.CODEX_HOME;
    process.env.CODEX_HOME = dir;
    try {
      expect(projectJailOptions(dir, {}).hide).toContain(path.join(dir, 'auth.json'));
    } finally {
      if (was === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = was;
    }
  });
});
