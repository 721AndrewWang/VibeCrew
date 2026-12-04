// The Problems tab: Crew runs the project's own checkers (the TypeScript compiler, ESLint, Ruff,
// or the project's own check command) with a machine-readable report next to the usual output,
// and lists what they found by file. One run per project at a time; the checkers go one after
// another and the results grow as each finishes. The user's runs go as the Tests tab's do (the
// dev server's process handling, without the user's credentials); a bot's check_code passes an
// executor that confines the commands as the bot's own would be (server/checkTool.ts).

import fs from 'node:fs';
import path from 'node:path';
import type { CheckRunState, CheckTool, ProblemCounts, Project } from '../shared/types';
import { bus } from './bus';
import { readFileIn, readSmallText, realInProject, stampOf } from './confinedRead';
import { dropRule, mergeReports, type ProblemReport, parseEslintJson, parseSarif, parseTscOutput } from './problemFormats';
import { findParts, inPart, jsNeedsInstall, partOf, pmOf } from './projectParts';
import { configOf, getProject, HttpError, readPackageJson } from './projects';
import { fileExists } from './testFormats';
import { cacheReportDir, execPrefix, MAX_REPORT, pyprojectUses, removeReport, reportDir, shellQuote, type TestExecution, type TestExecutor, userExecutor, venvBin } from './testRunner';

const MAX_LOG = 200_000;
/** How much of tsc's output is read for its problems. */
const MAX_OUTPUT = 20 * 2 ** 20;
const NONE: ProblemCounts = { errors: 0, warnings: 0, notes: 0 };

const readText = (file: string) => readSmallText(file);

/** JSON with comments and trailing commas (tsconfig.json), or null. Strings keep their slashes. */
export function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end - 1;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
  } catch {
    return null;
  }
}

/**
 * The TypeScript configurations to check: tsconfig.json itself, or, when it only lists others
 * (`"files": []` with references, as Vite's templates have it: checking it alone checks nothing),
 * each one it references that is in the project.
 */
export function tsConfigs(dir: string): string[] {
  const conf = parseJsonc(readText(path.join(dir, 'tsconfig.json')));
  if (!conf || typeof conf !== 'object') return ['tsconfig.json'];
  const { files, include, references } = conf as { files?: unknown; include?: unknown; references?: unknown };
  const onlyRefs = Array.isArray(files) && !files.length && include === undefined && Array.isArray(references) && references.length;
  if (!onlyRefs) return ['tsconfig.json'];
  const out: string[] = [];
  for (const r of references as unknown[]) {
    const ref = r && typeof r === 'object' ? (r as { path?: unknown }).path : undefined;
    if (typeof ref !== 'string' || !ref) continue;
    let rel = path.normalize(ref);
    if (path.isAbsolute(rel) || rel.split(path.sep).includes('..')) continue;
    if (!rel.endsWith('.json')) rel = path.join(rel, 'tsconfig.json');
    if (fs.existsSync(path.join(dir, rel)) && !out.includes(rel)) out.push(rel);
  }
  return out.length ? out.slice(0, 20) : ['tsconfig.json'];
}

const FLAT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts'];
const LEGACY_CONFIGS = ['.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yaml', '.eslintrc.yml'];
/** Packages that own a project's type checking instead of tsc (it can't read their files, or needs their generated config). */
const OWN_TYPE_CHECKERS = ['svelte-check', '@astrojs/check', 'nuxt'];

type Deps = Record<string, unknown>;
const depsOf = (dir: string): { pkg: any; deps: Deps } => {
  const pkg = readPackageJson(dir);
  return { pkg, deps: { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) } };
};

/**
 * An installed package's version as [major, minor], looking where Node would: the project's
 * node_modules, then each folder above (a workspace hoists them to its root). Undefined when none.
 */
function installedVersion(dir: string, name: string): [number, number] | undefined {
  let at = path.resolve(dir);
  for (let i = 0; i < 12; i++) {
    const v = (parseJsonc(readText(path.join(at, 'node_modules', name, 'package.json'))) as { version?: unknown } | null)?.version;
    const m = typeof v === 'string' ? /^(\d+)\.(\d+)/.exec(v) : null;
    if (m) return [Number(m[1]), Number(m[2])];
    const up = path.dirname(at);
    if (up === at) break;
    at = up;
  }
  return undefined;
}

const eslintMajor = (dir: string) => installedVersion(dir, 'eslint')?.[0];

/**
 * How the project configures ESLint: a flat config (eslint.config.*), a legacy one (.eslintrc*, or
 * package.json's eslintConfig), or none. ESLint 10 reads only flat ones, so a legacy one is none to it.
 */
