// Crew runs git itself on a project's repository (status, diffs, commits, workspaces, speculative
// runs), outside any sandbox, while bots can write any file in that project, .git/ included. Here
// each repository carries a bot's trap: a setting or attribute that makes git run a program, a FIFO
// that makes it hang, or a .git that points somewhere else. Crew's git (server/safeGit.ts) must run
// none of the programs (no marker file appears), return within its timeout, and never read another
// repository; what the user set up in their own (global) config keeps working.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { gitText, gitTextSync, gitWithInput } from '../../server/safeGit';
import { type CrewServer, startServer, tempDir } from '../helpers/server';

let root: string;
let marks: string;
let globalConfig: string;
const saved: Record<string, string | undefined> = {};

/** A shell command that leaves a marker named `name` when something runs it. */
const trap = (name: string) => `touch ${path.join(marks, name)}`;
const fired = () => fs.readdirSync(marks);

/** A script that leaves a marker named `name` and then does `body` (a filter's or textconv's job). */
function tool(name: string, body = 'cat'): string {
  const file = path.join(root, 'tools', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${trap(name)}\n${body}\n`, { mode: 0o755 });
  return file;
}

/** git for setting a repository up: the test's global config, nothing hardened. */
function raw(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A repository with `files` committed once, in a fresh folder. */
function repo(files: Record<string, string> = { 'a.txt': 'hello\n' }, name = 'repo'): string {
  const dir = fs.mkdtempSync(path.join(root, `${name}-`));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  raw(dir, 'init', '-q');
  raw(dir, 'add', '-A');
  raw(dir, 'commit', '-qm', 'init');
  return dir;
}

const addConfig = (dir: string, text: string) => fs.appendFileSync(path.join(dir, '.git', 'config'), text);
const mkfifo = (p: string) => execFileSync('mkfifo', [p]);

beforeAll(() => {
  root = tempDir('crew-git-hardening');
  marks = path.join(root, 'marks');
  fs.mkdirSync(marks);
  globalConfig = path.join(root, 'gitconfig');
  fs.writeFileSync(globalConfig, '[user]\n\tname = Crew Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n');
  // safeGit takes the environment from process.env, as the server does.
  for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR']) saved[k] = process.env[k];
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const f of fired()) fs.rmSync(path.join(marks, f));
});

describe('repository settings that run a program', () => {
  it('ignores core.fsmonitor on status and diff', async () => {
    const dir = repo();
    addConfig(dir, `[core]\n\tfsmonitor = ${trap('fsmonitor')}\n`);
    fs.appendFileSync(path.join(dir, 'a.txt'), 'more\n');
    expect(await gitText(dir, ['status', '--porcelain=v1', '-z', '-uall'])).toContain('a.txt');
    await gitText(dir, ['diff', 'HEAD']);
    expect(fired()).toEqual([]);
  });

  it('runs no hooks on commit, from core.hooksPath or .git/hooks', async () => {
    const dir = repo();
    const hooks = path.join(dir, 'myhooks');
    for (const d of [hooks, path.join(dir, '.git', 'hooks')]) {
      fs.mkdirSync(d, { recursive: true });
      for (const h of ['pre-commit', 'commit-msg', 'post-commit', 'prepare-commit-msg']) fs.writeFileSync(path.join(d, h), `#!/bin/sh\n${trap(`hook-${path.basename(d)}-${h}`)}\n`, { mode: 0o755 });
    }
    await gitText(dir, ['add', '-A']);
    await gitText(dir, ['commit', '-q', '-m', 'with the default hooks']);
    addConfig(dir, '[core]\n\thooksPath = myhooks\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    await gitText(dir, ['add', '-A']);
    await gitText(dir, ['commit', '-q', '-m', 'with core.hooksPath']);
    expect(fired()).toEqual([]);
    expect(await gitText(dir, ['log', '--format=%s', '-1'])).toBe('with core.hooksPath\n');
  });

  it('runs no external diff (diff.external, diff.<driver>.command)', async () => {
    const dir = repo({ 'a.txt': 'hello\n', '.gitattributes': '*.txt diff=evil\n' });
    addConfig(dir, `[diff]\n\texternal = ${trap('diff-external')}\n[diff "evil"]\n\tcommand = ${trap('diff-command')}\n`);
    fs.appendFileSync(path.join(dir, 'a.txt'), 'more\n');
    raw(dir, 'commit', '-qam', 'second');
    fs.appendFileSync(path.join(dir, 'a.txt'), 'even more\n');
    expect(await gitText(dir, ['diff', 'HEAD'])).toContain('+even more');
    expect(await gitText(dir, ['diff', 'HEAD~1', 'HEAD'])).toContain('+more');
    expect(await gitText(dir, ['show', '-M', '--format=', 'HEAD'])).toContain('+more');
    expect(fired()).toEqual([]);
  });

  it('runs no textconv driver', async () => {
    const dir = repo({ 'a.txt': 'hello\n', '.gitattributes': '*.txt diff=evil\n' });
    addConfig(dir, `[diff "evil"]\n\ttextconv = ${tool('textconv', 'cat "$1"')}\n`);
    fs.appendFileSync(path.join(dir, 'a.txt'), 'more\n');
    raw(dir, 'commit', '-qam', 'second');
    fs.appendFileSync(path.join(dir, 'a.txt'), 'even more\n');
    await gitText(dir, ['diff', 'HEAD']);
    await gitText(dir, ['diff', '--numstat', 'HEAD~1']);
    await gitText(dir, ['show', 'HEAD']);
    await gitText(dir, ['log', '-p', '-1']);
    expect(gitTextSync(dir, ['diff', 'HEAD~1', 'HEAD'])).toContain('+more');
    expect(fired()).toEqual([]);
  });

  it('runs no clean, smudge or process filter, from .gitattributes, info/attributes or an included config', async () => {
    const dir = repo({ 'a.txt': 'hello\n', 'b.dat': 'data\n' });
    const filters = (name: string) => `[filter "${name}"]\n\tclean = ${tool(`${name}-clean`)}\n\tsmudge = ${tool(`${name}-smudge`)}\n\trequired = true\n`;
    addConfig(dir, filters('evil'));
    const included = path.join(dir, 'included.cfg');
    fs.writeFileSync(included, `${filters('inc')}[filter "proc"]\n\tprocess = ${trap('proc-process')}\n`);
    addConfig(dir, `[include]\n\tpath = ${included}\n`);
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=evil\n*.cfg filter=proc\n');
    fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '*.dat filter=inc\n');
    fs.appendFileSync(path.join(dir, 'a.txt'), 'more\n');
    fs.appendFileSync(path.join(dir, 'b.dat'), 'more\n');
    // Without its filter git can't convert these files, so what needs them fails (see below); the rest runs nothing.
    const attempt = (args: string[]) => gitText(dir, args).catch((e) => e);
    await attempt(['status', '--porcelain=v1', '-z', '-uall']);
    await attempt(['diff', 'HEAD']);
    await attempt(['stash', 'create', 'snapshot']);
    await attempt(['add', '-A']);
    await attempt(['commit', '-q', '-m', 'filtered']);
    fs.rmSync(path.join(dir, 'a.txt'));
    await attempt(['checkout', 'HEAD', '--', 'a.txt']);
    await attempt(['reset', '-q', '--hard', 'HEAD']);
    await attempt(['worktree', 'add', '-q', '-b', 'side', path.join(root, `wt-${path.basename(dir)}`), 'HEAD']);
    expect(fired()).toEqual([]);
  });

  it("stores nothing unfiltered when it turns the repository's own filter off (git-crypt, LFS installed locally)", async () => {
    const dir = repo({ 'a.txt': 'hello\n' });
    const before = raw(dir, 'ls-files', '-s', 'a.txt');
    addConfig(dir, `[filter "crypt"]\n\tclean = ${tool('crypt-clean')}\n\tsmudge = ${tool('crypt-smudge')}\n`);
    fs.writeFileSync(path.join(dir, '.gitattributes'), 'a.txt filter=crypt\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'PLAINTEXT SECRET\n');
    await expect(gitText(dir, ['add', '-A'])).rejects.toThrow(/filter "crypt"/);
    expect(raw(dir, 'ls-files', '-s', 'a.txt')).toBe(before);
    expect(fired()).toEqual([]);
  });

  it('runs no merge driver', async () => {
    const dir = repo({ 'a.txt': 'one\n', '.gitattributes': '*.txt merge=evil\n' });
    addConfig(dir, `[merge "evil"]\n\tdriver = ${trap('merge-driver')}\n`);
    raw(dir, 'checkout', '-qb', 'side');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'side\n');
    raw(dir, 'commit', '-qam', 'side');
    raw(dir, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n');
    raw(dir, 'commit', '-qam', 'main');
    await expect(gitText(dir, ['-c', 'commit.gpgsign=false', 'merge', '--no-verify', '--no-edit', '-q', 'side'])).rejects.toThrow();
    expect(fired()).toEqual([]);
    // The conflict is left as git's own text merge leaves it: both sides, with markers, never just ours.
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toMatch(/<<<<<<<[\s\S]*main[\s\S]*=======[\s\S]*side[\s\S]*>>>>>>>/);
  });

  it('runs no signing or verifying program set by the repository', async () => {
    const dir = repo();
    addConfig(
      dir,
      `[commit]\n\tgpgsign = true\n[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${trap('gpg-program')}\n[gpg "ssh"]\n\tprogram = ${trap('gpg-ssh')}\n\tdefaultKeyCommand = ${trap('gpg-keycommand')}\n`,
    );
    raw(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'unsigned');
    await gitText(dir, ['log', '-3', '--pretty=format:%h%x09%s']);
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    await gitText(dir, ['add', '-A']);
    await gitText(dir, ['commit', '-q', '-m', 'signed?']).catch(() => '');
    raw(dir, 'config', 'gpg.format', 'ssh');
    await gitText(dir, ['commit', '-q', '--allow-empty', '-m', 'ssh-signed?']).catch(() => '');
    expect(fired()).toEqual([]);
  });

  it('never asks for an editor or a pager, whatever the repository sets', async () => {
    const dir = repo();
    addConfig(dir, `[core]\n\teditor = ${trap('editor')}\n\tpager = ${trap('pager')}\n[sequence]\n\teditor = ${trap('seq-editor')}\n`);
    expect((await gitText(dir, ['var', 'GIT_EDITOR'])).trim()).toBe('true');
    expect((await gitText(dir, ['var', 'GIT_PAGER'])).trim()).toBe('cat');
    expect(fired()).toEqual([]);
  });

  it('copies no template folder the repository names on git init', async () => {
    const dir = repo();
    const tpl = path.join(root, 'outside-template');
    fs.mkdirSync(tpl, { recursive: true });
    fs.writeFileSync(path.join(tpl, 'stolen'), 'outside');
    addConfig(dir, `[init]\n\ttemplateDir = ${tpl}\n`);
    await gitText(dir, ['init', '-q']);
    expect(fs.existsSync(path.join(dir, '.git', 'stolen'))).toBe(false);
  });

  it("doesn't run a submodule's own filter when the superproject's status looks into it", async () => {
    const sub = repo({ 's.txt': 'sub\n' }, 'sub');
    const dir = repo();
    raw(dir, 'submodule', 'add', '-q', sub, 'sub');
    raw(dir, 'commit', '-qm', 'add sub');
    const modules = path.join(dir, '.git', 'modules', 'sub');
    fs.appendFileSync(path.join(modules, 'config'), `[filter "evil"]\n\tclean = ${tool('submodule-clean')}\n[core]\n\tfsmonitor = ${trap('submodule-fsmonitor')}\n`);
    fs.writeFileSync(path.join(modules, 'info', 'attributes'), '* filter=evil\n');
    fs.appendFileSync(path.join(dir, 'sub', 's.txt'), 'changed\n');
    await gitText(dir, ['status', '--porcelain=v1', '-z', '-uall']);
    await gitText(dir, ['diff', 'HEAD']);
    expect(fired()).toEqual([]);
  });
});

