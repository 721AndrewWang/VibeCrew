// Reads the interface's source for its texts: the ones given to tr(), trn() and trx(), and the ones that
// look like something a person reads and are given to none of them.
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'vite';
import { parts, server, texts } from '../../web/src/i18n/zh';
import { ROOT } from './server';

export interface Found {
  file: string;
  line: number;
  text: string;
}
export interface UiTexts {
  /** Texts given to tr(), trn() or trx(), as they are written. */
  keys: Found[];
  /** Calls whose text is not written there (a variable): they can't be checked. */
  unknown: Found[];
  /** Texts that seem to be for people and are not translated. */
  bare: Found[];
}

type Node = { type: string; start: number; end: number; [k: string]: any };

/** Attributes that hold no text for people. */
const NOT_TEXT =
  /^(className|class|d|viewBox|style|key|id|href|src|type|name|role|rel|target|value|defaultValue|points|transform|stroke.*|fill.*|autoComplete|inputMode|htmlFor|list|data-.*|lang|accept|pattern|code|emoji|kind|tone|language|sandbox|allow)$/;
/** Functions whose words are not for people. */
const NOT_SHOWN =
  /^(cx|fetch|get|post|patch|put|del|require|querySelector(All)?|closest|matches|getAttribute|setAttribute|removeAttribute|getItem|setItem|removeItem|addEventListener|removeEventListener|createElement|startsWith|endsWith|includes|indexOf|split|replace|replaceAll|test|match|RegExp|URL|warn|log|error|join|getPropertyValue|setProperty|execCommand|matchMedia|observe|dispatchEvent|CustomEvent|Event|fromServer|postMessage)$/;

const calleeName = (n: Node): string => (n.type === 'Identifier' ? n.name : n.type === 'MemberExpression' ? n.property.name : n.type === 'ChainExpression' ? calleeName(n.expression) : '');

/** A string as it is written in the source: a literal, a template without places, or such strings added up. */
function written(n: Node | undefined): string | null {
  if (!n) return null;
  if (n.type === 'Literal') return typeof n.value === 'string' ? n.value : null;
  if (n.type === 'TemplateLiteral') return n.expressions.length ? null : n.quasis[0].value.cooked;
  if (n.type === 'BinaryExpression' && n.operator === '+') {
    const a = written(n.left);
    const b = written(n.right);
    return a !== null && b !== null ? a + b : null;
  }
  return null;
}

/** Words for people: two words, or one that begins with a capital. (A lone lower-case word is mostly a code name; those in the page's text are found as such.) */
const isProse = (s: string) =>
  /[A-Za-z]{2}/.test(s) && !/^<\w[^>]*="/.test(s) && (/^\{\} [a-z]{3,}/.test(s) || /(^|[^\w/.-])[A-Za-z'][A-Za-z'-]*[,.;:!?…]? +[A-Za-z(]/.test(s) || /^[A-Z][a-z]+(-[a-z]+)*[.…:!?]*$/.test(s.trim()));

