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
import type { Project, TestFileResult, TestRunner, TestRunState, TestTarget } from '../shared/types';
import { bus } from './bus';
import type { CleanEnvOptions } from './config';
import { readFileIn, readSmallText, realInProject, stampOf } from './confinedRead';
import { projectSecretFiles } from './hardening/sandboxPolicy';
import { allowJailWrites } from './jail';
import { killGroup, spawnGroup } from './procs';
import { findParts, inPart, jsNeedsInstall, nodeModulesOf, partOf, partOfFile, pmOf, rootOf } from './projectParts';
import { configOf, getProject, HttpError, readPackageJson, relInProject, resolveInProject } from './projects';
import { agentEnvOptions } from './safety';
import { guardTestEnv, testEnvOf } from './testEnv';
import { fileExists, parseAnyReport, parseJUnitXml } from './testFormats';
import { parsePlaywrightReport, parseVitestReport, playwrightRunErrors, readReport, rebaseResults, testCounts } from './testReport';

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
  return [...new Set(testTargets(project).map((t) => t.runner))];
}

/**
 * Each runner with the folder it runs in: the root's, then each part's that the root lacks (a
 * runner at the root covers the whole tree: a workspace config, pytest's own discovery).
 */
export function testTargets(project: Project): TestTarget[] {
  const conf = configOf(project);
  if (conf.testCommand && conf.testReport) return [{ runner: 'custom', dir: '' }];
  const root = detectedRunners(project.path);
  const out: TestTarget[] = root.map((runner) => ({ runner, dir: '' }));
  for (const dir of findParts(project.path)) for (const runner of detectedRunners(path.join(project.path, dir))) if (!root.includes(runner)) out.push({ runner, dir });
  return out;
}

/** The arguments of a test script that is `bun test …` and nothing more (plain words only), or null when it isn't one. */
export function bunTestArgs(pkg: any): string[] | null {
  const script = typeof pkg?.scripts?.test === 'string' ? pkg.scripts.test.trim() : '';
  const m = /^bun test(?:\s+(.*))?$/.exec(script);
  if (!m) return null;
  const words = (m[1] ?? '').split(/\s+/).filter(Boolean);
  // Only words a shell reads as they are: anything else (&&, $x, quotes) and the script is run without them.
  return words.every((w) => /^[\w./@:=*,+-]+$/.test(w)) ? words : [];
}

