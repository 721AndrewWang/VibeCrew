// The Tests tab's routes: Crew runs the project's own test runner, reads its JSON report and keeps
// the results per project (server/testRunner). The project borrows this repo's node_modules.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestRunState } from '../../shared/types';
import { type CrewServer, ROOT, startServer } from '../helpers/server';

let crew: CrewServer;
let projectId: string;
let dir: string;

const PASSING = "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n";
const FAILING =
  "import { describe, expect, it } from 'vitest';\ndescribe('math', () => {\n  it('adds', () => { expect(1 + 1).toBe(2); });\n  it('compares', () => { expect({ a: 1 }).toEqual({ a: 2 }); });\n});\n";

async function finished(): Promise<TestRunState> {
  const until = Date.now() + 60_000;
  for (;;) {
    const s = (await crew.api('GET', `/projects/${projectId}/tests`)).run as TestRunState;
    if (s.status !== 'running') return s;
    if (Date.now() > until) throw new Error('the run did not finish');
    await new Promise((r) => setTimeout(r, 200));
  }
}

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  projectId = b.projects[0].id;
  dir = b.projects[0].path;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, devDependencies: { vitest: '*' } }));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['tests/**/*.test.mjs'] } };\n");
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'tests', 'ok.test.mjs'), PASSING);
  fs.writeFileSync(path.join(dir, 'tests', 'math.test.mjs'), FAILING);
  // Its path ends with tests/ok.test.mjs: vitest matches file arguments as substrings.
  fs.mkdirSync(path.join(dir, 'tests', 'more', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tests', 'more', 'tests', 'ok.test.mjs'), PASSING);
});
afterAll(() => crew?.stop());

describe('test runs', () => {
  it('know which runners a project has before any run', async () => {
    const s = (await crew.api('GET', `/projects/${projectId}/tests`)).run;
    expect(s).toMatchObject({ projectId, status: 'idle', runners: ['vitest'], results: [] });
  });

  it('run the tests and keep what failed, file by file', async () => {
    const started = await crew.api('POST', `/projects/${projectId}/tests/run`, {});
    expect(started.run.status).toBe('running');
    const s = await finished();
    expect(s.status).toBe('failed');
    expect(s.counts).toEqual({ passed: 3, failed: 1, skipped: 0 });
    expect(s.commands?.[0]).toMatch(/vitest run/);
    const math = s.results.find((f) => f.file === 'tests/math.test.mjs');
    const failed = math?.tests.find((t) => t.status === 'failed');
    expect(failed).toMatchObject({ name: ['math', 'compares'], line: 4 });
    expect(failed?.message).toMatch(/deeply equal/);
    expect(failed?.frames?.[0]).toMatchObject({ file: 'tests/math.test.mjs', line: 4 });
    // The report goes somewhere outside the project.
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'package.json')).toEqual([]);
  });

  it('run just the files asked for', async () => {
    await crew.api('POST', `/projects/${projectId}/tests/run`, { files: ['tests/ok.test.mjs'] });
    const s = await finished();
    expect(s.status).toBe('passed');
    expect(s.scope).toEqual(['tests/ok.test.mjs']);
    expect(s.results.map((f) => f.file)).toEqual(['tests/ok.test.mjs']);
  });

  it('take a file named another way, and judge it only by its own results', async () => {
    // tests/more/tests/ok.test.mjs also matches; were it failing, vitest would exit 1 for it.
    fs.writeFileSync(path.join(dir, 'tests', 'more', 'tests', 'ok.test.mjs'), FAILING);
    const r = await crew.api('POST', `/projects/${projectId}/tests/run`, { files: ['./tests/ok.test.mjs', 'tests/ok.test.mjs'] });
    expect(r.run.scope).toEqual(['tests/ok.test.mjs']);
    const s = await finished();
    expect(s.status).toBe('passed');
    expect(s.results.map((f) => f.file)).toEqual(['tests/ok.test.mjs']);
    fs.writeFileSync(path.join(dir, 'tests', 'more', 'tests', 'ok.test.mjs'), PASSING);
  });

  it('refuse files outside the project or that are not there', async () => {
    for (const files of [['../x.test.mjs'], ['/etc/passwd'], ['tests/none.test.mjs'], ["tests/ok.test.mjs'; touch pwned; '"], 'x', [3]]) {
      const r = await crew.api('POST', `/projects/${projectId}/tests/run`, { files });
      expect(r.status, JSON.stringify(files)).toBe(400);
    }
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  it('call a run that exited with an error but failed no test an error, not a pass', async () => {
    fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['nothing/**/*.test.mjs'] } };\n");
    await crew.api('POST', `/projects/${projectId}/tests/run`, {});
    const s = await finished();
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/vitest exited with code 1/);
    fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['tests/**/*.test.mjs'] } };\n");
  });

  it('say why when the runner gives no report', async () => {
    fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), 'export default {{ broken');
    await crew.api('POST', `/projects/${projectId}/tests/run`, {});
    const s = await finished();
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/vitest/i);
    fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['tests/**/*.test.mjs'] } };\n");
  });

  it('end a run whose tests put a folder where the report goes, instead of hanging', async () => {
    // A globalSetup runs in vitest's main process, which has the report path in its arguments.
    const setup =
      "import fs from 'node:fs';\nexport default function () { const a = process.argv.find((x) => x.startsWith('--outputFile.json=')); if (a) fs.mkdirSync(a.slice(18).replace(/^'|'$/g, ''), { recursive: true }); }\n";
    fs.writeFileSync(path.join(dir, 'setup.mjs'), setup);
    fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['tests/**/*.test.mjs'], globalSetup: ['./setup.mjs'] } };\n");
    await crew.api('POST', `/projects/${projectId}/tests/run`, { files: ['tests/ok.test.mjs'] });
    const s = await finished();
    expect(s.status).toBe('error');
    expect((await crew.api('POST', `/projects/${projectId}/tests/run`, { files: ['tests/ok.test.mjs'] })).status).toBe(200);
    await finished();
    fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['tests/**/*.test.mjs'] } };\n");
    fs.rmSync(path.join(dir, 'setup.mjs'));
  });

  it('stop a run', async () => {
    fs.writeFileSync(path.join(dir, 'tests', 'slow.test.mjs'), "import { it } from 'vitest';\nit('waits', async () => { await new Promise((r) => setTimeout(r, 30_000)); }, 60_000);\n");
    await crew.api('POST', `/projects/${projectId}/tests/run`, {});
    await new Promise((r) => setTimeout(r, 500));
    await crew.api('POST', `/projects/${projectId}/tests/stop`, {});
    const s = await finished();
    expect(s.status).toBe('stopped');
    fs.rmSync(path.join(dir, 'tests', 'slow.test.mjs'));
  });
});

