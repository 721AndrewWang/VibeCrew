import { describe, expect, it } from 'vitest';
import { parsePlaywrightReport, parseVitestReport, playwrightRunErrors, projectFrames, singleTestCommand, testCounts } from '../../server/testReport';
import { TEST_LIMIT } from '../../shared/defaults';

// What the Tests tab makes of the runners' JSON reports (shapes taken from vitest 5 and Playwright 1.63).

const ROOT = '/home/u/app';
const RED = '\u001b[31m';
const OFF = '\u001b[39m';

const vitestReport = {
  numTotalTests: 4,
  success: false,
  testResults: [
    {
      name: `${ROOT}/tests/math.test.ts`,
      status: 'failed',
      message: '',
      assertionResults: [
        { ancestorTitles: ['math'], fullName: 'math adds', title: 'adds', status: 'passed', duration: 1.5, failureMessages: [], location: { line: 3, column: 3 } },
        {
          ancestorTitles: ['math', 'objects'],
          title: 'compares',
          status: 'failed',
          duration: 6.6,
          location: { line: 9, column: 5 },
          failureMessages: [
            `AssertionError: expected ${RED}{ a: 1 }${OFF} to deeply equal { a: 2 }\n    at ${ROOT}/src/compare.ts:12:7\n    at ${ROOT}/tests/math.test.ts:10:40\n    at file://${ROOT}/node_modules/vitest/dist/chunks/run.js:1628:35\n    at new Promise (<anonymous>)\n    at file:///elsewhere/lib.js:1:1`,
          ],
        },
        { ancestorTitles: [], title: 'later', status: 'pending', failureMessages: [], location: { line: 20, column: 1 } },
        { ancestorTitles: [], title: 'to do', status: 'todo', failureMessages: [] },
      ],
    },
    {
      name: `${ROOT}/tests/broken.test.ts`,
      status: 'failed',
      message: `Transform failed with 1 error:\n${RED}[PARSE_ERROR]${OFF} Expected a semicolon\n    at ${ROOT}/tests/broken.test.ts:1:13`,
      assertionResults: [],
    },
  ],
};

