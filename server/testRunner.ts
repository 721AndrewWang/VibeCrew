// The Tests tab: Crew runs the project's own test runners with a JSON reporter next to the usual
// one, so the output reads as always while the results come from the report, not from scraping
// text. One run per project at a time; the runners go one after another and the results grow as
// each finishes. The user's runs are started here (the dev server's process handling, without the
// user's credentials); a bot's run_tests passes an executor that confines the commands as the
// bot's own would be (server/testTool.ts).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { notAFile } from '../shared/defaults';
import type { Project, TestFileResult, TestRunner, TestRunState } from '../shared/types';
import { bus } from './bus';
import type { CleanEnvOptions } from './config';
import { readFileIn, readSmallText, realInProject, stampOf } from './confinedRead';
import { killGroup, spawnGroup } from './procs';
import { configOf, getProject, HttpError, needsInstall, packageManager, readPackageJson, relInProject, resolveInProject } from './projects';
import { agentEnvOptions } from './safety';
import { fileExists, parseAnyReport, parseJUnitXml } from './testFormats';
import { parsePlaywrightReport, parseVitestReport, playwrightRunErrors, readReport, testCounts } from './testReport';

const MAX_LOG = 200_000;
const MAX_FILES = 200;
/** A report bigger than this is not read: parsing it would hold up the server. */
export const MAX_REPORT = 50 * 2 ** 20;
const JS_RUNNERS = ['vitest', 'playwright'] as const;
const PACKAGES = { vitest: 'vitest', playwright: '@playwright/test' } as const;

const readText = (file: string) => readSmallText(file);

// The pyproject tables that list dependencies; another tool's (mypy's `module`, ruff's
// `known-third-party`) can name a package without the project using it.
const DEPENDENCY_TABLE =
  /^(project|project\.optional-dependencies|dependency-groups|tool\.poetry(\.group\.[\w-]+)?\.(dev-)?dependencies|tool\.pdm\.dev-dependencies|tool\.uv|tool\.hatch\.envs\.[\w-]+)$/;

