// The Problems tab: Crew runs the project's checkers (tsc, ESLint, Ruff, or the project's own
// check command writing SARIF) and lists what they found (server/checkRunner).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckRunState } from '../../shared/types';
import { type CrewServer, ROOT, startServer, tempDir, waitFor } from '../helpers/server';

let crew: CrewServer;

const open = async (files: Record<string, string>): Promise<{ id: string; dir: string }> => {
  const dir = tempDir('crew-checks');
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  const p = await crew.api('POST', '/projects', { mode: 'open', path: dir });
  if (!p.id) throw new Error(JSON.stringify(p));
  return { id: p.id, dir };
};

const run = async (id: string): Promise<CheckRunState> => {
  const r = await crew.api('POST', `/projects/${id}/checks/run`, {});
  if (r.status !== 200) throw new Error(r.error);
  return waitFor(async () => {
    const s = (await crew.api('GET', `/projects/${id}/checks`)).run as CheckRunState;
    return s.status === 'running' ? null : s;
  }, 90_000);
};

/** A project's own node_modules with Crew's TypeScript in it, and any fake tools as scripts in .bin. */
const nodeModules = (dir: string, bins: Record<string, string> = {}) => {
  fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules', 'typescript'), path.join(dir, 'node_modules', 'typescript'));
  fs.symlinkSync(path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), path.join(dir, 'node_modules', '.bin', 'tsc'));
  for (const [name, script] of Object.entries(bins)) {
    const f = path.join(dir, 'node_modules', '.bin', name);
    fs.writeFileSync(f, script, { mode: 0o755 });
  }
};

/** A script that copies a report from the project to where its -o option says, and exits as told. */
const writesReport = (src: string, code: number) => `#!/bin/sh\nout=''\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then out="$2"; fi; shift; done\ncp "${src}" "$out"\nexit ${code}\n`;

beforeAll(async () => {
  crew = await startServer();
});
afterAll(() => crew?.stop());

describe('the TypeScript compiler', () => {
  it('is found from the project, follows a tsconfig that only lists others, writes nothing, and its errors fill the tab', async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify({ name: 'x', devDependencies: { typescript: '5' } }),
      // Vite's templates: the root lists the others; checked alone it checks nothing.
      'tsconfig.json': '{\n  // the project\'s own\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" }],\n}\n',
      'tsconfig.app.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ['src'] }),
      'tsconfig.node.json': JSON.stringify({ compilerOptions: { composite: true, strict: true, skipLibCheck: true, types: [] }, include: ['vite.config.ts'] }),
      'src/b.ts': 'export const n: number = "s";\n',
      'vite.config.ts': 'export default 1;\n',
    });
    nodeModules(dir);
    expect((await crew.api('GET', `/projects/${id}/checks`)).run.tools).toEqual(['tsc']);
    const s = await run(id);
    expect(s.status).toBe('problems');
    expect(s.commands).toHaveLength(2);
    expect(s.results.map((f) => [f.tool, f.file])).toEqual([['tsc', 'src/b.ts']]);
    expect(s.results[0].problems[0]).toMatchObject({ severity: 'error', line: 1, column: 14, rule: 'TS2322' });
    expect(s.counts).toEqual({ errors: 1, warnings: 0, notes: 0 });
    expect(fs.existsSync(path.join(dir, 'tsconfig.node.tsbuildinfo'))).toBe(false);

    fs.writeFileSync(path.join(dir, 'src/b.ts'), 'export const n: number = 1;\n');
    const clean = await run(id);
    expect(clean.status).toBe('clean');
    expect(clean.results).toEqual([]);
  });
});

