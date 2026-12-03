// The Tests tab: Crew runs the project's own test runners with a JSON reporter next to the usual
// one, so the output reads as always while the results come from the report, not from scraping
// text. One run per project at a time; the runners go one after another and the results grow as
// each finishes. The user's runs are started here (the dev server's process handling, without the
// user's credentials); a bot's run_tests passes an executor that confines the commands as the
// bot's own would be (server/testTool.ts).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Project, TestFileResult, TestRunner, TestRunState } from '../shared/types';
import { bus } from './bus';
import type { CleanEnvOptions } from './config';
import { killGroup, spawnGroup } from './procs';
import { getProject, HttpError, needsInstall, packageManager, readPackageJson, relInProject, resolveInProject } from './projects';
import { agentEnvOptions } from './safety';
import { parsePlaywrightReport, parseVitestReport, playwrightRunErrors, readReport, testCounts } from './testReport';

const MAX_LOG = 200_000;
const MAX_FILES = 200;
/** A report bigger than this is not read: parsing it would hold up the server. */
const MAX_REPORT = 50 * 2 ** 20;
const RUNNERS: TestRunner[] = ['vitest', 'playwright'];
const PACKAGES: Record<TestRunner, string> = { vitest: 'vitest', playwright: '@playwright/test' };

/** The runners a project's package.json depends on, in the order a run takes them. */
export function testRunners(project: Project): TestRunner[] {
  const pkg = readPackageJson(project.path);
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  return RUNNERS.filter((r) => typeof deps[PACKAGES[r]] === 'string');
}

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
const userExecutor = (project: Project) => directExecutor({}, agentEnvOptions(project));

/**
 * Where reports are written: in the project's node_modules/.cache, which the sandbox lets a bot's
 * command write (it is in the project) and which git and Crew's file watching leave alone; the
 * temp folder when that can't be made. What is found there is read with care (readReport).
 */
function reportDir(project: Project): string {
  const dir = path.join(project.path, 'node_modules', '.cache', 'crew-tests');
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'crew-tests-'));
  }
}

/** Removes a report; whatever the project's code put at its path instead (a folder), it never throws. */
function removeReport(file: string) {
  try {
    if (fs.lstatSync(file).isFile()) fs.rmSync(file, { force: true });
  } catch {
    /* gone, or not Crew's to remove */
  }
}

function execPrefix(project: Project): string {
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
    if (!runners.length) throw new HttpError(400, 'This project has no test runner Crew knows (vitest or Playwright in package.json)');
    if (files && (!files.length || files.length > MAX_FILES)) throw new HttpError(400, 'Name between 1 and 200 files to run');
    // Named the way the reports name them ("./a" and "a" are one file), each once.
    if (files) files = [...new Set(files.map((f) => relInProject(project, resolveInProject(project, f)) ?? ''))];
    const plan = this.plan(project, runners, files);
    if (needsInstall(project)) throw new HttpError(400, `Install the dependencies first (${packageManager(project.path)} install, or start the dev server)`);
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const dir = reportDir(project);
    const steps = [...plan].map(([runner, list]) => {
      const report = path.join(dir, `${stamp}-${runner}.json`);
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
        const code = await this.exec(project, command, exec);
        if (this.stopping) break;
        // The project's code ran before this read and could have put anything at that path.
        const { json, refused } = readReport(report, MAX_REPORT);
        const all = json === null ? [] : runner === 'vitest' ? parseVitestReport(json, project.path) : parsePlaywrightReport(json, project.path);
        const got = all.filter((f) => !scope || scope.has(f.file));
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
      for (const s of p.steps) removeReport(s.report);
    }
    const counts = testCounts(results);
    const status = this.stopping ? 'stopped' : errors.length ? 'error' : counts.failed ? 'failed' : 'passed';
    this.set({ status, finishedAt: Date.now(), results, counts, error: errors.join('; ') || undefined });
    return this.state;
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
