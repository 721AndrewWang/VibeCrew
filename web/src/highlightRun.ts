// highlight.js itself. It runs for as long as the text makes it run, and nothing can stop it: so it
// is only ever called in the worker (highlight.worker.ts), never where the page is drawn.
import hljs from 'highlight.js/lib/common';

/** The code as coloured HTML: by `lang` when highlight.js knows the language, guessed otherwise. Throws when highlight.js does. */
export function runHighlight(text: string, lang: string): string {
  return lang && hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang }).value : hljs.highlightAuto(text).value;
}
