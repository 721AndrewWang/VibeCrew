// Projects made of parts (a Python backend at the root, a frontend in frontend/; apps/* and
// packages/* in a monorepo): the Tests and Problems tabs find each part's runners and checkers,
// run them in their folder, and name files from the project's root (server/projectParts).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckRunState, TestRunState } from '../../shared/types';
import { type CrewServer, ROOT, startServer, tempDir, waitFor } from '../helpers/server';

let crew: CrewServer;

const open = async (files: Record<string, string>): Promise<{ id: string; dir: string }> => {
  const dir = tempDir('crew-parts');
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  const p = await crew.api('POST', '/projects', { mode: 'open', path: dir });
  if (!p.id) throw new Error(JSON.stringify(p));
  return { id: p.id, dir };
};

const finished = async <T extends { status: string }>(id: string, what: 'tests' | 'checks', body: object = {}): Promise<T> => {
  const r = await crew.api('POST', `/projects/${id}/${what}/run`, body);
  if (r.status !== 200) throw new Error(r.error);
  return waitFor(async () => {
    const s = (await crew.api('GET', `/projects/${id}/${what}`)).run as T;
    return s.status === 'running' ? null : s;
  }, 90_000);
};

const pkg = (devDependencies: Record<string, string>, scripts: Record<string, string> = {}) => JSON.stringify({ name: 'x', private: true, scripts, devDependencies });
const FAILING = "import { describe, expect, it } from 'vitest';\ndescribe('math', () => {\n  it('compares', () => {\n    expect({ a: 1 }).toEqual({ a: 2 });\n  });\n});\n";
const link = (dir: string) => fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));

beforeAll(async () => {
  crew = await startServer();
});
afterAll(() => crew?.stop());