export function uiTextsOf(source: string, file: string): UiTexts {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const out: UiTexts = { keys: [], unknown: [], bare: [] };
  const at = (n: Node, text: string): Found => ({ file, line: source.slice(0, n.start).split('\n').length, text: text.replace(/\s+/g, ' ').trim() });

  /** What an expression between two tags puts in the page: there even one lower-case word is a text. */
  const shown = new Set<Node>();
  const show = (n: Node | null | undefined): void => {
    if (!n) return;
    shown.add(n);
    if (n.type === 'ConditionalExpression') for (const x of [n.consequent, n.alternate]) show(x);
    if (n.type === 'LogicalExpression') for (const x of n.operator === '&&' ? [n.right] : [n.left, n.right]) show(x);
  };

  const visit = (n: any, parent: Node | null, slot: string): void => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const x of n) visit(x, parent, slot);
      return;
    }
    if (typeof n.type !== 'string') return;
    if (/^(Import|ExportAll)/.test(n.type) || /^TS(Type|Interface|Union|Literal|Array|Function|Index|Module|Enum|Tuple|Conditional|Mapped|.*Keyword)/.test(n.type)) return;

    if (n.type === 'CallExpression' || n.type === 'NewExpression') {
      const name = calleeName(n.callee);
      if (['tr', 'trx', 'trn', 'plural'].includes(name) && n.callee.type === 'Identifier') {
        const [first, second, third] = n.arguments;
        if (name === 'tr' || name === 'trx') {
          const texts = first?.type === 'ConditionalExpression' ? [written(first.consequent), written(first.alternate)] : [written(first)];
          for (const text of texts) text === null ? out.unknown.push(at(n, source.slice(n.start, n.end))) : out.keys.push({ ...at(n, ''), text });
        } else {
          // trn(n, one, many): the form for many is the key. plural(n, 'file') is trn(n, '1 file', '{n} files').
          const text = name === 'trn' ? written(third) : written(third) !== null || !third ? (written(third) ?? (written(second) === null ? null : `${written(second)}s`)) : null;
          text === null ? out.unknown.push(at(n, source.slice(n.start, n.end))) : out.keys.push({ ...at(n, ''), text: name === 'trn' ? text : `{n} ${text}` });
        }
        visit(n.arguments.slice(name === 'trn' ? 3 : name === 'plural' ? 0 : 1), n, 'vars');
        if (name === 'trn' || name === 'plural') visit(n.arguments[0], n, 'vars');
        return;
      }
      visit(n.callee, n, 'callee');
      if (!NOT_SHOWN.test(name)) visit(n.arguments, n, 'arguments');
      else for (const a of n.arguments) if (a.type !== 'Literal' && a.type !== 'TemplateLiteral' && name !== 'cx') visit(a, n, 'arguments');
      return;
    }
    if (n.type === 'JSXAttribute') {
      if (NOT_TEXT.test(n.name.name ?? '')) {
        // Its functions may still show something (none of these do).
        return;
      }
      // What a pointer or a screen reader is told is a text, however short.
      const said = n.value?.type === 'JSXExpressionContainer' ? n.value.expression : n.value;
      if (/^(title|alt|aria-label)$/.test(n.name.name ?? '')) show(said);
      visit(n.value, n, 'value');
      return;
    }
    if (n.type === 'JSXExpressionContainer' && slot === 'children') show(n.expression);
    if (n.type === 'JSXText') {
      if (/[A-Za-z]{2}/.test(n.value.replace(/&\w+;/g, ''))) out.bare.push(at(n, n.value));
      return;
    }
    if (n.type === 'Literal' || n.type === 'TemplateLiteral') {
      const text = n.type === 'Literal' ? (typeof n.value === 'string' ? n.value : '') : n.quasis.map((q: Node) => q.value.cooked).join('{}');
      const compared = parent?.type === 'BinaryExpression' && /^([!=]==?|in)$/.test(parent.operator);
      const inPage = shown.has(n);
      if (!compared && slot !== 'key' && slot !== 'test' && (isProse(text) || (inPage && /[A-Za-z]{2}/.test(text)))) out.bare.push(at(n, text));
      if (n.type === 'TemplateLiteral') visit(n.expressions, n, 'expressions');
      return;
    }
    if (n.type === 'TaggedTemplateExpression') return;
    for (const k of Object.keys(n)) {
      if (k === 'type' || k === 'typeAnnotation' || k === 'typeArguments' || k === 'typeParameters' || k === 'returnType') continue;
      if (typeof n[k] === 'object') visit(n[k], n, n.type === 'MemberExpression' && k === 'property' ? 'key' : k);
    }
  };
  visit(program, null, '');
  return out;
}

/** The sources whose texts people see. */
export function uiSources(): string[] {
  const dir = path.join(ROOT, 'web/src');
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f) && !f.startsWith('i18n'))
    .map((f) => path.join('web/src', f))
    .sort();
}

