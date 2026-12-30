// Coloured code for chat messages (web/src/highlight.ts). highlight.js runs in a worker, because
// nothing can stop it once it has started and some text keeps it busy for seconds: here the worker
// is a stand-in that answers when the test says so, and time is the test's own.
import hljs from 'highlight.js/lib/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CodeBlock,
  escapeHtml,
  HIGHLIGHT_GAVE_UP_CHARS,
  HIGHLIGHT_GAVE_UP_KEPT,
  HIGHLIGHT_GIVE_UP_MS,
  HIGHLIGHT_KEPT_BLOCKS,
  HIGHLIGHT_KEPT_CHARS,
  HIGHLIGHT_START_MS,
  type HighlightDone,
  type HighlightJob,
  Highlights,
  highlightCacheStats,
  resetHighlight,
  setHighlightWorker,
} from '../../web/src/highlight';
import { runHighlight } from '../../web/src/highlightRun';

const TS = 'export const answer: number = 42;\nfunction twice(n: number) {\n  return n * 2;\n}\n';
const LOG = '$ npm test\n PASS  tests/auth.test.ts (12 tests) 340ms\n';

/** A stand-in worker: it takes jobs, and answers one when the test tells it to. */
interface Stand {
  jobs: HighlightJob[];
  stopped: boolean;
  ready: () => void;
  done: (d: HighlightDone) => void;
  failed: () => void;
}
let stands: Stand[] = [];
/** Every job any worker was given, in order. */
let posted: HighlightJob[] = [];
/** Whether a new worker says at once that it runs (a test of starting up says it itself). */
let startsAtOnce = true;
const worker = () => stands[stands.length - 1];
/** The newest worker answers its newest job: as highlight.js would, or with `html`. */
function answer(html?: string | null) {
  const w = worker();
  const job = w.jobs[w.jobs.length - 1];
  w.done({ id: job.id, html: html === undefined ? runHighlight(job.text, job.lang) : html });
}

/**
 * One message: draws its blocks the way the Markdown component does (what to show for each, then
 * that these are the blocks it shows), and keeps the blocks it was told have got their colours.
 */
function message(clean?: (html: string) => string) {
  const m = {
    got: [] as CodeBlock[],
    hl: new Highlights((block) => {
      m.got.push(block);
    }, clean),
    /** How often it was told that a block's colours have arrived. */
    get changes() {
      return m.got.length;
    },
    draw(...blocks: [string, string][]): string[] {
      const shown = blocks.map(([text, lang]) => ({ text, lang }));
      const html = shown.map((b) => m.hl.html(b.text, b.lang).html ?? escapeHtml(b.text));
      m.hl.show(shown);
      return html;
    },
  };
  return m;
}

