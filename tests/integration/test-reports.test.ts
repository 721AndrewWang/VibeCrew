// Tests in any language: pytest (JUnit XML from --junitxml) and a project's own test command that
// writes a JUnit XML or CTRF file (server/testRunner, server/testFormats).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestRunState } from '../../shared/types';
import { type CrewServer, startServer, tempDir, waitFor } from '../helpers/server';

let crew: CrewServer;
let projectId: string;
let dir: string;

const run = async (files?: string[]): Promise<TestRunState> => {
  const r = await crew.api('POST', `/projects/${projectId}/tests/run`, files ? { files } : {});
  if (r.status !== 200) throw new Error(r.error);
  return waitFor(async () => {
    const s = (await crew.api('GET', `/projects/${projectId}/tests`)).run as TestRunState;
    return s.status === 'running' ? null : s;
  }, 60_000);
};

const JUNIT = `<testsuite name="go"><testcase classname="calc" name="TestAdd" file="calc_test.go" line="3"/><testcase classname="calc" name="TestDiv" file="calc_test.go" line="9"><failure message="want 2, got 3">calc_test.go:11: want 2, got 3</failure></testcase></testsuite>`;

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  projectId = b.projects[0].id;
  dir = b.projects[0].path;
  fs.writeFileSync(path.join(dir, 'calc_test.go'), 'package calc\n');
});
afterAll(() => crew?.stop());

describe("a project's own test command", () => {
  it('runs, and its JUnit XML report fills the Tests tab', async () => {
    fs.writeFileSync(path.join(dir, 'junit.xml.src'), JUNIT);
    expect((await crew.api('PATCH', `/projects/${projectId}`, { testCommand: 'mkdir -p reports && cp junit.xml.src reports/junit.xml && exit 1', testReport: 'reports/junit.xml' })).status).toBe(200);
    expect((await crew.api('GET', `/projects/${projectId}/tests`)).run.runners).toEqual(['custom']);
    const s = await run();
    expect(s.status).toBe('failed');
    expect(s.results.map((f) => [f.file, f.runner])).toEqual([['calc_test.go', 'custom']]);
    const failed = s.results[0].tests.find((t) => t.status === 'failed');
    expect(failed).toMatchObject({ name: ['TestDiv'], line: 9, message: 'want 2, got 3' });
    expect(failed?.frames).toEqual([{ file: 'calc_test.go', line: 11 }]);
  });

  it('reads a CTRF report too', async () => {
    const ctrf = { results: { tool: { name: 'jest' }, tests: [{ name: 'adds', status: 'passed', filePath: 'calc_test.go' }] } };
    fs.writeFileSync(path.join(dir, 'ctrf.src'), JSON.stringify(ctrf));
    await crew.api('PATCH', `/projects/${projectId}`, { testCommand: 'cp ctrf.src reports/ctrf.json', testReport: 'reports/ctrf.json' });
    const s = await run();
    expect(s.status).toBe('passed');
    expect(s.counts).toEqual({ passed: 1, failed: 0, skipped: 0 });
  });

  it('is an error when the command left no report of this run', async () => {
    await crew.api('PATCH', `/projects/${projectId}`, { testCommand: 'true', testReport: 'reports/ctrf.json' });
    const s = await run();
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/wasn't written by this run/);
  });

  it('takes a report copied with its old time kept (cp -p) as written by this run: each write is a new one', async () => {
    await crew.api('PATCH', `/projects/${projectId}`, { testCommand: 'cp -p ctrf.src reports/ctrf.json', testReport: 'reports/ctrf.json' });
    expect((await run()).status).toBe('passed');
    expect((await run()).status).toBe('passed');
  });

  it('is an error when the report is XML of another kind, not a run with no tests', async () => {
    fs.writeFileSync(path.join(dir, 'trx.src'), '<TestRun><Results/></TestRun>');
    await crew.api('PATCH', `/projects/${projectId}`, { testCommand: 'cp trx.src reports/run.trx', testReport: 'reports/run.trx' });
    const s = await run();
    expect(s.status).toBe('error');
    expect(s.error).toMatch(/neither JUnit XML nor CTRF/);
  });

  it('reads no report through a link that leads out of the project', async () => {
    const outside = tempDir('crew-outside');
    fs.writeFileSync(path.join(outside, 'secret.xml'), JUNIT);
    fs.rmSync(path.join(dir, 'reports'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(dir, 'reports'));
    await crew.api('PATCH', `/projects/${projectId}`, { testCommand: 'touch reports/secret.xml', testReport: 'reports/secret.xml' });
    const s = await run();
    expect(s.status).toBe('error');
    expect(s.results).toEqual([]);
    expect(s.error).toMatch(/outside the project/);
    fs.rmSync(path.join(dir, 'reports'));
  });

  it('runs everything: a single file is refused', async () => {
    const r = await crew.api('POST', `/projects/${projectId}/tests/run`, { files: ['calc_test.go'] });
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/runs every test/);
  });

  it('is refused as half a setting: a command needs its report, and a report its command', async () => {
    const r = await crew.api('PATCH', `/projects/${projectId}`, { testCommand: 'make test', testReport: '' });
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/both/i);
    expect((await crew.api('PATCH', `/projects/${projectId}`, { testCommand: '', testReport: 'r.xml' })).status).toBe(400);
  });

  it('is refused a report path outside the project', async () => {
    expect((await crew.api('PATCH', `/projects/${projectId}`, { testReport: '../x.xml' })).status).toBe(400);
    expect((await crew.api('PATCH', `/projects/${projectId}`, { testCommand: '', testReport: '' })).status).toBe(200);
  });
});