export function uiTexts(files = uiSources()): UiTexts {
  const all: UiTexts = { keys: [], unknown: [], bare: [] };
  for (const f of files) {
    const r = uiTextsOf(fs.readFileSync(path.join(ROOT, f), 'utf8'), f);
    all.keys.push(...r.keys);
    all.unknown.push(...r.unknown);
    all.bare.push(...r.bare);
  }
  return all;
}

/** Not translated on purpose. */
export const KEPT = new Set([
  // Names, code, and examples of what to type
  ...['Crew', 'Claude Code', 'Codex', 'GitHub', 'English', 'Git', 'Ruff', 'Vitest', 'Playwright', 'bun test', 'Slack', 'Bearer', 'x-api-key'],
  ...['npm i -g @anthropic-ai/claude-code', 'claude auth login', 'git diff', 'git push {} HEAD:refs/heads/{}', 'git push origin main', 'new-skill', 'Content-Type: application/json', 'Mod-s'],
  "'SF Mono', 'JetBrains Mono', ui-monospace, Menlo, Consolas, 'Noto Sans Mono CJK SC', monospace",
  // In both languages at once: the guide asks which one
  '界面语言 · Language',
  // What a bot reads, with the user's message
  ...['(no response: {})', '(drawn from the first {} rows of the file only)', '(the file did not load)'],
  // @all, which the server knows by this word
  'all',
  // What the server sends to Slack, in English
  'Question · Chief in "Landing page" (PROJECT): Should the pricing table show yearly prices too?',
  // For the console
  ...['the worker that colours them keeps breaking.', 'no worker could be started here.'],
  // Before the app is there, in the language it was loading for
  "Crew couldn't be loaded. Try again",
  // An error as the code sees it; toast() shows it in the page's language
  'Request failed ({})',
]);

const places = (s: string) =>
  [...s.matchAll(/\{(\w+)!?\}|<(\w+)>/g)]
    .map((m) => m[1] ?? m[2])
    .sort()
    .join();

/** Everything wrong with the translation of `files`. */
export function problems(files = uiSources()): Record<'missing' | 'bare' | 'unknown' | 'places' | 'disagree' | 'unused', Found[]> {
  const { keys, unknown, bare } = uiTexts(files);
  const used = new Set(keys.map((k) => k.text));
  const entry = (file: string, text: string): Found => ({ file: `web/src/i18n/zh/${file}.ts`, line: 0, text });
  const all = Object.entries(parts).flatMap(([part, d]) => Object.entries(d).map(([en, zh]) => ({ part, en, zh })));
  return {
    missing: [...new Map(keys.filter((k) => !(k.text in texts) && !(k.text in server)).map((k) => [k.text, k])).values()],
    bare: bare.filter((b) => !KEPT.has(b.text)),
    unknown,
    places: [...all, ...Object.entries(server).map(([en, zh]) => ({ part: 'server', en, zh }))].filter((e) => places(e.en) !== places(e.zh) || /\{\w+!\}/.test(e.en)).map((e) => entry(e.part, e.en)),
    disagree: all.filter((e) => texts[e.en] !== e.zh).map((e) => entry(e.part, e.en)),
    unused: all.filter((e) => !used.has(e.en)).map((e) => entry(e.part, e.en)),
  };
}

const GUARD_REASON = /^(CRED|CONFIG|OPAQUE|CREW_API|EXTERNAL|NETWORK|networkDeny)$/;
const GUARD_SAYS = /^(Blocked by Crew|It would act|…and |Runs a $|[A-Z][a-z]+( [A-Za-z]+,?)*: )/;
/** Functions of the server that return a reason for people. */
const REASONS = /^(protectedOne|draftRefusal)$/;

/**
 * The texts the server writes for people, with `{1}`, `{2}`… where it puts values in: the messages of
 * its errors (HttpError), the notes it leaves in chats (systemMessage), its pop-up notices, what an
 * approval asks for and why, what the command guard says, and why something can't be had.
 */