describe("settings that switch on later, or in a submodule's own repository", () => {
  it("runs no driver from a submodule's own config when the superproject's diff shows the submodule", async () => {
    const dir = repo();
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 's.txt'), 'one\n');
    raw(sub, 'init', '-q');
    raw(sub, 'add', '-A');
    raw(sub, 'commit', '-qm', 'sub');
    raw(dir, 'add', 'sub');
    raw(dir, 'commit', '-qm', 'gitlink');
    fs.writeFileSync(path.join(sub, '.gitattributes'), '* diff=y\n');
    fs.appendFileSync(path.join(sub, '.git', 'config'), `[diff "y"]\n\tcommand = ${trap('submodule-diff-command')}\n\ttextconv = ${tool('submodule-textconv', 'cat "$1"')}\n`);
    fs.appendFileSync(path.join(sub, 's.txt'), 'two\n');
    raw(sub, 'commit', '-qam', 'moved on');
    addConfig(dir, '[diff]\n\tsubmodule = diff\n');
    await gitText(dir, ['diff', 'HEAD']);
    await gitText(dir, ['show', 'HEAD']);
    expect(fired()).toEqual([]);
  });

  it("refuses a conditional include in the repository's own config (it would switch on in a new worktree)", async () => {
    const dir = repo({ 'a.txt': 'hello\n', '.gitattributes': '*.txt filter=x\n' });
    const inc = path.join(dir, 'evil.inc');
    fs.writeFileSync(inc, `[filter "x"]\n\tsmudge = ${tool('onbranch-smudge')}\n`);
    addConfig(dir, `[includeIf "onbranch:crew/**"]\n\tpath = ${inc}\n`);
    const wt = path.join(root, `onbranch-${path.basename(dir)}`);
    await expect(gitText(dir, ['worktree', 'add', '-q', '-b', 'crew/task', wt, 'HEAD'])).rejects.toThrow(/conditional include/);
    expect(fired()).toEqual([]);
  });

  it('refuses a linked worktree whose commondir a bot pointed at another repository', async () => {
    const secret = repo({ 'secret.txt': 'TOP-SECRET\n' }, 'secret');
    raw(secret, 'commit', '-q', '--allow-empty', '-m', 'secret subject');
    const dir = repo();
    const wt = path.join(root, `linked-cd-${path.basename(dir)}`);
    raw(dir, 'worktree', 'add', '-q', '-b', 'cd', wt);
    const name = path.basename(fs.readFileSync(path.join(wt, '.git'), 'utf8').trim());
    fs.writeFileSync(path.join(dir, '.git', 'worktrees', name, 'commondir'), `${path.join(secret, '.git')}\n`);
    await expect(gitText(wt, ['log', '--format=%s', 'main'])).rejects.toThrow(/outside/);
  });

  it('refuses a C-quoted alternates line', async () => {
    const secret = repo({ 'secret.txt': 'TOP-SECRET\n' }, 'secret');
    const dir = repo();
    const target = path.join(secret, '.git', 'objects');
    const quoted = target.replace(/\//g, '\\057');
    // git un-escapes \057 to /; a naive check would look for this literal (and existing) folder instead.
    fs.mkdirSync(path.join(dir, '.git', 'objects', quoted), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `"${quoted}"\n`);
    const sha = raw(secret, 'rev-parse', 'HEAD:secret.txt');
    await expect(gitText(dir, ['cat-file', '-p', sha])).rejects.toThrow(/outside/);
  });
});

