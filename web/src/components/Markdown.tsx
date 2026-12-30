import DOMPurify from 'dompurify';
import { Marked, type Tokens } from 'marked';
import { type KeyboardEvent, type MouseEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type CodeBlock, escapeHtml, Highlights } from '../highlight';
import { tr } from '../i18n';
import { type FileRef, parseFileHref, parseFileRef } from '../peek';
import { useKnownFiles } from '../projectFiles';
import { openFileInEditor } from '../store';
import { copyText } from '../utils';
import { CodePeek } from './CodePeek';

/**
 * The attribute that marks a code block whose colours are not final yet, with the block's place
 * among the code blocks of its draw. A message is drawn with its code plain, and the colours are
 * put into the marked blocks afterwards (colour, below): they come from a worker, some of them
 * later, and then only the block they belong to changes. The name is made up anew with every page,
 * so that a message cannot write the mark itself and have another block's colours put into it.
 */
const MARK = `data-code-${Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) => n.toString(36)).join('')}`;

/** The code blocks of the message being rendered, in order (set by render for the time of one parse). */
let drawing: CodeBlock[] | null = null;

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code(token: Tokens.Code) {
      const lang = (token.lang || '').trim().split(/\s+/)[0];
      const mark = drawing ? ` ${MARK}="${drawing.push({ text: token.text, lang }) - 1}"` : '';
      return `<div class="code-block"><div class="code-head"><span>${escapeHtml(lang || tr('code'))}</span><button class="code-copy" type="button">${tr('Copy')}</button></div><pre><code class="hljs"${mark}>${escapeHtml(token.text)}</code></pre></div>`;
    },
    link(token: Tokens.Link) {
      const text = this.parser.parseInline(token.tokens);
      // The target as written, too: the sanitizer drops addresses it can't place ("a.ts:12"), and those may name a file.
      return `<a href="${escapeHtml(token.href)}" data-href="${escapeHtml(token.href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
    },
  },
});

/** What in a rendered message names a project file: inline code that reads as a path, and links to files. */
const REFS = 'code.code-path, a.file-link';

/** The file an element marked by REFS names. */
function refOf(el: Element, root?: string): FileRef | null {
  return el.tagName === 'A' ? parseFileHref(el.getAttribute('data-href') || '', root) : parseFileRef(el.textContent || '', root);
}

function sameRef(a: FileRef, b: FileRef): boolean {
  return a.path === b.path && a.line === b.line && a.endLine === b.endLine;
}

/** The references under `within` that name just what `ref` names, in order. */
function alike(within: ParentNode, ref: FileRef, root?: string): Element[] {
  return [...within.querySelectorAll(REFS)].filter((el) => {
    const r = refOf(el, root);
    return !!r && sameRef(r, ref);
  });
}

/**
 * Makes `want` the children of `el`, keeping from the start every child that is already what is
 * wanted in its place, and replacing from the first one that differs. A reply being written mostly
 * changes at its end: the blocks before that are not taken out and drawn again with every piece of
 * text (a quarter of a draw's cost, growing with the message; the text is still parsed and compared
 * whole each time), and a selection or the keyboard in them stays. `host` is never taken out of
 * the page while it is wanted.
 */
function place(el: HTMLElement, want: Node[], host: HTMLElement) {
  let kept = 0;
  let cur = el.firstChild;
  while (cur && kept < want.length && (cur === want[kept] || (cur !== host && want[kept] !== host && cur.isEqualNode(want[kept])))) {
    cur = cur.nextSibling;
    kept++;
  }
  const rest = want.slice(kept);
  const at = rest.indexOf(host);
  for (let n = cur; n; ) {
    const next = n.nextSibling;
    if (at < 0 || n !== host) n.remove();
    n = next;
  }
  if (at < 0) return el.append(...rest);
  if (host.parentNode !== el) el.append(host);
  host.before(...rest.slice(0, at));
  host.after(...rest.slice(at + 1));
}

/**
 * Puts the colours into the marked code blocks under `root`, as far as they are known by now: all
 * of them, or just `only`. A block whose colours are final loses its mark.
 */
function colour(root: ParentNode, blocks: CodeBlock[], code: Highlights, only?: CodeBlock) {
  for (const el of root.querySelectorAll(`code[${MARK}]`)) {
    const block = blocks[Number(el.getAttribute(MARK))];
    if (!block || (only && block !== only)) continue;
    const { html, settled } = code.html(block.text, block.lang);
    if (html !== null) el.innerHTML = html;
    // Plain for good: also where it was coloured in part until now.
    else if (settled && el.firstElementChild) el.textContent = block.text;
    if (settled) el.removeAttribute(MARK);
  }
}

/** Marks an element as a reference to a file: something to press, which opens a peek. */
function markRef(el: Element, cls: string) {
  el.classList.add(cls);
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-expanded', 'false');
  el.setAttribute('title', tr('Peek at the file (Ctrl+click opens it in the editor)'));
}

interface Files {
  /** The project folder, so absolute paths inside it read as project files. */
  root?: string;
  /** The project's files, when known. */
  known: Set<string> | null;
}

/** A message as HTML, its code plain and marked, and its code blocks in order. `files`: set when the message belongs to a project, whose files it may then name. */
function render(text: string, names: string[], files: Files | null): { html: string; blocks: CodeBlock[] } {
  const blocks: CodeBlock[] = [];
  let raw: string;
  drawing = blocks;
  try {
    raw = md.parse(text, { async: false }) as string;
  } finally {
    drawing = null;
  }
  const clean = DOMPurify.sanitize(raw, { ADD_ATTR: ['target'] });
  // (A message's own HTML may carry the classes that mark a reference: then it is gone through as well, and they are taken off.)
  if (!names.length && !/<code|<a |code-path|file-link|peeking/.test(clean)) return { html: clean, blocks };
  const tpl = document.createElement('template');
  tpl.innerHTML = clean;
  for (const el of tpl.content.querySelectorAll('.code-path, .file-link, .peeking')) el.classList.remove('code-path', 'file-link', 'peeking');
  // Inline code that reads as a file path opens a peek at the file.
  if (files)
    tpl.content.querySelectorAll('code').forEach((c) => {
      if (c.closest('pre, a')) return;
      const ref = parseFileRef(c.textContent || '', files.root);
      if (!ref) return;
      // A bare name with no place in it ("console.log", "v1.2.3") is a file only if the project has it.
      if (!ref.line && !ref.path.includes('/') && !files.known?.has(ref.path)) return;
      markRef(c, 'code-path');
    });
  // So does a link to a file. In a chat a relative link can only mean one: as a web address it leads nowhere.
  tpl.content.querySelectorAll('a[data-href]').forEach((a) => {
    if (files && parseFileHref(a.getAttribute('data-href') || '', files.root)) {
      for (const attr of ['href', 'target', 'rel']) a.removeAttribute(attr);
      markRef(a, 'file-link');
    } else a.removeAttribute('data-href');
  });
  if (names.length) {
    const re = new RegExp(`@(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}|all|everyone)(?![A-Za-z0-9_-])`, 'gi');
    const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) {
      const n = walker.currentNode as Text;
      if (n.parentElement?.closest('code, pre, a')) continue;
      if (re.test(n.data)) nodes.push(n);
      re.lastIndex = 0;
    }
    for (const n of nodes) {
      const frag = document.createDocumentFragment();
      let last = 0;
      for (const m of n.data.matchAll(re)) {
        frag.append(n.data.slice(last, m.index));
        const span = document.createElement('span');
        span.className = 'mention';
        span.textContent = m[0];
        frag.append(span);
        last = m.index! + m[0].length;
      }
      frag.append(n.data.slice(last));
      n.replaceWith(frag);
    }
  }
  return { html: tpl.innerHTML, blocks };
}

export const Markdown = memo(function Markdown({
  text,
  names = [],
  projectId,
  root,
  className,
}: {
  text: string;
  names?: string[];
  /** The project the message is about: files it names open as a peek. */
  projectId?: string | null;
  /** That project's folder, so absolute paths inside it read as project files. */
  root?: string;
  className?: string;
}) {
  const known = useKnownFiles(projectId);
  // biome-ignore lint/correctness/useExhaustiveDependencies: names is a fresh array each render; its contents are the key
  const drawn = useMemo(() => render(text, names, projectId ? { root, known } : null), [text, names.join('|'), projectId, root, known]);
  const box = useRef<HTMLDivElement>(null);
  // The code blocks of the draw that is in the page, and their colours: one that arrives later is put into its block there and then.
  const shown = useRef<CodeBlock[]>([]);
  const [code] = useState(
    () =>
      new Highlights(
        (block) => box.current && colour(box.current, shown.current, code, block),
        (html) => DOMPurify.sanitize(html),
      ),
  );
  useEffect(() => () => code.dispose(), [code]);
  // The open peek: what it names, and which of the message's references to just that it hangs below
  // (a count among equals, since references before it may come and go as the project's files do).
  const [peek, setPeek] = useState<{ nth: number; ref: FileRef } | null>(null);
  // Where the peek is drawn: a node of our own among the message's blocks, below the reference's.
  const [host] = useState(() => {
    const d = document.createElement('div');
    d.className = 'peek-host';
    return d;
  });

  // The message's nodes, put in place by hand rather than as innerHTML: its text changes while a
  // reply is being written, and an open peek must stay in the page through that (taken out and put
  // back, it would lose its scroll position and the keyboard). The new blocks go around the host,
  // and the blocks that have not changed stay where they are (place).
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = drawn.html;
    colour(tpl.content, drawn.blocks, code);
    let block: Element | null = null;
    if (peek) {
      const ref = alike(tpl.content, peek.ref, root)[peek.nth];
      if (ref) {
        ref.classList.add('peeking');
        ref.setAttribute('aria-expanded', 'true');
        for (block = ref; block.parentElement; block = block.parentElement);
      } else setPeek(null); // The reference is gone from the text: so is its peek.
    }
    const nodes: Node[] = [...tpl.content.childNodes];
    if (block) nodes.splice(nodes.indexOf(block) + 1, 0, host);
    place(el, nodes, host);
    shown.current = drawn.blocks;
    code.show(drawn.blocks);
  }, [drawn, peek, host, root, code]);

  const closePeek = () => {
    setPeek(null);
    // The keyboard goes back to the reference, once it is drawn again without its peek.
    requestAnimationFrame(() => peek && box.current && (alike(box.current, peek.ref, root)[peek.nth] as HTMLElement | undefined)?.focus({ preventScroll: true }));
  };

  /** A reference was pressed: its peek opens or closes; with Ctrl/Cmd the file opens in the editor. */
  const onRef = (el: Element, direct: boolean) => {
    const ref = refOf(el, root);
    if (!ref || !box.current || !projectId) return;
    if (direct) return openFileInEditor(projectId, ref.path, ref.line);
    const nth = alike(box.current, ref, root).indexOf(el);
    if (peek && peek.nth === nth && sameRef(peek.ref, ref)) closePeek();
    else setPeek({ nth, ref });
  };

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (host.contains(t)) return;
    if (t.classList.contains('code-copy')) {
      const code = t.closest('.code-block')?.querySelector('code')?.textContent || '';
      void copyText(code).then(() => {
        t.textContent = tr('Copied');
        setTimeout(() => (t.textContent = tr('Copy')), 1200);
      });
      return;
    }
    const ref = t.closest(REFS);
    if (ref) onRef(ref, e.ctrlKey || e.metaKey);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if ((e.key !== 'Enter' && e.key !== ' ') || host.contains(t) || !t.matches(REFS)) return;
    e.preventDefault();
    onRef(t, e.ctrlKey || e.metaKey);
  };
  return (
    <>
      <div className={className ? `md ${className}` : 'md'} ref={box} onClick={onClick} onKeyDown={onKeyDown} />
      {peek &&
        projectId &&
        createPortal(<CodePeek key={`${projectId}:${peek.ref.path}`} projectId={projectId} path={peek.ref.path} line={peek.ref.line} endLine={peek.ref.endLine} onClose={closePeek} />, host)}
    </>
  );
});