export function serverTexts(): Found[] {
  const dir = path.join(ROOT, 'server');
  const out: Found[] = [];
  for (const f of (fs.readdirSync(dir, { recursive: true }) as string[]).filter((x) => x.endsWith('.ts')).sort()) {
    const file = path.join('server', f);
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const { program } = parseSync(file, source);
    // Texts kept in a constant of the file.
    const constants = new Map<string, Node>();
    for (const s of program.body as Node[]) {
      const d = s.type === 'ExportNamedDeclaration' ? s.declaration : s;
      if (d?.type === 'VariableDeclaration') for (const v of d.declarations) if (v.id.type === 'Identifier' && v.init) constants.set(v.id.name, v.init);
    }
    const add = (n: Node | undefined): void => {
      if (!n) return;
      if (n.type === 'Identifier' && ['Literal', 'TemplateLiteral', 'BinaryExpression'].includes(constants.get(n.name)?.type ?? '')) return add(constants.get(n.name));
      if (n.type === 'ConditionalExpression') for (const x of [n.consequent, n.alternate]) add(x);
      if (n.type === 'LogicalExpression') for (const x of [n.left, n.right]) add(x);
      // Lines put together: [a, b && c].filter(Boolean).join('\\n')
      if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression') add(n.callee.object);
      if (n.type === 'ArrayExpression') for (const x of n.elements) add(x);
      const text = n.type === 'TemplateLiteral' ? n.quasis.map((q: Node, i: number) => (i ? `{${i}}` : '') + q.value.cooked).join('') : written(n);
      if (text && /[A-Za-z]{2}/.test(text.replace(/\{\d+\}/g, ''))) out.push({ file, line: source.slice(0, n.start).split('\n').length, text });
    };
    const returned = (n: any): void => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'ReturnStatement') add(n.argument);
      for (const k of Object.keys(n)) if (k !== 'type' && typeof n[k] === 'object') returned(n[k]);
    };
    const guard = f === 'guard.ts' || f === 'hardening/commands.ts';
    const visit = (n: any): void => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        for (const x of n) visit(x);
        return;
      }
      // What a command would do ("Deletes: …"), and the refusals.
      if (guard && (n.type === 'Literal' ? typeof n.value === 'string' : n.type === 'TemplateLiteral') && GUARD_SAYS.test(n.value ?? n.quasis.map((q: Node) => q.value.cooked).join('X'))) add(n);
      if (n.type === 'NewExpression' && calleeName(n.callee) === 'HttpError') add(n.arguments[1]);
      if (n.type === 'CallExpression') {
        const name = calleeName(n.callee);
        if (name === 'systemMessage' || name === 'tellChat') add(n.arguments[1]);
        if (name === 'notify') n.arguments.slice(0, 2).forEach(add);
        // What the command guard refuses, and why.
        if (GUARD_REASON.test(name)) add(n.arguments[0]);
      }
      if (n.type === 'FunctionDeclaration' && REASONS.test(n.id?.name ?? '')) returned(n.body);
      if (n.type === 'ObjectExpression') {
        if (guard) add(n.properties.find((p: Node) => p.key?.name === 'what')?.value);
        const prop = (k: string) => n.properties.find((p: Node) => p.key?.name === k)?.value;
        if (prop('t')?.value === 'notify') [prop('title'), prop('body')].forEach(add);
        // What an approval asks for, and why something can't be had.
        if (f === 'agents/permissions.ts') add(prop('title'));
        if (prop('behavior')?.value === 'ask') add(prop('because'));
        if (prop('ok')?.value === false) add(prop('why'));
        if (prop('available')?.value === false) for (const why of [prop('reason'), prop('hint')]) add(why);
      }
      for (const k of Object.keys(n)) if (k !== 'type' && typeof n[k] === 'object') visit(n[k]);
    };
    visit(program);
  }
  return out;
}