describe('the TypeScript compiler, on projects of other shapes', () => {
  const ts = { name: 'x', devDependencies: { typescript: '5' } };

  it('checks a composite library as its own build would (declarationMap needs declarations), still writing nothing', async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify(ts),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { composite: true, declarationMap: true, emitDeclarationOnly: true, outDir: 'dist', strict: true, skipLibCheck: true, types: [] },
        include: ['src'],
      }),
      'src/index.ts': 'export const k = 1;\n',
    });
    nodeModules(dir);
    const s = await run(id);
    expect(s.error).toBeUndefined();
    expect(s.status).toBe('clean');
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tsbuildinfo') || f === 'dist')).toEqual([]);
  });

  it('says project references need a build, instead of listing the unbuilt outputs as errors', async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify(ts),
      'pkg/tsconfig.json': JSON.stringify({ compilerOptions: { composite: true, declaration: true, outDir: 'dist', rootDir: 'src', strict: true, skipLibCheck: true, types: [] }, include: ['src'] }),
      'pkg/src/index.ts': 'export const k: number = 1;\n',
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ['src'], references: [{ path: './pkg' }] }),
      'src/a.ts': 'import { k } from "../pkg/src/index";\nexport const s: string = k;\n',
    });
    nodeModules(dir);
    const s = await run(id);
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/project references.*build/i);
    expect(s.results.flatMap((f) => f.problems.map((p) => p.rule))).not.toContain('TS6305');
  });

  it('is an error, not a problem in the code, when tsc rejects the configuration', async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify(ts),
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noSuchOption: true, skipLibCheck: true, types: [] }, include: ['src'] }),
      'src/a.ts': 'export const a = 1;\n',
    });
    nodeModules(dir);
    const s = await run(id);
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/tsc rejected the configuration: .*noSuchOption/);
    expect(s.results).toEqual([]);
  });

  it('runs an older TypeScript (before 5.6) with the options it accepts', async () => {
    const { id, dir } = await open({ 'package.json': JSON.stringify(ts), 'tsconfig.json': '{}' });
    fs.mkdirSync(path.join(dir, 'node_modules', 'typescript'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: '5.5.4' }));
    fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const s = await run(id);
    expect(s.commands?.[0]).toMatch(/ tsc --noEmit --pretty false --composite false --declarationMap false --emitDeclarationOnly false -p /);
    expect(s.commands?.[0]).not.toMatch(/incremental/);
  });

  it("runs vue-tsc in a Vue project (tsc can't read .vue files), and no tsc where another checker owns the types", async () => {
    const vue = await open({ 'package.json': JSON.stringify({ name: 'x', devDependencies: { typescript: '5', 'vue-tsc': '2' } }), 'tsconfig.json': '{}' });
    nodeModules(vue.dir, { 'vue-tsc': '#!/bin/sh\necho "src/App.vue(3,7): error TS2322: bad"\nexit 2\n' });
    fs.mkdirSync(path.join(vue.dir, 'src'));
    fs.writeFileSync(path.join(vue.dir, 'src', 'App.vue'), '<template/>\n');
    const s = await run(vue.id);
    expect(s.commands?.[0]).toMatch(/ vue-tsc --noEmit /);
    expect(s.results[0]).toMatchObject({ tool: 'tsc', file: 'src/App.vue' });
    for (const owner of ['svelte-check', '@astrojs/check', 'nuxt']) {
      const p = await open({ 'package.json': JSON.stringify({ name: 'x', devDependencies: { typescript: '5', [owner]: '1' } }), 'tsconfig.json': '{}' });
      expect((await crew.api('GET', `/projects/${p.id}/checks`)).run.tools, owner).toEqual([]);
    }
  });
});

describe('ESLint', () => {
  const REPORT = JSON.stringify({
    results: [{ filePath: 'src/a.js', messages: [{ ruleId: 'no-undef', severity: 2, message: "'foo' is not defined.", line: 2, column: 1 }] }],
    metadata: { rulesMeta: { 'no-undef': { docs: { url: 'https://eslint.org/docs/latest/rules/no-undef' } } } },
  });

  it('runs when configured, and its JSON report fills the tab', async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify({ name: 'x', devDependencies: { eslint: '9' } }),
      'eslint.config.js': 'export default [];\n',
      'src/a.js': 'const a = 1;\nfoo();\n',
      'report.src': REPORT,
    });
    nodeModules(dir, { eslint: writesReport(path.join(dir, 'report.src'), 1) });
    const s = await run(id);
    expect(s.status).toBe('problems');
    expect(s.commands?.[0]).toMatch(/eslint -f json-with-metadata -o '.*' --no-error-on-unmatched-pattern \.$/);
    expect(s.results[0]).toMatchObject({ tool: 'eslint', file: 'src/a.js' });
    expect(s.results[0].problems[0]).toMatchObject({ rule: 'no-undef', ruleUrl: 'https://eslint.org/docs/latest/rules/no-undef', line: 2 });
  });

  it('is not run without a configuration of the project (ESLint 9 would only fail)', async () => {
    const { id } = await open({ 'package.json': JSON.stringify({ name: 'x', devDependencies: { eslint: '9' } }) });
    expect((await crew.api('GET', `/projects/${id}/checks`)).run.tools).toEqual([]);
    const r = await crew.api('POST', `/projects/${id}/checks/run`, {});
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/no checkers Crew finds/);
  });

  it('is an error when it crashed (code 2), not a clean run', async () => {
    const { id, dir } = await open({ 'package.json': JSON.stringify({ name: 'x', devDependencies: { eslint: '9' } }), 'eslint.config.js': 'export default [];\n' });
    nodeModules(dir, { eslint: '#!/bin/sh\necho "Oops! Something went wrong!" >&2\nexit 2\n' });
    const s = await run(id);
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/ESLint gave no report/);
  });

  it('is an error when it crashed (code 2) after writing a report: what it found may be partial', async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify({ name: 'x', devDependencies: { eslint: '9' } }),
      'eslint.config.js': 'export default [];\n',
      'src/a.js': 'foo();\n',
      'report.src': REPORT,
    });
    nodeModules(dir, { eslint: writesReport(path.join(dir, 'report.src'), 2) });
    const s = await run(id);
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/ESLint stopped with an error \(code 2\)/);
    expect(s.results[0].file).toBe('src/a.js');
  });
});

