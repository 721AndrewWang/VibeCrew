// Highlighted code for chat messages (web/src/highlight.ts): the same as highlight.js gives, and
// worked out once per block, since a streaming reply is drawn again with every piece that arrives.
import hljs from 'highlight.js/lib/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearHighlightCache, escapeHtml, HIGHLIGHT_KEPT_BLOCKS, HIGHLIGHT_KEPT_CHARS, highlightCacheStats, highlightCode } from '../../web/src/highlight';

const TS = 'export const answer: number = 42;\nfunction twice(n: number) {\n  return n * 2;\n}\n';
const LOG = '$ npm test\n PASS  tests/auth.test.ts (12 tests) 340ms\n';

let named: ReturnType<typeof vi.spyOn>;
let auto: ReturnType<typeof vi.spyOn>;
const calls = () => named.mock.calls.length + auto.mock.calls.length;

beforeEach(() => {
  clearHighlightCache();
  named = vi.spyOn(hljs, 'highlight');
  auto = vi.spyOn(hljs, 'highlightAuto');
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('highlightCode', () => {
  it('gives what highlight.js gives: by the language named, or guessed without one', () => {
    const ts = hljs.highlight(TS, { language: 'ts' }).value;
    const guessed = hljs.highlightAuto(LOG).value;
    vi.clearAllMocks();
    expect(highlightCode(TS, 'ts')).toBe(ts);
    expect(highlightCode(LOG, '')).toBe(guessed);
    // A language highlight.js does not know is guessed too.
    expect(highlightCode(LOG, 'no-such-language')).toBe(guessed);
    expect(named).toHaveBeenCalledTimes(1);
  });
  it('works a block out once, however often it is drawn', () => {
    const first = highlightCode(TS, 'ts');
    const guessed = highlightCode(LOG, '');
    expect(calls()).toBe(2);
    for (let i = 0; i < 50; i++) {
      expect(highlightCode(TS, 'ts')).toBe(first);
      expect(highlightCode(LOG, '')).toBe(guessed);
    }
    expect(calls()).toBe(2);
  });
  it('keeps the same text under two languages apart', () => {
    const asTs = highlightCode('let a = <b>1</b>', 'ts');
    const asXml = highlightCode('let a = <b>1</b>', 'xml');
    expect(asTs).not.toBe(asXml);
    expect(highlightCode('let a = <b>1</b>', 'ts')).toBe(asTs);
    expect(calls()).toBe(2);
  });
  it('keeps the finished blocks of a reply while one more block grows piece by piece', () => {
    // As a streaming reply does it: every draw asks for the finished blocks and for the growing one, a little longer.
    const growing = `${TS.repeat(40)}`;
    const done = highlightCode(TS, 'ts');
    const doneLog = highlightCode(LOG, '');
    vi.clearAllMocks();
    for (let end = 6; end <= growing.length; end += 6) {
      highlightCode(TS, 'ts');
      highlightCode(LOG, '');
      highlightCode(growing.slice(0, end), 'ts');
    }
    // Only the growing block was worked out: once per piece, and never the finished two again.
    expect(auto).not.toHaveBeenCalled();
    expect((named.mock.calls as unknown[][]).every((call) => call[0] !== TS)).toBe(true);
    expect(named).toHaveBeenCalledTimes(Math.floor(growing.length / 6));
    expect(highlightCode(TS, 'ts')).toBe(done);
    expect(highlightCode(LOG, '')).toBe(doneLog);
  });
  it('forgets the blocks used longest ago, so that what it keeps stays bounded', () => {
    highlightCode(TS, 'ts');
    // More text than it keeps (600 blocks of about 5 KB, and the HTML made of them), none asked for again.
    const block = (i: number) => `const n${i} = ${i};\n${TS.repeat(60)}`;
    for (let i = 0; i < 600; i++) highlightCode(block(i), 'ts');
    const kept = highlightCacheStats();
    expect(kept.chars).toBeLessThanOrEqual(HIGHLIGHT_KEPT_CHARS);
    expect(kept.chars).toBeGreaterThan(HIGHLIGHT_KEPT_CHARS / 2);
    vi.clearAllMocks();
    highlightCode(TS, 'ts');
    expect(named).toHaveBeenCalledTimes(1);
    // The newest is still there, the oldest of the 600 is not.
    highlightCode(block(599), 'ts');
    expect(named).toHaveBeenCalledTimes(1);
    highlightCode(block(0), 'ts');
    expect(named).toHaveBeenCalledTimes(2);
  });
  it('counts the HTML it keeps, not only the code: a growing block leaves no pile of its earlier states', () => {
    // One block of 20,000 characters arriving in pieces of 20: a thousand states, each kept with its HTML.
    const growing = TS.repeat(240).slice(0, 20_000);
    for (let end = 20; end <= growing.length; end += 20) highlightCode(growing.slice(0, end), 'ts');
    expect(highlightCacheStats().chars).toBeLessThanOrEqual(HIGHLIGHT_KEPT_CHARS);
  });
  it('keeps no more blocks than its limit, however small they are', () => {
    for (let i = 0; i < HIGHLIGHT_KEPT_BLOCKS + 100; i++) highlightCode(`n${i}`, 'ts');
    expect(highlightCacheStats()).toMatchObject({ blocks: HIGHLIGHT_KEPT_BLOCKS });
  });
  it('keeps the block just worked out even when it alone is over the limit', () => {
    named.mockReturnValueOnce({ value: 'x'.repeat(HIGHLIGHT_KEPT_CHARS + 1) } as ReturnType<typeof hljs.highlight>);
    const huge = highlightCode('huge', 'ts');
    expect(highlightCacheStats().blocks).toBe(1);
    expect(highlightCode('huge', 'ts')).toBe(huge);
    expect(named).toHaveBeenCalledTimes(1);
    // The next block takes its place.
    highlightCode(TS, 'ts');
    expect(highlightCacheStats().blocks).toBe(1);
    expect(highlightCacheStats().chars).toBeLessThan(10_000);
  });
  it('shows the code as plain text when highlight.js fails, and tries again next time', () => {
    named.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect(highlightCode('a < b && "c"', 'ts')).toBe('a &lt; b &amp;&amp; &quot;c&quot;');
    expect(highlightCode('a < b && "c"', 'ts')).toBe(hljs.highlight('a < b && "c"', { language: 'ts' }).value);
  });
});

describe('escapeHtml', () => {
  it('escapes what would be read as markup', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});