beforeEach(() => {
  vi.useFakeTimers();
  stands = [];
  posted = [];
  startsAtOnce = true;
  resetHighlight();
  setHighlightWorker((on) => {
    const w: Stand = { jobs: [], stopped: false, ...on };
    stands.push(w);
    if (startsAtOnce) on.ready();
    return {
      post: (job) => {
        w.jobs.push(job);
        posted.push(job);
      },
      stop: () => {
        w.stopped = true;
      },
    };
  });
});
afterEach(() => {
  resetHighlight();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('runHighlight (in the worker)', () => {
  it('gives what highlight.js gives: by the language named, or guessed without one', () => {
    expect(runHighlight(TS, 'ts')).toBe(hljs.highlight(TS, { language: 'ts' }).value);
    expect(runHighlight(LOG, '')).toBe(hljs.highlightAuto(LOG).value);
    // A language highlight.js does not know is guessed too.
    expect(runHighlight(LOG, 'no-such-language')).toBe(hljs.highlightAuto(LOG).value);
  });
});

describe('a message with code', () => {
  it('shows the code as plain text at once, and coloured when the worker has answered', () => {
    const m = message();
    expect(m.hl.html(TS, 'ts')).toEqual({ html: null, settled: false });
    expect(m.draw([TS, 'ts'])).toEqual([escapeHtml(TS)]);
    expect(posted).toMatchObject([{ text: TS, lang: 'ts' }]);
    expect(m.changes).toBe(0);
    answer();
    expect(m.changes).toBe(1);
    expect(m.hl.html(TS, 'ts')).toEqual({ html: hljs.highlight(TS, { language: 'ts' }).value, settled: true });
  });
  it('never runs highlight.js where the page is drawn', () => {
    const named = vi.spyOn(hljs, 'highlight');
    const auto = vi.spyOn(hljs, 'highlightAuto');
    const m = message();
    m.draw([TS, 'ts'], [LOG, '']);
    expect(named).not.toHaveBeenCalled();
    expect(auto).not.toHaveBeenCalled();
  });
  it('works a block out once, however often it is drawn and by however many messages', () => {
    const m = message();
    m.draw([TS, 'ts'], [LOG, '']);
    answer();
    answer();
    for (let i = 0; i < 50; i++) m.draw([TS, 'ts'], [LOG, '']);
    // Another message with the same code has it at once, coloured.
    const other = message();
    expect(other.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
    expect(other.changes).toBe(0);
    expect(posted).toHaveLength(2);
  });
  it('keeps the same text under two languages apart', () => {
    const m = message();
    m.draw(['let a = <b>1</b>', 'ts'], ['let a = <b>1</b>', 'xml']);
    answer();
    answer();
    const [asTs, asXml] = m.draw(['let a = <b>1</b>', 'ts'], ['let a = <b>1</b>', 'xml']);
    expect(asTs).toBe(runHighlight('let a = <b>1</b>', 'ts'));
    expect(asXml).toBe(runHighlight('let a = <b>1</b>', 'xml'));
    expect(asTs).not.toBe(asXml);
  });
  it('tells a message which of its blocks has got its colours: each one that shows that code', () => {
    const m = message();
    const shown = [
      { text: TS, lang: 'ts' },
      { text: LOG, lang: '' },
      { text: TS, lang: 'ts' },
    ];
    m.hl.show(shown);
    // LOG was asked for last, so it comes first.
    answer();
    expect(m.got).toEqual([shown[1]]);
    answer();
    expect(m.got).toHaveLength(3);
    expect(m.got[1]).toBe(shown[0]);
    expect(m.got[2]).toBe(shown[2]);
    expect(posted).toHaveLength(2);
  });
  it('is told at once of a block that was settled between its draw and the draw reaching the page', () => {
    const first = message();
    first.draw([TS, 'ts']);
    const m = message();
    expect(m.hl.html(TS, 'ts').settled).toBe(false);
    // The first message's answer comes in before this one has said what it shows.
    answer();
    m.hl.show([{ text: TS, lang: 'ts' }]);
    expect(m.changes).toBe(1);
    expect(m.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
    expect(posted).toHaveLength(1);
  });
  it('goes on to the next block when a message fails to take its colours, at once or later', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const breaks = () =>
      new Highlights(() => {
        throw new Error('gone');
      });
    breaks().show([{ text: TS, lang: 'ts' }]);
    // Another message waits for the same block, and a third for the next one.
    const other = message();
    other.draw([TS, 'ts']);
    const m = message();
    m.draw([LOG, '']);
    answer();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(other.changes).toBe(1);
    expect(posted.map((j) => j.text)).toEqual([TS, LOG]);
    answer();
    expect(m.draw([LOG, ''])).toEqual([runHighlight(LOG, '')]);

    // One that is told at once (its first block is settled already) and fails: its other block is asked for all the same.
    breaks().show([
      { text: TS, lang: 'ts' },
      { text: 'const next = 1;', lang: 'ts' },
    ]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(posted.map((j) => j.text)).toEqual([TS, LOG, 'const next = 1;']);
  });
  it('asks for nothing when a block is empty', () => {
    const m = message();
    expect(m.hl.html('', 'ts')).toEqual({ html: null, settled: true });
    expect(m.draw(['', 'ts'])).toEqual(['']);
    expect(posted).toHaveLength(0);
  });
  it('makes its HTML safe before it gives it out, and what it keeps only once', () => {
    const clean = vi.fn((html: string) => `<safe>${html}`);
    const m = message(clean);
    m.draw([TS, 'ts']);
    expect(clean).not.toHaveBeenCalled();
    answer();
    expect(clean).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) expect(m.draw([TS, 'ts'])).toEqual([`<safe>${runHighlight(TS, 'ts')}`]);
    expect(clean).toHaveBeenCalledTimes(1);
    // What is only coloured in part is not kept, and goes through it each time.
    const longer = `${TS}const more = 1;`;
    expect(m.hl.html(longer, 'ts').html).toBe(`<safe>${runHighlight(TS, 'ts')}const more = 1;`);
    expect(m.hl.html(longer, 'ts').html).toBe(`<safe>${runHighlight(TS, 'ts')}const more = 1;`);
    expect(clean).toHaveBeenCalledTimes(3);
    // Another message, with what is kept for all of them: through its own.
    expect(message((html) => `<mine>${html}`).draw([TS, 'ts'])).toEqual([`<mine>${runHighlight(TS, 'ts')}`]);
  });
});

describe('the order blocks are worked out in', () => {
  it('takes turns between the block asked for last and the one that has waited longest', () => {
    const m = message();
    m.draw(['const busy = 0;', 'ts']);
    // The worker is busy with that one; four more are asked for meanwhile, by four messages, in this order.
    for (const name of ['first', 'second', 'third', 'newest']) message().draw([`const ${name} = 1;`, 'ts']);
    const order = () => posted.map((j) => j.text.split(' ')[1]);
    answer();
    expect(order()).toEqual(['busy', 'first']);
    answer();
    expect(order()).toEqual(['busy', 'first', 'newest']);
    answer();
    answer();
    expect(order()).toEqual(['busy', 'first', 'newest', 'second', 'third']);
  });
  it('lets no block wait until a block that keeps growing is done', () => {
    const waiting = message();
    const growing = message();
    growing.draw(['let a;', 'ts']);
    waiting.draw([LOG, '']);
    // The growing block has a newer state each time the worker is free: without turns, LOG would wait for all of them.
    for (let i = 0; i < 6; i++) {
      growing.draw([`let a;${' '.repeat(i + 1)}`, 'ts']);
      answer();
    }
    expect(posted.findIndex((j) => j.text === LOG)).toBe(1);
  });
  it('drops a job nobody is waiting for', () => {
    const gone = message();
    const m = message();
    m.draw(['const busy = 1;', 'ts']);
    gone.draw(['const gone = 2;', 'ts']);
    gone.hl.dispose();
    answer();
    expect(posted.map((j) => j.text)).toEqual(['const busy = 1;']);
  });
});

describe('a block that grows while a reply is being written', () => {
  const growing = TS.repeat(40);
  it('runs only its newest state: the states it passed while the worker was busy are skipped', () => {
    const m = message();
    m.draw([growing.slice(0, 6), 'ts']);
    // Twenty more pieces arrive before the worker answers.
    for (let end = 12; end <= 126; end += 6) m.draw([growing.slice(0, end), 'ts']);
    expect(posted).toHaveLength(1);
    answer();
    expect(posted.map((j) => j.text)).toEqual([growing.slice(0, 6), growing.slice(0, 126)]);
    answer();
    expect(posted).toHaveLength(2);
    expect(m.draw([growing.slice(0, 126), 'ts'])).toEqual([runHighlight(growing.slice(0, 126), 'ts')]);
  });
  it('stays coloured as far as it was worked out, with the new text plain behind it', () => {
    const m = message();
    const first = growing.slice(0, 120);
    m.draw([first, 'ts']);
    answer();
    const longer = growing.slice(0, 150);
    expect(m.draw([longer, 'ts'])).toEqual([runHighlight(first, 'ts') + escapeHtml(longer.slice(120))]);
    expect(m.hl.html(longer, 'ts').settled).toBe(false);
    answer();
    const longest = growing.slice(0, 200);
    expect(m.draw([longest, 'ts'])).toEqual([runHighlight(longer, 'ts') + escapeHtml(longest.slice(150))]);
    // A block in another language, or one that does not begin the same, takes nothing from it.
    expect(message().hl.html(longest, 'js').html).toBeNull();
    expect(message().hl.html(`x${longest}`, 'ts').html).toBeNull();
  });
  it('takes the longest of the states worked out, whatever order they were worked out in', () => {
    const m = message();
    // Two states are worked out, the longer one first.
    message().draw([growing.slice(0, 150), 'ts']);
    answer();
    message().draw([growing.slice(0, 120), 'ts']);
    answer();
    const longest = growing.slice(0, 200);
    const want = runHighlight(growing.slice(0, 150), 'ts') + escapeHtml(longest.slice(150));
    // The shorter one is the one used last now; then the longer one is.
    expect(m.hl.html(longest, 'ts').html).toBe(want);
    message().draw([growing.slice(0, 150), 'ts']);
    expect(m.hl.html(longest, 'ts').html).toBe(want);
  });
  it('stays so however many other blocks are worked out meanwhile', () => {
    const m = message();
    const first = growing.slice(0, 120);
    m.draw([first, 'ts']);
    answer();
    for (let i = 0; i < 40; i++) {
      message().draw([`const other${i} = ${i};`, 'ts']);
      answer();
    }
    const longer = growing.slice(0, 150);
    expect(m.hl.html(longer, 'ts').html).toBe(runHighlight(first, 'ts') + escapeHtml(longer.slice(120)));
  });
  it('leaves the finished blocks alone', () => {
    const m = message();
    m.draw([TS, 'ts'], [LOG, '']);
    answer();
    answer();
    for (let end = 6; end <= 600; end += 6) {
      const [ts, log] = m.draw([TS, 'ts'], [LOG, ''], [growing.slice(0, end), 'ts']);
      expect(ts).toBe(runHighlight(TS, 'ts'));
      expect(log).toBe(runHighlight(LOG, ''));
      if (end % 30 === 0) answer();
    }
    expect(posted.filter((j) => j.text === TS || j.text === LOG)).toHaveLength(2);
  });
  it('is coloured at once when it gets shorter again, as it does when its closing fence arrives in two pieces', () => {
    const m = message();
    const body = 'const a = 1;\nconst b = 2;';
    // The text as the parser gives it: the code, then the code with two of the three backticks, then the code.
    m.draw([body, 'ts']);
    answer();
    m.draw([`${body}\n\`\``, 'ts']);
    answer();
    expect(m.hl.html(body, 'ts')).toEqual({ html: runHighlight(body, 'ts'), settled: true });
    expect(m.draw([body, 'ts'])).toEqual([runHighlight(body, 'ts')]);
    expect(posted).toHaveLength(2);
  });
  it('leaves the blocks of other messages worked out: a longer block that begins the same does not take them away', () => {
    const short = message();
    short.draw(['npm install', 'sh']);
    answer();
    message().draw(['npm install\nnpm run build', 'sh']);
    answer();
    // The first message is shown anew (its chat opened again): coloured at once, nothing asked.
    expect(message().draw(['npm install', 'sh'])).toEqual([runHighlight('npm install', 'sh')]);
    expect(posted).toHaveLength(2);
  });
  it('counts the HTML it keeps, not only the code: a growing block leaves no pile of its earlier states', () => {
    // One block of 20,000 characters arriving in pieces of 20: a thousand states, each kept with its HTML
    // (made up here, three times the code, about what highlight.js makes: the sizes are what counts).
    const long = TS.repeat(240).slice(0, 20_000);
    const m = message();
    for (let end = 20; end <= long.length; end += 20) {
      m.draw([long.slice(0, end), 'ts']);
      answer('x'.repeat(end * 3));
    }
    expect(highlightCacheStats().chars).toBeLessThanOrEqual(HIGHLIGHT_KEPT_CHARS);
    expect(highlightCacheStats().chars).toBeGreaterThan(HIGHLIGHT_KEPT_CHARS / 2);
  });
});

describe('a block highlight.js does not finish', () => {
  it('is given up after a while: the worker is stopped, the block stays plain, and the next block gets a new worker', () => {
    const m = message();
    m.draw(['slow one', ''], [TS, 'ts']);
    // The block asked for last runs first.
    answer();
    expect(posted.map((j) => j.text)).toEqual([TS, 'slow one']);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS - 1);
    expect(stands[0].stopped).toBe(false);
    expect(m.changes).toBe(1);
    vi.advanceTimersByTime(1);
    expect(stands[0].stopped).toBe(true);
    expect(m.changes).toBe(2);
    expect(m.hl.html('slow one', '')).toEqual({ html: null, settled: true });
    expect(m.draw(['slow one', ''], [TS, 'ts'])).toEqual([escapeHtml('slow one'), runHighlight(TS, 'ts')]);
    // It is not tried again, by this message or another.
    expect(posted).toHaveLength(2);
    const other = message();
    other.draw(['slow one', '']);
    expect(posted).toHaveLength(2);
    // A new block goes to a new worker.
    other.draw([LOG, '']);
    expect(stands).toHaveLength(2);
    answer();
    expect(other.draw([LOG, ''])).toEqual([runHighlight(LOG, '')]);
  });
  it('gives the time to each block from when the worker starts on it, not from when it was asked for', () => {
    const m = message();
    m.draw([LOG, ''], [TS, 'ts']);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS - 1);
    answer();
    // LOG has waited almost the whole time already: its own time starts now.
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS - 1);
    expect(stands[0].stopped).toBe(false);
    answer();
    expect(m.draw([LOG, ''], [TS, 'ts'])).toEqual([runHighlight(LOG, ''), runHighlight(TS, 'ts')]);
  });
  it('is not run again as it grows: what begins with a block given up is plain at once', () => {
    const m = message();
    m.draw(['a'.repeat(100), '']);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);
    expect(m.draw(['a'.repeat(160), ''])).toEqual(['a'.repeat(160)]);
    expect(m.draw(['a'.repeat(100), ''])).toEqual(['a'.repeat(100)]);
    expect(posted).toHaveLength(1);
    // The same text in another language is still tried, and so is a shorter one.
    m.draw(['a'.repeat(160), 'ts']);
    expect(posted.map((j) => [j.text.length, j.lang])).toEqual([
      [100, ''],
      [160, 'ts'],
    ]);
    answer();
    m.draw(['a'.repeat(50), '']);
    expect(posted.map((j) => j.text.length)).toEqual([100, 160, 50]);
  });
  it('takes its newer state, which is waiting, with it: that one is not run for another three seconds', () => {
    const m = message();
    const other = message();
    m.draw(['a'.repeat(100), '']);
    other.draw([TS, 'ts']);
    // The reply goes on while the worker is on the first state.
    m.draw(['a'.repeat(160), '']);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);
    // The longer state is plain for good without being run, and the other message's block is next.
    expect(m.changes).toBe(1);
    expect(m.hl.html('a'.repeat(160), '')).toEqual({ html: null, settled: true });
    expect(posted.map((j) => j.text)).toEqual(['a'.repeat(100), TS]);
    expect(stands).toHaveLength(2);
    answer();
    expect(posted).toHaveLength(2);
  });
  it('takes only its own newer states with it: the same text in another language, and other blocks of its language, are still run', () => {
    const m = message();
    m.draw(['a'.repeat(100), '']);
    const other = message();
    other.draw(['a'.repeat(160), 'ts'], [LOG, '']);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);
    expect(other.changes).toBe(0);
    answer();
    answer();
    expect(posted.map((j) => [j.text.length, j.lang])).toEqual([
      [100, ''],
      [160, 'ts'],
      [LOG.length, ''],
    ]);
    expect(other.draw(['a'.repeat(160), 'ts'], [LOG, ''])).toEqual([runHighlight('a'.repeat(160), 'ts'), runHighlight(LOG, '')]);
  });
  it('shows the code plain when highlight.js fails on it, and does not ask again', () => {
    const m = message();
    m.draw(['a < b', 'ts'], ['a < b && c', 'ts']);
    answer(null);
    // (The longer block that was waiting is another matter: it may well work, and is run.)
    expect(posted.map((j) => j.text)).toEqual(['a < b && c', 'a < b']);
    answer(null);
    expect(m.changes).toBe(2);
    for (let i = 0; i < 5; i++) expect(m.draw(['a < b', 'ts'])).toEqual(['a &lt; b']);
    // Nor does another message with the same block.
    expect(message().draw(['a < b', 'ts'])).toEqual(['a &lt; b']);
    expect(posted).toHaveLength(2);
    // A longer block is tried.
    m.draw(['a < b || d', 'ts']);
    expect(posted).toHaveLength(3);
  });
  it('remembers only so many blocks given up, and only so much of them', () => {
    for (let i = 0; i < HIGHLIGHT_GAVE_UP_KEPT + 20; i++) {
      message().draw([`slow ${i};`, '']);
      vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);
    }
    expect(highlightCacheStats()).toMatchObject({ gaveUp: HIGHLIGHT_GAVE_UP_KEPT });
    // The newest are the ones remembered.
    message().draw([`slow ${HIGHLIGHT_GAVE_UP_KEPT + 19};`, '']);
    expect(posted).toHaveLength(HIGHLIGHT_GAVE_UP_KEPT + 20);
    message().draw(['slow 0;', '']);
    expect(posted).toHaveLength(HIGHLIGHT_GAVE_UP_KEPT + 21);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);

    // Large ones: no more of their text than the limit, but the newest always.
    const large = (c: string) => c.repeat(HIGHLIGHT_GAVE_UP_CHARS * 0.4);
    for (const c of ['p', 'q', 'r', 's']) {
      message().draw([large(c), '']);
      vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);
    }
    expect(highlightCacheStats().gaveUpChars).toBeLessThanOrEqual(HIGHLIGHT_GAVE_UP_CHARS);
    expect(highlightCacheStats().gaveUpChars).toBeGreaterThan(HIGHLIGHT_GAVE_UP_CHARS / 2);
    message().draw(['x'.repeat(HIGHLIGHT_GAVE_UP_CHARS * 2), '']);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);
    expect(highlightCacheStats()).toMatchObject({ gaveUp: 1, gaveUpChars: HIGHLIGHT_GAVE_UP_CHARS * 2 });
  });
});