describe('ESLint, of other versions and configurations', () => {
  const recorded = (dir: string) =>
    `#!/bin/sh\necho "ESLINT_USE_FLAT_CONFIG=$ESLINT_USE_FLAT_CONFIG $*" > "${dir}/args.txt"\nout=''\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then out="$2"; fi; shift; done\necho '[]' > "$out"\n`;
  const withVersion = (dir: string, version: string) => {
    fs.mkdirSync(path.join(dir, 'node_modules', 'eslint'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'eslint', 'package.json'), JSON.stringify({ name: 'eslint', version }));
  };

  it('lints the files a legacy configuration covers, TypeScript too when it has the TypeScript parser', async () => {
    const { id, dir } = await open({ 'package.json': JSON.stringify({ name: 'x', devDependencies: { eslint: '8', '@typescript-eslint/parser': '7' } }), '.eslintrc.json': '{}' });
    nodeModules(dir, { eslint: recorded(dir) });
    withVersion(dir, '8.57.0');
    expect((await run(id)).status).toBe('clean');
    const args = fs.readFileSync(path.join(dir, 'args.txt'), 'utf8');
    expect(args).toMatch(/--ext \.js,\.jsx,\.mjs,\.cjs,\.ts,\.tsx,\.mts,\.cts/);
    expect(args).toMatch(/--no-error-on-unmatched-pattern/);
  });

  it("finds ESLint's version where a workspace installed it (hoisted to the root)", async () => {
    const root = tempDir('crew-mono');
    const dir = path.join(root, 'apps', 'web');
    fs.mkdirSync(path.join(root, 'node_modules', 'eslint'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'eslint', 'package.json'), JSON.stringify({ name: 'eslint', version: '9.39.1' }));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'web', devDependencies: { eslint: '9' } }));
    fs.writeFileSync(path.join(dir, '.eslintrc.json'), '{}');
    fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'eslint'), recorded(dir), { mode: 0o755 });
    const p = await crew.api('POST', '/projects', { mode: 'open', path: dir });
    expect((await run(p.id)).status).toBe('clean');
    expect(fs.readFileSync(path.join(dir, 'args.txt'), 'utf8')).toMatch(/^ESLINT_USE_FLAT_CONFIG=false /);
  });

  it('tells ESLint 9 to read a legacy configuration, and leaves ESLint 10 with only one alone', async () => {
    const nine = await open({ 'package.json': JSON.stringify({ name: 'x', devDependencies: { eslint: '9' } }), '.eslintrc.cjs': 'module.exports = {};\n' });
    nodeModules(nine.dir, { eslint: recorded(nine.dir) });
    withVersion(nine.dir, '9.39.1');
    expect((await run(nine.id)).status).toBe('clean');
    expect(fs.readFileSync(path.join(nine.dir, 'args.txt'), 'utf8')).toMatch(/^ESLINT_USE_FLAT_CONFIG=false .*--ext \.js/);
    const ten = await open({ 'package.json': JSON.stringify({ name: 'x', devDependencies: { eslint: '10' } }), '.eslintrc.json': '{}' });
    nodeModules(ten.dir);
    withVersion(ten.dir, '10.0.0');
    expect((await crew.api('GET', `/projects/${ten.id}/checks`)).run.tools).toEqual([]);
  });
});