const playwrightReport = {
  config: { rootDir: `${ROOT}/e2e` },
  suites: [
    {
      title: 'login.spec.ts',
      file: 'login.spec.ts',
      specs: [{ title: 'top level', ok: true, file: 'login.spec.ts', line: 3, column: 5, tests: [{ status: 'expected', results: [{ status: 'passed', duration: 12 }] }] }],
      suites: [
        {
          title: 'login',
          file: 'login.spec.ts',
          specs: [
            {
              title: 'rejects a wrong password',
              ok: false,
              file: 'login.spec.ts',
              line: 8,
              column: 7,
              tests: [
                {
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      duration: 40,
                      errors: [
                        {
                          message: `Error: expect(${RED}received${OFF}).toBe(expected)\n\nExpected: "y"\nReceived: "x"\n    at ${ROOT}/e2e/login.spec.ts:9:41`,
                          location: { file: `${ROOT}/e2e/login.spec.ts`, line: 9, column: 41 },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            { title: 'flaky one', ok: true, file: 'login.spec.ts', line: 12, column: 7, tests: [{ status: 'flaky', results: [{ status: 'failed' }, { status: 'passed', duration: 5 }] }] },
            { title: 'skipped one', ok: true, file: 'login.spec.ts', line: 15, column: 7, tests: [{ status: 'skipped', results: [{ status: 'skipped' }] }] },
          ],
        },
      ],
    },
  ],
  errors: [{ message: `SyntaxError: Unexpected token\n    at ${ROOT}/e2e/broken.spec.ts:2:1`, location: { file: `${ROOT}/e2e/broken.spec.ts`, line: 2, column: 1 } }],
  stats: { expected: 2, unexpected: 1, flaky: 1, skipped: 1 },
};

describe('a vitest report', () => {
  const files = parseVitestReport(vitestReport, ROOT);

  it('gives each file relative to the project, with its tests', () => {
    expect(files.map((f) => [f.runner, f.file, f.status])).toEqual([
      ['vitest', 'tests/math.test.ts', 'failed'],
      ['vitest', 'tests/broken.test.ts', 'failed'],
    ]);
    expect(files[0].tests.map((t) => [t.name, t.status, t.line])).toEqual([
      [['math', 'adds'], 'passed', 3],
      [['math', 'objects', 'compares'], 'failed', 9],
      [['later'], 'skipped', 20],
      [['to do'], 'skipped', undefined],
    ]);
  });

  it('keeps the failure without colour codes, and only the frames in the project', () => {
    const t = parseVitestReport(vitestReport, ROOT)[0].tests[1];
    expect(t.message).toBe('AssertionError: expected { a: 1 } to deeply equal { a: 2 }');
    expect(t.stack).toContain('at /home/u/app/src/compare.ts:12:7');
    expect(t.frames).toEqual([
      { file: 'src/compare.ts', line: 12, column: 7 },
      { file: 'tests/math.test.ts', line: 10, column: 40 },
    ]);
  });

  it('says why a file with no tests failed', () => {
    expect(files[1].message).toMatch(/^Transform failed with 1 error:\n\[PARSE_ERROR\] Expected a semicolon/);
    expect(files[1].frames).toEqual([{ file: 'tests/broken.test.ts', line: 1, column: 13 }]);
  });

  it('gives each test an id that a rerun keeps', () => {
    const ids = files[0].tests.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(parseVitestReport(vitestReport, ROOT)[0].tests.map((t) => t.id)).toEqual(ids);
  });

  it('takes nothing from a report that is not one', () => {
    for (const odd of [null, 'x', 42, {}, { testResults: 'x' }, { testResults: [null, 1, { name: 3 }] }]) expect(parseVitestReport(odd, ROOT), JSON.stringify(odd)).toEqual([]);
  });
});

describe('a playwright report', () => {
  const files = parsePlaywrightReport(playwrightReport, ROOT);

  it('flattens the suites into files relative to the project', () => {
    expect(files.map((f) => [f.runner, f.file, f.status])).toEqual([
      ['playwright', 'e2e/login.spec.ts', 'failed'],
      ['playwright', 'e2e/broken.spec.ts', 'failed'],
    ]);
    expect(files[0].tests.map((t) => [t.name, t.status, t.line])).toEqual([
      [['top level'], 'passed', 3],
      [['login', 'rejects a wrong password'], 'failed', 8],
      [['login', 'flaky one'], 'passed', 12],
      [['login', 'skipped one'], 'skipped', 15],
    ]);
  });

  it('keeps the failure message and where it happened', () => {
    const t = files[0].tests[1];
    expect(t.message).toBe('Error: expect(received).toBe(expected)\n\nExpected: "y"\nReceived: "x"');
    expect(t.frames).toEqual([{ file: 'e2e/login.spec.ts', line: 9, column: 41 }]);
  });

  it('turns errors outside any test into a failed file', () => {
    expect(files[1].tests).toEqual([]);
    expect(files[1].message).toMatch(/^SyntaxError: Unexpected token/);
  });

  it('fails a spec when any browser project failed it', () => {
    const spec = (status: string) => ({ status, results: [{ status: status === 'unexpected' ? 'failed' : 'passed', errors: status === 'unexpected' ? [{ message: 'Error: boom' }] : [] }] });
    const report = { config: { rootDir: ROOT }, suites: [{ file: 'a.spec.ts', specs: [{ title: 't', file: 'a.spec.ts', line: 2, tests: [spec('expected'), spec('unexpected')] }] }] };
    const t = parsePlaywrightReport(report, ROOT)[0].tests[0];
    expect(t.status).toBe('failed');
    expect(t.message).toBe('Error: boom');
  });

  it('gives the errors that belong to no file as errors of the run', () => {
    const report = { suites: [], errors: [{ message: `Error: ${RED}globalSetup${OFF} threw` }, { message: 'in a file', location: { file: `${ROOT}/e2e/a.spec.ts`, line: 1 } }] };
    expect(parsePlaywrightReport(report, ROOT).map((f) => f.file)).toEqual(['e2e/a.spec.ts']);
    expect(playwrightRunErrors(report, ROOT)).toEqual(['Error: globalSetup threw']);
    expect(playwrightRunErrors({ errors: [{ message: 'x'.repeat(10_000) }] }, ROOT)[0].length).toBeLessThanOrEqual(TEST_LIMIT.message + 1);
    for (const odd of [null, {}, { errors: 'x' }, { errors: [null, 3] }]) expect(playwrightRunErrors(odd, ROOT)).toEqual([]);
  });

  it('takes nothing from a report that is not one', () => {
    for (const odd of [null, 'x', {}, { suites: 'x' }, { suites: [null, { specs: 'x' }] }]) expect(parsePlaywrightReport(odd, ROOT), JSON.stringify(odd)).toEqual([]);
  });
});

describe('failures are kept to a size', () => {
  it('cuts a long message and stack and keeps at most so many frames', () => {
    const frames = Array.from({ length: 50 }, (_, i) => `    at ${ROOT}/src/f${i}.ts:${i + 1}:1`).join('\n');
    const report = {
      testResults: [{ name: `${ROOT}/t.test.ts`, assertionResults: [{ ancestorTitles: [], title: 't', status: 'failed', failureMessages: [`Error: ${'x'.repeat(10_000)}\n${frames}`] }] }],
    };
    const t = parseVitestReport(report, ROOT)[0].tests[0];
    expect(t.message?.length).toBeLessThanOrEqual(TEST_LIMIT.message + 1);
    expect(t.stack?.length).toBeLessThanOrEqual(TEST_LIMIT.stack + 1);
    expect(t.frames).toHaveLength(TEST_LIMIT.frames);
  });
});

describe('a very large report', () => {
  it('keeps at most so many files, and so many tests in each', () => {
    const tests = Array.from({ length: TEST_LIMIT.tests + 10 }, (_, i) => ({ ancestorTitles: [], title: `t${i}`, status: 'passed', failureMessages: [] }));
    const report = { testResults: Array.from({ length: TEST_LIMIT.files + 10 }, (_, i) => ({ name: `${ROOT}/t${i}.test.ts`, assertionResults: i ? [] : tests })) };
    const files = parseVitestReport(report, ROOT);
    expect(files).toHaveLength(TEST_LIMIT.files);
    expect(files[0].tests).toHaveLength(TEST_LIMIT.tests);
  });
});

describe('stack frames', () => {
  it('keep the project files and drop node_modules, other places and paths that climb out', () => {
    const text = [
      `at fn (${ROOT}/src/a.ts:4:2)`,
      `at file://${ROOT}/src/b.mjs:7:9`,
      `at ${ROOT}/node_modules/x/index.js:1:1`,
      'at /other/place.ts:1:1',
      `at ${ROOT}/../evil.ts:1:1`,
      `at ${ROOT}2/near.ts:1:1`,
    ].join('\n');
    expect(projectFrames(text, ROOT)).toEqual([
      { file: 'src/a.ts', line: 4, column: 2 },
      { file: 'src/b.mjs', line: 7, column: 9 },
    ]);
  });
});

describe('the command to run one test', () => {
  it('names the file and line for each runner, quoted for the shell', () => {
    expect(singleTestCommand('vitest', 'tests/math.test.ts', 9)).toBe("npx vitest run 'tests/math.test.ts:9'");
    expect(singleTestCommand('playwright', "e2e/it's.spec.ts", 8)).toBe("npx playwright test 'e2e/it'\\''s.spec.ts:8'");
    expect(singleTestCommand('vitest', 'tests/math.test.ts')).toBe("npx vitest run 'tests/math.test.ts'");
  });
});

describe('counts', () => {
  it('count tests, and a file that failed with none as one failure', () => {
    expect(testCounts([...parseVitestReport(vitestReport, ROOT), ...parsePlaywrightReport(playwrightReport, ROOT)])).toEqual({ passed: 3, failed: 4, skipped: 3 });
  });
});