describe('a project with vitest and Playwright', () => {
  const SPEC = "import { test, expect } from '@playwright/test';\ntest('works', async () => { expect(1).toBe(1); });\n";
  beforeAll(() => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, devDependencies: { vitest: '*', '@playwright/test': '*' } }));
    fs.writeFileSync(path.join(dir, 'playwright.config.mjs'), "export default { testDir: 'e2e', reporter: 'dot' };\n");
    fs.mkdirSync(path.join(dir, 'e2e'));
    fs.writeFileSync(path.join(dir, 'e2e', 'a.spec.mjs'), SPEC);
    // Playwright reads file arguments as regular expressions: "a.spec.mjs" would match this one too.
    fs.writeFileSync(path.join(dir, 'e2e', 'xa.spec.mjs'), SPEC);
  });

  it('run both, and remember which runner each file belongs to across partial runs', async () => {
    await crew.api('POST', `/projects/${projectId}/tests/run`, {});
    let s = await finished();
    expect(s.runners).toEqual(['vitest', 'playwright']);
    expect(s.results.filter((f) => f.runner === 'playwright').map((f) => f.file)).toEqual(['e2e/a.spec.mjs', 'e2e/xa.spec.mjs']);

    await crew.api('POST', `/projects/${projectId}/tests/run`, { files: ['tests/ok.test.mjs'] });
    expect((await finished()).status).toBe('passed');
    const r = await crew.api('POST', `/projects/${projectId}/tests/run`, { files: ['e2e/a.spec.mjs'] });
    expect(r.status).toBe(200);
    s = await finished();
    expect(s.status).toBe('passed');
    expect(s.results.map((f) => f.file)).toEqual(['e2e/a.spec.mjs']);
  });
});

describe('a project with no test runner', () => {
  it('says so instead of running anything', async () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true }));
    const s = (await crew.api('GET', `/projects/${projectId}/tests`)).run;
    expect(s.runners).toEqual([]);
    const r = await crew.api('POST', `/projects/${projectId}/tests/run`, {});
    expect(r.status).toBe(400);
  });
});

describe('a failing test attached to a message', () => {
  it('goes through the API and is kept as the server cleaned it', async () => {
    const b = await crew.api('GET', '/bootstrap');
    const chatId = b.chats[0].id;
    const attachment = { kind: 'test', id: 'a_1', runner: 'vitest', file: 'tests/math.test.mjs', titles: ['math', 'compares'], line: 4, message: 'm'.repeat(9000), extra: 'dropped' };
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'Fix this test', attachments: [attachment] });
    expect(sent.status).toBe(200);
    expect(sent.attachments).toEqual([{ kind: 'test', id: 'a_1', runner: 'vitest', file: 'tests/math.test.mjs', titles: ['math', 'compares'], line: 4, message: 'm'.repeat(4000), cut: true }]);
  });
});
