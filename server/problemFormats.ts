// What checkers report, read for the Problems tab: SARIF 2.1 (Ruff, Semgrep, CodeQL, and any
// project's own check command), ESLint's JSON, and the TypeScript compiler's plain output. Like
// the test report readers (server/testFormats), nothing in a report is trusted: text is cut and
// kept on its lines, links are kept only when they are web links, and a problem is put on a file
// only when that file is in the project; any other goes in a group named after its tool.
// Pure, apart from `exists`, which says whether a project-relative path is a file.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROBLEM_LIMIT } from '../shared/defaults';
import type { CheckTool, Problem, ProblemCounts, ProblemFile, ProblemSeverity } from '../shared/types';
import { ANSI } from './procs';
import { cached } from './testFormats';
import { inProject } from './testReport';

export interface ProblemReport {
  files: ProblemFile[];
  counts: ProblemCounts;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const pos = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 1e9 ? v : undefined);

const countKey = (s: ProblemSeverity) => (s === 'error' ? 'errors' : s === 'warning' ? 'warnings' : 'notes');
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const plain = (s: string) => s.replace(ANSI, '');
const oneLine = (s: string, n: number) =>
  cut(
    plain(s)
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
      .trim(),
    n,
  );
const webLink = (v: unknown) => {
  const s = str(v);
  return /^https?:\/\/[^\s"<>]{1,1000}$/.test(s) ? s : undefined;
};

/** Gathers problems by file, capped (PROBLEM_LIMIT) while counting every one. */
class Collector {
  private byFile = new Map<string, Omit<Problem, 'id'>[]>();
  private kept = 0;
  readonly counts: ProblemCounts = { errors: 0, warnings: 0, notes: 0 };
  readonly exists: (rel: string) => boolean;

  /** `base` is the folder relative paths are named from: the checker's (a part's), the project's by default. */
  constructor(
    private tool: CheckTool,
    private root: string,
    exists: (rel: string) => boolean,
    private base = root,
  ) {
    this.exists = cached(exists);
  }

  /** Whether no more problems are kept: past it, a reader only counts (count), at no other cost. */
  get full() {
    return this.kept >= PROBLEM_LIMIT.total;
  }

  count(severity: ProblemSeverity) {
    this.counts[countKey(severity)]++;
  }

  /** `where` is the path as the checker named it (absolute or relative to the project), if any. */
  add(given: string | undefined, p: Omit<Problem, 'id'>) {
    this.count(p.severity);
    if (this.full) return;
    // No file has a path this long; cut first, so a report can't make each problem cost much.
    const where = given && given.length > MAX_PATH ? `${given.slice(0, MAX_PATH)}…` : given;
    const rel = where && where.length <= MAX_PATH ? inProject(path.isAbsolute(where) || this.base === this.root ? where : path.join(this.base, where), this.root) : null;
    let file: string;
    let problem = p;
    if (rel && this.exists(rel)) file = rel;
    else {
      // Not a file in the project: under the tool, saying where the checker put it.
      file = `tool: ${this.tool}`;
      const at = where ? `${oneLine(where, 300)}${p.line ? `:${p.line}` : ''}: ` : '';
      problem = {
        severity: p.severity,
        message: cut(at + p.message, PROBLEM_LIMIT.message),
        ...(p.rule && { rule: p.rule }),
        ...(p.ruleUrl && { ruleUrl: p.ruleUrl }),
        ...(p.source && { source: p.source }),
      };
    }
    let probs = this.byFile.get(file);
    if (!probs) {
      if (this.byFile.size >= PROBLEM_LIMIT.files) return;
      probs = [];
      this.byFile.set(file, probs);
    }
    if (probs.length >= PROBLEM_LIMIT.perFile) return;
    probs.push(problem);
    this.kept++;
  }

  report(): ProblemReport {
    const files: ProblemFile[] = [];
    for (const [file, probs] of this.byFile) {
      const seen = new Map<string, number>();
      const problems = probs.map((p) => {
        const key = `${this.tool}:${file}:${p.line ?? 0}:${p.column ?? 0}:${p.rule ?? ''}`;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        return { id: `${key}#${n}`, ...p };
      });
      files.push({ tool: this.tool, file, problems });
    }
    return { files, counts: { ...this.counts } };
  }
}

const MAX_PATH = 4000;
const SARIF_LEVEL = new Map<string, ProblemSeverity | null>([
  ['error', 'error'],
  ['warning', 'warning'],
  ['note', 'note'],
  ['none', null],
]);

/** A SARIF artifact URI as a path: a file: URL, or relative (to its base, else to the project), %-escapes decoded. */
function sarifPath(uri: string, baseId: string, bases: Obj): string | undefined {
  const asPath = (u: string): string | undefined => {
    if (/^file:/i.test(u)) {
      try {
        return fileURLToPath(u);
      } catch {
        return undefined;
      }
    }
    if (/^[a-z][\w+.-]*:/i.test(u)) return undefined;
    try {
      return decodeURIComponent(u);
    } catch {
      return u;
    }
  };
  if (!uri || uri.length > MAX_PATH) return undefined;
  const own = asPath(uri);
  if (own === undefined || own.startsWith('/') || !baseId) return own;
  const base = Object.hasOwn(bases, baseId) && isObj(bases[baseId]) ? str((bases[baseId] as Obj).uri) : '';
  if (base.length > MAX_PATH) return undefined;
  const basePath = base ? asPath(base) : undefined;
  return basePath ? `${basePath.replace(/\/?$/, '/')}${own}` : own;
}

/** `{0}`, `{1}`… in a SARIF message, filled from its arguments, no longer than a message is kept. */
function fill(text: string, args: unknown[]): string {
  const max = PROBLEM_LIMIT.message + 1;
  let out = '';
  let at = 0;
  const re = /\{(\d{1,3})\}/g;
  for (let m = re.exec(text); m && out.length < max; m = re.exec(text)) {
    const arg = args[Number(m[1])];
    out += text.slice(at, m.index) + (typeof arg === 'string' ? arg.slice(0, max) : m[0]);
    at = re.lastIndex;
  }
  if (out.length < max) out += text.slice(at, at + max);
  return out.slice(0, max);
}

/** A SARIF 2.1 log: { runs: [{ tool: { driver: { name, rules } }, results: [...] }] }. */
export function parseSarif(log: unknown, root: string, tool: CheckTool, exists: (rel: string) => boolean): ProblemReport {
  const out = new Collector(tool, root, exists);
  if (!isObj(log)) return out.report();
  for (const run of list(log.runs)) {
    if (!isObj(run)) continue;
    const driver = isObj(run.tool) && isObj(run.tool.driver) ? run.tool.driver : {};
    const source = oneLine(str(driver.name), 100) || undefined;
    const rules = list(driver.rules).filter(isObj);
    const ruleById = new Map(rules.filter((r) => str(r.id)).map((r) => [str(r.id), r] as const));
    const bases = isObj(run.originalUriBaseIds) ? run.originalUriBaseIds : {};
    for (const r of list(run.results)) {
      if (!isObj(r)) continue;
      // Not a problem: a check that passed, one that doesn't apply, one silenced or fixed since.
      if (r.kind === 'pass' || r.kind === 'notApplicable' || r.baselineState === 'absent' || list(r.suppressions).length) continue;
      const ruleRef = isObj(r.rule) ? r.rule : {};
      const index = pos((typeof r.ruleIndex === 'number' ? r.ruleIndex : ruleRef.index) as number | undefined) ?? (r.ruleIndex === 0 || ruleRef.index === 0 ? 0 : undefined);
      const ruleId = str(r.ruleId) || str(ruleRef.id) || (index !== undefined ? str(rules[index]?.id) : '');
      const rule = (ruleId && ruleById.get(ruleId)) || (index !== undefined ? rules[index] : undefined) || {};
      const conf = isObj(rule.defaultConfiguration) ? rule.defaultConfiguration : {};
      const level = str(r.level) || str(conf.level) || 'warning';
      const severity = SARIF_LEVEL.has(level) ? SARIF_LEVEL.get(level) : 'warning';
      if (!severity) continue;
      if (out.full) {
        out.count(severity);
        continue;
      }
      const msg = isObj(r.message) ? r.message : {};
      const args = list(msg.arguments);
      const strings = isObj(rule.messageStrings) ? rule.messageStrings : {};
      const byId = str(msg.id) && isObj(strings[str(msg.id)]) ? str((strings[str(msg.id)] as Obj).text) : '';
      const short = isObj(rule.shortDescription) ? str(rule.shortDescription.text) : '';
      const text = fill(str(msg.text) || byId, args) || short;
      // SARIF requires a message: a result with none, nor a rule to name it, is no result.
      if (!text && !ruleId) continue;
      const loc = list(r.locations).find(isObj);
      const phys = loc && isObj(loc.physicalLocation) ? loc.physicalLocation : {};
      const art = isObj(phys.artifactLocation) ? phys.artifactLocation : {};
      const region = isObj(phys.region) ? phys.region : {};
      const line = pos(region.startLine);
      out.add(sarifPath(str(art.uri), str(art.uriBaseId), bases), {
        severity,
        message: cut(plain(text || 'The checker gave no message.').trimEnd(), PROBLEM_LIMIT.message),
        ...(line && { line }),
        ...(line && pos(region.startColumn) && { column: pos(region.startColumn) }),
        ...(line && pos(region.endLine) && { endLine: pos(region.endLine) }),
        ...(line && pos(region.endColumn) && { endColumn: pos(region.endColumn) }),
        ...(ruleId && { rule: oneLine(ruleId, PROBLEM_LIMIT.rule) }),
        ...(webLink(rule.helpUri) && { ruleUrl: webLink(rule.helpUri) }),
        ...(source && { source }),
      });
    }
  }
  return out.report();
}

/** ESLint's `-f json-with-metadata` ({ results, metadata: { rulesMeta } }) or `-f json` (the results alone). */
export function parseEslintJson(report: unknown, root: string, exists: (rel: string) => boolean): ProblemReport {
  const out = new Collector('eslint', root, exists);
  const results = Array.isArray(report) ? report : isObj(report) ? list(report.results) : [];
  const meta = isObj(report) && isObj(report.metadata) && isObj(report.metadata.rulesMeta) ? report.metadata.rulesMeta : {};
  for (const f of results) {
    if (!isObj(f) || !str(f.filePath)) continue;
    for (const m of list(f.messages)) {
      if (!isObj(m)) continue;
      const severity: ProblemSeverity = m.severity === 2 || m.fatal === true ? 'error' : m.severity === 1 ? 'warning' : 'note';
      if (out.full) {
        out.count(severity);
        continue;
      }
      const rule = str(m.ruleId);
      const docs = rule && isObj(meta[rule]) && isObj((meta[rule] as Obj).docs) ? ((meta[rule] as Obj).docs as Obj) : {};
      const line = pos(m.line);
      out.add(str(f.filePath), {
        severity,
        message: cut(plain(str(m.message)).trimEnd() || 'ESLint gave no message.', PROBLEM_LIMIT.message),
        ...(line && { line }),
        ...(line && pos(m.column) && { column: pos(m.column) }),
        ...(line && pos(m.endLine) && { endLine: pos(m.endLine) }),
        ...(line && pos(m.endColumn) && { endColumn: pos(m.endColumn) }),
        ...(rule && { rule: oneLine(rule, PROBLEM_LIMIT.rule) }),
        ...(webLink(docs.url) && { ruleUrl: webLink(docs.url) }),
      });
    }
  }
  return out.report();
}

// `src/a.ts(3,5): error TS2322: …` and, with no place, `error TS18003: …`; a message goes on in lines indented by two spaces.
const TSC_AT = /^(.{1,1000}?)\((\d{1,7}),(\d{1,7})\): (error|warning|message) (TS\d{1,6}): (.*)$/;
const TSC_GLOBAL = /^(error|warning|message) (TS\d{1,6}): (.*)$/;

/** The TypeScript compiler's output (`tsc --noEmit --pretty false`, or with colours). */
export function parseTscOutput(text: string, root: string, exists: (rel: string) => boolean, base = root): ProblemReport {
  const out = new Collector('tsc', root, exists, base);
  let pending: { where?: string; p: Omit<Problem, 'id'> } | null = null;
  const flush = () => {
    if (pending) out.add(pending.where, { ...pending.p, message: cut(pending.p.message, PROBLEM_LIMIT.message) });
    pending = null;
  };
  for (const raw of plain(text).split(/\r?\n/)) {
    const line = raw.slice(0, 4000);
    const at = TSC_AT.exec(line);
    const global = at ? null : TSC_GLOBAL.exec(line);
    if (at || global) {
      flush();
      const kind = at ? at[4] : (global as RegExpExecArray)[1];
      const severity: ProblemSeverity = kind === 'error' ? 'error' : kind === 'warning' ? 'warning' : 'note';
      pending = at
        ? { where: at[1], p: { severity, message: at[6], line: pos(Number(at[2])), column: pos(Number(at[3])), rule: at[5] } }
        : { p: { severity, message: (global as RegExpExecArray)[3], rule: (global as RegExpExecArray)[2] } };
      continue;
    }
    // The lines a message goes on with, up to its length.
    if (pending && /^ {2}\S/.test(line) && pending.p.message.length < PROBLEM_LIMIT.message) pending.p.message += `\n${line.trim()}`;
    else flush();
  }
  flush();
  return out.report();
}

/** The same problem from two runs: one place, rule and message. */
const sameKey = (p: Problem) => `${p.line ?? 0}:${p.column ?? 0}:${p.rule ?? ''}:${p.severity}:${p.message}`;

/**
 * Two reports' problems together (one checker run for each of a project's configurations). A
 * problem both found (a file two configurations include) is listed and counted once.
 */
export function mergeReports(a: ProblemReport, b: ProblemReport): ProblemReport {
  const files = [...a.files];
  const counts = { errors: a.counts.errors + b.counts.errors, warnings: a.counts.warnings + b.counts.warnings, notes: a.counts.notes + b.counts.notes };
  for (const f of b.files) {
    const same = files.findIndex((x) => x.tool === f.tool && x.file === f.file);
    if (same < 0) {
      files.push(f);
      continue;
    }
    const known = new Set(files[same].problems.map(sameKey));
    const ids = new Set(files[same].problems.map((p) => p.id));
    const added: Problem[] = [];
    for (const p of f.problems) {
      if (known.has(sameKey(p))) counts[countKey(p.severity)]--;
      else {
        let id = p.id;
        while (ids.has(id)) id += '+';
        ids.add(id);
        added.push(id === p.id ? p : { ...p, id });
      }
    }
    files[same] = { ...files[same], problems: [...files[same].problems, ...added].slice(0, PROBLEM_LIMIT.perFile) };
  }
  return { files: files.slice(0, PROBLEM_LIMIT.files), counts };
}

/** A report without the problems of some rules, and those problems. */
export function dropRule(report: ProblemReport, rule: (id: string) => boolean): { report: ProblemReport; dropped: Problem[] } {
  const counts = { ...report.counts };
  const dropped: Problem[] = [];
  const files = report.files
    .map((f) => {
      const kept = f.problems.filter((p) => {
        if (!p.rule || !rule(p.rule)) return true;
        dropped.push(p);
        counts[countKey(p.severity)]--;
        return false;
      });
      return { ...f, problems: kept };
    })
    .filter((f) => f.problems.length);
  return { report: { files, counts }, dropped };
}
