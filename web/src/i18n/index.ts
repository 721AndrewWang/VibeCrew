// The interface in English or Chinese.
//
// The English text is written where it is used, as the argument of tr(), and is the key its Chinese is
// kept under (zh/). A text without Chinese shows in English; tests/unit/i18n.test.ts finds every text
// that has none, and what looks like a text shown without tr().
//
// The language is fixed while a page is open: it is loaded before the rest of the app (main.tsx), so
// tr() also works in constants, and choosing another one loads the page again. Code that compares,
// saves or sends a text must use the text itself, never what tr() gives.
import { createElement, Fragment, type ReactNode } from 'react';
import type { builtInTexts } from './zh/builtin';

export type Lang = 'en' | 'zh';
/** What is chosen in Settings: a language, or '' for the browser's. */
export type LangChoice = '' | Lang;
export type Dictionary = Record<string, string>;
export type BuiltInKind = keyof typeof builtInTexts;

/** The choice last seen, kept so that the page starts in its language (the setting itself is the server's). */
const LS_LANG = 'vc-lang';

let current: Lang = 'en';
let dict: Dictionary | null = null;
let serverTexts: Dictionary = {};
let builtIns = new Map<string, Dictionary>();
let patterns: Pattern[] = [];
let datePatterns: Pattern[] = [];

export function lang(): Lang {
  return current;
}

export function isLangChoice(v: unknown): v is LangChoice {
  return v === '' || v === 'en' || v === 'zh';
}

/** The language for a choice: the browser's when none is chosen (Chinese of any kind, otherwise English). */
export function resolveLang(choice: LangChoice, browser: string = globalThis.navigator?.language || ''): Lang {
  return choice || (/^zh(?![a-z])/i.test(browser) ? 'zh' : 'en');
}

function storedChoice(): LangChoice {
  try {
    const v = localStorage.getItem(LS_LANG);
    return isLangChoice(v) ? v : '';
  } catch {
    return '';
  }
}

/** A dictionary to look anyone's text up in: without the names every object has ("constructor"). */
const plain = (...from: Dictionary[]): Dictionary => Object.assign(Object.create(null), ...from);

/** Sets the language. For loadLanguage, and for tests. */
export function setDictionary(to: Lang, words: { texts?: Dictionary; server?: Dictionary; builtInTexts?: Record<string, Dictionary>; gitDates?: Dictionary } | null) {
  current = to;
  dict = words && plain(words.texts ?? {});
  // (Those with places are found by their form only: a text may hold a "{1}" of its own.)
  serverTexts = plain(Object.fromEntries(Object.entries(words?.server ?? {}).filter(([en]) => !PLACE.test(en))));
  builtIns = new Map(Object.entries(words?.builtInTexts ?? {}).map(([kind, d]) => [kind, plain(d)]));
  patterns = patternsOf(words?.server ?? {});
  datePatterns = patternsOf(words?.gitDates ?? {});
  seen.clear();
}

/** Loads the page's language, before anything that shows text is loaded. */
export async function loadLanguage(): Promise<void> {
  const to = resolveLang(storedChoice());
  if (to === 'zh') {
    try {
      setDictionary('zh', await import('./zh'));
    } catch (e) {
      // (Its file could not be loaded.) The interface is in English then.
      console.warn('Could not load the Chinese interface', e);
    }
  }
  document.documentElement.lang = current === 'zh' ? 'zh-CN' : 'en';
}

/**
 * Takes over the language chosen on the server, which may have been chosen on another device or since
 * this page was last open. True when the page is being loaded again for it.
 */
export function adoptLanguage(choice: LangChoice): boolean {
  if (storedChoice() !== choice) {
    try {
      if (choice) localStorage.setItem(LS_LANG, choice);
      else localStorage.removeItem(LS_LANG);
    } catch {
      /* storage blocked */
    }
  }
  // Not kept (storage is blocked or full): loading again would change nothing, for ever.
  if (storedChoice() !== choice || resolveLang(choice) === wanted) return false;
  location.reload();
  return true;
}
/** Whether this browser keeps the choice: without that, the page cannot start in another language. */
export const languageKept = (choice: LangChoice): boolean => storedChoice() === choice;