/** The runners a folder has by itself: from its package.json's dependencies and test script, and its Python configuration. */
function detectedRunners(dir: string): TestRunner[] {
  const pkg = readPackageJson(dir);
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const out: TestRunner[] = JS_RUNNERS.filter((r) => typeof deps[PACKAGES[r]] === 'string');
  if (bunTestArgs(pkg)) out.push('bun');
  if (usesPytest(dir)) out.push('pytest');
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
  // A part without one uses the project's (a uv workspace has one at its root). An isolated
  // workspace has none of its own (it is not in git): the original project's serves, the part's then the root's.
  const { root, dir } = rootOf(project);
  // configOf gives the original project only for a workspace; otherwise the project (or part) itself.
  const original = project.workspace ? configOf(project).path : root;
  const places = original === root ? [root] : [root, path.join(original, dir), original];
  for (const at of new Set(places))
    if (at !== project.path) for (const venv of ['.venv', 'venv']) if (fs.existsSync(path.join(at, venv, 'bin', bin))) return shellQuote(path.join(at, venv, 'bin', bin));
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
/** `env`: variables for this command on top of the executor's own (the project's test settings, server/testEnv). */
export type TestExecutor = (command: string, cwd: string, onOutput: (text: string) => void, env?: Record<string, string>) => TestExecution;

/**
 * Runs each command in its own process group with the cleaned environment, without the markers
 * that would make a runner think it is a worker of another run. It ends when the runner exits, not
 * when its output closes: a server the tests started can keep that open after they are done.
 */
export function directExecutor(env: Record<string, string | undefined>, envOptions: CleanEnvOptions): TestExecutor {
  return (command, cwd, onOutput, extra = {}) => {
    // A test or check run needs none of the project's secret files (.env): its settings are the test settings.
    const child = spawnGroup(command, cwd, { ...env, ...strayRunnerVars(), ...extra, FORCE_COLOR: '1', CI: undefined }, envOptions, { hide: projectSecretFiles(cwd) });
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
  // A part's node_modules can be its workspace's, at the root: no node_modules is made for it.
  const nm = nodeModulesOf(project);
  const { root } = rootOf(project);
  try {
    if (!nm) throw new Error('no node_modules');
    // The project's code can make node_modules a link to anywhere: then the report goes elsewhere, and nothing is made there.
    realInProject(root, path.relative(root, nm));
    const dir = path.join(nm, '.cache', 'crew-tests');
    fs.mkdirSync(dir, { recursive: true });
    realInProject(root, path.relative(root, dir));
    return dir;
  } catch {
    return tempReportDir(root);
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
    return tempReportDir(project.path);
  }
}

/** A report folder in the temp folder, which the jail's code gets as an empty one of its own: this one the project's jailed runs may write. */
function tempReportDir(project: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-tests-'));
  allowJailWrites(dir, project);
  return dir;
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
  const pm = pmOf(project);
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
  // bun's JUnit XML has each case's file and line; all tests are the ones the test script names.
  if (runner === 'bun') {
    // Some files: the script's own options (--preload=…, --timeout=…) still hold; not its paths, nor an option whose value is the next word.
    const args = bunTestArgs(readPackageJson(project.path)) ?? [];
    const targets = files.length ? [...args.filter((a) => /^--[\w-]+=/.test(a)), ...files.map((f) => `./${f}`)] : args;
    return `CI= FORCE_COLOR=1 bun test --reporter=junit --reporter-outfile=${shellQuote(report)} ${targets.map(shellQuote).join(' ')}`.trim();
  }
  // "./" keeps a file named like an option (--config=x) a file to vitest; Playwright's are anchored paths.
  const targets = (runner === 'playwright' ? files.map((f) => exactly(project, f)) : files.map((f) => `./${f}`)).map(shellQuote).join(' ');
  // Colour on and CI mode off in the command itself, so a sandboxed run gets them too.
  const exec = `CI= FORCE_COLOR=1 ${execPrefix(project)}`;
  if (runner === 'vitest') return `${exec} vitest run --reporter=default --reporter=json --outputFile.json=${shellQuote(report)} --includeTaskLocation ${targets}`.trim();
  return `PLAYWRIGHT_JSON_OUTPUT_NAME=${shellQuote(report)} ${exec} playwright test --reporter=list,json ${targets}`.trim();
}

/** A run ready to go: each runner's folder, command and report. Files are named from the project's root. */
export interface PreparedRun {
  project: Project;
  runners: TestRunner[];
  targets: TestTarget[];
  files?: string[];
  steps: { runner: TestRunner; dir: string; command: string; report: string }[];
}

const WHO: Record<TestRunner, string> = { vitest: 'vitest', playwright: 'playwright', pytest: 'pytest', bun: 'bun test', custom: 'The test command' };

/** bun's JUnit XML has no failure message: the output has it. */
const NO_MESSAGE = 'The test failed without a message.';
const withBunMessages = (f: TestFileResult): TestFileResult => ({
  ...f,
  tests: f.tests.map((t) => (t.message === NO_MESSAGE ? { ...t, message: "bun's report gives no message: the output has it (the output view, or the run's log)." } : t)),
});

/** Whether a runner runs files like this one: pytest Python files, the others JavaScript and TypeScript ones. */
const runsFiles = (runner: TestRunner, file: string) => (runner === 'pytest' ? /\.py$/.test(file) : runner === 'custom' || /\.(c|m)?[jt]sx?$|\.(vue|svelte|astro)$/.test(file));

const targetKey = (t: TestTarget) => `${t.runner}\u0000${t.dir}`;
const JS_TARGETS: TestRunner[] = ['vitest', 'playwright', 'bun'];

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
  /** The runner and folder (targetKey) each file was last reported by, kept across partial runs. */
  private owners = new Map<string, string>();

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
    const targets = testTargets(project);
    const runners = [...new Set(targets.map((t) => t.runner))];
    if (targets.map(targetKey).join() !== (this.state.targets ?? []).map(targetKey).join()) this.state = { ...this.state, runners, targets };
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

  /**
   * Which runner takes each file: the one that reported it last, or else the only one in the part
   * the file is in. Each target's files are named from its folder.
   */
  private plan(project: Project, targets: TestTarget[], files: string[] | undefined): { target: TestTarget; files: string[] }[] {
    if (!files) return targets.map((target) => ({ target, files: [] }));
    if (targets.some((t) => t.runner === 'custom')) throw new HttpError(400, "The project's own test command runs every test: run them all");
    const plan = new Map<string, { target: TestTarget; files: string[] }>();
    for (const file of files) {
      const abs = resolveInProject(project, file);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new HttpError(400, `There is no file ${file} in the project`);
      // The file's part (any part, runners or not), then a runner of its kind there, else at the root, which covers the tree.
      const dir = partOfFile(['', ...findParts(project.path)], file) ?? '';
      const kind = targets.filter((t) => runsFiles(t.runner, file));
      const own = kind.filter((t) => t.dir === dir);
      const candidates = own.length ? own : kind.filter((t) => t.dir === '');
      const owner = this.owners.get(file);
      const target = targets.find((t) => targetKey(t) === owner) ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (!target) throw new HttpError(400, `Run all the tests once so Crew knows which runner ${file} belongs to`);
      const entry = plan.get(targetKey(target)) ?? { target, files: [] };
      // From the runner's folder (a part's config can take in files outside it: ../shared).
      entry.files.push(target.dir ? path.posix.relative(target.dir, file) : file);
      plan.set(targetKey(target), entry);
    }
    // The root's first: each later step's folder is named in full, so the gate reads every one where it runs.
    return [...plan.values()].sort((a, b) => Number(a.target.dir !== '') - Number(b.target.dir !== ''));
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
    const targets = testTargets(project);
    const runners = [...new Set(targets.map((t) => t.runner))];
    if (!runners.length)
      throw new HttpError(400, "This project has no tests Crew finds (Vitest, Playwright, bun test or pytest): set a test command and the report it writes in the project's settings");
    if (files && (!files.length || files.length > MAX_FILES)) throw new HttpError(400, 'Name between 1 and 200 files to run');
    // Named the way the reports name them ("./a" and "a" are one file), each once.
    if (files) files = [...new Set(files.map((f) => relInProject(project, resolveInProject(project, f)) ?? ''))];
    const plan = this.plan(project, targets, files);
    // Nothing runs that would connect to what a .env names, until the settings say what the tests use.
    guardTestEnv(project, ['', ...plan.map((p) => p.target.dir)]);
    for (const { target } of plan) {
      const part = partOf(project, target.dir);
      if (JS_TARGETS.includes(target.runner) && jsNeedsInstall(part))
        throw new HttpError(400, `Install the dependencies${target.dir ? ` in ${target.dir}` : ''} first (${pmOf(part)} install${target.dir ? '' : ', or start the dev server'})`);
    }
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // Each runner's report where it belongs, in its part; the project's own command names its own (testReport).
    const where = (runner: TestRunner, part: Project) => (runner === 'custom' ? '' : runner === 'pytest' ? pytestReportDir(part) : reportDir(part));
    const steps = plan.map(({ target: { runner, dir }, files: list }, i) => {
      const part = partOf(project, dir);
      const folder = where(runner, part);
      const report = folder ? path.join(folder, `${stamp}-${i}-${runner}.${runner === 'pytest' || runner === 'bun' ? 'xml' : 'json'}`) : '';
      return { runner, dir, command: inPart(project, dir, runnerCommand(part, runner, list, report), shellQuote), report };
    });
    return { project, runners, targets, files, steps };
  }

  /** Starts a prepared run; `by` names the bot that asked for it. */
  launch(p: PreparedRun, exec: TestExecutor, by?: string): TestRunState {
    if (this.state.status === 'running') throw new HttpError(409, 'The tests are already running');
    this.stopping = false;
    this.log = '';
    this.set({
      status: 'running',
      runners: p.runners,
      targets: p.targets,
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
      for (const { runner, dir, command, report } of p.steps) {
        if (this.stopping) break;
        this.set({ commands: [...(this.state.commands || []), command] });
        const key = targetKey({ runner, dir });
        // When the project's own report was last written before the run: it must be written again.
        const before = runner === 'custom' ? reportStamp(project) : undefined;
        const code = await this.exec(project, command, exec);
        if (this.stopping) break;
        if (runner === 'pytest' || runner === 'bun' || runner === 'custom') {
          // Read in the part's folder, where the runner names its files from; then named from the root.
          const read = this.readFormatReport(partOf(project, dir), runner, report, before);
          if ('error' in read) errors.push(read.error);
          const all = rebaseResults('files' in read ? read.files : [], dir, runner).map((f) => (runner === 'bun' ? withBunMessages(f) : f));
          // pytest's 5 is "no tests collected": a run with none, not one gone wrong.
          if ('files' in read && code !== 0 && !(runner === 'pytest' && code === 5) && !testCounts(all).failed)
            errors.push(`${WHO[runner]}${dir ? ` in ${dir}` : ''} exited with ${code === null ? 'a signal' : `code ${code}`} but no test failed; the output says why`);
          const got = all.filter((f) => !scope || scope.has(f.file) || notAFile(f.file));
          for (const f of got) this.owners.set(f.file, key);
          results.push(...got);
          this.set({ results: [...results], counts: testCounts(results) });
          continue;
        }
        // The project's code ran before this read and could have put anything at that path.
        const { json, refused } = readReport(report, MAX_REPORT);
        const all = json === null ? [] : runner === 'vitest' ? parseVitestReport(json, project.path) : parsePlaywrightReport(json, project.path);
        const got = all.filter((f) => !scope || scope.has(f.file) || notAFile(f.file));
        for (const f of got) this.owners.set(f.file, key);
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
  private readFormatReport(project: Project, runner: 'pytest' | 'bun' | 'custom', report: string, before: string | undefined): { files: TestFileResult[] } | { error: string } {
    const exists = fileExists(project.path, fs);
    const who = WHO[runner];
    if (runner !== 'custom') {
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
      // The project's test settings, ahead of its .env (server/testEnv); never in the command or the log.
      this.current_ = exec(command, project.path, (text) => this.append(text.replace(/(?<!\r)\n/g, '\r\n')), testEnvOf(project));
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