describe('a checker that cannot run', () => {
  it("says Ruff isn't installed when it isn't, and still runs the others", async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify({ name: 'x', devDependencies: { typescript: '5' } }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, types: [] }, include: ['src'] }),
      'src/a.ts': 'export const a = 1;\n',
      'ruff.toml': '',
    });
    nodeModules(dir);
    // A ruff that is not there, wherever the machine has one.
    fs.mkdirSync(path.join(dir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.venv', 'bin', 'ruff'), '#!/bin/sh\necho "ruff: command not found" >&2\nexit 127\n', { mode: 0o755 });
    const s = await run(id);
    expect(s.commands).toHaveLength(2);
    expect(s.error).toMatch(/Ruff isn't installed/);
  });

  it('runs the checkers that need no install when the JavaScript ones would', async () => {
    const { id, dir } = await open({
      'package.json': JSON.stringify({ name: 'x', devDependencies: { typescript: '5' } }),
      'tsconfig.json': '{}',
      'ruff.toml': '',
      'report.src': JSON.stringify({ runs: [] }),
    });
    fs.mkdirSync(path.join(dir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.venv', 'bin', 'ruff'), writesReport(path.join(dir, 'report.src'), 0), { mode: 0o755 });
    const s = await run(id);
    expect(s.commands).toHaveLength(1);
    expect(s.commands?.[0]).toMatch(/ruff/);
    expect(s.error).toMatch(/Install the dependencies first.*tsc/);
  });
});

describe('Ruff', () => {
  it("runs from the project's virtualenv when configured, and its SARIF fills the tab", async () => {
    const sarif = {
      runs: [
        {
          tool: { driver: { name: 'ruff', rules: [{ id: 'F401', helpUri: 'https://docs.astral.sh/ruff/rules/unused-import' }] } },
          results: [
            {
              level: 'error',
              ruleId: 'F401',
              message: { text: '`os` imported but unused' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'pkg/a.py' }, region: { startLine: 1, startColumn: 8 } } }],
            },
          ],
        },
      ],
    };
    const { id, dir } = await open({ 'pyproject.toml': '[tool.ruff]\nline-length = 100\n', 'pkg/a.py': 'import os\n', 'report.src': JSON.stringify(sarif) });
    fs.mkdirSync(path.join(dir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.venv', 'bin', 'ruff'), writesReport(path.join(dir, 'report.src'), 1), { mode: 0o755 });
    const s = await run(id);
    expect(s.commands?.[0]).toMatch(/^'\.\/\.venv\/bin\/ruff' check --no-fix --output-format sarif -o '.*\.ruff_cache\/crew-reports\/.*' \.$/);
    expect(s.status).toBe('problems');
    expect(s.results[0]).toMatchObject({ tool: 'ruff', file: 'pkg/a.py' });
    expect(s.results[0].problems[0]).toMatchObject({ rule: 'F401', line: 1, column: 8, ruleUrl: 'https://docs.astral.sh/ruff/rules/unused-import' });
    expect(fs.readFileSync(path.join(dir, '.ruff_cache', 'crew-reports', '.gitignore'), 'utf8')).toBe('*\n');
  });
});

describe("a project's own check command", () => {
  const SARIF = JSON.stringify({
    runs: [
      {
        tool: { driver: { name: 'golangci-lint' } },
        results: [
          { level: 'warning', ruleId: 'errcheck', message: { text: 'unchecked error' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'main.go' }, region: { startLine: 7 } } }] },
        ],
      },
    ],
  });

  it('runs instead of the detected checkers, and its SARIF fills the tab', async () => {
    const { id } = await open({ 'main.go': 'package main\n', 'lint.src': SARIF, 'package.json': JSON.stringify({ name: 'x', devDependencies: { typescript: '5' } }), 'tsconfig.json': '{}' });
    expect((await crew.api('PATCH', `/projects/${id}`, { checkCommand: 'cp lint.src lint.sarif; exit 1', checkReport: 'lint.sarif' })).status).toBe(200);
    expect((await crew.api('GET', `/projects/${id}/checks`)).run.tools).toEqual(['custom']);
    const s = await run(id);
    expect(s.status).toBe('problems');
    expect(s.results[0]).toMatchObject({ tool: 'custom', file: 'main.go' });
    expect(s.results[0].problems[0]).toMatchObject({ severity: 'warning', rule: 'errcheck', line: 7, source: 'golangci-lint' });
  });

  it("is an error when the report is old, or isn't SARIF", async () => {
    const { id, dir } = await open({ 'lint.sarif': SARIF });
    await crew.api('PATCH', `/projects/${id}`, { checkCommand: 'true', checkReport: 'lint.sarif' });
    expect((await run(id)).error).toMatch(/wasn't written by this run/);
    fs.writeFileSync(path.join(dir, 'other.src'), '{"results":[]}');
    await crew.api('PATCH', `/projects/${id}`, { checkCommand: 'cp other.src lint.sarif', checkReport: 'lint.sarif' });
    const s = await run(id);
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/not SARIF/);
  });

  it('is refused as half a setting, or a report outside the project', async () => {
    const { id } = await open({});
    const half = await crew.api('PATCH', `/projects/${id}`, { checkCommand: 'make lint', checkReport: '' });
    expect(half.status).toBe(400);
    expect(half.error).toMatch(/both/i);
    expect((await crew.api('PATCH', `/projects/${id}`, { checkCommand: 'x', checkReport: '../x.sarif' })).status).toBe(400);
  });
});
