import { Compartment, EditorState, Prec } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { Decoration, EditorView } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { ArrowUpRight, Check, FileCode2, TriangleAlert, X } from 'lucide-react';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api } from '../api';
import type { Located } from '../peek';
import { openFileInEditor, useStore } from '../store';
import { cx } from '../utils';
import { baseTheme, languageFor, lightTheme } from './computer/CodeEditor';
import { useDarkMode } from './computer/theme';

/** At most this often does a peek read its file again while the project's files keep changing. */
const REFRESH_MS = 400;
/** A longer range is marked up to here: a line decoration each, for lines nobody scrolls through. */
const MAX_MARKED = 2000;

type Doc = { content: string } | { problem: string; missing?: boolean };

const peekTheme = Prec.highest(
  EditorView.theme({
    '&': { height: 'auto', maxHeight: 'inherit', backgroundColor: 'transparent' },
    '.cm-scroller': { maxHeight: 'inherit', overflow: 'auto' },
    '.cm-gutters': { backgroundColor: 'transparent' },
    // Nothing is being edited: the only line that stands out is the one pointed at.
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
    '.cm-peek-line': { backgroundColor: 'var(--peek-line)' },
    '.cm-content': { cursor: 'text' },
  }),
);

function marks(state: EditorState, line?: number, endLine?: number) {
  if (!line || line > state.doc.lines) return Decoration.none;
  const last = Math.min(endLine || line, state.doc.lines, line + MAX_MARKED - 1);
  const deco = Decoration.line({ class: 'cm-peek-line' });
  const out = [];
  for (let n = line; n <= last; n++) out.push(deco.range(state.doc.line(n).from));
  return Decoration.set(out);
}

/**
 * A look at a project file where it is spoken of, like an editor's peek view: the file as it is on
 * disk right now, read only, at the line in question, kept current as the file changes. What a bot
 * says about code can be checked against the code itself without leaving the chat.
 *
 * `locate` finds the place from the file's text (a tool call's edit) and may add a verdict: whether
 * the file still shows that edit.
 */