/** Whether a pyproject.toml configures a tool (its [tool.<name>] table) or lists it as a dependency. */
export function pyprojectUses(text: string, name: 'pytest' | 'ruff'): boolean {
  const dep = new RegExp(`["']${name}(?![\\w-])`);
  const poetryKey = new RegExp(`^\\s*${name}\\s*=`);
  const own = new RegExp(`^tool\\.${name}(\\.|$)`);
  let table = '';
  for (const raw of text.split('\n')) {
    // A comment starts at a # after a space or at the line's start (a # in a URL is not one).
    const line = raw.replace(/(^|\s)#.*$/, '');
    const head = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/.exec(line);
    if (head) {
      table = head[1];
      if (own.test(table)) return true;
      continue;
    }
    if (!DEPENDENCY_TABLE.test(table)) continue;
    // A quoted item ("pytest>=8", 'pytest[testing]') or a Poetry key (pytest = "^8").
    if (dep.test(line) || (table.startsWith('tool.poetry') && poetryKey.test(line))) return true;
  }
  return false;
}

/** Whether the project tests with pytest: its configuration, a conftest.py, or pytest among its dependencies. */
export function usesPytest(dir: string): boolean {
  const at = (f: string) => path.join(dir, f);
  if (fs.existsSync(at('pytest.ini')) || fs.existsSync(at('conftest.py'))) return true;
  if (pyprojectUses(readText(at('pyproject.toml')), 'pytest')) return true;
  if (/^\[tool:pytest\]/m.test(readText(at('setup.cfg'))) || /^\[pytest\]/m.test(readText(at('tox.ini')))) return true;
  return ['requirements.txt', 'requirements-dev.txt', 'requirements_dev.txt', 'dev-requirements.txt', 'requirements-test.txt', 'requirements_test.txt', 'test-requirements.txt'].some((f) =>
    /^\s*pytest(?![\w-])/m.test(readText(at(f))),
  );
}

/**
 * The runners a run takes, in order. A project's own test command, when set, is the only one: it
 * knows what to run, and running the detected ones as well could run the same tests twice.
 */
export function testRunners(project: Project): TestRunner[] {
  const conf = configOf(project);
  if (conf.testCommand && conf.testReport) return ['custom'];
  const pkg = readPackageJson(project.path);
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const out: TestRunner[] = JS_RUNNERS.filter((r) => typeof deps[PACKAGES[r]] === 'string');
  if (usesPytest(project.path)) out.push('pytest');
  return out;
}

/** Which write of the project's own test report is there (stampOf), or undefined when there is none yet. */
function reportStamp(project: Project): string | undefined {
  try {
    return stampOf(fs.statSync(realInProject(project.path, configOf(project).testReport ?? '').real));
  } catch {
    return undefined;
  }
}

/** A program in the project's virtualenv (its own, or the original project's), quoted for a shell; null when there is none. */
export function venvBin(project: Project, bin: string): string | null {
  for (const venv of ['.venv', 'venv']) if (fs.existsSync(path.join(project.path, venv, 'bin', bin))) return shellQuote(`./${venv}/bin/${bin}`);
  // An isolated workspace has no virtualenv of its own (it is not in git): the project's serves.
  const parent = configOf(project).path;
  if (parent !== project.path) for (const venv of ['.venv', 'venv']) if (fs.existsSync(path.join(parent, venv, 'bin', bin))) return shellQuote(path.join(parent, venv, 'bin', bin));
  return null;
}

/** The project's own Python (its virtualenv's), or python3. */
const pythonOf = (project: Project) => venvBin(project, 'python') ?? 'python3';

export const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** One command of a run, started by an executor: output as it comes, the exit code at the end. */
export interface TestExecution {
  done: Promise<number | null>;
  stop(): Promise<void>;
}
export type TestExecutor = (command: string, cwd: string, onOutput: (text: string) => void) => TestExecution;

/**
 * Runs each command in its own process group with the cleaned environment, without the markers
 * that would make a runner think it is a worker of another run. It ends when the runner exits, not
 * when its output closes: a server the tests started can keep that open after they are done.
 */
export function directExecutor(env: Record<string, string | undefined>, envOptions: CleanEnvOptions): TestExecutor {
  return (command, cwd, onOutput) => {
    const child = spawnGroup(command, cwd, { ...env, ...strayRunnerVars(), FORCE_COLOR: '1', CI: undefined }, envOptions);
    const onData = (buf: Buffer) => onOutput(buf.toString('utf8'));
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const done = new Promise<number | null>((resolve) => {
      child.on('error', (e) => {
        onOutput(`\n${e.message}\n`);
        resolve(null);
      });
      child.on('exit', (code) => resolve(code));
    });
    return { done, stop: () => killGroup(child) };
  };
}

/** The user's runs: as the dev server runs the project's code, without the user's credentials. */
export const userExecutor = (project: Project) => directExecutor({}, agentEnvOptions(project));

/**
 * Where reports are written: in the project's node_modules/.cache, which the sandbox lets a bot's
 * command write (it is in the project) and which git and Crew's file watching leave alone; the
 * temp folder when that can't be made. What is found there is read with care (readReport).
 */
export function reportDir(project: Project): string {
  const dir = path.join(project.path, 'node_modules', '.cache', 'crew-tests');
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'crew-tests-'));
  }
}

/**
 * Where pytest's report goes: in its own cache folder (a Python project need not have node_modules,
 * and making one would look to the dev server like installed packages), kept out of git by a
 * .gitignore of its own, as pytest does for the rest of that folder.
 */
const pytestReportDir = (project: Project) => cacheReportDir(project, '.pytest_cache');

