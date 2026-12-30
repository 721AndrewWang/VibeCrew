// Code blocks of a chat message, highlighted. A reply that is being written is drawn again with
// every piece of text that arrives, and its finished code blocks are the same each time: guessing
// the language of every block again was half the cost of a draw. So a block's result is kept, by
// its text and language, and the blocks used longest ago are forgotten.
import hljs from 'highlight.js/lib/common';

/** How much is kept: the characters of the code and of the HTML made of it (about 8 MB of memory at most), and how many blocks. */
export const HIGHLIGHT_KEPT_CHARS = 4_000_000;
export const HIGHLIGHT_KEPT_BLOCKS = 500;

/** Insertion order is age: a block read again moves to the end. */
const cache = new Map<string, string>();
let chars = 0;

export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** What is kept right now, counted from the blocks themselves (for the tests). */
export function highlightCacheStats() {
  let kept = 0;
  for (const [key, html] of cache) kept += key.length + html.length;
  return { blocks: cache.size, chars: kept };
}

export function clearHighlightCache() {
  cache.clear();
  chars = 0;
}

/** The code as highlighted HTML: by `lang` when highlight.js knows it, guessed otherwise; plain text if highlighting fails. */
export function highlightCode(text: string, lang: string): string {
  const known = lang && hljs.getLanguage(lang) ? lang : '';
  const key = `${known}\n${text}`;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  let html: string;
  try {
    html = known ? hljs.highlight(text, { language: known }).value : hljs.highlightAuto(text).value;
  } catch {
    // Not kept: the next draw tries again.
    return escapeHtml(text);
  }
  cache.set(key, html);
  chars += key.length + html.length;
  for (const [old, kept] of cache) {
    if (chars <= HIGHLIGHT_KEPT_CHARS && cache.size <= HIGHLIGHT_KEPT_BLOCKS) break;
    // The one just added stays, however large.
    if (old === key) break;
    cache.delete(old);
    chars -= old.length + kept.length;
  }
  return html;
}