/** The language this page set out to load (which may have failed: then loading again at once would fail again). */
const wanted: Lang = resolveLang(storedChoice());

const PLACE = /\{\w+\}/;
type Vars = Record<string, string | number>;

function fill(text: string, vars?: Vars): string {
  return vars ? text.replace(/\{(\w+)!?\}/g, (all, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : all)) : text;
}

/** A text of the interface in its language, `{name}` replaced by `vars.name`. */
export function tr(text: string, vars?: Vars): string {
  return fill(dict?.[text] ?? text, vars);
}

/** tr() for a count: `one` when n is 1 in English, otherwise `many` (with `{n}`), which is also the key. */
export function trn(n: number, one: string, many: string, vars?: Vars): string {
  return fill(dict?.[many] ?? (n === 1 ? one : many), { n, ...vars });
}

/**
 * tr() for a text with elements in it: `{name}` is replaced by the element `vars.name`, and
 * `<name>words</name>` by what `vars.name(words)` gives, so that a translation can order them its own way.
 */
export function trx(text: string, vars: Record<string, ReactNode | ((words: string) => ReactNode)>): ReactNode {
  const parts = (dict?.[text] ?? text).split(/(\{\w+\}|<(\w+)>.*?<\/\2>)/s);
  const out: ReactNode[] = [];
  // Every match gives two parts: all of it, and the name of its tag.
  for (let i = 0; i < parts.length; i += 3) {
    out.push(parts[i]);
    const m = parts[i + 1];
    if (!m) continue;
    const v = vars[parts[i + 2] ?? m.slice(1, -1)];
    out.push(typeof v === 'function' ? v(m.slice(m.indexOf('>') + 1, m.lastIndexOf('<'))) : v === undefined ? m : v);
  }
  return out.map((part, i) => createElement(Fragment, { key: i }, part));
}

// ------------------------------------------------------------------ texts the server writes

/** A text of the server with values in it, found by the text around them. */
interface Pattern {
  /** One more than there are places. */
  literals: string[];
  names: string[];
  /** The places whose value is itself a text of Crew's (`{1!}` in the Chinese); any other is a name, a file or someone's words. */
  own: Set<string>;
  to: string;
  /** It has several lines itself. */
  lines: boolean;
  /** How closely it describes a text: one that begins with words of its own before one that begins with a value, then the one with more words. */
  rank: number;
}

function patternsOf(texts: Dictionary): Pattern[] {
  return Object.entries(texts)
    .filter(([key]) => PLACE.test(key))
    .map(([key, to]) => {
      const literals = key.split(/\{\w+\}/);
      return {
        literals,
        names: [...key.matchAll(/\{(\w+)\}/g)].map((m) => m[1]),
        own: new Set([...to.matchAll(/\{(\w+)!\}/g)].map((m) => m[1])),
        to,
        lines: key.includes('\n'),
        rank: literals.reduce((n, l) => n + l.length, literals[0] ? 1_000_000 : 0),
      };
    })
    .sort((a, b) => b.rank - a.rank);
}

/** What stands in the places of `p` when `text` has its form. (Not a regular expression: `text` may be long, and anyone's.) */
function match(p: Pattern, text: string): Vars | null {
  const last = p.literals.length - 1;
  if (!text.startsWith(p.literals[0]) || !text.endsWith(p.literals[last])) return null;
  const end = text.length - p.literals[last].length;
  let at = p.literals[0].length;
  const vars: Vars = {};
  for (let i = 0; i < last; i++) {
    const next = i + 1 === last ? end : text.indexOf(p.literals[i + 1], at);
    if (next < at || next > end) return null;
    vars[p.names[i]] = text.slice(at, next);
    // A value stays on its line, unless the text itself has several: a note's next line is another text.
    if (!p.lines && String(vars[p.names[i]]).includes('\n')) return null;
    at = next + p.literals[i + 1].length;
  }
  return vars;
}