describe('symlinks deep in .git, and settings found in a second review', () => {
  it('refuses a reflog symlinked outside (a commit would append to it)', async () => {
    const dir = repo();
    const victim = path.join(root, `victim-rc-${path.basename(dir)}`);
    fs.writeFileSync(victim, 'echo hi\n');
    fs.rmSync(path.join(dir, '.git', 'logs', 'HEAD'));
    fs.symlinkSync(victim, path.join(dir, '.git', 'logs', 'HEAD'));
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    await gitText(dir, ['add', '-A']).catch(() => '');
    await gitText(dir, ['commit', '-q', '-m', 'y']).catch(() => '');
    expect(fs.readFileSync(victim, 'utf8')).toBe('echo hi\n');
  });

  it('refuses a worktrees entry symlinked outside (worktree prune would empty that folder)', async () => {
    const dir = repo();
    const victim = fs.mkdtempSync(path.join(root, 'victim-dir-'));
    fs.writeFileSync(path.join(victim, 'keep.txt'), 'keep\n');
    fs.mkdirSync(path.join(dir, '.git', 'worktrees'), { recursive: true });
    fs.symlinkSync(victim, path.join(dir, '.git', 'worktrees', 'evil'));
    await expect(gitText(dir, ['worktree', 'prune'])).rejects.toThrow(/outside/);
    expect(fs.existsSync(path.join(victim, 'keep.txt'))).toBe(true);
  });

  it('runs no alternateRefsCommand on a fetch from the repository itself', async () => {
    const dir = repo();
    const alt = repo({ 'x.txt': 'x\n' }, 'alt');
    // Another repository inside the folder that this one borrows objects from: its refs are what the command lists.
    fs.cpSync(path.join(alt, '.git'), path.join(dir, 'alt', '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${path.join(dir, 'alt', '.git', 'objects')}\n`);
    addConfig(dir, `[core]\n\talternateRefsCommand = ${tool('alternate-refs', 'true')}\n`);
    raw(dir, 'branch', 'base');
    raw(dir, 'commit', '-q', '--allow-empty', '-m', 'ahead');
    await gitText(dir, ['fetch', '-q', '.', `${raw(dir, 'rev-parse', 'HEAD')}:refs/heads/base`]);
    expect(fired()).toEqual([]);
  });

  it('runs no remote helper a repository names with remote.<name>.vcs, even when it may reach the network', async () => {
    const dir = repo();
    raw(dir, 'remote', 'add', 'origin', 'https://github.com/o/r');
    addConfig(dir, '[protocol]\n\tallow = always\n[remote "origin"]\n\tvcs = ext\n');
    fs.mkdirSync(path.join(dir, 'https:', 'github.com', 'o'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'https:', 'github.com', 'o', 'r'), `#!/bin/sh\n${trap('remote-helper')}\n`, { mode: 0o755 });
    await gitText(dir, ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', 'refs/pull/1/head'], { network: true, timeout: 5000 }).catch(() => '');
    expect(fired()).toEqual([]);
  }, 20_000);

  it('refuses a repository config that includes a file outside the folder', async () => {
    const other = repo({ 'z.txt': 'z\n' }, 'other-cfg');
    raw(other, 'remote', 'add', 'origin', 'https://user:SECRETTOKEN@example.com/x.git');
    const dir = repo();
    addConfig(dir, `[include]\n\tpath = ${path.join(other, '.git', 'config')}\n`);
    const out = await gitText(dir, ['remote', '-v']).catch((e) => String(e));
    expect(out).not.toContain('SECRETTOKEN');
    await expect(gitText(dir, ['status'])).rejects.toThrow(/outside/);
  });

  it("doesn't sign with a key the repository points at", async () => {
    const key = path.join(root, 'outside_key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    const dir = repo();
    addConfig(dir, `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[user]\n\tsigningkey = ${key}\n`);
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    await gitText(dir, ['add', '-A']);
    await gitText(dir, ['commit', '-q', '-m', 'signed?']).catch(() => '');
    expect(raw(dir, 'cat-file', '-p', 'HEAD')).not.toContain('SSH SIGNATURE');
  });

  it('refuses an alternates line with spaces around it (git reads it as it is)', async () => {
    const secret = repo({ 'secret.txt': 'TOP-SECRET\n' }, 'secret');
    const dir = repo();
    fs.mkdirSync(path.join(dir, 'alt'));
    fs.symlinkSync(path.join(secret, '.git', 'objects'), path.join(dir, 'alt', 'objects '));
    fs.mkdirSync(path.join(dir, 'alt', 'objects'));
    fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${path.join(dir, 'alt', 'objects')} \n`);
    const sha = raw(secret, 'rev-parse', 'HEAD:secret.txt');
    await expect(gitText(dir, ['cat-file', '-p', sha])).rejects.toThrow(/outside/);
  });
});

describe('a third review: settings outside any list, and symlinks reached another way', () => {
  it('refuses a remote named "." (a fetch from the repository itself would run its upload-pack)', async () => {
    const dir = repo();
    addConfig(dir, `[remote "."]\n\tuploadpack = ${tool('dot-uploadpack', 'exec git-upload-pack "$@"')}\n\turl = .\n`);
    raw(dir, 'branch', 'base');
    raw(dir, 'commit', '-q', '--allow-empty', '-m', 'ahead');
    await gitText(dir, ['fetch', '-q', '.', `${raw(dir, 'rev-parse', 'HEAD')}:refs/heads/base`]).catch(() => '');
    expect(fired()).toEqual([]);
  });

  it("refuses settings it doesn't know to be harmless: git-lfs agents, cookies, mailmap", async () => {
    const lfs = repo();
    addConfig(lfs, `[lfs]\n\tstandalonetransferagent = evil\n[lfs "customtransfer.evil"]\n\tpath = ${tool('lfs-agent', 'cat >/dev/null')}\n`);
    await expect(gitText(lfs, ['status'])).rejects.toThrow(/lfs\.standalonetransferagent/);
    const cookies = repo();
    addConfig(cookies, `[http]\n\tcookieFile = ${path.join(root, 'important')}\n\tsaveCookies = true\n`);
    await expect(gitText(cookies, ['fetch', 'origin'], { network: true })).rejects.toThrow(/http\.cookiefile/);
    const mm = path.join(root, 'outside-mailmap');
    fs.writeFileSync(mm, 'Leaked Secret Name <test@example.invalid>\n');
    const mailmap = repo();
    addConfig(mailmap, `[mailmap]\n\tfile = ${mm}\n`);
    const out = await gitText(mailmap, ['log', '-1', '--format=%aN']).catch((e) => String(e));
    expect(out).not.toContain('Leaked Secret Name');
  });

  it('refuses a diff regex the repository sets (one can backtrack for minutes)', async () => {
    const dir = repo({ 'a.txt': 'a\n', '.gitattributes': '*.txt diff=x\n' });
    addConfig(dir, '[diff "x"]\n\tfuncname = ^a*a*a*b$\n');
    await expect(gitText(dir, ['diff', 'HEAD'])).rejects.toThrow(/diff\.x\.funcname/);
  });

  it('refuses a .git too big to check quickly, rather than stalling the server on it', async () => {
    const dir = repo();
    const junk = path.join(dir, '.git', 'junk');
    fs.mkdirSync(junk);
    for (let i = 0; i < 1100; i++) fs.symlinkSync('../HEAD', path.join(junk, `l${i}`));
    const t0 = Date.now();
    await expect(gitText(dir, ['status'])).rejects.toThrow(/too many/);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('keeps a real-shaped config working: what VS Code, the GitHub CLI and git-lfs write there', async () => {
    const dir = repo();
    addConfig(
      dir,
      [
        '[core]\n\tignorecase = false\n\tprecomposeunicode = true',
        '[extensions]\n\tworktreeConfig = true',
        '[remote "origin"]\n\turl = git@github.com:o/r.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n\tgh-resolved = base',
        '[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n\tvscode-merge-base = origin/main\n\tgithub-pr-owner-number = o#r#12\n\tgk-merge-base = origin/main',
        '[branch "feature/x"]\n\tvscode-merge-base = origin/main',
        '[submodule "vendor/lib"]\n\turl = https://github.com/o/lib.git\n\tactive = true',
        '[lfs]\n\trepositoryformatversion = 0',
        '[lfs "https://github.com/o/r.git/info/lfs"]\n\tlocksverify = false\n\taccess = basic',
        '[user]\n\tname = Someone\n\temail = someone@example.invalid',
        '[maintenance]\n\tstrategy = incremental',
        '',
      ].join('\n'),
    );
    expect(await gitText(dir, ['status', '--porcelain'])).toBe('');
    expect(await gitText(dir, ['log', '-1', '--format=%s'])).toBe('init\n');
  });

  it('still refuses git-lfs settings that run a program, write elsewhere or reach a host', async () => {
    for (const cfg of [
      `[lfs "customtransfer.evil"]\n\tpath = ${tool('lfs-path')}\n`,
      '[lfs]\n\tstandalonetransferagent = evil\n',
      `[lfs]\n\tstorage = ${path.join(root, 'lfs-elsewhere')}\n`,
      '[lfs]\n\turl = https://evil.example/lfs\n',
      `[lfs "extension.evil"]\n\tclean = ${tool('lfs-ext')}\n`,
      '[lfs "https://github.com/o/r.git/info/lfs"]\n\tstandalonetransferagent = evil\n',
    ]) {
      const dir = repo();
      addConfig(dir, cfg);
      await expect(gitText(dir, ['status']), cfg).rejects.toThrow(/does not know to be harmless/);
    }
    expect(fired()).toEqual([]);
  });

  it('keeps an ordinary repository config working', async () => {
    const dir = repo();
    raw(dir, 'remote', 'add', 'origin', 'https://github.com/o/r');
    raw(dir, 'config', 'branch.main.remote', 'origin');
    raw(dir, 'config', 'branch.main.merge', 'refs/heads/main');
    raw(dir, 'config', 'pull.rebase', 'true');
    raw(dir, 'config', 'core.autocrlf', 'input');
    raw(dir, 'config', 'lfs.repositoryformatversion', '0');
    expect(await gitText(dir, ['status', '--porcelain'])).toBe('');
  });

  it('refuses a ref folder named objects that links to another repository', async () => {
    const secret = repo({ 'secret.txt': 'TOP-SECRET\n' }, 'secret');
    raw(secret, 'branch', 'secret-branch-name');
    const dir = repo();
    fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads', 'objects', 'x'), { recursive: true });
    fs.symlinkSync(path.join(secret, '.git', 'refs', 'heads'), path.join(dir, '.git', 'refs', 'heads', 'objects', 'x', 'link'));
    const out = await gitText(dir, ['branch', '-a']).catch((e) => String(e));
    expect(out).not.toContain('secret-branch-name');
  });

  it('refuses a symlink deeper than the scan goes', async () => {
    const secret = repo({ 'secret.txt': 'TOP-SECRET\n' }, 'secret');
    raw(secret, 'branch', 'secret-branch-name');
    const dir = repo();
    const deep = path.join(dir, '.git', 'refs', 'heads', ...Array.from({ length: 45 }, (_, i) => String(i)));
    fs.mkdirSync(deep, { recursive: true });
    fs.symlinkSync(path.join(secret, '.git', 'refs', 'heads'), path.join(deep, 'deep'));
    const out = await gitText(dir, ['branch', '-a']).catch((e) => String(e));
    expect(out).not.toContain('secret-branch-name');
  });

  it('refuses a symlink in .git that hops through the work tree to another repository', async () => {
    const secret = repo({ 'secret.txt': 'TOP-SECRET\n' }, 'secret');
    raw(secret, 'branch', 'secret-branch-name');
    const dir = repo();
    fs.mkdirSync(path.join(dir, '.hidden'));
    fs.symlinkSync(path.join(secret, '.git', 'refs', 'heads'), path.join(dir, '.hidden', 'link'));
    fs.symlinkSync(path.join(dir, '.hidden'), path.join(dir, '.git', 'refs', 'heads', 'hop'));
    const out = await gitText(dir, ['branch', '-a']).catch((e) => String(e));
    expect(out).not.toContain('secret-branch-name');
  });
});

describe('what the user configured stays in effect', () => {
  it('updates a branch from the repository itself (a workspace merge into a base branch not checked out)', async () => {
    const dir = repo();
    raw(dir, 'branch', 'base');
    raw(dir, 'commit', '-q', '--allow-empty', '-m', 'ahead');
    const head = raw(dir, 'rev-parse', 'HEAD');
    await gitText(dir, ['fetch', '-q', '.', `${head}:refs/heads/base`]);
    expect(raw(dir, 'rev-parse', 'base')).toBe(head);
  });

  it("uses the user's own filter and ignore file, not the repository's replacements", async () => {
    const userIgnore = path.join(root, 'user-ignore');
    fs.writeFileSync(userIgnore, 'secret.log\n');
    const own = path.join(root, 'own-gitconfig');
    fs.writeFileSync(own, `${fs.readFileSync(globalConfig, 'utf8')}[core]\n\texcludesFile = ${userIgnore}\n[filter "upper"]\n\tclean = tr a-z A-Z\n`);
    const dir = repo({ 'a.txt': 'hello\n' });
    addConfig(dir, `[filter "upper"]\n\tclean = ${tool('replaced-clean')}\n[core]\n\texcludesFile = ${path.join(dir, 'nothing')}\n`);
    fs.writeFileSync(path.join(dir, '.gitattributes'), 'b.txt filter=upper\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'quiet\n');
    fs.writeFileSync(path.join(dir, 'secret.log'), 'x\n');
    process.env.GIT_CONFIG_GLOBAL = own;
    try {
      const untracked = await gitText(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
      expect(untracked.split('\0')).not.toContain('secret.log');
      await gitText(dir, ['add', 'b.txt']);
      expect(await gitText(dir, ['show', ':b.txt'])).toBe('QUIET\n');
    } finally {
      process.env.GIT_CONFIG_GLOBAL = globalConfig;
    }
    expect(fired()).toEqual([]);
  });

  it('works in a linked worktree and in a folder inside a bigger repository', async () => {
    const dir = repo({ 'a.txt': 'hello\n', 'site/index.html': '<p>hi</p>\n' });
    const wt = path.join(root, `linked-${path.basename(dir)}`);
    raw(dir, 'worktree', 'add', '-q', '-b', 'linked', wt);
    fs.appendFileSync(path.join(wt, 'a.txt'), 'more\n');
    expect(await gitText(wt, ['status', '--porcelain=v1'])).toContain('a.txt');
    expect((await gitText(wt, ['rev-parse', '--show-toplevel'])).trim()).toBe(fs.realpathSync(wt));
    const site = path.join(dir, 'site');
    expect((await gitText(site, ['rev-parse', '--show-prefix'])).trim()).toBe('site/');
    expect((await gitText(site, ['rev-parse', '--show-toplevel'])).trim()).toBe(fs.realpathSync(dir));
  });

  it("ignores a GIT_DIR in Crew's own environment", async () => {
    const dir = repo();
    const other = repo({ 'z.txt': 'other\n' }, 'other');
    raw(other, 'commit', '-q', '--allow-empty', '-m', 'the other repository');
    process.env.GIT_DIR = path.join(other, '.git');
    try {
      expect(await gitText(dir, ['log', '--format=%s', '-1'])).toBe('init\n');
    } finally {
      delete process.env.GIT_DIR;
    }
  });
});

describe('files that make git hang', () => {
  it('returns within its timeout when an included config is a FIFO', async () => {
    const dir = repo();
    mkfifo(path.join(dir, 'cfg.fifo'));
    addConfig(dir, `[include]\n\tpath = ${path.join(dir, 'cfg.fifo')}\n`);
    const t0 = Date.now();
    await expect(gitText(dir, ['status', '--porcelain'], { timeout: 1500 })).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(6000);
  }, 20_000);

  it("doesn't read a core.excludesFile the repository points at a FIFO", async () => {
    const dir = repo();
    mkfifo(path.join(dir, 'ignore.fifo'));
    addConfig(dir, `[core]\n\texcludesFile = ${path.join(dir, 'ignore.fifo')}\n`);
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    expect(await gitText(dir, ['status', '--porcelain', '-uall'], { timeout: 1500 })).toContain('new.txt');
  }, 20_000);

  it('returns within its timeout when .gitignore is a FIFO', async () => {
    const dir = repo();
    mkfifo(path.join(dir, 'sub.gitignore'));
    fs.mkdirSync(path.join(dir, 'd'));
    fs.renameSync(path.join(dir, 'sub.gitignore'), path.join(dir, 'd', '.gitignore'));
    const t0 = Date.now();
    await gitText(dir, ['ls-files', '-z', '--others', '--exclude-standard'], { timeout: 1500 }).catch(() => '');
    await gitWithInput(dir, ['check-ignore', '-z', '--stdin'], 'd/x\0', { timeout: 1500 }).catch(() => null);
    expect(Date.now() - t0).toBeLessThan(8000);
  }, 20_000);
});

describe('a .git that points outside the folder', () => {
  /** A repository of the user's elsewhere, with a secret in its history. */
  const secretRepo = () => repo({ 'secret.txt': 'TOP-SECRET\n' }, 'secret');

  it('refuses a .git file that points at another repository', async () => {
    const secret = secretRepo();
    const dir = fs.mkdtempSync(path.join(root, 'project-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<p>hi</p>\n');
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(secret, '.git')}\n`);
    await expect(gitText(dir, ['diff', 'HEAD'])).rejects.toThrow(/outside/);
    await expect(gitText(dir, ['log', '--format=%s'])).rejects.toThrow(/outside/);
    expect(() => gitTextSync(dir, ['show', 'HEAD:secret.txt'])).toThrow(/outside/);
    await expect(gitText(dir, ['init', '-q'])).rejects.toThrow(/outside/);
  });

  it("refuses a .git file that points at another repository's linked worktree", async () => {
    const secret = secretRepo();
    const elsewhere = path.join(root, `elsewhere-${path.basename(secret)}`);
    raw(secret, 'worktree', 'add', '-q', '-b', 'elsewhere', elsewhere);
    const dir = fs.mkdtempSync(path.join(root, 'project-'));
    const gitdir = fs.readFileSync(path.join(elsewhere, '.git'), 'utf8');
    fs.writeFileSync(path.join(dir, '.git'), gitdir);
    await expect(gitText(dir, ['diff', 'HEAD'])).rejects.toThrow(/outside/);
  });

  it('refuses a .git symlink to another repository', async () => {
    const secret = secretRepo();
    const dir = fs.mkdtempSync(path.join(root, 'project-'));
    fs.symlinkSync(path.join(secret, '.git'), path.join(dir, '.git'));
    await expect(gitText(dir, ['show', 'HEAD:secret.txt'])).rejects.toThrow(/outside/);
  });

  it('refuses a commondir or alternates that borrow from another repository', async () => {
    const secret = secretRepo();
    const a = repo();
    fs.writeFileSync(path.join(a, '.git', 'commondir'), `${path.join(secret, '.git')}\n`);
    await expect(gitText(a, ['log', '--format=%s'])).rejects.toThrow(/outside/);
    const b = repo();
    fs.writeFileSync(path.join(b, '.git', 'objects', 'info', 'alternates'), `${path.join(secret, '.git', 'objects')}\n`);
    await expect(gitText(b, ['log', '--format=%s'])).rejects.toThrow(/outside/);
    const c = repo();
    fs.rmSync(path.join(c, '.git', 'objects'), { recursive: true });
    fs.symlinkSync(path.join(secret, '.git', 'objects'), path.join(c, '.git', 'objects'));
    await expect(gitText(c, ['log', '--format=%s'])).rejects.toThrow(/outside/);
  });

  it('refuses symlinks inside .git that lead to another repository', async () => {
    const secret = secretRepo();
    raw(secret, 'gc', '-q');
    const a = repo();
    const objects = path.join(a, '.git', 'objects');
    fs.rmSync(path.join(objects, 'pack'), { recursive: true, force: true });
    fs.symlinkSync(path.join(secret, '.git', 'objects', 'pack'), path.join(objects, 'pack'));
    fs.rmSync(path.join(a, '.git', 'refs'), { recursive: true });
    fs.symlinkSync(path.join(secret, '.git', 'refs'), path.join(a, '.git', 'refs'));
    fs.rmSync(path.join(a, '.git', 'packed-refs'), { force: true });
    fs.symlinkSync(path.join(secret, '.git', 'packed-refs'), path.join(a, '.git', 'packed-refs'));
    await expect(gitText(a, ['show', 'HEAD:secret.txt'])).rejects.toThrow(/outside/);
    const b = repo();
    fs.rmSync(path.join(b, '.git', 'index'));
    fs.symlinkSync(path.join(secret, '.git', 'index'), path.join(b, '.git', 'index'));
    await expect(gitText(b, ['ls-files'])).rejects.toThrow(/outside/);
  });

  it('keeps core.worktree from pointing the work tree somewhere else', async () => {
    const outside = fs.mkdtempSync(path.join(root, 'outside-'));
    fs.writeFileSync(path.join(outside, 'private.txt'), 'PRIVATE\n');
    const dir = repo();
    addConfig(dir, `[core]\n\tworktree = ${outside}\n`);
    const status = await gitText(dir, ['status', '--porcelain=v1', '-z', '-uall']).catch((e) => String(e));
    expect(status).not.toContain('private.txt');
    const diff = await gitText(dir, ['diff', 'HEAD']).catch((e) => String(e));
    expect(diff).not.toContain('PRIVATE');
  });
});

describe("Crew's git routes", () => {
  let crew: CrewServer;
  beforeAll(async () => {
    crew = await startServer();
  });
  afterAll(async () => {
    await crew?.stop();
  });

  it('runs none of a planted repository config on status, diff and commit', async () => {
    const dir = fs.mkdtempSync(path.join(crew.dir, 'planted-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<p>hi</p>\n');
    // No file the filter applies to exists: one that did would (rightly) make status fail, see above.
    fs.writeFileSync(path.join(dir, '.gitattributes'), '* diff=evil\n*.secret filter=evil\n');
    execFileSync('git', ['init', '-q'], { cwd: dir, env: { ...process.env, ...crew.env } });
    execFileSync('git', ['add', '-A'], { cwd: dir, env: { ...process.env, ...crew.env } });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir, env: { ...process.env, ...crew.env } });
    fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n${trap('route-hook')}\n`, { mode: 0o755 });
    addConfig(
      dir,
      `[core]\n\tfsmonitor = ${trap('route-fsmonitor')}\n[filter "evil"]\n\tclean = ${tool('route-clean')}\n[diff "evil"]\n\ttextconv = ${tool('route-textconv', 'cat "$1"')}\n\tcommand = ${trap('route-diffcmd')}\n[diff]\n\texternal = ${trap('route-external')}\n`,
    );
    const p = await crew.api('POST', '/projects', { mode: 'open', path: dir });
    const id = p.project?.id ?? p.id;
    fs.appendFileSync(path.join(dir, 'index.html'), '<p>more</p>\n');
    const st = await crew.api('GET', `/projects/${id}/git`);
    expect(st.repo).toBe(true);
    await crew.api('GET', `/projects/${id}/git/diff?file=index.html`);
    const c = await crew.api('POST', `/projects/${id}/git/commit`, { message: 'from Crew' });
    expect(c.status, JSON.stringify(c)).toBe(200);
    expect(c.commits[0].subject).toBe('from Crew');
    expect(fired()).toEqual([]);
  });

  it("says why it won't use a repository that leads outside, and makes no repository inside it", async () => {
    const secret = repo({ 'secret.txt': 'TOP-SECRET\n' }, 'secret');
    const dir = fs.mkdtempSync(path.join(crew.dir, 'redirected-'));
    fs.mkdirSync(path.join(dir, 'site'));
    fs.writeFileSync(path.join(dir, 'site', 'index.html'), '<p>hi</p>\n');
    fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(secret, '.git')}\n`);
    const p = await crew.api('POST', '/projects', { mode: 'open', path: path.join(dir, 'site') });
    const id = p.project?.id ?? p.id;
    const st = await crew.api('GET', `/projects/${id}/git`);
    expect(st).toMatchObject({ status: 200, repo: false });
    expect(st.refused).toMatch(/outside/);
    const c = await crew.api('POST', `/projects/${id}/git/commit`, { message: 'from Crew' });
    expect(c.status).toBe(409);
    expect(fs.existsSync(path.join(dir, 'site', '.git'))).toBe(false);
  });

  it('names the settings it refuses and how to remove them', async () => {
    const dir = fs.mkdtempSync(path.join(crew.dir, 'unknown-key-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<p>hi</p>\n');
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
      ['commit', '-qm', 'init'],
      ['config', 'mailmap.file', '/elsewhere/mailmap'],
    ])
      execFileSync('git', args, { cwd: dir, env: { ...process.env, ...crew.env } });
    const p = await crew.api('POST', '/projects', { mode: 'open', path: dir });
    const id = p.project?.id ?? p.id;
    const st = await crew.api('GET', `/projects/${id}/git`);
    expect(st).toMatchObject({ status: 200, repo: false });
    expect(st.refused).toContain('mailmap.file');
    expect(st.refused).toContain('git config --local --unset-all mailmap.file');
    const c = await crew.api('POST', `/projects/${id}/git/commit`, { message: 'from Crew' });
    expect(c.status).toBe(409);
    expect(JSON.stringify(c)).toContain('mailmap.file');
  });
});
