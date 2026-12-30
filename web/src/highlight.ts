// Code blocks of a chat message, coloured.
//
// highlight.js takes as long as the text makes it take, and nothing can stop it once it has begun:
// a block with no language named has every language tried on it (135 ms for 20 KB of ordinary
// code), and a long run of letters and digits, such as base64, takes seconds. Run where the page is
// drawn, that froze the chat, and for a reply being written it did so again with every piece of
// text. So it runs in a worker, one block at a time, and a block that is not done in time is given
// up: the worker is stopped and the block stays plain. Until a block's colours arrive it is shown
// as plain text, or coloured as far as an earlier state of it was worked out.
//
// What was worked out is kept by text and language, and the blocks used longest ago are forgotten.

/**
 * How much is kept for all messages: the characters of the code and of the HTML made of it (about
 * 8 MB of memory at most), and how many blocks. (A message on the page also keeps the HTML of its
 * own blocks, as the page itself does.)
 */
export const HIGHLIGHT_KEPT_CHARS = 4_000_000;
export const HIGHLIGHT_KEPT_BLOCKS = 500;
/**
 * How long the worker may spend on one block, counted from when it has the block and is running.
 * Ordinary code is far inside it (400 KB with no language named takes 2.7 s on a fast desktop, with
 * one named 0.2 s); what is over it would not be read as coloured code anyway.
 */
export const HIGHLIGHT_GIVE_UP_MS = 3000;
/** How long a new worker may take to say it runs: its script is fetched from Crew itself, 160 KB, also over a phone's link. */
export const HIGHLIGHT_START_MS = 15_000;
/** How much of the blocks given up is remembered: their number and their characters (the newest always). */
export const HIGHLIGHT_GAVE_UP_KEPT = 50;
export const HIGHLIGHT_GAVE_UP_CHARS = 1_000_000;
/** After this many workers in a row that broke or never started, with no answer between them, no more are made: every block stays plain. */
const WORKER_FAILURES = 3;

export interface HighlightJob {
  id: number;
  text: string;
  lang: string;
}
/** `html` is null when highlight.js failed on the text. */
export interface HighlightDone {
  id: number;
  html: string | null;
}
/** What the worker sends: that it runs, once, and then an answer for each job. */
export type HighlightMessage = { ready: true } | HighlightDone;
export interface HighlightWorker {
  post(job: HighlightJob): void;
  stop(): void;
}
/** Makes a worker. `ready` is called once it runs, `done` with each answer, `failed` when the worker itself breaks (its script does not load, it dies). */
export type MakeHighlightWorker = (on: { ready(): void; done(d: HighlightDone): void; failed(): void }) => HighlightWorker;

const realWorker: MakeHighlightWorker = (on) => {
  const w = new Worker(new URL('./highlight.worker.ts', import.meta.url), { type: 'module' });
  w.onmessage = (e: MessageEvent<HighlightMessage>) => ('ready' in e.data ? on.ready() : on.done(e.data));
  w.onerror = () => on.failed();
  return { post: (job) => w.postMessage(job), stop: () => w.terminate() };
};

/** Called with a block's HTML once it is settled: coloured, or (null) plain for good. */
type Waiter = (key: string, html: string | null) => void;
type Timer = ReturnType<typeof setTimeout>;

let make: MakeHighlightWorker = realWorker;
let worker: HighlightWorker | null = null;
/** Which worker is the current one: what an earlier one still reports is not listened to. */
let workerNo = 0;
/** The worker has said it runs. */
let up = false;
let starting: Timer | null = null;
/** No worker can be had: every block not coloured yet stays plain. */
let off = false;
let failures = 0;
let seq = 0;
/** The block the worker is on. Its time runs once the worker is up. */
let job: { id: number; key: string; text: string; lang: string; timer: Timer | null } | null = null;
/** The blocks asked for and not settled, in the order they were last asked for. */
const asked = new Map<string, { text: string; lang: string; waiters: Set<Waiter> }>();
let newestNext = true;
/** Insertion order is age: a block read again moves to the end. */
const cache = new Map<string, string>();
let chars = 0;
/** Blocks left plain. `longer`: so is every block that begins with this one (it ran out of time or broke the worker, and more text does the same). */
const gaveUp: { lang: string; text: string; longer: boolean }[] = [];
let gaveUpChars = 0;

export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** A language is one word, so no two blocks share a key, and a key begins with another only when it is the same language and its text begins with the other's. */
const blockKey = (text: string, lang: string) => `${lang}\n${text}`;

/** What is kept right now, counted from the blocks themselves (for the tests). */
export function highlightCacheStats() {
  let kept = 0;
  for (const [key, html] of cache) kept += key.length + html.length;
  return { blocks: cache.size, chars: kept, gaveUp: gaveUp.length, gaveUpChars: gaveUp.reduce((n, g) => n + g.text.length, 0) };
}

/** For the tests: another way to make the worker. */
export function setHighlightWorker(to: MakeHighlightWorker | null) {
  make = to || realWorker;
}