function eslintConfig(dir: string, pkg: any): 'flat' | 'legacy' | null {
  if (FLAT_CONFIGS.some((f) => fs.existsSync(path.join(dir, f)))) return 'flat';
  const legacy = LEGACY_CONFIGS.some((f) => fs.existsSync(path.join(dir, f))) || (pkg && typeof pkg.eslintConfig === 'object');
  return legacy && (eslintMajor(dir) ?? 8) < 10 ? 'legacy' : null;
}

/**
 * The checkers a run takes, in order. A project's own check command, when set, is the only one:
 * it knows what to check, and running the detected ones as well would list problems twice.
 */
export function checkTools(project: Project): CheckTool[] {
  return [...new Set(checkTargets(project).map((t) => t.tool))];
}

type CheckTarget = { tool: CheckTool; dir: string };
const targetKey = (t: CheckTarget) => `${t.tool}\u0000${t.dir}`;

/** Each checker with the folder it runs in: the root's, then each part's that the root lacks (one at the root covers the tree). */
export function checkTargets(project: Project): CheckTarget[] {
  const conf = configOf(project);
  if (conf.checkCommand && conf.checkReport) return [{ tool: 'custom', dir: '' }];
  const root = detectedTools(project.path);
  const out: CheckTarget[] = root.map((tool) => ({ tool, dir: '' }));
  for (const dir of findParts(project.path)) for (const tool of detectedTools(path.join(project.path, dir))) if (!root.includes(tool)) out.push({ tool, dir });
  return out;
}

/** The checkers a folder has by itself. */
function detectedTools(dir: string): CheckTool[] {
  const { pkg, deps } = depsOf(dir);
  const out: CheckTool[] = [];
  if (typeof deps.typescript === 'string' && fs.existsSync(path.join(dir, 'tsconfig.json')) && !OWN_TYPE_CHECKERS.some((d) => d in deps)) out.push('tsc');
  // ESLint without a configuration of the project's fails: it is the project's tool only when configured.
  if (typeof deps.eslint === 'string' && eslintConfig(dir, pkg)) out.push('eslint');
  if (fs.existsSync(path.join(dir, 'ruff.toml')) || fs.existsSync(path.join(dir, '.ruff.toml')) || pyprojectUses(readText(path.join(dir, 'pyproject.toml')), 'ruff')) out.push('ruff');
  return out;
}

/** One command of a run and where its problems come from: its output (tsc) or a report file. */
interface CheckStep {
  tool: CheckTool;
  /** The part's folder it runs in ('' for the root). */
  dir: string;
  command: string;
  report: string;
}

/** A run ready to go; `skipped` says why a checker it has won't run this time. */
export interface PreparedCheck {
  project: Project;
  tools: CheckTool[];
  targets: CheckTarget[];
  steps: CheckStep[];
  skipped: string[];
}

/** A checker's steps in one folder: `project` is the project as seen from that folder (partOf). */
function stepsFor(project: Project, tool: CheckTool, stamp: string): Omit<CheckStep, 'dir'>[] {
  // Colour off and CI mode off in the command itself, so a sandboxed run gets them too.
  const js = `CI= ${execPrefix(project)}`;
  switch (tool) {
    case 'custom':
      return [{ tool, command: configOf(project).checkCommand ?? 'false', report: '' }];
    case 'tsc': {
      // vue-tsc is tsc that reads .vue files too, with the same options and output.
      const bin = 'vue-tsc' in depsOf(project.path).deps ? 'vue-tsc' : 'tsc';
      // A check, not a build: nothing emitted, and no composite or declaration-only settings, which
      // refuse --noEmit. Nor incremental, which writes build info; but TypeScript before 5.6 refuses
      // that when the configuration names a tsBuildInfoFile, so there it writes where it would anyway.
      const v = installedVersion(project.path, 'typescript');
      const old = !!v && (v[0] < 5 || (v[0] === 5 && v[1] < 6));
      const flags = `--noEmit --pretty false --composite false${old ? '' : ' --incremental false'} --declarationMap false --emitDeclarationOnly false`;
      return tsConfigs(project.path).map((conf) => ({ tool, command: `${js} ${bin} ${flags} -p ${shellQuote(conf)}`, report: '' }));
    }
    case 'eslint': {
      const report = path.join(reportDir(project), `${stamp}-eslint.json`);
      const { pkg, deps } = depsOf(project.path);
      // A legacy configuration lints only .js files unless told which others (ESLint 8's --ext);
      // TypeScript's only when it has a TypeScript parser. ESLint 9 reads one only when told to.
      const legacy = eslintConfig(project.path, pkg) === 'legacy';
      const ts = ['@typescript-eslint/parser', '@typescript-eslint/eslint-plugin', 'typescript-eslint'].some((d) => d in deps);
      const ext = legacy ? ` --ext .js,.jsx,.mjs,.cjs${ts ? ',.ts,.tsx,.mts,.cts' : ''}` : '';
      const env = legacy && (eslintMajor(project.path) ?? 8) >= 9 ? 'ESLINT_USE_FLAT_CONFIG=false ' : '';
      return [{ tool, command: `${env}${js} eslint -f json-with-metadata -o ${shellQuote(report)} --no-error-on-unmatched-pattern${ext} .`, report }];
    }
    case 'ruff': {
      const report = path.join(cacheReportDir(project, '.ruff_cache'), `${stamp}-ruff.sarif`);
      return [{ tool, command: `${ruffBin(project)} check --no-fix --output-format sarif -o ${shellQuote(report)} .`, report }];
    }
  }
}

