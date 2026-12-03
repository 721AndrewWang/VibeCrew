// The test runners' JSON reports, read into the Tests tab's shape (shared/types TestFileResult).
// The reports are written by the project's own code, so nothing in them is trusted: every field is
// checked, text is cut at TEST_LIMIT, and only paths inside the project become clickable frames. Pure.

import path from 'node:path';
import { TEST_LIMIT } from '../shared/defaults';
import type { TestCaseResult, TestFileResult, TestFrame, TestRunner, TestStatus } from '../shared/types';
import { ANSI } from './procs';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const lineNo = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const plain = (s: string) => s.replace(ANSI, '');

/** A path the runner named, relative to the project, or null when it is not inside it. */
function inProject(file: string, root: string): string | null {
  const rel = path.relative(root, path.resolve(root, file));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

const FRAME = /(?:file:\/\/)?(\/[^\s():'"]+?):(\d+):(\d+)/g;

/** The frames of a stack trace that are in the project's own code (not node_modules), first first. */
export function projectFrames(text: string, root: string): TestFrame[] {
  const out: TestFrame[] = [];
  for (const m of text.matchAll(FRAME)) {
    const file = inProject(m[1], root);
    if (!file || file.split('/').includes('node_modules')) continue;
    out.push({ file, line: Number(m[2]), column: Number(m[3]) });
    if (out.length >= TEST_LIMIT.frames) break;
  }
  return out;
}

/**
 * A failure's text split the way the user reads it: the message up to the first stack line, then
 * the stack, each without colour codes and cut short.
 */
function failure(text: string, root: string): Pick<TestCaseResult, 'message' | 'stack' | 'frames'> {
  const clean = plain(text);
  const at = clean.search(/\n\s+at /);
  const message = (at < 0 ? clean : clean.slice(0, at)).trimEnd();
  const stack = at < 0 ? '' : clean.slice(at + 1).trimEnd();
  const frames = projectFrames(clean, root);
  return { message: cut(message, TEST_LIMIT.message), ...(stack && { stack: cut(stack, TEST_LIMIT.stack) }), ...(frames.length && { frames }) };
}

const titles = (v: unknown) =>
  list(v)
    .map(str)
    .filter(Boolean)
    .slice(0, TEST_LIMIT.name)
    .map((t) => cut(t, TEST_LIMIT.title));

const caseId = (runner: TestRunner, file: string, name: string[], n: number) => `${runner}:${file}:${name.join(' › ')}#${n}`;

/** Gives repeated names (two tests with one title) distinct ids, in report order. */
function withIds(runner: TestRunner, file: string, tests: Omit<TestCaseResult, 'id'>[]): TestCaseResult[] {
  const seen = new Map<string, number>();
  return tests.map((t) => {
    const key = t.name.join('\u0000');
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return { id: caseId(runner, file, t.name, n), ...t };
  });
}

function fileStatus(tests: { status: TestStatus }[], failedOutside: boolean): TestStatus {
  if (failedOutside || tests.some((t) => t.status === 'failed')) return 'failed';
  if (tests.length && tests.every((t) => t.status === 'skipped')) return 'skipped';
  return 'passed';
}

const VITEST_STATUS: Record<string, TestStatus> = { passed: 'passed', failed: 'failed', pending: 'skipped', skipped: 'skipped', todo: 'skipped', disabled: 'skipped' };

/** vitest's `--reporter=json` output (Jest's shape). */
export function parseVitestReport(report: unknown, root: string): TestFileResult[] {
  if (!isObj(report)) return [];
  const out: TestFileResult[] = [];
  for (const f of list(report.testResults)) {
    if (out.length >= TEST_LIMIT.files) break;
    if (!isObj(f)) continue;
    const file = inProject(str(f.name), root);
    if (!file) continue;
    const tests = list(f.assertionResults)
      .filter(isObj)
      .slice(0, TEST_LIMIT.tests)
      .map((a): Omit<TestCaseResult, 'id'> => {
        const name = [...titles(a.ancestorTitles), cut(str(a.title), TEST_LIMIT.title)].slice(0, TEST_LIMIT.name);
        const status = VITEST_STATUS[str(a.status)] ?? 'skipped';
        const line = lineNo(isObj(a.location) ? a.location.line : undefined);
        const text = list(a.failureMessages).map(str).filter(Boolean).join('\n\n');
        return {
          name,
          status,
          ...(line && { line }),
          ...(typeof a.duration === 'number' && { durationMs: Math.round(a.duration) }),
          ...(status === 'failed' && failure(text || 'The test failed without a message.', root)),
        };
      });
    const message = str(f.message);
    const broken = !!message.trim() || (str(f.status) === 'failed' && !tests.some((t) => t.status === 'failed'));
    const outside = broken ? failure(message || 'The file failed outside its tests.', root) : {};
    out.push({
      runner: 'vitest',
      file,
      status: fileStatus(tests, broken),
      ...(broken && { message: outside.message, ...(outside.frames && { frames: outside.frames }) }),
      tests: withIds('vitest', file, tests),
    });
  }
  return out;
}

const PLAYWRIGHT_STATUS: Record<string, TestStatus> = { expected: 'passed', flaky: 'passed', unexpected: 'failed', skipped: 'skipped' };

/** Playwright's `--reporter=json` output: suites nest (files, then describe blocks), specs hold the tests. */
export function parsePlaywrightReport(report: unknown, root: string): TestFileResult[] {
  if (!isObj(report)) return [];
  const base = isObj(report.config) && str(report.config.rootDir) ? str(report.config.rootDir) : root;
  const byFile = new Map<string, { tests: Omit<TestCaseResult, 'id'>[]; errors: string[] }>();
  const entry = (file: string) => {
    let e = byFile.get(file);
    if (!e) {
      e = { tests: [], errors: [] };
      byFile.set(file, e);
    }
    return e;
  };

  const walk = (suite: Obj, names: string[], depth: number) => {
    if (depth > 50) return;
    for (const spec of list(suite.specs)) {
      if (!isObj(spec)) continue;
      const file = inProject(path.resolve(base, str(spec.file) || str(suite.file)), root);
      if (!file) continue;
      // One test per Playwright project (browser): the spec failed if any of them failed, and that one's error tells why.
      const perProject = list(spec.tests).filter(isObj);
      const t = perProject.find((p) => PLAYWRIGHT_STATUS[str(p.status)] === 'failed') ?? perProject.find((p) => PLAYWRIGHT_STATUS[str(p.status)] === 'passed') ?? perProject[0];
      if (t && entry(file).tests.length < TEST_LIMIT.tests) {
        const status = PLAYWRIGHT_STATUS[str(t.status)] ?? 'skipped';
        const results = list(t.results).filter(isObj);
        const last = results[results.length - 1];
        const failed = status === 'failed' ? results.find((r) => list(r.errors).length) || last : undefined;
        const text = failed
          ? list(failed.errors)
              .filter(isObj)
              .map((e) => str(e.message) || str(e.stack))
              .filter(Boolean)
              .join('\n\n')
          : '';
        const line = lineNo(spec.line);
        entry(file).tests.push({
          name: [...names, cut(str(spec.title), TEST_LIMIT.title)].slice(0, TEST_LIMIT.name),
          status,
          ...(line && { line }),
          ...(last && typeof last.duration === 'number' && { durationMs: Math.round(last.duration) }),
          ...(status === 'failed' && failure(text || 'The test failed without a message.', root)),
        });
      }
    }
    for (const child of list(suite.suites)) if (isObj(child)) walk(child, [...names, cut(str(child.title), TEST_LIMIT.title)], depth + 1);
  };
  // The top suites are files: their titles are file names, not describe blocks.
  for (const s of list(report.suites)) {
    if (!isObj(s)) continue;
    const file = inProject(path.resolve(base, str(s.file)), root);
    if (file) entry(file);
    walk(s, [], 0);
  }
  for (const e of list(report.errors)) {
    if (!isObj(e)) continue;
    const where = isObj(e.location) ? str(e.location.file) : '';
    const file = where ? inProject(where, root) : null;
    if (file) entry(file).errors.push(str(e.message) || str(e.stack));
  }

  const out: TestFileResult[] = [];
  for (const [file, { tests, errors }] of byFile) {
    if (out.length >= TEST_LIMIT.files) break;
    if (!tests.length && !errors.length) continue;
    const broken = errors.length > 0;
    const outside = broken ? failure(errors.join('\n\n') || 'The file failed outside its tests.', root) : {};
    out.push({
      runner: 'playwright',
      file,
      status: fileStatus(tests, broken),
      ...(broken && { message: outside.message, ...(outside.frames && { frames: outside.frames }) }),
      tests: withIds('playwright', file, tests),
    });
  }
  return out;
}

/** Playwright's errors that belong to no file (globalSetup threw, the web server didn't start): errors of the whole run. */
export function playwrightRunErrors(report: unknown, root: string): string[] {
  if (!isObj(report)) return [];
  return list(report.errors)
    .filter(isObj)
    .filter((e) => !(isObj(e.location) && str(e.location.file) && inProject(str(e.location.file), root)))
    .map((e) => cut(plain(str(e.message) || str(e.stack)).trim(), TEST_LIMIT.message))
    .filter(Boolean)
    .slice(0, 5);
}

/** Tests by status; a file that failed outside its tests (it did not load) counts as one failure. */
export function testCounts(files: TestFileResult[]): { passed: number; failed: number; skipped: number } {
  const c = { passed: 0, failed: 0, skipped: 0 };
  for (const f of files) {
    for (const t of f.tests) c[t.status]++;
    if (f.message !== undefined) c.failed++;
  }
  return c;
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The command that runs one test (or one file) again, for a bot or the user to type. */
export function singleTestCommand(runner: TestRunner, file: string, line?: number): string {
  const target = shellQuote(line ? `${file}:${line}` : file);
  return runner === 'vitest' ? `npx vitest run ${target}` : `npx playwright test ${target}`;
}