/** For the tests: forgets everything and stops the worker. */
export function resetHighlight() {
  if (job?.timer) clearTimeout(job.timer);
  job = null;
  stopWorker();
  off = false;
  failures = 0;
  newestNext = true;
  asked.clear();
  cache.clear();
  chars = 0;
  gaveUp.length = 0;
  gaveUpChars = 0;
}

function forget(key: string) {
  const html = cache.get(key);
  if (html === undefined) return;
  cache.delete(key);
  chars -= key.length + html.length;
}

function keep(key: string, html: string) {
  forget(key);
  // (The earlier states of a block that grew stay until they are the oldest: a block gets shorter again when its
  // closing fence arrives in two pieces, and another message may show just such a shorter block.)
  cache.set(key, html);
  chars += key.length + html.length;
  for (const old of cache.keys()) {
    if (chars <= HIGHLIGHT_KEPT_CHARS && cache.size <= HIGHLIGHT_KEPT_BLOCKS) break;
    // The one just added stays, however large.
    if (old === key) break;
    forget(old);
  }
}

function leavePlain(text: string, lang: string, longer: boolean) {
  gaveUp.push({ lang, text, longer });
  gaveUpChars += text.length;
  while (gaveUp.length > 1 && (gaveUp.length > HIGHLIGHT_GAVE_UP_KEPT || gaveUpChars > HIGHLIGHT_GAVE_UP_CHARS)) gaveUpChars -= gaveUp.shift()!.text.length;
}

/**
 * What to show for a block right now: its HTML, or null for the text as it is. `settled`: this is
 * what it stays; otherwise its colours are still to come.
 */
function highlightNow(text: string, lang: string): { html: string | null; settled: boolean } {
  if (!text) return { html: null, settled: true };
  const key = blockKey(text, lang);
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return { html: hit, settled: true };
  }
  if (off || gaveUp.some((g) => g.lang === lang && (g.longer ? text.startsWith(g.text) : text === g.text))) return { html: null, settled: true };
  // A block that grows: coloured as far as its longest earlier state that was worked out, the rest plain.
  let from = '';
  for (const old of cache.keys()) if (old.length < key.length && old.length > from.length && key.startsWith(old)) from = old;
  return { html: from ? cache.get(from) + escapeHtml(key.slice(from.length)) : null, settled: false };
}

function tell(w: Waiter, key: string, html: string | null) {
  try {
    w(key, html);
  } catch (e) {
    // One message's trouble with its block is not the other messages', nor the next block's.
    console.warn('A code block could not be drawn again', e);
  }
}

function settle(key: string, html: string | null) {
  const a = asked.get(key);
  asked.delete(key);
  if (a) for (const w of a.waiters) tell(w, key, html);
}

/** The block the worker was on is left plain. */
function dropJob(longer: boolean) {
  if (!job) return;
  const { key, text, lang, timer } = job;
  if (timer) clearTimeout(timer);
  job = null;
  leavePlain(text, lang, longer);
  settle(key, null);
  // Its newer states that are waiting go with it: they are not run for another while each.
  if (longer) for (const [later, a] of [...asked]) if (a.lang === lang && a.text.startsWith(text)) settle(later, null);
}

function stopWorker() {
  worker?.stop();
  worker = null;
  workerNo++;
  up = false;
  if (starting) clearTimeout(starting);
  starting = null;
}

function turnOff(why: string) {
  off = true;
  stopWorker();
  if (job?.timer) clearTimeout(job.timer);
  job = null;
  console.warn(`Code blocks stay uncoloured: ${why}`);
  for (const key of [...asked.keys()]) settle(key, null);
}

/** The time a block gets, from now. It cannot be told to stop: the worker goes, and the next block gets a new one. */
function giveUpLater(id: number): Timer {
  return setTimeout(() => {
    if (job?.id !== id) return;
    stopWorker();
    dropJob(true);
    pump();
  }, HIGHLIGHT_GIVE_UP_MS);
}

/** The worker says it runs: the block it was given has its time from now. */
function ready() {
  up = true;
  if (starting) clearTimeout(starting);
  starting = null;
  if (job && !job.timer) job.timer = giveUpLater(job.id);
}

/** The worker answered. */
function done(d: HighlightDone) {
  // (Which also says that it runs.)
  if (!up) ready();
  if (!job || d.id !== job.id) return;
  failures = 0;
  if (d.html === null) dropJob(false);
  else {
    const { key, timer } = job;
    if (timer) clearTimeout(timer);
    job = null;
    keep(key, d.html);
    settle(key, d.html);
  }
  pump();
}

/**
 * The worker itself broke, or never came up. One that was running may have broken on its block,
 * which cannot be told: that block is left plain, and so are its newer states, so that it does not
 * break the next workers too. One that never ran did not get as far as the block, which waits for
 * the next worker.
 */