export function CodePeek({
  projectId,
  path,
  line,
  endLine,
  locate,
  onClose,
}: {
  projectId: string;
  path: string;
  line?: number;
  endLine?: number;
  locate?: (content: string) => Located;
  onClose: () => void;
}) {
  const filesVersion = useStore((s) => s.filesVersion[projectId] || 0);
  const [doc, setDoc] = useState<Doc | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const theme = useRef(new Compartment());
  const marked = useRef(new Compartment());
  const dark = useDarkMode();

  // The file, read now and again whenever the project's files change (not more often than REFRESH_MS).
  const lastRead = useRef(0);
  const reads = useRef(0);
  // Set from a change that may concern this file until the read it calls for has begun.
  const due = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: filesVersion is the signal to read again
  useEffect(() => {
    // A change to other files is none of this peek's business.
    const changed = useStore.getState().lastChanged[projectId];
    if (changed?.length && !changed.some((p) => p === path || path.startsWith(`${p}/`))) {
      if (!due.current) return;
    } else due.current = true;
    const timer = setTimeout(
      () => {
        due.current = false;
        lastRead.current = Date.now();
        const n = ++reads.current;
        api.file(projectId, path).then(
          (f) => {
            if (n !== reads.current) return;
            if (f.content !== undefined) setDoc({ content: f.content });
            else setDoc({ problem: f.tooLarge ? 'This file is too large to show here.' : 'This is not a text file.' });
          },
          (e) => {
            if (n !== reads.current) return;
            const missing = e instanceof ApiError && e.status === 404;
            setDoc({ problem: missing ? 'There is no such file in the project.' : (e as Error).message || "Couldn't read the file.", missing });
          },
        );
      },
      Math.max(0, lastRead.current + REFRESH_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [projectId, path, filesVersion]);
  // A read still on its way when the peek closes is dropped. (One peek shows one file: callers key it by project and path.)
  useEffect(
    () => () => {
      reads.current++;
    },
    [],
  );

  const content = doc && 'content' in doc ? doc.content : null;
  const found = useMemo(() => (content !== null && locate ? locate(content) : null), [content, locate]);
  const at = found?.line ?? line;
  const atEnd = found?.line ? found.endLine : endLine;
  // Lines as a person counts them: the line break ending the last line starts no new one.
  const total = useMemo(() => (content ? content.replace(/(\r\n?|\n)$/, '').split(/\r\n?|\n/).length : 0), [content]);
  const beyond = !!at && content !== null && at > total;

  const open = (toLine = at) => openFileInEditor(projectId, path, toLine && !beyond ? toLine : undefined);
  const openRef = useRef(open);
  openRef.current = open;

  const hasText = content !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: one editor per file, made once its text is here; later text, marks and theme are applied below
  useEffect(() => {
    if (!hasText || !host.current) return;
    const state = EditorState.create({
      doc: content!,
      extensions: [
        basicSetup,
        languageFor(path),
        baseTheme,
        theme.current.of(dark ? oneDark : lightTheme),
        peekTheme,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        marked.current.of([]),
        // As in an editor's peek: a double click goes to that line in the real editor.
        EditorView.domEventHandlers({
          dblclick(e, v) {
            const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos === null) return false;
            openRef.current(v.state.doc.lineAt(pos).number);
            return true;
          },
        }),
      ],
    });
    const v = new EditorView({ state, parent: host.current });
    // Nothing in a read-only editor takes the keyboard: its scroller does, so the keys can scroll it.
    v.scrollDOM.tabIndex = 0;
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
  }, [path, hasText]);

  // The file changed on disk: the new text, at the scroll position the reader had.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hasText says the editor exists
  useEffect(() => {
    const v = view.current;
    if (!v || content === null) return;
    const cur = v.state.doc.toString();
    if (cur === content) return;
    const top = v.scrollDOM.scrollTop;
    v.dispatch({ changes: { from: 0, to: cur.length, insert: content } });
    v.requestMeasure({
      read: () => null,
      write: () => {
        v.scrollDOM.scrollTop = top;
      },
    });
  }, [content, hasText]);

  // The lines in question, marked.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hasText says the editor exists; new text needs its marks made again
  useEffect(() => {
    const v = view.current;
    if (v) v.dispatch({ effects: marked.current.reconfigure(EditorView.decorations.of(marks(v.state, at, atEnd))) });
  }, [at, atEnd, hasText, content]);

  // And brought to the middle, when the peek opens and when the place moves; not each time the file
  // changes, which would pull a reader back from wherever they scrolled to. Only the peek's own
  // scroller moves: the chat around it stays where it is.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hasText says the editor exists
  useEffect(() => {
    const v = view.current;
    if (!v || !at) return;
    const target = Math.min(at, v.state.doc.lines);
    v.requestMeasure({
      read: () => {
        const block = v.lineBlockAt(v.state.doc.line(target).from);
        return block.top - (v.scrollDOM.clientHeight - block.height) / 2;
      },
      write: (top) => {
        v.scrollDOM.scrollTop = Math.max(0, top);
      },
    });
  }, [at, atEnd, hasText]);

  useEffect(() => {
    view.current?.dispatch({ effects: theme.current.reconfigure(dark ? oneDark : lightTheme) });
  }, [dark]);

  // Keys go to the peek once it opens: Escape closes it.
  useEffect(() => box.current?.focus({ preventScroll: true }), []);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    onClose();
  };

  const slash = path.lastIndexOf('/');
  const place =
    content === null ? '' : !at ? `${total} line${total === 1 ? '' : 's'}` : atEnd && atEnd > at && !beyond ? `Lines ${at}–${Math.min(atEnd, total)} of ${total}` : `Line ${at} of ${total}`;
  const problem = doc && 'problem' in doc ? doc : null;
  return (
    <div className={cx('code-peek', problem && 'problem')} data-path={path} ref={box} tabIndex={-1} onKeyDown={onKeyDown} role="region" aria-label={`Peek at ${path}`}>
      <div className="peek-head">
        <button type="button" className="peek-title" title={`Open ${path} in the editor`} onClick={() => open()} disabled={!!problem?.missing}>
          <FileCode2 size={13} />
          <span className="peek-name">{path.slice(slash + 1)}</span>
          {slash > 0 && <span className="peek-dir">{path.slice(0, slash)}</span>}
        </button>
        {place && (
          <span className="peek-place" title="Read from the project folder just now. It follows the file as it changes.">
            {place}
          </span>
        )}
        {found?.verdict === 'match' && (
          <span className="peek-verdict match" title="Right now the file on disk has this change's new text, and not the text it replaced.">
            <Check size={12} /> In the file now
          </span>
        )}
        {found?.verdict === 'differs' && (
          <span className="peek-verdict differs" title="Right now the file on disk lacks this change's new text, or still has the text it replaced: it was changed again, undone, or never made.">
            <TriangleAlert size={12} /> Not in the file now
          </span>
        )}
        <span className="peek-actions">
          {!problem?.missing && (
            <button type="button" className="icon-btn sm" title="Open in editor" aria-label="Open in editor" onClick={() => open()}>
              <ArrowUpRight size={14} />
            </button>
          )}
          <button type="button" className="icon-btn sm" title="Close (Esc)" aria-label="Close peek" onClick={onClose}>
            <X size={14} />
          </button>
        </span>
      </div>
      {doc === null && <div className="peek-note">Reading the file…</div>}
      {problem && (
        <div className="peek-note warn">
          <TriangleAlert size={13} /> {problem.problem}
        </div>
      )}
      {beyond && (
        <div className="peek-note warn">
          <TriangleAlert size={13} /> There is no line {at}: the file has {total} line{total === 1 ? '' : 's'}.
        </div>
      )}
      <div className="peek-body" ref={host} hidden={content === null} />
    </div>
  );
}
