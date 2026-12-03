// The Tests tab: Crew runs the project's own test runners with a JSON reporter next to the usual
// one, so the output reads as always while the results come from the report, not from scraping
// text. One run per project at a time; the runners go one after another and the results grow as
// each finishes. The project's code runs as the dev server's does: without the user's credentials.

import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Project, TestFileResult, TestRunner, TestRunState } from '../shared/types';
import { bus } from './bus';
import { killGroup, spawnGroup } from './procs';
import { getProject, HttpError, needsInstall, packageManager, readPackageJson, relInProject, resolveInProject } from './projects';
import { agentEnvOptions } from './safety';
import { parsePlaywrightReport, parseVitestReport, playwrightRunErrors, testCounts } from './testReport';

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

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function execPrefix(project: Project): string {
  const pm = packageManager(project.path);
  return { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx' }[pm];
}

/** Playwright reads a file argument as a regular expression on the absolute path: this one matches only that file. */
const exactly = (project: Project, file: string) => `^${path.join(path.resolve(project.path), file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;

/**
 * The command a runner is started with, and where its JSON report lands. vitest matches file
 * arguments as substrings of the path, so it may run a few more files; their results are dropped.
 */
function runnerCommand(project: Project, runner: TestRunner, files: string[], report: string): { command: string; env: Record<string, string> } {
  const targets = (runner === 'playwright' ? files.map((f) => exactly(project, f)) : files).map(shellQuote).join(' ');
  const exec = execPrefix(project);
  if (runner === 'vitest') return { command: `${exec} vitest run --reporter=default --reporter=json --outputFile.json=${shellQuote(report)} --includeTaskLocation ${targets}`.trim(), env: {} };
  return { command: `${exec} playwright test --reporter=list,json ${targets}`.trim(), env: { PLAYWRIGHT_JSON_OUTPUT_NAME: report } };
}

/**
 * Variables a runner reads to decide it is a worker of another run (Crew's own tests start Crew
 * under vitest and Playwright). The user's own settings, like PLAYWRIGHT_BROWSERS_PATH, stay.
 */
function strayRunnerVars(): Record<string, undefined> {
  const out: Record<string, undefined> = {};
  for (const k of Object.keys(process.env)) if (/^(VITEST|PW_TEST|TEST_WORKER_INDEX$|TEST_PARALLEL_INDEX$|TEST_WORKER_ID$|JEST_WORKER_ID$)/.test(k)) out[k] = undefined;
  return out;
}

class TestRun {
  state: TestRunState;
  private proc: ChildProcess | null = null;
  private stopping = false;
  private log = '';
  /** The runner each file was last reported by, kept across partial runs. */
  private owners = new Map<string, TestRunner>();

  constructor(public projectId: string) {
    this.state = { projectId, status: 'idle', runners: [], results: [], counts: { passed: 0, failed: 0, skipped: 0 } };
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

  start(files?: string[]): TestRunState {
    if (this.state.status === 'running') throw new HttpError(409, 'The tests are already running');
    const project = getProject(this.projectId);
    const runners = testRunners(project);
    if (!runners.length) throw new HttpError(400, 'This project has no test runner Crew knows (vitest or Playwright in package.json)');
    if (files && (!files.length || files.length > MAX_FILES)) throw new HttpError(400, 'Name between 1 and 200 files to run');
    // Named the way the reports name them ("./a" and "a" are one file), each once.
    if (files) files = [...new Set(files.map((f) => relInProject(project, resolveInProject(project, f)) || f))];
    const plan = this.plan(project, runners, files);
    if (needsInstall(project)) throw new HttpError(400, `Install the dependencies first (${packageManager(project.path)} install, or start the dev server)`);
    this.stopping = false;
    this.log = '';
    this.set({ status: 'running', runners, scope: files, commands: [], startedAt: Date.now(), finishedAt: undefined, results: [], counts: { passed: 0, failed: 0, skipped: 0 }, error: undefined });
    void this.runAll(project, plan, files && new Set(files));
    return this.state;
  }

  private async runAll(project: Project, plan: Map<TestRunner, string[]>, scope?: Set<string>) {
    let dir = '';
    const results: TestFileResult[] = [];
    const errors: string[] = [];
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-tests-'));
      for (const [runner, files] of plan) {
        if (this.stopping) break;
        const report = path.join(dir, `${runner}.json`);
        const { command, env } = runnerCommand(project, runner, files, report);
        this.set({ commands: [...(this.state.commands || []), command] });
        const code = await this.exec(project, command, env);
        if (this.stopping) break;
        let json: unknown = null;
        let size = 0;
        try {
          size = fs.statSync(report).size;
          if (size <= MAX_REPORT) json = JSON.parse(fs.readFileSync(report, 'utf8'));
        } catch {
          /* no report: the runner did not get as far as running tests */
        }
        const all = json === null ? [] : runner === 'vitest' ? parseVitestReport(json, project.path) : parsePlaywrightReport(json, project.path);
        const got = all.filter((f) => !scope || scope.has(f.file));
        for (const f of got) this.owners.set(f.file, runner);
        if (size > MAX_REPORT) errors.push(`${runner}'s report is too large to read (${Math.round(size / 2 ** 20)} MB); the output has the results`);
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
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
    const counts = testCounts(results);
    const status = this.stopping ? 'stopped' : errors.length ? 'error' : counts.failed ? 'failed' : 'passed';
    this.set({ status, finishedAt: Date.now(), results, counts, error: errors.join('; ') || undefined });
  }

  private exec(project: Project, command: string, env: Record<string, string>): Promise<number | null> {
    this.append(`\x1b[36m$ ${command}\x1b[0m\r\n`);
    return new Promise((resolve) => {
      const child = spawnGroup(command, project.path, { ...strayRunnerVars(), FORCE_COLOR: '1', CI: undefined, ...env }, agentEnvOptions(project));
      this.proc = child;
      const onData = (buf: Buffer) => this.append(buf.toString('utf8').replace(/(?<!\r)\n/g, '\r\n'));
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (e) => {
        this.append(`\r\n\x1b[31m${e.message}\x1b[0m\r\n`);
        this.proc = null;
        resolve(null);
      });
      child.on('exit', (code, signal) => {
        this.append(`\r\n\x1b[90m[exited ${signal || code}]\x1b[0m\r\n`);
        this.proc = null;
        resolve(code);
      });
    });
  }

  async stop(): Promise<void> {
    if (this.state.status !== 'running') return;
    this.stopping = true;
    if (this.proc) await killGroup(this.proc);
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
