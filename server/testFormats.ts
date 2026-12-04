// Test reports in the formats most runners can write, for the Tests tab: JUnit XML (pytest's
// --junitxml, Maven Surefire, go-junit-report, cargo-nextest, and many more) and CTRF JSON (the
// Common Test Report Format). Like the vitest and Playwright readers (server/testReport), nothing
// in a report is trusted: the XML is read by a small linear reader of our own (no entities beyond
// the five and numeric ones, no DTDs), text is cut, and only files in the project become frames.
// Pure, apart from `exists`, which says whether a project-relative path is a file.

import path from 'node:path';
import { TEST_LIMIT } from '../shared/defaults';
import type { TestCaseResult, TestFileResult, TestFrame, TestRunner, TestStatus } from '../shared/types';
import { ANSI } from './procs';
import { fileStatus, inProject, projectFrames, withIds } from './testReport';

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const NAME = /[A-Za-z_][\w:.-]*/y;
const ATTR = /\s*([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const END = /\s*(\/?)>/y;
const MAX_NODES = 200_000;
const MAX_DEPTH = 200;

const decode = (s: string) =>
  s.includes('&')
    ? s.replace(/&(?:(lt|gt|amp|quot|apos)|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));/g, (m, named: string | undefined, dec: string | undefined, hex: string | undefined) => {
        if (named) return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[named as 'lt'];
        const code = dec ? Number(dec) : Number.parseInt(hex as string, 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
      })
    : s;

/** The document's root element, or null when the text is not well-formed XML. Linear in its input. */
export function parseXml(text: string): XmlNode | null {
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  let nodes = 0;
  let i = 0;
  const addText = (t: string) => {
    if (stack.length) stack[stack.length - 1].text += t;
    else if (t.trim()) throw new Error('text outside the root');
  };
  try {
    while (i < text.length) {
      const lt = text.indexOf('<', i);
      if (lt < 0) {
        addText(decode(text.slice(i)));
        break;
      }
      if (lt > i) addText(decode(text.slice(i, lt)));
      const skip = (open: string, close: string) => {
        if (!text.startsWith(open, lt)) return false;
        const end = text.indexOf(close, lt + open.length);
        if (end < 0) throw new Error(`unclosed ${open}`);
        if (open === '<![CDATA[') addText(text.slice(lt + open.length, end));
        i = end + close.length;
        return true;
      };
      if (skip('<!--', '-->') || skip('<![CDATA[', ']]>') || skip('<?', '?>') || skip('<!', '>')) continue;
      if (text.startsWith('</', lt)) {
        const end = text.indexOf('>', lt);
        if (end < 0) throw new Error('unclosed end tag');
        const name = text.slice(lt + 2, end).trim();
        const top = stack.pop();
        if (!top || top.name !== name) throw new Error('mismatched end tag');
        i = end + 1;
        continue;
      }
      NAME.lastIndex = lt + 1;
      const m = NAME.exec(text);
      if (!m) throw new Error('bad tag');
      const node: XmlNode = { name: m[0], attrs: {}, children: [], text: '' };
      let at = NAME.lastIndex;
      for (;;) {
        ATTR.lastIndex = at;
        const a = ATTR.exec(text);
        if (!a) break;
        node.attrs[a[1]] = decode(a[2] ?? a[3] ?? '');
        at = ATTR.lastIndex;
      }
      END.lastIndex = at;
      const e = END.exec(text);
      if (!e) throw new Error('bad tag end');
      i = END.lastIndex;
      if (++nodes > MAX_NODES || stack.length > MAX_DEPTH) throw new Error('too large');
      if (stack.length) stack[stack.length - 1].children.push(node);
      else if (root) throw new Error('second root');
      else root = node;
      if (!e[1]) stack.push(node);
    }
  } catch {
    return null;
  }
  return root && !stack.length ? root : null;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
// XML can't hold ESC, so a report keeps a colour code as the text "#x1B[31m" (pytest does): both go.
const plain = (s: string) => s.replace(ANSI, '').replace(/#x1B\[[0-9;]*m/g, '');
const lineNo = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined;
};

/** `tests/test_x.py:10: AssertionError` (pytest's short form) and `File "…", line N` (Python's own). */
const SHORT_FRAME = /^([\w@+.-][\w@+./-]{0,300}\.\w{1,8}):(\d{1,7})(?::\d{1,7})?:/gm;
const PY_FRAME = /File "([^"]{1,500})", line (\d{1,7})/g;

/** How much of a failure's text is read: far more than is kept (TEST_LIMIT.stack), so frames past it still count. */
const READ_TEXT = 64_000;

/** The frames of a failure's text that are files in the project, each asked of `exists` once. */
function frames(text: string, root: string, exists: (rel: string) => boolean): TestFrame[] {
  const out: TestFrame[] = [];
  const seen = new Set<string>();
  const add = (f: TestFrame) => {
    const key = `${f.file}:${f.line}`;
    if (out.length < TEST_LIMIT.frames && !seen.has(key)) seen.add(key) && out.push(f);
  };
  for (const f of projectFrames(text, root)) add(f);
  for (const m of text.matchAll(SHORT_FRAME)) {
    if (out.length >= TEST_LIMIT.frames) break;
    const file = inProject(m[1], root);
    if (file && exists(file)) add({ file, line: Number(m[2]) });
  }
  for (const m of text.matchAll(PY_FRAME)) {
    if (out.length >= TEST_LIMIT.frames) break;
    const file = inProject(m[1], root);
    if (file && !file.split('/').some((p) => p === 'site-packages' || p === '.venv' || p === 'venv') && exists(file)) add({ file, line: Number(m[2]) });
  }
  return out;
}

/** A failed case's message (the given one, or the text's first line), its text, and frames. */
function failed(message: string, text: string, root: string, exists: (rel: string) => boolean): Pick<TestCaseResult, 'message' | 'stack' | 'frames'> {
  const body = plain(text.slice(0, READ_TEXT)).trimEnd();
  const msg =
    plain(message).trim() ||
    body
      .split('\n')
      .find((l) => l.trim())
      ?.trim() ||
    'The test failed without a message.';
  const f = frames(body, root, exists);
  return { message: cut(msg, TEST_LIMIT.message), ...(body && { stack: cut(body, TEST_LIMIT.stack) }), ...(f.length && { frames: f }) };
}

const SOURCE_EXT = ['.py', '.java', '.kt', '.scala', '.go', '.rb', '.php', '.cs', '.ts', '.js', '.rs', '.swift'];
const SOURCE_DIRS = ['', 'src/test/java/', 'src/test/kotlin/', 'src/test/scala/', 'test/', 'tests/'];
const MAX_CLASS_PARTS = 12;
const NESTED_CLASSES = 3;

/** `exists`, asked at most once per path and at most `budget` times in all (a report can name many). */
export function cached(exists: (rel: string) => boolean, budget = 20_000): (rel: string) => boolean {
  const known = new Map<string, boolean>();
  return (rel) => {
    let v = known.get(rel);
    if (v === undefined) {
      try {
        v = budget-- > 0 && exists(rel);
      } catch {
        // A path that can't be a file (a NUL in it, too long a name) is none.
        v = false;
      }
      known.set(rel, v);
    }
    return v;
  };
}

/**
 * A case's file from its class name, when the report names none: the longest leading part of
 * `tests.test_math.TestObjects` (or `com.acme.FooTest`) that is a file in the project, and the
 * rest as describe blocks.
 */
function fileOfClass(classname: string, exists: (rel: string) => boolean): { file: string; rest: string[] } | null {
  // A class name is a dotted path of identifiers; anything else (a describe title, a Go package
  // path) names no file. Only the last few parts can be classes inside the file.
  if (!/^[\w$]+(\.[\w$]+)*$/.test(classname)) return null;
  // `$` joins a nested class to its outer one (JUnit 5's @Nested): the outer one has the file.
  const parts = classname.split(/[.$]/);
  if (parts.length > MAX_CLASS_PARTS) return null;
  for (let k = parts.length; k > 0 && k >= parts.length - NESTED_CLASSES; k--) {
    const base = parts.slice(0, k).join('/');
    for (const dir of SOURCE_DIRS)
      for (const ext of SOURCE_EXT) {
        const f = `${dir}${base}${ext}`;
        if (exists(f)) return { file: f, rest: parts.slice(k) };
      }
  }
  return null;
}

type Case = Omit<TestCaseResult, 'id'>;

function grouped(runner: TestRunner, byFile: Map<string, Case[]>): TestFileResult[] {
  const out: TestFileResult[] = [];
  for (const [file, tests] of byFile) {
    if (out.length >= TEST_LIMIT.files) break;
    const kept = tests.slice(0, TEST_LIMIT.tests);
    out.push({ runner, file, status: fileStatus(kept, false), tests: withIds(runner, file, kept) });
  }
  return out;
}

const title = (s: string) => cut(s.replace(/[\r\n]+/g, ' ').trim(), TEST_LIMIT.title);

/** A JUnit XML report: <testsuites>/<testsuite>(nested)/<testcase> with <failure>, <error>, <skipped>. */
export function parseJUnitXml(xml: string, root: string, runner: TestRunner, exists: (rel: string) => boolean): TestFileResult[] {
  const doc = parseXml(xml);
  return doc && isJUnit(doc) ? junitOf(doc, root, runner, exists) : [];
}

const isJUnit = (doc: XmlNode) => doc.name === 'testsuites' || doc.name === 'testsuite';

function junitOf(doc: XmlNode, root: string, runner: TestRunner, given: (rel: string) => boolean): TestFileResult[] {
  const exists = cached(given);
  const classes = new Map<string, { file: string; rest: string[] } | null>();
  const ofClass = (classname: string) => {
    if (!classes.has(classname)) classes.set(classname, fileOfClass(classname, exists));
    return classes.get(classname) ?? null;
  };
  const byFile = new Map<string, Case[]>();
  // pytest writes the line counting from 0 (its item.location), whoever ran it; its suites say "pytest".
  const fromZero = runner === 'pytest' || doc.attrs.name === 'pytest' || doc.children.some((c) => c.name === 'testsuite' && c.attrs.name === 'pytest');
  // A suite with a line of its own is a describe block (bun's): its name is part of each case's name.
  const walk = (node: XmlNode, suite: string, depth: number, blocks: string[] = []) => {
    if (depth > 50) return;
    for (const child of node.children) {
      if (child.name === 'testsuite') walk(child, child.attrs.name || suite, depth + 1, child.attrs.line !== undefined && child.attrs.name ? [...blocks, child.attrs.name] : blocks);
      if (child.name !== 'testcase') continue;
      const a = child.attrs;
      const classname = a.classname || a.class || '';
      let file: string | null = null;
      let rest: string[] = [];
      if (a.file) {
        // Only a file that is there: pytest names it from its rootdir, which can be a folder of the project.
        file = inProject(a.file, root);
        if (file && !exists(file)) file = null;
        // pytest: classname is the module (tests.test_math) and then the class, if any.
        const module = file
          ?.replace(/\.\w+$/, '')
          .split('/')
          .join('.');
        if (file && module && classname.startsWith(`${module}.`))
          rest = classname
            .slice(module.length + 1)
            .split('.')
            .filter(Boolean);
      }
      if (!file && classname) {
        const found = ofClass(classname);
        if (found) ({ file, rest } = found);
      }
      // Not a file: said so, so a summary keeps the name (the report's text) with the report's other text.
      const group = file ?? (classname ? `class: ${title(classname)}` : `suite: ${title(suite || 'tests')}`);
      const fail = child.children.find((c) => c.name === 'failure' || c.name === 'error');
      const skip = child.children.find((c) => c.name === 'skipped');
      const status: TestStatus = fail ? 'failed' : skip ? 'skipped' : 'passed';
      const time = Number(a.time);
      const line = lineNo(fromZero && a.line !== undefined && /^\d+$/.test(a.line) ? String(Number(a.line) + 1) : a.line);
      const name = [...blocks.map(title), ...rest.map(title), title(a.name || '(unnamed)')].slice(0, TEST_LIMIT.name);
      const list = byFile.get(group) ?? [];
      list.push({
        name,
        status,
        ...(line && { line }),
        ...(Number.isFinite(time) && a.time !== undefined && { durationMs: Math.round(time * 1000) }),
        ...(fail && failed(fail.attrs.message ?? '', fail.text, root, exists)),
      });
      byFile.set(group, list);
    }
  };
  walk(doc.name === 'testsuites' ? doc : { name: 'testsuites', attrs: {}, children: [doc], text: '' }, '', 0);
  return grouped(runner, byFile);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** A CTRF report: { results: { tests: [{ name, status, filePath, line, suite, message, trace, duration }] } }. */
export function parseCtrf(report: unknown, root: string, runner: TestRunner, given: (rel: string) => boolean): TestFileResult[] {
  if (!isObj(report) || !isObj(report.results) || !Array.isArray(report.results.tests)) return [];
  const exists = cached(given);
  const byFile = new Map<string, Case[]>();
  for (const t of report.results.tests) {
    if (!isObj(t) || !str(t.name)) continue;
    const status: TestStatus = t.status === 'passed' ? 'passed' : t.status === 'failed' ? 'failed' : 'skipped';
    const named = str(t.filePath) ? inProject(str(t.filePath), root) : null;
    const file = named && exists(named) ? named : null;
    const suite = Array.isArray(t.suite)
      ? t.suite.map(str).filter(Boolean)
      : str(t.suite)
          .split('>')
          .map((s) => s.trim())
          .filter(Boolean);
    const group = file ?? `suite: ${title(suite[0] || 'tests')}`;
    const line = lineNo(t.line);
    const name = [...(file ? suite : suite.slice(1)).map(title), title(str(t.name))].slice(0, TEST_LIMIT.name);
    const list = byFile.get(group) ?? [];
    list.push({
      name,
      status,
      ...(line && { line }),
      ...(typeof t.duration === 'number' && Number.isFinite(t.duration) && { durationMs: Math.round(t.duration) }),
      ...(status === 'failed' && failed(str(t.message), str(t.trace) || str(t.message), root, exists)),
    });
    byFile.set(group, list);
  }
  return grouped(runner, byFile);
}

/** A report in either format, told apart by its first character; null when it is neither. */
export function parseAnyReport(text: string, root: string, runner: TestRunner, exists: (rel: string) => boolean): TestFileResult[] | null {
  const t = text.trimStart();
  if (t.startsWith('<')) {
    const doc = parseXml(t);
    return doc && isJUnit(doc) ? junitOf(doc, root, runner, exists) : null;
  }
  if (t.startsWith('{')) {
    try {
      const json = JSON.parse(t);
      return isObj(json) && isObj(json.results) ? parseCtrf(json, root, runner, exists) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** A project-relative path to a regular file, for `exists`. */
export const fileExists = (root: string, fs: { statSync: (p: string, o: { throwIfNoEntry: false }) => { isFile(): boolean } | undefined }) => (rel: string) => {
  const p = inProject(rel, root);
  return !!p && !!fs.statSync(path.join(root, p), { throwIfNoEntry: false })?.isFile();
};