function byPattern(list: Pattern[], text: string): string | null {
  for (const p of list) {
    const vars = match(p, text);
    if (!vars) continue;
    for (const k of p.own) vars[k] = serverText(String(vars[k])) ?? vars[k];
    return fill(p.to, vars);
  }
  return null;
}

const serverText = (text: string): string | null => serverTexts[text] ?? byPattern(patterns, text);

const SEEN = 500;
const seen = new Map<string, string>();

/**
 * A text the server wrote (an error, a note in a chat, what an approval asks for) in the interface's
 * language, found by its English form (zh/server.ts); one it does not know comes back as it is. A note
 * of several lines is taken line by line.
 *
 * Only for texts that are the server's: what a user or a bot wrote may have the same form by chance.
 */
export function fromServer(text: string): string;
export function fromServer(text: string | undefined): string | undefined;
export function fromServer(text: string | undefined): string | undefined {
  if (!dict || !text) return text;
  const known = seen.get(text);
  if (known !== undefined) return known;
  const lines = () =>
    text
      .split('\n')
      .map((l) => (l.trim() ? (serverText(l) ?? l) : l))
      .join('\n');
  const out = serverText(text) ?? (text.includes('\n') ? lines() : text);
  if (seen.size >= SEEN) seen.clear();
  seen.set(text, out);
  return out;
}

/** The start of a note of the server, cut after some 120 characters (a chat's last message in the list): as much of its Chinese. */
export function fromServerCut(text: string): string {
  const whole = fromServer(text);
  if (!dict || whole !== text || text.length < 60) return whole;
  const start = text.replace(/…$/, '');
  for (const [en, zh] of Object.entries(serverTexts)) if (en.length > start.length && en.startsWith(start)) return zh.replace(/\s+/g, ' ');
  // One with values: its Chinese as far as the values are known.
  for (const p of patterns) {
    const vars = matchStart(p, start);
    if (vars)
      return fill(p.to, vars)
        .replace(/\{\w+!?\}.*$/s, '…')
        .replace(/\s+/g, ' ');
  }
  return text;
}

/** The values of `p` that `text`, the start of such a text, holds whole; null when it does not begin like one. */
function matchStart(p: Pattern, text: string): Vars | null {
  if (!p.literals[0] || !text.startsWith(p.literals[0])) return null;
  const vars: Vars = {};
  let at = p.literals[0].length;
  for (let i = 0; i < p.names.length; i++) {
    const next = p.literals[i + 1] ? text.indexOf(p.literals[i + 1], at) : -1;
    if (next < 0) {
      // Cut inside this value, or inside the words after it: then the value is whole.
      const rest = text.slice(at);
      const words = p.literals[i + 1] ?? '';
      let cut = Math.min(words.length - 1, rest.length);
      while (cut > 8 && !rest.endsWith(words.slice(0, cut))) cut--;
      if (cut > 8) vars[p.names[i]] = rest.slice(0, -cut);
      return i || cut > 8 || p.literals[0].length > 20 ? vars : null;
    }
    vars[p.names[i]] = text.slice(at, next);
    at = next + p.literals[i + 1].length;
  }
  return vars;
}

/** The name or description of something that comes with Crew (zh/builtin.ts); one the user wrote is shown as it is. */
export function builtIn(kind: BuiltInKind, text: string): string;
export function builtIn(kind: BuiltInKind, text: string | undefined): string | undefined;
export function builtIn(kind: BuiltInKind, text: string | undefined): string | undefined {
  return text && (builtIns.get(kind)?.[text] ?? text);
}

/** Git's "3 days ago". */
export const gitDate = (text: string): string => byPattern(datePatterns, text) ?? text;
