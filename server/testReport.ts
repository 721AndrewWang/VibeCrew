// The test runners' JSON reports, read into the Tests tab's shape (shared/types TestFileResult).
// The reports are written by the project's own code, so nothing in them is trusted: every field is
// checked, text is cut at TEST_LIMIT, and only paths inside the project become clickable frames. Pure.

import fs from 'node:fs';
import path from 'node:path';
import { notAFile, TEST_LIMIT } from '../shared/defaults';
import type { TestCaseResult, TestFileResult, TestFrame, TestRunner, TestRunState, TestStatus } from '../shared/types';
import { ANSI } from './procs';
import { fromRoot } from './projectParts';
import { defuseUntrusted, untrusted } from './untrusted';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const lineNo = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const plain = (s: string) => s.replace(ANSI, '');

/** A path the runner named, relative to the project, or null when it is not inside it. */
export function inProject(file: string, root: string): string | null {
  const rel = path.relative(root, path.resolve(root, file));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

const FRAME = /(?:file:\/\/)?(\/[^\s():'"]{1,500}?):(\d{1,7}):(\d{1,7})/g;

/** The frames of a stack trace that are in the project's own code (not node_modules), first first. */
export function projectFrames(text: string, root: string): TestFrame[] {
  const out: TestFrame[] = [];
  // A stack line is short: reading only the start of each keeps a long line the project wrote from costing much.
  const lines = text
    .split('\n')
    .map((l) => l.slice(0, 1000))
    .join('\n');
  for (const m of lines.matchAll(FRAME)) {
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
export function withIds(runner: TestRunner, file: string, tests: Omit<TestCaseResult, 'id'>[]): TestCaseResult[] {
  const seen = new Map<string, number>();
  return tests.map((t) => {
    const key = t.name.join('\u0000');
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return { id: caseId(runner, file, t.name, n), ...t };
  });
}

/** A part's results (files named from its folder `dir`), named from the project's root instead; ids follow the new names. */
export function rebaseResults(files: TestFileResult[], dir: string, runner: TestRunner): TestFileResult[] {
  if (!dir) return files;
  const frame = (f: TestFrame): TestFrame => ({ ...f, file: fromRoot(dir, f.file) });
  return files.map((f) => {
    if (notAFile(f.file)) return f;
    const file = fromRoot(dir, f.file);
    const tests = withIds(
      runner,
      file,
      f.tests.map(({ id: _id, ...t }) => (t.frames ? { ...t, frames: t.frames.map(frame) } : t)),
    );
    return { ...f, file, ...(f.frames && { frames: f.frames.map(frame) }), tests };
  });
}

export function fileStatus(tests: { status: TestStatus }[], failedOutside: boolean): TestStatus {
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

/**
 * The command that runs one test (or one file) again, for a bot or the user to type; null for a
 * project's own test command, which runs them all.
 */
export function singleTestCommand(runner: TestRunner, file: string, line?: number, titles: string[] = []): string | null {
  // bun runs in its part's folder, which the attachment doesn't say: run_tests knows it.
  if (runner === 'custom' || runner === 'bun') return null;
  if (runner === 'pytest') return `python -m pytest ${shellQuote([file, ...titles].join('::'))}`;
  const target = shellQuote(line ? `${file}:${line}` : file);
  return runner === 'vitest' ? `npx vitest run ${target}` : `npx playwright test ${target}`;
}

/** A path in the project that can be named outside an untrusted block: no spaces, quotes or punctuation beyond a path's. */
const plainPath = (f: string) => /^[\w./@+-]{1,200}$/.test(f);

/** Failures a summary lists, how much of each one's message it quotes, and the output lines a run gone wrong brings. */
const SUMMARY_FAILURES = 10;
const SUMMARY_MESSAGE = 800;
const SUMMARY_OUTPUT_LINES = 40;

/**
 * What a bot is told about a test run (run_tests): the counts, then each failure with where it is,
 * its message and the project frames its stack went through. The output is the project's, so it
 * comes as untrusted text. A run that went wrong brings the end of its `output` too: the runner's
 * own words are what says why. Pure.
 */
export function runSummary(run: TestRunState, output = ''): string {
  const c = run.counts;
  const time = run.finishedAt && run.startedAt ? ` (${((run.finishedAt - run.startedAt) / 1000).toFixed(1)} s)` : '';
  const counts = [`${c.failed} failed`, `${c.passed} passed`, c.skipped && `${c.skipped} skipped`].filter(Boolean);
  if (run.status === 'passed' || (run.status === 'stopped' && !c.failed)) counts.shift();
  const head =
    run.status === 'stopped'
      ? `The test run was stopped before it finished${c.failed + c.passed ? ` (${counts.join(', ')} so far)` : ''}. The user (or Crew closing) stopped it: don't start it again unless they ask.`
      : run.status === 'error'
        ? // The error can quote the project (Playwright's errors outside any file): it comes as untrusted text.
          `The test run went wrong:\n${untrusted('test-output', cut(`${(run.error || 'the runner gave no results').replace(/\.$/, '')}.`, 2000))}${c.failed + c.passed ? `\nBefore that: ${counts.join(', ')}.` : ''}`
        : `Tests ${run.status === 'passed' ? 'passed' : 'failed'}: ${counts.join(', ')}${time}.`;
  // A file name is the project's: plain paths are named, any other goes in a block (plainPath).
  const odd = run.scope?.filter((f) => !plainPath(f)) ?? [];
  const named = run.scope?.filter(plainPath) ?? [];
  const ran = !run.scope
    ? ''
    : odd.length
      ? ` Ran only ${named.length ? `${named.join(', ')} and ` : ''}${odd.length} more file${odd.length === 1 ? '' : 's'}:\n${untrusted('test-output', odd.map((f) => cut(f.replace(/[\r\n]+/g, ' '), 300)).join('\n'))}`
      : ` Ran only ${named.join(', ')}.`;
  const lines = [head + ran];
  const tail = run.status === 'error' ? plain(output).replace(/\r\n?/g, '\n').trimEnd().split('\n').slice(-SUMMARY_OUTPUT_LINES).join('\n') : '';
  if (tail.trim()) lines.push(`The end of the output:\n${untrusted('test-output', cut(tail, 6000))}`);
  // Outside the block only what Crew vouches for (a path in the project, a line number); the test's
  // name is the project's text and goes in with its message.
  const failures: { where: string; file?: string; name?: string; message: string; frames?: TestFrame[] }[] = [];
  // A file name is the project's too: only a plain path (no spaces, quotes or punctuation beyond a
  // path's) stays outside; any other goes in the block.
  for (const f of run.results) {
    const shown = plainPath(f.file);
    const where = (rest: string) => (shown ? `${f.file}${rest}` : `(a file whose name is in the block)${rest}`);
    const file = shown ? undefined : f.file;
    if (f.message !== undefined) failures.push({ where: where(' (the file did not load)'), file, message: f.message, frames: f.frames });
    for (const t of f.tests)
      if (t.status === 'failed') failures.push({ where: where(t.line && shown ? `:${t.line}` : ''), file, name: t.name.join(' › '), message: t.message || '', frames: t.frames });
  }
  if (failures.length) {
    lines.push('', 'Failures:');
    failures.slice(0, SUMMARY_FAILURES).forEach((f, i) => {
      const frames = f.frames?.length ? `\n${f.frames.map((fr) => `${fr.file}:${fr.line}`).join(' ‹ ')}` : '';
      const oneLine = (t: string) => cut(t.replace(/[\r\n]+/g, ' '), 300);
      const name = [f.file, f.name]
        .filter((t): t is string => !!t)
        .map((t) => `${oneLine(t)}\n`)
        .join('');
      lines.push(`${i + 1}. ${defuseUntrusted(f.where.replace(/[\r\n]+/g, ' '))}`, untrusted('test-output', name + cut(f.message, SUMMARY_MESSAGE) + frames));
    });
    if (failures.length > SUMMARY_FAILURES) lines.push(`…and ${failures.length - SUMMARY_FAILURES} more failures; the Tests tab lists them all.`);
    lines.push('');
  }
  lines.push('The user sees the results in the Tests tab.');
  return lines.join(failures.length ? '\n' : ' ').replace(/ \n/g, '\n');
}

/**
 * A runner's JSON report, read without trusting what is at its path: the project's own code ran
 * before Crew reads it and could have put a pipe, a device or a link there (Crew reads it outside
 * any sandbox, so blocking on a pipe would hang the server). Only a regular file, at most `max`
 * bytes, is read. A missing or unreadable file gives null without a reason.
 */
export function readReport(file: string, max: number): { json: unknown; refused?: 'not a file' | 'too large' } {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ELOOP' ? { json: null, refused: 'not a file' } : { json: null };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { json: null, refused: 'not a file' };
    if (st.size > max) return { json: null, refused: 'too large' };
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = fs.readSync(fd, buf, read, st.size - read, read);
      if (!n) break;
      read += n;
    }
    return { json: JSON.parse(buf.subarray(0, read).toString('utf8')) };
  } catch {
    return { json: null };
  } finally {
    fs.closeSync(fd);
  }
}