/** A crew-reports folder in a tool's cache folder of the project (.pytest_cache, .ruff_cache), ignored by git; the temp folder when it can't be made there. */
export function cacheReportDir(project: Project, cacheName: string): string {
  const cache = path.join(project.path, cacheName);
  const dir = path.join(cache, 'crew-reports');
  try {
    // The project's code can make .pytest_cache a link to anywhere: then the report goes elsewhere,
    // and nothing is made there.
    fs.mkdirSync(cache, { recursive: true });
    realInProject(project.path, cacheName);
    fs.mkdirSync(dir, { recursive: true });
    realInProject(project.path, path.relative(project.path, dir));
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
    return dir;
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'crew-tests-'));
  }
}

/** Removes a report; whatever the project's code put at its path instead (a folder), it never throws. */
export function removeReport(file: string) {
  try {
    if (fs.lstatSync(file).isFile()) fs.rmSync(file, { force: true });
  } catch {
    /* gone, or not Crew's to remove */
  }
}

export function execPrefix(project: Project): string {
  const pm = packageManager(project.path);
  return { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx' }[pm];
}

/** Playwright reads a file argument as a regular expression on the absolute path: this one matches only that file. */
const exactly = (project: Project, file: string) => `^${path.join(path.resolve(project.path), file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;

/**
 * The command a runner is started with, writing its JSON report to `report`. vitest matches file
 * arguments as substrings of the path, so it may run a few more files; their results are dropped.
 * The report's place is in the command itself, so it holds however the command is run.
 */
function runnerCommand(project: Project, runner: TestRunner, files: string[], report: string): string {
  // The project's own command runs as written; its report is the file it names (testReport).
  if (runner === 'custom') return configOf(project).testCommand ?? 'false';
  // xunit1 puts each case's file and line in the report; the plain output stays as pytest prints it.
  if (runner === 'pytest') return `CI= ${pythonOf(project)} -m pytest --rootdir=. -o junit_family=xunit1 --junitxml=${shellQuote(report)} ${files.map((f) => shellQuote(`./${f}`)).join(' ')}`.trim();
  // "./" keeps a file named like an option (--config=x) a file to vitest; Playwright's are anchored paths.
  const targets = (runner === 'playwright' ? files.map((f) => exactly(project, f)) : files.map((f) => `./${f}`)).map(shellQuote).join(' ');
  // Colour on and CI mode off in the command itself, so a sandboxed run gets them too.
  const exec = `CI= FORCE_COLOR=1 ${execPrefix(project)}`;
  if (runner === 'vitest') return `${exec} vitest run --reporter=default --reporter=json --outputFile.json=${shellQuote(report)} --includeTaskLocation ${targets}`.trim();
  return `PLAYWRIGHT_JSON_OUTPUT_NAME=${shellQuote(report)} ${exec} playwright test --reporter=list,json ${targets}`.trim();
}

/** A run ready to go: each runner's files, command and report. */
export interface PreparedRun {
  project: Project;
  runners: TestRunner[];
  files?: string[];
  steps: { runner: TestRunner; command: string; report: string }[];
}

/**
 * Variables a runner reads to decide it is a worker of another run (Crew's own tests start Crew
 * under vitest and Playwright). The user's own settings, like PLAYWRIGHT_BROWSERS_PATH, stay.
 */
export function strayRunnerVars(): Record<string, undefined> {
  const out: Record<string, undefined> = {};
  for (const k of Object.keys(process.env)) if (/^(VITEST|PW_TEST|TEST_WORKER_INDEX$|TEST_PARALLEL_INDEX$|TEST_WORKER_ID$|JEST_WORKER_ID$)/.test(k)) out[k] = undefined;
  return out;
}

class TestRun {
  state: TestRunState;
  private current_: TestExecution | null = null;
  private stopping = false;
  /** Resolves with the final state of the run going on. */
  private done: Promise<TestRunState>;
  private log = '';
  /** The runner each file was last reported by, kept across partial runs. */
  private owners = new Map<string, TestRunner>();

  constructor(public projectId: string) {
    this.state = this.idle();
    this.done = Promise.resolve(this.state);
  }

  /**
   * The files a run going on now covers, as a request would name them: all (true), or none
   * (false) when nothing is running or it runs other files.
   */
  covers(files?: string[]): boolean {
    if (this.state.status !== 'running') return false;
    if (!this.state.scope) return true;
    if (!files) return false;
    const project = getProject(this.projectId);
    const scope = new Set(this.state.scope);
    return files.every((f) => scope.has(relInProject(project, resolveInProject(project, f)) ?? ''));
  }

  private idle(): TestRunState {
    return { projectId: this.projectId, status: 'idle', runners: [], results: [], counts: { passed: 0, failed: 0, skipped: 0 } };
  }

  /** The final state of the run going on now (or the last one). */
  finished(): Promise<TestRunState> {
    return this.done;
  }

  /** The state with the runners the project has now (package.json can change between runs). */
  current(): TestRunState {
    const project = getProject(this.projectId);
    const runners = testRunners(project);
    if (runners.join() !== this.state.runners.join()) this.state = { ...this.state, runners };
    return this.state;
  }

  logs(tail = 60_000): string {
    return this.log.slice(-tail);
  }

  private set(patch: Partial<TestRunState>) {
    this.state = { ...this.state, ...patch };
    bus.emit({ t: 'tests', state: this.state });
  }

  private append(data: string) {
    this.log += data;
    if (this.log.length > MAX_LOG) this.log = this.log.slice(-MAX_LOG / 2);
    bus.emit({ t: 'tests_log', projectId: this.projectId, data });
  }

  /** Which runner takes each file: the one that reported it last, or the only one there is. */
  private plan(project: Project, runners: TestRunner[], files: string[] | undefined): Map<TestRunner, string[]> {
    const plan = new Map<TestRunner, string[]>();
    if (!files) {
      for (const r of runners) plan.set(r, []);
      return plan;
    }
    if (runners.includes('custom')) throw new HttpError(400, "The project's own test command runs every test: run them all");
    for (const file of files) {
      const abs = resolveInProject(project, file);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new HttpError(400, `There is no file ${file} in the project`);
      const runner = this.owners.get(file) ?? (runners.length === 1 ? runners[0] : undefined);
      if (!runner || !runners.includes(runner)) throw new HttpError(400, `Run all the tests once so Crew knows which runner ${file} belongs to`);
      plan.set(runner, [...(plan.get(runner) || []), file]);
    }
    return plan;
  }

  /** The user's run, started at once. */
  start(files?: string[]): TestRunState {
    const p = this.prepare(files);
    return this.launch(p, userExecutor(p.project));
  }

  /** Checks a run can go and works out its commands, without starting it. */
  prepare(files?: string[]): PreparedRun {
    if (this.state.status === 'running') throw new HttpError(409, 'The tests are already running');
    const project = getProject(this.projectId);
    const runners = testRunners(project);
    if (!runners.length) throw new HttpError(400, "This project has no tests Crew finds (Vitest, Playwright or pytest): set a test command and the report it writes in the project's settings");
    if (files && (!files.length || files.length > MAX_FILES)) throw new HttpError(400, 'Name between 1 and 200 files to run');
    // Named the way the reports name them ("./a" and "a" are one file), each once.
    if (files) files = [...new Set(files.map((f) => relInProject(project, resolveInProject(project, f)) ?? ''))];
    const plan = this.plan(project, runners, files);
    if ([...plan.keys()].some((r) => r === 'vitest' || r === 'playwright') && needsInstall(project))
      throw new HttpError(400, `Install the dependencies first (${packageManager(project.path)} install, or start the dev server)`);
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // Each runner's report where it belongs; the project's own command names its own (testReport).
    const where = (runner: TestRunner) => (runner === 'custom' ? '' : runner === 'pytest' ? pytestReportDir(project) : reportDir(project));
    const steps = [...plan].map(([runner, list]) => {
      const dir = where(runner);
      const report = dir ? path.join(dir, `${stamp}-${runner}.${runner === 'pytest' ? 'xml' : 'json'}`) : '';
      return { runner, command: runnerCommand(project, runner, list, report), report };
    });
    return { project, runners, files, steps };
  }

  /** Starts a prepared run; `by` names the bot that asked for it. */
  launch(p: PreparedRun, exec: TestExecutor, by?: string): TestRunState {
    if (this.state.status === 'running') throw new HttpError(409, 'The tests are already running');
    this.stopping = false;
    this.log = '';
    this.set({
      status: 'running',
      runners: p.runners,
      scope: p.files,
      by,
      commands: [],
      startedAt: Date.now(),
      finishedAt: undefined,
      results: [],
      counts: { passed: 0, failed: 0, skipped: 0 },
      error: undefined,
    });
    // Whatever goes wrong, the run ends: a run stuck at "running" would refuse every later one.
    this.done = this.runAll(p, exec, p.files && new Set(p.files)).catch((e) => {
      this.set({ status: 'error', finishedAt: Date.now(), error: `The run failed: ${(e as Error).message}` });
      return this.state;
    });
    return this.state;
  }

  private async runAll(p: PreparedRun, exec: TestExecutor, scope?: Set<string>): Promise<TestRunState> {
    const { project } = p;
    const results: TestFileResult[] = [];
    const errors: string[] = [];
    try {
      for (const { runner, command, report } of p.steps) {
        if (this.stopping) break;
        this.set({ commands: [...(this.state.commands || []), command] });
        // When the project's own report was last written before the run: it must be written again.
        const before = runner === 'custom' ? reportStamp(project) : undefined;
        const code = await this.exec(project, command, exec);
        if (this.stopping) break;
        if (runner === 'pytest' || runner === 'custom') {
          const read = this.readFormatReport(project, runner, report, before);
          if ('error' in read) errors.push(read.error);
          const all = 'files' in read ? read.files : [];
          // pytest's 5 is "no tests collected": a run with none, not one gone wrong.
          if ('files' in read && code !== 0 && !(runner === 'pytest' && code === 5) && !testCounts(all).failed)
            errors.push(`${runner === 'custom' ? 'The test command' : 'pytest'} exited with ${code === null ? 'a signal' : `code ${code}`} but no test failed; the output says why`);
          const got = all.filter((f) => !scope || scope.has(f.file) || notAFile(f.file));
          for (const f of got) this.owners.set(f.file, runner);
          results.push(...got);
          this.set({ results: [...results], counts: testCounts(results) });
          continue;
        }
        // The project's code ran before this read and could have put anything at that path.
        const { json, refused } = readReport(report, MAX_REPORT);
        const all = json === null ? [] : runner === 'vitest' ? parseVitestReport(json, project.path) : parsePlaywrightReport(json, project.path);
        const got = all.filter((f) => !scope || scope.has(f.file) || notAFile(f.file));
        for (const f of got) this.owners.set(f.file, runner);
        if (refused === 'too large') errors.push(`${runner}'s report is too large to read (over ${MAX_REPORT / 2 ** 20} MB); the output has the results`);
        else if (refused) errors.push(`${runner}'s report was not a file Crew could read; the output has the results`);
        else if (json === null) errors.push(`${runner} gave no report (exit code ${code ?? 'none'}); the output says why`);
        else {
          const runErrors = runner === 'playwright' ? playwrightRunErrors(json, project.path) : [];
          errors.push(...runErrors.map((e) => `${runner}: ${e}`));
          // The exit code has the last word: a run that failed must not read as a pass.
          // (A file it ran beyond the ones asked for can be the one that failed.)
          if (code !== 0 && !runErrors.length && !testCounts(all).failed) errors.push(`${runner} exited with ${code === null ? 'a signal' : `code ${code}`} but no test failed; the output says why`);
        }
        results.push(...got);
        this.set({ results: [...results], counts: testCounts(results) });
      }
    } catch (e) {
      errors.push((e as Error).message);
    } finally {
      for (const s of p.steps) if (s.report) removeReport(s.report);
    }
    const counts = testCounts(results);
    const status = this.stopping ? 'stopped' : errors.length ? 'error' : counts.failed ? 'failed' : 'passed';
    this.set({ status, finishedAt: Date.now(), results, counts, error: errors.join('; ') || undefined });
    return this.state;
  }

  /**
   * A JUnit XML or CTRF report: pytest's in the report folder, or the one the project's own command
   * writes in the project (read confined to it, and only if this run wrote it, not an old one).
   */
  private readFormatReport(project: Project, runner: 'pytest' | 'custom', report: string, before: string | undefined): { files: TestFileResult[] } | { error: string } {
    const exists = fileExists(project.path, fs);
    const who = runner === 'custom' ? 'The test command' : 'pytest';
    if (runner === 'pytest') {
      // Crew's own report folder; read with the same care, since the project's code wrote the file.
      let text: string;
      try {
        // Resolved first: the folder's path can lead through a link (/var is /private/var on macOS).
        const real = fs.realpathSync(report);
        text = readFileIn(real, fs.realpathSync(path.dirname(report)), MAX_REPORT).bytes.toString('utf8');
      } catch {
        return { error: `${who} gave no report; the output says why` };
      }
      return { files: parseJUnitXml(text, project.path, runner, exists) };
    }
    const rel = configOf(project).testReport ?? '';
    let read: { bytes: Buffer; stamp: string };
    try {
      const { real, root } = realInProject(project.path, rel);
      read = readFileIn(real, root, MAX_REPORT);
    } catch (e) {
      const why = (e as Error).message;
      return { error: /no such file/i.test(why) ? `${who} wrote no report at ${rel}; the output says why` : `${who}'s report at ${rel}: ${why}` };
    }
    if (before !== undefined && read.stamp === before) return { error: `The report at ${rel} wasn't written by this run (it is older); the output says why` };
    const files = parseAnyReport(read.bytes.toString('utf8'), project.path, runner, exists);
    return files ? { files } : { error: `The report at ${rel} is neither JUnit XML nor CTRF` };
  }

  private async exec(project: Project, command: string, exec: TestExecutor): Promise<number | null> {
    this.append(`\x1b[36m$ ${command}\x1b[0m\r\n`);
    let code: number | null = null;
    try {
      this.current_ = exec(command, project.path, (text) => this.append(text.replace(/(?<!\r)\n/g, '\r\n')));
      code = await this.current_.done;
    } catch (e) {
      this.append(`\r\n\x1b[31m${(e as Error).message}\x1b[0m\r\n`);
    } finally {
      this.current_ = null;
    }
    this.append(`\r\n\x1b[90m[exited ${code ?? 'without a code'}]\x1b[0m\r\n`);
    return code;
  }

  async stop(): Promise<void> {
    if (this.state.status !== 'running') return;
    this.stopping = true;
    if (this.current_) await this.current_.stop();
  }
}

const runs = new Map<string, TestRun>();

export function testRun(projectId: string): TestRun {
  getProject(projectId);
  let r = runs.get(projectId);
  if (!r) {
    r = new TestRun(projectId);
    runs.set(projectId, r);
  }
  return r;
}

/** Stops a project's test run and forgets it (its workspace was removed). */
export async function disposeTestRun(projectId: string) {
  const r = runs.get(projectId);
  if (!r) return;
  await r.stop();
  runs.delete(projectId);
}

export async function stopAllTestRuns() {
  await Promise.all([...runs.values()].map((r) => r.stop()));
}
