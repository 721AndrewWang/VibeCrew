// Folders that tools make for themselves (a package cache, a Python virtual environment) are not
// the project's content, whatever a bot names them: a bot that ran `UV_CACHE_DIR=.uv-cache uv run …`
// once put about 3,000 cache files into every one of its turn records (35 MB each), a note about
// them into every chat on the project, and a reload into the preview. Tools mark such folders
// themselves: CACHEDIR.TAG (https://bford.info/cachedir/) or a venv's pyvenv.cfg.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listProjectFiles } from '../../server/projectSearch';
import { HEAVY_DIRS, isToolFolder } from '../../server/projects';
import { countEntries, type TreeWatch, watchTree } from '../../server/watcher';
import type { Project } from '../../shared/types';

const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag.\n';

let dir: string;
let tree: TreeWatch | null = null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-toolfolders-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one');
});
afterEach(async () => {
  await tree?.close();
  tree = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (rel: string, text = 'x') => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Writes `rel` again every 200 ms until `seen` has it: proves the watcher is live. */
async function editUntilSeen(rel: string, seen: string[], ms = 8000) {
  const end = Date.now() + ms;
  let n = 0;
  while (Date.now() < end && !seen.includes(rel)) {
    put(rel, `edit ${n++}`);
    await sleep(200);
  }
  expect(seen).toContain(rel);
}

describe('a folder a tool made for itself', () => {
  it('is known by its cache tag, under any name', () => {
    put('.uv-cache/CACHEDIR.TAG', TAG);
    put('target/CACHEDIR.TAG', TAG);
    expect(isToolFolder(path.join(dir, '.uv-cache'))).toBe(true);
    expect(isToolFolder(path.join(dir, 'target'))).toBe(true);
  });

  // A venv can be made in a folder that holds code (`python -m venv svc`, or the project itself, whose
  // lib/ or bin/ may be its own): only what the venv puts there is the tool's.
  it('is what a virtual environment makes, known by pyvenv.cfg beside it, under any name', () => {
    put('env/pyvenv.cfg', 'home = /usr/bin\n');
    put('env/bin/activate', '# venv');
    put('env/Scripts/activate', '# venv');
    for (const sub of ['lib/python3.12', 'lib64/python3.12', 'include/python3.12', 'include/site', 'Lib/site-packages', 'lib/util', 'share/doc'])
      fs.mkdirSync(path.join(dir, 'env', sub), { recursive: true });
    put('env/app.py', 'print(1)');
    for (const sub of ['bin', 'Scripts', 'lib/python3.12', 'lib64/python3.12', 'include/python3.12', 'include/site', 'Lib/site-packages'])
      expect(isToolFolder(path.join(dir, 'env', sub)), sub).toBe(true);
    for (const sub of ['', 'lib', 'lib/util', 'include', 'share', 'share/doc', 'Lib']) expect(isToolFolder(path.join(dir, 'env', sub)), sub || 'env').toBe(false);
    // A bin/ of the project's own, without a venv's activate script, stays the project's.
    put('proj/pyvenv.cfg', 'home = /usr/bin\n');
    put('proj/bin/cli.js', 'x');
    expect(isToolFolder(path.join(dir, 'proj', 'bin'))).toBe(false);
  });

  it('needs the tag to carry the signature the spec names, and pyvenv.cfg to name a home', () => {
    put('notes/CACHEDIR.TAG', 'just some notes about caches\n');
    put('example/pyvenv.cfg', '# a template for the docs\nversion = 3.12\n');
    fs.mkdirSync(path.join(dir, 'example', 'lib', 'python3.12'), { recursive: true });
    put('plain/readme.md');
    expect(isToolFolder(path.join(dir, 'notes'))).toBe(false);
    expect(isToolFolder(path.join(dir, 'example', 'lib', 'python3.12'))).toBe(false);
    expect(isToolFolder(path.join(dir, 'plain'))).toBe(false);
    expect(isToolFolder(path.join(dir, 'missing'))).toBe(false);
  });

  it('is not judged through links, and a FIFO tag does not hang it', () => {
    put('real/CACHEDIR.TAG', TAG);
    fs.mkdirSync(path.join(dir, 'linked'));
    fs.symlinkSync(path.join(dir, 'real', 'CACHEDIR.TAG'), path.join(dir, 'linked', 'CACHEDIR.TAG'));
    fs.mkdirSync(path.join(dir, 'fifo'));
    execFileSync('mkfifo', [path.join(dir, 'fifo', 'CACHEDIR.TAG')]);
    expect(isToolFolder(path.join(dir, 'linked'))).toBe(false);
    expect(isToolFolder(path.join(dir, 'fifo'))).toBe(false);
  });

  it("covers Python's caches that carry no tag by their names", () => {
    for (const name of ['__pycache__', '.venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox']) expect(HEAVY_DIRS.has(name)).toBe(true);
  });
});

describe('the project watcher', () => {
  it('reports nothing from a cache a bot creates under a name of its own', async () => {
    const seen: string[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel));
    await sleep(300);
    await editUntilSeen('a.txt', seen);
    put('.uv-cache/CACHEDIR.TAG', TAG);
    for (let i = 0; i < 30; i++) put(`.uv-cache/archive-v0/k${i}/pkg/m${i}.py`, `v = ${i}`);
    await sleep(500);
    seen.length = 0;
    await editUntilSeen('b.txt', seen);
    for (let i = 0; i < 30; i++) put(`.uv-cache/archive-v0/k${i}/pkg/m${i}.py`, `v = ${i + 1}`);
    await editUntilSeen('c.txt', seen);
    expect(seen.filter((p) => p.startsWith('.uv-cache/'))).toEqual([]);
  });

  it('drops what a cache folder held before its tag arrived, once the tag is there', async () => {
    const seen: string[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel));
    await sleep(300);
    await editUntilSeen('a.txt', seen);
    // The folder is watched before it is tagged (a tool writes the tag just after making it).
    fs.mkdirSync(path.join(dir, 'cache'));
    await sleep(400);
    put('cache/CACHEDIR.TAG', TAG);
    for (let i = 0; i < 20; i++) put(`cache/d${i}/f.txt`, 'x');
    await sleep(500);
    await editUntilSeen('b.txt', seen);
    expect(seen.filter((p) => p.startsWith('cache/'))).toEqual([]);
  });

  it('drops what follows the tag at once, though the folder was just found untagged', async () => {
    const seen: string[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel));
    await sleep(300);
    await editUntilSeen('a.txt', seen);
    // A file in the folder before the tag: the folder has just been looked at and found untagged.
    await editUntilSeen('cache/early.txt', seen);
    put('cache/early.txt', 'again');
    await sleep(30);
    put('cache/CACHEDIR.TAG', TAG);
    for (let i = 0; i < 200; i++) put(`cache/late${i}.txt`, 'x');
    await sleep(500);
    await editUntilSeen('b.txt', seen);
    expect(seen.filter((p) => p.startsWith('cache/late') || p === 'cache/CACHEDIR.TAG')).toEqual([]);
  });

  it("reports a project's code when a virtual environment is made in its folder, and nothing from the venv", async () => {
    put('svc/app.py', 'print(1)');
    const seen: string[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel));
    await sleep(300);
    await editUntilSeen('a.txt', seen);
    fs.mkdirSync(path.join(dir, 'svc', 'lib', 'python3.12', 'site-packages'), { recursive: true });
    put('svc/bin/activate', '# venv');
    put('svc/pyvenv.cfg', 'home = /usr/bin\n');
    for (let i = 0; i < 20; i++) put(`svc/lib/python3.12/site-packages/m${i}.py`, 'x');
    for (let i = 0; i < 5; i++) put(`svc/bin/tool${i}`, 'x');
    await sleep(500);
    await editUntilSeen('svc/app.py', seen);
    expect(seen.filter((p) => /^svc\/(lib\/python3\.12|bin)\/./.test(p))).toEqual([]);
  });

  it("keeps reporting the project's own lib/ when a virtual environment is made in the project itself", async () => {
    put('lib/util.js', 'one');
    const seen: string[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel));
    await sleep(300);
    await editUntilSeen('a.txt', seen);
    put('pyvenv.cfg', 'home = /usr/bin\n');
    put('bin/activate', '# venv');
    for (let i = 0; i < 10; i++) put(`lib/python3.12/site-packages/m${i}.py`, 'x');
    await sleep(500);
    await editUntilSeen('lib/util.js', seen);
    expect(seen.filter((p) => p.startsWith('lib/python3.12/') || p.startsWith('bin/'))).toEqual([]);
  });

  it('reports nothing from inside a virtual environment that was there at the start, nor its removal', async () => {
    put('venv/pyvenv.cfg', 'home = /usr/bin\n');
    put('venv/bin/activate', '# venv');
    put('venv/lib/python3.12/site-packages/pkg/__init__.py', 'x = 1');
    put('src/app.py', 'print(1)');
    put('src/__pycache__/app.cpython-312.pyc', 'bytes');
    const seen: string[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel));
    await sleep(300);
    await editUntilSeen('a.txt', seen);
    put('venv/lib/python3.12/site-packages/pkg/__init__.py', 'x = 2');
    put('src/__pycache__/app.cpython-312.pyc', 'other bytes');
    fs.rmSync(path.join(dir, 'venv'), { recursive: true });
    await sleep(500);
    await editUntilSeen('src/app.py', seen);
    // The venv's folder, lib/ and pyvenv.cfg going are reported (they could hold code); what was in the venv's own folders is not.
    expect(seen.filter((p) => /^venv\/(lib\/python3\.12|bin)(\/|$)/.test(p) || p.includes('__pycache__'))).toEqual([]);
  });

  it('sees a folder again once a tagged one is replaced by an untagged one', async () => {
    put('out/CACHEDIR.TAG', TAG);
    const seen: string[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel));
    await sleep(300);
    await editUntilSeen('a.txt', seen);
    fs.rmSync(path.join(dir, 'out'), { recursive: true });
    await sleep(400);
    put('out/report.md', 'first');
    await sleep(400);
    await editUntilSeen('out/report.md', seen);
  });

  it('leaves tool folders out of the files quick open and search list', async () => {
    put('.uv-cache/CACHEDIR.TAG', TAG);
    put('.uv-cache/d/m.py', 'x');
    put('env/pyvenv.cfg', 'home = /usr/bin\n');
    put('env/lib/python3.12/site.py', 'x');
    put('src/app.py', 'print(1)');
    const { files } = await listProjectFiles({ path: dir } as Project);
    expect(files).toEqual(['a.txt', 'env/pyvenv.cfg', 'src/app.py']);
  });

  it('leaves untracked tool folders out of a repository too', async () => {
    execFileSync('git', ['init', '-q', dir]);
    put('env/pyvenv.cfg', 'home = /usr/bin\n');
    put('env/lib/python3.12/site.py', 'x');
    put('target/CACHEDIR.TAG', TAG);
    put('target/debug/out.txt', 'x');
    put('src/app.py', 'print(1)');
    const { files } = await listProjectFiles({ path: dir } as Project);
    expect(files).toEqual(['a.txt', 'env/pyvenv.cfg', 'src/app.py']);
  });

  it('does not count tool folders against the polling cap', () => {
    put('.uv-cache/CACHEDIR.TAG', TAG);
    put('env/pyvenv.cfg', 'home = /usr/bin\n');
    for (let i = 0; i < 20; i++) put(`.uv-cache/d/f${i}`, 'x');
    for (let i = 0; i < 20; i++) put(`env/lib/python3.12/f${i}`, 'x');
    // a.txt, .uv-cache, env, env/pyvenv.cfg, env/lib and env/lib/python3.12: not what is in the tool's folders.
    expect(countEntries(dir, 100)).toBe(6);
  });
});
