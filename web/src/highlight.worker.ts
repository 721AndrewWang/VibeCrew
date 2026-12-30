// The worker that colours code blocks (see highlight.ts): it says once that it runs, then takes one
// job at a time and answers it by its id.
import type { HighlightJob, HighlightMessage } from './highlight';
import { runHighlight } from './highlightRun';

const send = (m: HighlightMessage) => self.postMessage(m);

self.onmessage = (e: MessageEvent<HighlightJob>) => {
  const { id, text, lang } = e.data;
  let html: string | null = null;
  try {
    html = runHighlight(text, lang);
  } catch {
    // The page shows the block as plain text.
  }
  send({ id, html });
};

send({ ready: true });