describe('the parts of a project', () => {
  it("are its folders with their own package.json or pyproject.toml, two levels down at most; the root's runners cover the whole tree", async () => {
    const { id } = await open({
      'package.json': pkg({ vitest: '*' }),
      'apps/web/package.json': pkg({ vitest: '*', '@playwright/test': '*' }),
      'frontend/package.json': pkg({ typescript: '5' }, { test: 'bun test src/tests' }),
      'frontend/tsconfig.json': '{}',
      'node_modules/dep/package.json': pkg({ vitest: '*' }),
      '.cache/x/package.json': pkg({ vitest: '*' }),
      'a/b/c/package.json': pkg({ vitest: '*' }),
    });
    const tests = (await crew.api('GET', `/projects/${id}/tests`)).run as TestRunState;
    expect(tests.targets).toEqual([
      { runner: 'vitest', dir: '' },
      { runner: 'playwright', dir: 'apps/web' },
      { runner: 'bun', dir: 'frontend' },
    ]);
    expect(tests.runners).toEqual(['vitest', 'playwright', 'bun']);
    const checks = (await crew.api('GET', `/projects/${id}/checks`)).run as CheckRunState;
    expect(checks.targets).toEqual([{ tool: 'tsc', dir: 'frontend' }]);
  });

  it("run a part's tests in its folder, with its files named from the project's root", async () => {
    const { id, dir } = await open({
      'web/package.json': pkg({ vitest: '*' }),
      'web/tests/math.test.mjs': FAILING,
      'web/vitest.config.mjs': "export default { test: { include: ['tests/**/*.test.mjs'] } };\n",
    });
    link(path.join(dir, 'web'));
    const s = await finished<TestRunState>(id, 'tests');
    // The folder in full: the bot's gate reads each command where it runs, whatever ran before it.
    expect(s.commands?.[0]).toMatch(/^cd '\/.*\/web' && CI= FORCE_COLOR=1 npx vitest run /);
    expect(s.status).toBe('failed');
    expect(s.results.map((f) => [f.runner, f.file])).toEqual([['vitest', 'web/tests/math.test.mjs']]);
    expect(s.results[0].tests[0].frames?.[0]).toMatchObject({ file: 'web/tests/math.test.mjs', line: 4 });
    expect(s.results[0].tests[0].id).toContain('web/tests/math.test.mjs');

    // One file of the part again, named as the tab names it.
    fs.writeFileSync(path.join(dir, 'web/tests/ok.test.mjs'), "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n");
    const one = await finished<TestRunState>(id, 'tests', { files: ['web/tests/ok.test.mjs'] });
    expect(one.commands?.[0]).toMatch(/^cd '.*\/web' && .* '\.\/tests\/ok\.test\.mjs'$/);
    expect(one.results.map((f) => f.file)).toEqual(['web/tests/ok.test.mjs']);
    expect(one.status).toBe('passed');
  });

  it("ask for a part's dependencies by its folder", async () => {
    const { id } = await open({ 'web/package.json': pkg({ vitest: '*' }) });
    const r = await crew.api('POST', `/projects/${id}/tests/run`, {});
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/Install the dependencies in web first/);
  });

  it('run in a workspace whose dependencies are installed at its root (npm, yarn and bun hoist them), making no report folder in the part', async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
      'packages/a/package.json': pkg({ vitest: '*' }),
      'packages/a/tests/math.test.mjs': FAILING,
      'packages/a/vitest.config.mjs': "export default { test: { include: ['tests/**/*.test.mjs'] } };\n",
    });
    link(dir);
    const s = await finished<TestRunState>(id, 'tests');
    expect(s.error).toBeUndefined();
    expect(s.results.map((f) => f.file)).toEqual(['packages/a/tests/math.test.mjs']);
    // Crew's report goes in the workspace's node_modules (vitest keeps its own cache, .vite, wherever it runs).
    expect(fs.existsSync(path.join(dir, 'packages/a/node_modules/.cache'))).toBe(false);
  });

  it("send a file only to a runner that runs files of its kind, in the file's own part or the root", async () => {
    const { id } = await open({ 'conftest.py': '', 'tools/js/package.json': pkg({}), 'tools/js/x.test.ts': '' });
    const r = await crew.api('POST', `/projects/${id}/tests/run`, { files: ['tools/js/x.test.ts'] });
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/which runner tools\/js\/x\.test\.ts belongs to/);
  });

  it("use the project's virtualenv for a part that has none of its own", async () => {
    const { id, dir } = await open({ 'api/pyproject.toml': '[tool.ruff]\n', 'report.src': JSON.stringify({ runs: [] }) });
    fs.mkdirSync(path.join(dir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.venv', 'bin', 'ruff'), `#!/bin/sh\nout=''\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then out="$2"; fi; shift; done\ncp "${dir}/report.src" "$out"\n`, {
      mode: 0o755,
    });
    const s = await finished<CheckRunState>(id, 'checks');
    expect(s.commands?.[0]).toMatch(/^cd '.*\/api' && '.*\/\.venv\/bin\/ruff' check /);
    expect(s.status).toBe('clean');
  });

  it('say which part a checker that could not run is in', async () => {
    const { id } = await open({ 'api/pyproject.toml': '[tool.ruff]\n' });
    const s = await finished<CheckRunState>(id, 'checks', {}).catch(() => null);
    // Ruff from the PATH when the project has none: present or not, an error names the part.
    if (s?.status === 'error') expect(s.error).toMatch(/Ruff in api /);
  });

  it("check a part with its own checkers, naming its files from the project's root", async () => {
    const { id, dir } = await open({
      'frontend/package.json': pkg({ typescript: '5' }),
      'frontend/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ['src'] }),
      'frontend/src/b.ts': 'export const n: number = "s";\n',
    });
    link(path.join(dir, 'frontend'));
    const s = await finished<CheckRunState>(id, 'checks');
    expect(s.commands?.[0]).toMatch(/^cd '.*\/frontend' && CI= npx tsc /);
    expect(s.results.map((f) => [f.tool, f.file])).toEqual([['tsc', 'frontend/src/b.ts']]);
    expect(s.results[0].problems[0]).toMatchObject({ line: 1, rule: 'TS2322' });
    expect(s.results[0].problems[0].id).toContain('frontend/src/b.ts');
  });
});

const bun = (() => {
  try {
    execFileSync('bun', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!bun)('bun test', () => {
  it("runs as the project's test script says, and its JUnit XML fills the tab", async () => {
    const { id, dir } = await open({
      'frontend/package.json': pkg({}, { test: 'bun test src/tests' }),
      'frontend/src/tests/a.test.ts': 'import { expect, test } from "bun:test";\ntest("adds", () => { expect(1 + 1).toBe(2); });\ntest("breaks", () => {\n  expect(1).toBe(2);\n});\n',
      // Outside the folder the script names: not run.
      'frontend/e2e/slow.test.ts': 'import { test } from "bun:test";\ntest("never", () => { throw new Error("ran"); });\n',
    });
    fs.mkdirSync(path.join(dir, 'frontend', 'node_modules'));
    const s = await finished<TestRunState>(id, 'tests');
    expect(s.commands?.[0]).toMatch(/^cd '.*\/frontend' && CI= FORCE_COLOR=1 bun test --reporter=junit --reporter-outfile='.*' 'src\/tests'$/);
    expect(s.status).toBe('failed');
    expect(s.results.map((f) => [f.runner, f.file])).toEqual([['bun', 'frontend/src/tests/a.test.ts']]);
    expect(s.results[0].tests.map((t) => [t.name, t.status, t.line])).toEqual([
      [['adds'], 'passed', 2],
      [['breaks'], 'failed', 3],
    ]);
    // bun's report has no message: the output (and the tab's output view) has it.
    expect(s.results[0].tests[1].message).toBeTruthy();
  });
});