// A Python with pytest: CREW_TEST_PYTHON, or the system's python3 when it has pytest.
const python = (() => {
  for (const py of [process.env.CREW_TEST_PYTHON, 'python3'].filter(Boolean) as string[]) {
    try {
      execFileSync(py, ['-m', 'pytest', '--version'], { stdio: 'ignore' });
      return py;
    } catch {
      /* no pytest there */
    }
  }
  return null;
})();

describe.skipIf(!python)('pytest', () => {
  beforeAll(() => {
    fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', 'test_math.py'), 'def test_adds():\n    assert 1 + 1 == 2\n\n\nclass TestObjects:\n    def test_compares(self):\n        assert {"a": 1} == {"a": 2}\n');
    fs.writeFileSync(path.join(dir, 'tests', 'test_ok.py'), 'def test_ok():\n    assert True\n');
    // The project's own virtualenv is the Python it runs with (the whole environment: a lone
    // executable would lose its packages). Without one, a plain python3 with pytest stands in.
    const prefix = execFileSync(python as string, ['-c', 'import sys; print(sys.prefix if sys.prefix != sys.base_prefix else "")'], { encoding: 'utf8' }).trim();
    if (prefix) fs.symlinkSync(prefix, path.join(dir, '.venv'));
  });

  it('is found from the project, run with its virtualenv, and read from its JUnit XML', async () => {
    expect((await crew.api('GET', `/projects/${projectId}/tests`)).run.runners).toContain('pytest');
    const s = await run();
    expect(s.status).toBe('failed');
    const math = s.results.find((f) => f.file === 'tests/test_math.py');
    expect(math?.runner).toBe('pytest');
    expect(math?.tests.map((t) => [t.name, t.status, t.line])).toEqual([
      [['test_adds'], 'passed', 1],
      [['TestObjects', 'test_compares'], 'failed', 6],
    ]);
    expect(math?.tests[1].frames?.[0]).toMatchObject({ file: 'tests/test_math.py', line: 7 });
    expect(s.commands?.[0]).toMatch(/(\.venv\/bin\/python'|python3) -m pytest/);
  });

  it('makes no node_modules folder for its report (the dev server would take it for installed packages)', () => {
    expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
  });

  it('counts a file with no tests as a run with none, not one gone wrong', async () => {
    fs.writeFileSync(path.join(dir, 'tests', 'test_empty.py'), '# nothing yet\n');
    const s = await run(['tests/test_empty.py']);
    expect(s.status).toBe('passed');
    expect(s.counts).toEqual({ passed: 0, failed: 0, skipped: 0 });
    fs.rmSync(path.join(dir, 'tests', 'test_empty.py'));
  });

  it('names files from the project, whatever folder holds the pytest configuration', async () => {
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', 'pytest.ini'), '[pytest]\n');
    fs.writeFileSync(path.join(dir, 'sub', 'test_sub.py'), 'def test_sub():\n    assert True\n');
    const s = await run(['sub/test_sub.py']);
    expect(s.results.map((f) => f.file)).toEqual(['sub/test_sub.py']);
    expect(s.counts).toEqual({ passed: 1, failed: 0, skipped: 0 });
    fs.rmSync(path.join(dir, 'sub'), { recursive: true });
  });

  it('runs just the files asked for', async () => {
    const s = await run(['tests/test_ok.py']);
    expect(s.status).toBe('passed');
    expect(s.results.map((f) => f.file)).toEqual(['tests/test_ok.py']);
  });
});
