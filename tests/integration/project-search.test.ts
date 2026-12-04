import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CrewServer, startServer } from '../helpers/server';

// Quick open (every file of the project, by name) and project search (text in its files), as the
// workbench asks for them: confined to the project, and never reading a secret file's content.

let crew: CrewServer;
let id: string;
let dir: string;

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  id = b.projects[0].id;
  dir = b.projects[0].path;
  const w = (rel: string, text: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  w('src/deep/widget.ts', 'export const Needle = 1;\nconst needle = Needle + 1; // needle again\n');
  w('src/needles.ts', 'export const needles = [];\n');
  w('.gitignore', 'build/\n');
  w('build/out.js', 'needle in a build\n');
  w('node_modules/pkg/index.js', 'needle in a package\n');
  w('.env', 'API_KEY=needle-secret\n');
  w('config/credentials.json', '{"token": "needle"}\n');
  w('logo.bin', Buffer.from([0, 1, 2, 110, 101, 101, 100, 108, 101]));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-outside-'));
  fs.writeFileSync(path.join(outside, 'private.txt'), 'needle outside the project\n');
  fs.symlinkSync(path.join(outside, 'private.txt'), path.join(dir, 'link.txt'));
});
afterAll(() => crew?.stop());

const search = (q: string, opts: Record<string, string> = {}) => crew.api('GET', `/projects/${id}/search?${new URLSearchParams({ q, ...opts })}`);

describe("the project's files, for quick open", () => {
  it('lists every file the project keeps, not what git ignores or installed packages', async () => {
    const r = await crew.api('GET', `/projects/${id}/files`);
    expect(r.status).toBe(200);
    expect(r.files).toEqual(expect.arrayContaining(['src/deep/widget.ts', 'src/needles.ts', 'index.html']));
    expect(r.files).not.toContain('build/out.js');
    expect(r.files.some((f: string) => f.startsWith('node_modules/'))).toBe(false);
    expect(r.files.some((f: string) => f.startsWith('.git/'))).toBe(false);
    expect(r.truncated).toBe(false);
  });
});

describe('searching the project', () => {
  it('finds each match with its line and column, ignoring case unless asked', async () => {
    const r = await search('needle');
    expect(r.status).toBe(200);
    const widget = r.files.find((f: { path: string }) => f.path === 'src/deep/widget.ts');
    expect(widget.matches.map((m: { line: number; col: number }) => [m.line, m.col])).toEqual([
      [1, 14],
      [2, 7],
      [2, 16],
      [2, 31],
    ]);
    expect(widget.matches[0]).toMatchObject({ text: 'export const Needle = 1;', len: 6 });
    const cased = await search('needle', { case: '1' });
    expect(cased.files.find((f: { path: string }) => f.path === 'src/deep/widget.ts').matches).toHaveLength(2);
  });

  it('matches whole words or a regular expression when asked, and says when the expression is wrong', async () => {
    const word = await search('needle', { word: '1' });
    expect(word.files.map((f: { path: string }) => f.path)).not.toContain('src/needles.ts');
    const re = await search('Needle \\+ \\d', { regex: '1' });
    expect(re.files).toHaveLength(1);
    expect(re.files[0].matches[0]).toMatchObject({ line: 2, col: 16, len: 10 });
    const bad = await search('needle(', { regex: '1' });
    expect(bad.status).toBe(400);
    expect(bad.error).toMatch(/regular expression/i);
  });

  it('never reads a secret file, a file outside the project through a link, a binary file, or what git ignores', async () => {
    const r = await search('needle');
    const paths = r.files.map((f: { path: string }) => f.path);
    for (const p of ['.env', 'config/credentials.json', 'link.txt', 'logo.bin', 'build/out.js']) expect(paths, p).not.toContain(p);
    expect(JSON.stringify(r)).not.toContain('outside the project');
    expect(JSON.stringify(r)).not.toContain('needle-secret');
  });

  it("never shows a secret file's content through a link with an innocent name, nor files whose names say credentials", async () => {
    fs.symlinkSync('.env', path.join(dir, 'notes.txt'));
    fs.mkdirSync(path.join(dir, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.aws', 'credentials'), 'aws_secret_access_key = needle-aws\n');
    fs.writeFileSync(path.join(dir, 'prod.tfvars'), 'password = "needle-tf"\n');
    const r = await search('needle');
    const text = JSON.stringify(r);
    for (const leak of ['needle-secret', 'needle-aws', 'needle-tf']) expect(text, leak).not.toContain(leak);
  });

  it('gives up on a regular expression that would take forever, and the server stays answering', async () => {
    fs.writeFileSync(path.join(dir, 'slow.txt'), `${'a'.repeat(40)}b\n`);
    const started = Date.now();
    const pending = search('(a+)+$', { regex: '1' });
    // Meanwhile the server answers other requests.
    expect((await crew.api('GET', '/bootstrap')).status).toBe(200);
    const r = await pending;
    expect(Date.now() - started).toBeLessThan(9000);
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/too long/i);
    fs.unlinkSync(path.join(dir, 'slow.txt'));
  }, 20_000);

  it('is not stopped for good by a git ignore file that is a named pipe', async () => {
    fs.mkdirSync(path.join(dir, 'pipe'), { recursive: true });
    execFileSync('mkfifo', [path.join(dir, 'pipe', '.gitignore')]);
    const started = Date.now();
    const r = await crew.api('GET', `/projects/${id}/files`);
    expect(r.status).toBe(200);
    expect(r.files).toContain('src/deep/widget.ts');
    expect(Date.now() - started).toBeLessThan(15_000);
    fs.rmSync(path.join(dir, 'pipe'), { recursive: true });
  }, 30_000);

  it('stops at a limit and says so', async () => {
    fs.writeFileSync(path.join(dir, 'many.txt'), 'hit\n'.repeat(5000));
    const r = await search('hit');
    expect(r.truncated).toBe(true);
    expect(r.files.reduce((n: number, f: { matches: unknown[] }) => n + f.matches.length, 0)).toBeLessThanOrEqual(2000);
  });

  it('is empty for an empty query', async () => {
    const r = await search('');
    expect(r.status).toBe(200);
    expect(r.files).toEqual([]);
  });
});