const REFERENCES = 'This project uses TypeScript project references, which tsc checks only once they are built: build them';

/** Whether a program is on the PATH (as the shell would find it). */
const onPath = (bin: string, pathEnv: string) =>
  pathEnv.split(':').some((dir) => {
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/**
 * The Ruff a check runs: the project's virtualenv's, else the PATH's, else uv's (uvx: fetched once,
 * kept in uv's cache), at the version the project pins exactly (ruff==x.y.z, or its ruff-pre-commit
 * hook's rev), so the results are the project's. Plain `ruff` when there is none at all: the run then says it isn't installed.
 */
export function ruffBin(project: Project, pathEnv = process.env.PATH ?? ''): string {
  const own = venvBin(project, 'ruff');
  if (own) return own;
  if (onPath('ruff', pathEnv) || !onPath('uvx', pathEnv)) return 'ruff';
  const pin =
    /["']ruff==([\w.+-]+)["']/.exec(readText(path.join(project.path, 'pyproject.toml')))?.[1] ??
    // The pre-commit hook's version: what the project's commits are checked with.
    /astral-sh\/ruff-pre-commit\s*\n\s*rev:\s*["']?v?([\d.]+)/.exec(readText(path.join(project.path, '.pre-commit-config.yaml')))?.[1];
  return pin ? `uvx ${shellQuote(`ruff@${pin}`).replace(/^'(ruff@[\w.+-]+)'$/, '$1')}` : 'uvx ruff';
}

const WHO: Record<CheckTool, string> = { tsc: 'tsc', eslint: 'ESLint', ruff: 'Ruff', custom: 'The check command' };

/** Which write of the project's own check report is there (stampOf), or undefined when there is none yet. */
function reportStamp(project: Project): string | undefined {
  try {
    return stampOf(fs.statSync(realInProject(project.path, configOf(project).checkReport ?? '').real));
  } catch {
    return undefined;
  }
}

class CheckRun {
  state: CheckRunState;
  private current_: TestExecution | null = null;
  private stopping = false;
  private done: Promise<CheckRunState>;
  private log = '';

  constructor(public projectId: string) {
    this.state = { projectId, status: 'idle', tools: [], results: [], counts: { ...NONE } };
    this.done = Promise.resolve(this.state);
  }

  running(): boolean {
    return this.state.status === 'running';
  }

  /** The final state of the run going on now (or the last one). */
  finished(): Promise<CheckRunState> {
    return this.done;
  }

  /** The state with the checkers the project has now (its files can change between runs). */
  current(): CheckRunState {
    const targets = checkTargets(getProject(this.projectId));
    const tools = [...new Set(targets.map((t) => t.tool))];
    if (targets.map(targetKey).join() !== (this.state.targets ?? []).map(targetKey).join()) this.state = { ...this.state, tools, targets };
    return this.state;
  }

  logs(tail = 60_000): string {
    return this.log.slice(-tail);
  }

  private set(patch: Partial<CheckRunState>) {
    this.state = { ...this.state, ...patch };
    bus.emit({ t: 'checks', state: this.state });
  }

  private append(data: string) {
    this.log += data;
    if (this.log.length > MAX_LOG) this.log = this.log.slice(-MAX_LOG / 2);
    bus.emit({ t: 'checks_log', projectId: this.projectId, data });
  }

  /** The user's run, started at once. */
  start(): CheckRunState {
    const p = this.prepare();
    return this.launch(p, userExecutor(p.project));
  }

  /** Checks a run can go and works out its commands, without starting it. */
  prepare(): PreparedCheck {
    if (this.running()) throw new HttpError(409, 'The checks are already running');
    const project = getProject(this.projectId);
    const targets = checkTargets(project);
    const tools = [...new Set(targets.map((t) => t.tool))];
    if (!tools.length) throw new HttpError(400, "This project has no checkers Crew finds (TypeScript, ESLint or Ruff): set a check command and the SARIF file it writes in the project's settings");
    // The JavaScript checkers need their folder's dependencies; the others run without them.
    const skipped: string[] = [];
    const run: CheckTarget[] = [];
    for (const dir of [...new Set(targets.map((t) => t.dir))]) {
      const here = targets.filter((t) => t.dir === dir);
      const js = here.filter((t) => t.tool === 'tsc' || t.tool === 'eslint');
      const part = partOf(project, dir);
      if (js.length && jsNeedsInstall(part)) {
        skipped.push(`Install the dependencies${dir ? ` in ${dir}` : ''} first (${pmOf(part)} install${dir ? '' : ', or start the dev server'}) to run ${js.map((t) => WHO[t.tool]).join(' and ')}`);
        run.push(...here.filter((t) => !js.includes(t)));
      } else run.push(...here);
    }
    if (!run.length) throw new HttpError(400, skipped.join('; '));
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const steps = run.flatMap(({ tool, dir }, i) => stepsFor(partOf(project, dir), tool, `${stamp}-${i}`).map((s) => ({ ...s, dir, command: inPart(project, dir, s.command, shellQuote) })));
    return { project, tools, targets, steps, skipped };
  }

  /** Starts a prepared run; `by` names the bot that asked for it. */
  launch(p: PreparedCheck, exec: TestExecutor, by?: string): CheckRunState {
    if (this.running()) throw new HttpError(409, 'The checks are already running');
    this.stopping = false;
    this.log = '';
    this.set({ status: 'running', tools: p.tools, targets: p.targets, by, commands: [], startedAt: Date.now(), finishedAt: undefined, results: [], counts: { ...NONE }, error: undefined });
    // Whatever goes wrong, the run ends: a run stuck at "running" would refuse every later one.
    this.done = this.runAll(p, exec).catch((e) => {
      this.set({ status: 'error', finishedAt: Date.now(), error: `The run failed: ${(e as Error).message}` });
      return this.state;
    });
    return this.state;
  }

  private async runAll(p: PreparedCheck, exec: TestExecutor): Promise<CheckRunState> {
    const { project } = p;
    let all: ProblemReport = { files: [], counts: { ...NONE } };
    const errors: string[] = [...p.skipped];
    try {
      for (const step of p.steps) {
        if (this.stopping) break;
        this.set({ commands: [...(this.state.commands || []), step.command] });
        const before = step.tool === 'custom' ? reportStamp(project) : undefined;
        let output = '';
        const code = await this.exec(project, step.command, exec, (t) => {
          if (output.length < MAX_OUTPUT) output += t;
        });
        if (this.stopping) break;
        // The shell's "command not found".
        if (code === 127) {
          errors.push(
            `${WHO[step.tool]}${step.dir ? ` in ${step.dir}` : ''} isn't installed${step.tool === 'ruff' ? " (in the project's .venv, on the PATH, or through uv): install it, or set a check command" : step.tool === 'custom' ? '' : ': install the dependencies'}; the output says more`,
          );
          continue;
        }
        // Read in the part's folder, where the checker names its files from; then named from the root.
        const read = this.read(project, partOf(project, step.dir), step, output, before);
        const who = `${WHO[step.tool]}${step.dir ? ` in ${step.dir}` : ''}`;
        if ('error' in read) errors.push(read.error);
        else {
          // A checker that failed without finding anything went wrong; one that found problems exits non-zero by design.
          const found = read.report.counts.errors + read.report.counts.warnings + read.report.counts.notes;
          if (code !== 0 && !found) errors.push(`${who} exited with ${code === null ? 'a signal' : `code ${code}`} but reported no problem; the output says why`);
          // ESLint's 2 and Ruff's 2 are a crash, whatever the report holds.
          else if (code === 2 && (step.tool === 'eslint' || step.tool === 'ruff')) errors.push(`${who} stopped with an error (code 2); the output says why`);
          // tsc can't check across project references until they are built: not the code's problem.
          // Nor is a configuration tsc rejects (TS5xxx, the options' errors): that stops it before it checks anything.
          if (step.tool === 'tsc') {
            const refs = dropRule(read.report, (r) => r === 'TS6305');
            if (refs.dropped.length && !errors.some((e) => e.startsWith(REFERENCES))) errors.push(`${REFERENCES} (npx tsc -b), then run the checks again`);
            const conf = dropRule(refs.report, (r) => /^TS5\d{3}$/.test(r));
            if (conf.dropped.length)
              errors.push(`${who} rejected the configuration: ${conf.dropped[0].message.split('\n')[0].slice(0, 300)}${conf.dropped.length > 1 ? ` (and ${conf.dropped.length - 1} more)` : ''}`);
            read.report = conf.report;
          }
          all = mergeReports(all, read.report);
          this.set({ results: all.files, counts: all.counts });
        }
      }
    } catch (e) {
      errors.push((e as Error).message);
    } finally {
      for (const s of p.steps) if (s.report) removeReport(s.report);
    }
    const c = all.counts;
    const status = this.stopping ? 'stopped' : errors.length ? 'error' : c.errors + c.warnings ? 'problems' : 'clean';
    this.set({ status, finishedAt: Date.now(), results: all.files, counts: all.counts, error: errors.join('; ') || undefined });
    return this.state;
  }

  /** A step's problems: tsc's from its output, the others' from the report they wrote (read confined; the project's code ran first). */
  /** `part` is the project as seen from the step's folder; files are named from the project's root (ESLint's and Ruff's are absolute; tsc's from its folder). */
  private read(project: Project, part: Project, step: CheckStep, output: string, before: string | undefined): { report: ProblemReport } | { error: string } {
    const exists = fileExists(project.path, fs);
    if (step.tool === 'tsc') return { report: parseTscOutput(output, project.path, exists, part.path) };
    let text: string;
    if (step.tool === 'custom') {
      const rel = configOf(project).checkReport ?? '';
      let read: { bytes: Buffer; stamp: string };
      try {
        const { real, root } = realInProject(project.path, rel);
        read = readFileIn(real, root, MAX_REPORT);
      } catch (e) {
        const why = (e as Error).message;
        return { error: /no such file/i.test(why) ? `The check command wrote no report at ${rel}; the output says why` : `The check command's report at ${rel}: ${why}` };
      }
      if (before !== undefined && read.stamp === before) return { error: `The report at ${rel} wasn't written by this run (it is older); the output says why` };
      text = read.bytes.toString('utf8');
    } else {
      try {
        // Resolved first: the folder's path can lead through a link (/var is /private/var on macOS).
        const real = fs.realpathSync(step.report);
        text = readFileIn(real, fs.realpathSync(path.dirname(step.report)), MAX_REPORT).bytes.toString('utf8');
      } catch {
        return { error: `${WHO[step.tool]} gave no report; the output says why` };
      }
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { error: `${step.tool === 'custom' ? `The report at ${configOf(project).checkReport}` : `${WHO[step.tool]}'s report`} is not JSON${step.tool === 'eslint' ? '' : ' (SARIF)'}` };
    }
    if (step.tool === 'eslint') return { report: parseEslintJson(json, project.path, exists) };
    if (!json || typeof json !== 'object' || !Array.isArray((json as { runs?: unknown }).runs)) return { error: `The report at ${configOf(project).checkReport ?? 'its place'} is not SARIF` };
    return { report: parseSarif(json, project.path, step.tool, exists) };
  }

  private async exec(project: Project, command: string, exec: TestExecutor, collect: (text: string) => void): Promise<number | null> {
    this.append(`\x1b[36m$ ${command}\x1b[0m\r\n`);
    let code: number | null = null;
    try {
      this.current_ = exec(command, project.path, (text) => {
        collect(text);
        this.append(text.replace(/(?<!\r)\n/g, '\r\n'));
      });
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
    if (!this.running()) return;
    this.stopping = true;
    if (this.current_) await this.current_.stop();
  }
}

const runs = new Map<string, CheckRun>();

export function checkRun(projectId: string): CheckRun {
  getProject(projectId);
  let r = runs.get(projectId);
  if (!r) {
    r = new CheckRun(projectId);
    runs.set(projectId, r);
  }
  return r;
}

/** Stops a project's check run and forgets it (its workspace was removed). */
export async function disposeCheckRun(projectId: string) {
  const r = runs.get(projectId);
  if (!r) return;
  await r.stop();
  runs.delete(projectId);
}

export async function stopAllCheckRuns() {
  await Promise.all([...runs.values()].map((r) => r.stop()));
}