function failed() {
  const ran = up;
  stopWorker();
  if (++failures >= WORKER_FAILURES) return turnOff('the worker that colours them keeps breaking.');
  if (ran) dropJob(true);
  else {
    if (job?.timer) clearTimeout(job.timer);
    job = null;
  }
  pump();
}

/** A new worker. False when there is none after all. */
function startWorker(): boolean {
  const no = ++workerNo;
  const mine =
    <A extends unknown[]>(f: (...a: A) => void) =>
    (...a: A) => {
      if (no === workerNo) f(...a);
    };
  let made: HighlightWorker;
  try {
    made = make({ ready: mine(ready), done: mine(done), failed: mine(failed) });
  } catch {
    turnOff('no worker could be started here.');
    return false;
  }
  // (It may have failed before it was even handed over.)
  if (no !== workerNo) {
    made.stop();
    return false;
  }
  worker = made;
  if (!up) starting = setTimeout(mine(failed), HIGHLIGHT_START_MS);
  return true;
}

/**
 * Gives the worker its next block. In turns the one asked for last (the newest message, or the
 * newest state of a block being written) and the one that has waited longest: a block that keeps
 * growing would otherwise keep every other block waiting until it is done.
 */
function pump() {
  while (!job && !off) {
    let first: string | undefined;
    let last: string | undefined;
    for (const key of asked.keys()) {
      first ??= key;
      last = key;
    }
    const key = newestNext ? last : first;
    if (key === undefined) return;
    newestNext = !newestNext;
    const { text, lang } = asked.get(key)!;
    if (!worker && !startWorker()) continue;
    const id = ++seq;
    job = { id, key, text, lang, timer: up ? giveUpLater(id) : null };
    worker!.post({ id, text, lang });
  }
}

/** Asks for blocks to be coloured: each one's `got` is called once it is settled (at once for one that already is). Returns how to stop waiting. */
function wantHighlight(blocks: { text: string; lang: string; got: Waiter }[]): () => void {
  const waiting: [string, Waiter][] = [];
  for (const { text, lang, got } of blocks) {
    const key = blockKey(text, lang);
    const now = highlightNow(text, lang);
    if (now.settled) {
      tell(got, key, now.html);
      continue;
    }
    const a = asked.get(key) || { text, lang, waiters: new Set<Waiter>() };
    a.waiters.add(got);
    // Asked for last: at the end of the line.
    asked.delete(key);
    asked.set(key, a);
    waiting.push([key, got]);
  }
  pump();
  return () => {
    for (const [key, got] of waiting) {
      const a = asked.get(key);
      if (!a) continue;
      a.waiters.delete(got);
      // A block nobody waits for is not run. (The one being run is finished all the same: its result serves the block's next state.)
      if (!a.waiters.size) asked.delete(key);
    }
  };
}

export interface CodeBlock {
  text: string;
  lang: string;
}

/**
 * The code blocks of one message. `html()` says what to show for a block now; `show()` tells which
 * blocks the message shows, and `got` is then called for each of them whose colours arrive later
 * (with the very object that was shown).
 *
 * A message keeps the HTML of the blocks it shows for as long as it shows them, whatever is
 * forgotten elsewhere: so a block is asked for once, and a message with more code than is kept does
 * not have its blocks worked out in turns for ever. `clean` makes HTML safe for the page: all HTML
 * this gives out went through it, what is kept only once.
 */
export class Highlights {
  private held = new Map<string, string | null>();
  private stop: (() => void) | null = null;

  constructor(
    private got: (block: CodeBlock) => void,
    private clean: (html: string) => string = (html) => html,
  ) {}

  /** The block's HTML as far as it is known, or null for its text as it is. `settled`: this is what it stays. */
  html(text: string, lang: string): { html: string | null; settled: boolean } {
    const key = blockKey(text, lang);
    const mine = this.held.get(key);
    if (mine !== undefined) return { html: mine, settled: true };
    const now = highlightNow(text, lang);
    const html = now.html === null ? null : this.clean(now.html);
    if (now.settled) this.held.set(key, html);
    return { html, settled: now.settled };
  }

  /** These are the blocks the message shows now: the ones not settled are asked for, and the ones it no longer shows are let go. */
  show(blocks: CodeBlock[]) {
    this.stop?.();
    this.stop = null;
    const shown = new Map<string, CodeBlock[]>();
    for (const b of blocks) {
      const key = blockKey(b.text, b.lang);
      shown.set(key, [...(shown.get(key) || []), b]);
    }
    for (const key of this.held.keys()) if (!shown.has(key)) this.held.delete(key);
    const open = [...shown].filter(([key]) => !this.held.has(key));
    if (!open.length) return;
    this.stop = wantHighlight(
      open.map(([, [{ text, lang }]]) => ({
        text,
        lang,
        got: (key, html) => {
          this.held.set(key, html === null ? null : this.clean(html));
          for (const b of shown.get(key) || []) this.got(b);
        },
      })),
    );
  }

  /** The message is gone: it waits for nothing more. */
  dispose() {
    this.stop?.();
    this.stop = null;
  }
}