describe('a worker that takes its time to start', () => {
  beforeEach(() => {
    startsAtOnce = false;
  });
  it('does not cost the block its time: that runs from when the worker says it runs', () => {
    const m = message();
    m.draw([TS, 'ts']);
    expect(posted).toHaveLength(1);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS * 3);
    expect(stands[0].stopped).toBe(false);
    expect(m.changes).toBe(0);
    worker().ready();
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS - 1);
    expect(stands[0].stopped).toBe(false);
    answer();
    expect(m.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
    // And a block it does not finish is given up counted from then, as ever.
    m.draw(['slow one', '']);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);
    expect(stands[0].stopped).toBe(true);
    expect(m.hl.html('slow one', '')).toEqual({ html: null, settled: true });
  });
  it('gives up a block the worker was handed before it ran, counted from when it runs', () => {
    const m = message();
    m.draw(['slow one', '']);
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS * 2);
    worker().ready();
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS - 1);
    expect(stands[0].stopped).toBe(false);
    vi.advanceTimersByTime(1);
    expect(stands[0].stopped).toBe(true);
    expect(m.hl.html('slow one', '')).toEqual({ html: null, settled: true });
  });
  it('is replaced when it never says it runs, and its block goes to the next worker', () => {
    const m = message();
    m.draw([TS, 'ts']);
    vi.advanceTimersByTime(HIGHLIGHT_START_MS - 1);
    expect(stands).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(stands[0].stopped).toBe(true);
    expect(stands).toHaveLength(2);
    // The block was not at fault: it is not left plain, and runs on the new worker.
    expect(m.changes).toBe(0);
    expect(posted.map((j) => j.text)).toEqual([TS, TS]);
    worker().ready();
    answer();
    expect(m.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
    // The worker that runs is not replaced once the time for starting is over.
    vi.advanceTimersByTime(HIGHLIGHT_START_MS * 2);
    expect(stands[1].stopped).toBe(false);
  });
  it('counts as a worker that broke: after three in a row no more are made, and the blocks are plain', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = message();
    m.draw([TS, 'ts']);
    vi.advanceTimersByTime(HIGHLIGHT_START_MS * 2);
    expect(stands).toHaveLength(3);
    expect(m.changes).toBe(0);
    vi.advanceTimersByTime(HIGHLIGHT_START_MS);
    expect(stands).toHaveLength(3);
    expect(stands.every((w) => w.stopped)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(m.changes).toBe(1);
    expect(m.hl.html(TS, 'ts')).toEqual({ html: null, settled: true });
  });
  it("does not start a block's time on the word of a worker that was stopped", () => {
    const m = message();
    m.draw([TS, 'ts']);
    vi.advanceTimersByTime(HIGHLIGHT_START_MS);
    expect(stands).toHaveLength(2);
    // The first worker, stopped for not starting, says it runs after all: the block is on the second, which is still loading.
    stands[0].ready();
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS * 2);
    expect(stands[1].stopped).toBe(false);
    expect(m.changes).toBe(0);
    worker().ready();
    answer();
    expect(m.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
  });
  it('takes an answer as the word that the worker runs', () => {
    const m = message();
    m.draw([TS, 'ts'], [LOG, '']);
    // It answers without ever having said that it runs.
    answer();
    vi.advanceTimersByTime(HIGHLIGHT_START_MS * 2);
    expect(stands).toHaveLength(1);
    expect(stands[0].stopped).toBe(true);
    // (Stopped for the second block, which it did not finish in its time: not for failing to start.)
    expect(m.hl.html(TS, 'ts')).toEqual({ html: null, settled: true });
    expect(m.hl.html(LOG, '').html).toBe(runHighlight(LOG, ''));
  });
  it('makes another when one fails while it is being made', () => {
    let fails = 1;
    const made: Stand[] = [];
    setHighlightWorker((on) => {
      const w: Stand = { jobs: [], stopped: false, ...on };
      made.push(w);
      if (fails-- > 0) on.failed();
      else on.ready();
      return {
        post: (job) => {
          w.jobs.push(job);
        },
        stop: () => {
          w.stopped = true;
        },
      };
    });
    const m = message();
    m.draw([TS, 'ts']);
    expect(made.map((w) => [w.stopped, w.jobs.length])).toEqual([
      [true, 0],
      [false, 1],
    ]);
    made[1].done({ id: made[1].jobs[0].id, html: runHighlight(TS, 'ts') });
    expect(m.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
  });
  it('is replaced when its script cannot be loaded, the block kept for the next one', () => {
    const m = message();
    m.draw([TS, 'ts']);
    worker().failed();
    expect(stands).toHaveLength(2);
    expect(m.changes).toBe(0);
    worker().ready();
    answer();
    expect(m.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
  });
});

describe('a worker that cannot be had', () => {
  it('shows every block plain when no worker can be made, and asks no more', () => {
    setHighlightWorker(() => {
      throw new Error('no workers here');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = message();
    expect(m.draw([TS, 'ts'])).toEqual([escapeHtml(TS)]);
    expect(m.changes).toBe(1);
    expect(m.draw([TS, 'ts'], [LOG, ''])).toEqual([escapeHtml(TS), escapeHtml(LOG)]);
    expect(m.hl.html(LOG, '')).toEqual({ html: null, settled: true });
    expect(m.changes).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it('gives up on workers that break three times running, and not on ones that broke with an answer between them', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = message();
    m.draw(['const one = 1;', 'ts']);
    worker().failed();
    // The block it broke on is left plain, for this message and for others; the next goes to a new worker, which answers.
    expect(stands[0].stopped).toBe(true);
    expect(m.draw(['const one = 1;', 'ts'], [TS, 'ts'])).toEqual([escapeHtml('const one = 1;'), escapeHtml(TS)]);
    expect(message().draw(['const one = 1;', 'ts'])).toEqual([escapeHtml('const one = 1;')]);
    expect(posted.map((j) => j.text)).toEqual(['const one = 1;', TS]);
    expect(stands).toHaveLength(2);
    answer();
    expect(m.draw(['const one = 1;', 'ts'], [TS, 'ts'])).toEqual([escapeHtml('const one = 1;'), runHighlight(TS, 'ts')]);

    // Two more break, which makes three, but not in a row: workers are still made.
    for (const text of ['const two = 2;', 'const three = 3;']) {
      m.draw([text, 'ts']);
      worker().failed();
    }
    m.draw([LOG, '']);
    answer();
    expect(m.draw([LOG, ''])).toEqual([runHighlight(LOG, '')]);
    expect(warn).not.toHaveBeenCalled();

    // Three in a row, with no answer between them: no more workers.
    for (const text of ['const a = 1;', 'const b = 2;', 'const c = 3;']) {
      m.draw([text, 'ts']);
      worker().failed();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    const made = stands.length;
    expect(m.draw(['const d = 4;', 'ts'])).toEqual([escapeHtml('const d = 4;')]);
    expect(stands).toHaveLength(made);
    // What was coloured before stays coloured.
    expect(m.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
  });
  it('does not lose all colouring to one growing block that breaks the worker: its newer states are left plain with it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = message();
    m.draw(['breaks', 'ts']);
    worker().failed();
    for (const more of ['breaks it', 'breaks it again', 'breaks it again and again']) {
      expect(m.draw([more, 'ts'])).toEqual([more]);
      expect(m.hl.html(more, 'ts')).toEqual({ html: null, settled: true });
    }
    expect(posted).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    m.draw([TS, 'ts']);
    answer();
    expect(m.draw([TS, 'ts'])).toEqual([runHighlight(TS, 'ts')]);
  });
  it('leaves nothing waiting when the workers are given up: every block asked for is settled as plain', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = message();
    const other = message();
    for (const text of ['const a = 1;', 'const b = 2;']) {
      m.draw([text, 'ts']);
      worker().failed();
    }
    m.draw(['const c = 3;', 'ts']);
    other.draw(['const d = 4;', 'ts']);
    const before = other.changes;
    worker().failed();
    expect(other.changes).toBe(before + 1);
    expect(other.draw(['const d = 4;', 'ts'])).toEqual([escapeHtml('const d = 4;')]);
    expect(other.changes).toBe(before + 1);
  });
  it('does not listen to a worker it has stopped: what that one still reports changes nothing', () => {
    const m = message();
    m.draw(['slow one', '']);
    const stale = posted[0].id;
    vi.advanceTimersByTime(HIGHLIGHT_GIVE_UP_MS);
    m.draw(['slow one', ''], [TS, 'ts']);
    expect(stands).toHaveLength(2);
    // The stopped worker's error and its answers arrive late.
    stands[0].failed();
    stands[0].done({ id: stale, html: 'late' });
    stands[0].done({ id: posted[1].id, html: 'not from the worker that has it' });
    expect(stands[1].stopped).toBe(false);
    expect(m.hl.html(TS, 'ts').settled).toBe(false);
    answer();
    expect(m.draw(['slow one', ''], [TS, 'ts'])).toEqual([escapeHtml('slow one'), runHighlight(TS, 'ts')]);
    expect(stands).toHaveLength(2);
  });
  it('takes an answer only for the block the worker is on', () => {
    const m = message();
    m.draw([LOG, ''], [TS, 'ts']);
    const first = posted[0].id;
    answer();
    // The worker answers the first job a second time while it is on the next.
    worker().done({ id: first, html: 'again' });
    expect(m.hl.html(LOG, '').settled).toBe(false);
    answer();
    expect(m.draw([LOG, ''], [TS, 'ts'])).toEqual([runHighlight(LOG, ''), runHighlight(TS, 'ts')]);
  });
});

describe('what is kept', () => {
  const block = (i: number) => `const n${i} = ${i};\n${TS.repeat(60)}`;
  const fill = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      message().draw([block(i), 'ts']);
      answer();
    }
  };
  /** How many such blocks fit in what is kept. */
  const fits = Math.floor(HIGHLIGHT_KEPT_CHARS / (block(100).length + 3 + runHighlight(block(100), 'ts').length));
  it('forgets the blocks used longest ago, so that what it keeps stays bounded', () => {
    message().draw([TS, 'ts'], [LOG, '']);
    answer();
    answer();
    // Half of what fits; then TS is read again, and LOG is not; then as much as fits, none of it asked for again.
    const half = Math.floor(fits / 2);
    fill(0, half);
    posted = [];
    message().draw([TS, 'ts']);
    expect(posted).toHaveLength(0);
    fill(half, half + fits);
    const kept = highlightCacheStats();
    expect(kept.chars).toBeLessThanOrEqual(HIGHLIGHT_KEPT_CHARS);
    expect(kept.chars).toBeGreaterThan(HIGHLIGHT_KEPT_CHARS * 0.9);
    posted = [];
    // The newest is still there for a new message, and so is the one read again; the oldest block and the one never read again are not.
    message().draw([block(half + fits - 1), 'ts'], [TS, 'ts']);
    expect(posted).toHaveLength(0);
    message().draw([block(0), 'ts']);
    expect(posted.map((j) => j.text)).toEqual([block(0)]);
    answer();
    message().draw([LOG, '']);
    expect(posted.map((j) => j.text)).toEqual([block(0), LOG]);
  });
  it('keeps no more blocks than its limit, however small they are', () => {
    for (let i = 0; i < HIGHLIGHT_KEPT_BLOCKS + 100; i++) {
      message().draw([`n${i};`, 'ts']);
      answer();
    }
    expect(highlightCacheStats()).toMatchObject({ blocks: HIGHLIGHT_KEPT_BLOCKS });
  });
  it('lets a message keep its own blocks, however large: two that do not fit together are both coloured, and worked out once', () => {
    const huge = (c: string) => c.repeat(HIGHLIGHT_KEPT_CHARS);
    const m = message();
    m.draw(['first', 'ts'], ['second', 'ts']);
    answer(huge('2'));
    answer(huge('1'));
    // Only one of them is kept for other messages.
    expect(highlightCacheStats().blocks).toBe(1);
    for (let i = 0; i < 5; i++) {
      const [first, second] = m.draw(['first', 'ts'], ['second', 'ts']);
      expect(first.length + second.length).toBe(2 * HIGHLIGHT_KEPT_CHARS);
      expect(first[0] + second[0]).toBe('12');
    }
    expect(posted).toHaveLength(2);
    expect(m.changes).toBe(2);
  });
  it('lets go of a block the message no longer shows', () => {
    const m = message();
    m.draw(['first', 'ts']);
    answer('x'.repeat(HIGHLIGHT_KEPT_CHARS));
    m.draw(['first', 'ts']);
    // The message goes on to other text, and another block pushes the first out of what is kept.
    m.draw([TS, 'ts']);
    answer();
    m.draw([TS, 'ts']);
    posted = [];
    m.draw(['first', 'ts']);
    expect(posted).toHaveLength(1);
  });
});

describe('escapeHtml', () => {
  it('escapes what would be read as markup', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});
