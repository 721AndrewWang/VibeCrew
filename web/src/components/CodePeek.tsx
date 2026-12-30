import { Compartment, EditorState, Prec } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { Decoration, EditorView, lineNumbers } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { ArrowUpRight, Check, FileCode2, TriangleAlert, X } from 'lucide-react';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api } from '../api';
import { fromServer, tr, trn } from '../i18n';
import { type Located, windowOf } from '../peek';
import { openFileInEditor, useStore } from '../store';
import { cx, fmtBytes, plural } from '../utils';
import { baseTheme, languageFor, lightTheme } from './computer/CodeEditor';
import { useDarkMode } from './computer/theme';

/** At most this often does a peek read its file again while the project's files keep changing; a large file less often, by its size. */
const REFRESH_MS = 400;
const REFRESH_PER_MB = 400;
/** This often a peek asks whether its file changed: Crew doesn't watch every folder (node_modules, dist…). */
const ASK_MS = 2000;
/** A longer range is marked up to here: a line decoration each, for lines nobody scrolls through. */
const MAX_MARKED = 2000;
/** Files a peek shows as the picture they are. */
const IMAGE_RE = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;

type Doc = { content: string } | { image: string } | { problem: string; missing?: boolean };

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

/** Marks for the editor's own lines `line`..`endLine` (the shown text's, not the file's). */
function marks(state: EditorState, line?: number, endLine?: number) {
  if (!line || line < 1 || line > state.doc.lines) return Decoration.none;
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
  const numbers = useRef(new Compartment());
  const dark = useDarkMode();

  // The file, read now and again whenever it changes (not more often than REFRESH_MS). Two things
  // say it changed: the watcher's news of the project's files, and, for what the watcher doesn't
  // watch, the file's own stamp, asked for every ASK_MS.
  const lastRead = useRef(0);
  const reads = useRef(0);
  // Reading a 20 MB file takes Crew and the page a moment each time: such a file is read again after seconds, not at once.
  const lastSize = useRef(0);
  // Set from a change that may concern this file until the read it calls for has begun.
  const due = useRef(true);
  // The stamp of the file as last read, or as last seen to have changed (each state is read once).
  const seen = useRef<string | null | undefined>(undefined);
  const [asked, setAsked] = useState(0);
  const inView = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: filesVersion and asked are the signals to read again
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
        api.peekFile(projectId, path).then(
          (f) => {
            if (n !== reads.current) return;
            seen.current = f.stamp ?? null;
            lastSize.current = f.size;
            if (f.content !== undefined) setDoc({ content: f.content });
            else if (f.binary && IMAGE_RE.test(path)) setDoc({ image: `${api.rawUrl(projectId, path)}&v=${encodeURIComponent(f.stamp ?? '')}` });
            else if (f.tooLarge) setDoc({ problem: tr('This file is too large to show here ({size}).', { size: fmtBytes(f.size) }) });
            else setDoc({ problem: tr('This is not a text file ({size}): there is nothing to read here. Open it in the editor for what Crew can show of it.', { size: fmtBytes(f.size) }) });
          },
          (e) => {
            if (n !== reads.current) return;
            const missing = e instanceof ApiError && e.status === 404;
            if (missing) seen.current = null;
            setDoc({ problem: missing ? tr('There is no such file in the project.') : fromServer((e as Error).message) || tr("Couldn't read the file."), missing });
          },
        );
      },
      Math.max(0, lastRead.current + Math.max(REFRESH_MS, (lastSize.current / 1024 / 1024) * REFRESH_PER_MB) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [projectId, path, filesVersion, asked]);
  useEffect(() => {
    const timer = setInterval(() => {
      // Nobody is looking, or the first read is still to come.
      if (document.hidden || !inView.current || seen.current === undefined) return;
      api.fileStamp(projectId, path).then(
        ({ stamp }) => {
          if (stamp === seen.current) return;
          seen.current = stamp;
          due.current = true;
          setAsked((n) => n + 1);
        },
        () => {
          /* Crew is not answering: the next time will tell */
        },
      );
    }, ASK_MS);
    // A peek scrolled out of sight asks nothing; it asks again once it is back.
    const watcher = new IntersectionObserver(([e]) => {
      inView.current = e.isIntersecting;
    });
    if (box.current) watcher.observe(box.current);
    // A read still on its way when the peek closes is dropped. (One peek shows one file: callers key it by project and path.)
    return () => {
      clearInterval(timer);
      watcher.disconnect();
      reads.current++;
    };
  }, [projectId, path]);

  const content = doc && 'content' in doc ? doc.content : null;
  const found = useMemo(() => (content !== null && locate ? locate(content) : null), [content, locate]);
  const at = found?.line ?? line;
  const atEnd = found?.line ? found.endLine : endLine;
  // What is shown: the file, or for a very long one the lines around the place.
  const shown = useMemo(() => (content === null ? null : windowOf(content, at, atEnd)), [content, at, atEnd]);
  const total = shown?.total ?? 0;
  const beyond = !!at && content !== null && at > total;
  // The editor's line n is the file's line n + skipped.
  const skipped = (shown?.first ?? 1) - 1;
  const skippedRef = useRef(skipped);
  skippedRef.current = skipped;

  const open = (toLine = at) => openFileInEditor(projectId, path, toLine && !beyond ? toLine : undefined);
  const openRef = useRef(open);
  openRef.current = open;

  const hasText = content !== null;
  const text = shown?.text ?? '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: one editor per file, made once its text is here; later text, marks, numbers and theme are applied below
  useEffect(() => {
    if (!hasText || !host.current) return;
    const state = EditorState.create({
      doc: text,
      extensions: [
        basicSetup,
        languageFor(path),
        baseTheme,
        theme.current.of(dark ? oneDark : lightTheme),
        peekTheme,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        marked.current.of([]),
        numbers.current.of([]),
        // As in an editor's peek: a double click goes to that line in the real editor.
        EditorView.domEventHandlers({
          dblclick(e, v) {
            const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos === null) return false;
            openRef.current(v.state.doc.lineAt(pos).number + skippedRef.current);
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
  useEffect(() => {
    const v = view.current;
    if (!v || !hasText) return;
    const cur = v.state.doc.toString();
    if (cur === text) return;
    const top = v.scrollDOM.scrollTop;
    v.dispatch({ changes: { from: 0, to: cur.length, insert: text } });
    v.requestMeasure({
      read: () => null,
      write: () => {
        v.scrollDOM.scrollTop = top;
      },
    });
  }, [text, hasText]);

  // The lines in question, marked, and every line under the number it has in the file.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hasText says the editor exists; new text needs its marks made again
  useEffect(() => {
    const v = view.current;
    if (!v) return;
    v.dispatch({
      effects: [
        marked.current.reconfigure(EditorView.decorations.of(marks(v.state, at && at - skipped, atEnd && atEnd - skipped))),
        numbers.current.reconfigure(lineNumbers({ formatNumber: (n) => String(n + skipped) })),
      ],
    });
  }, [at, atEnd, skipped, hasText, text]);

  // And brought to the middle, when the peek opens and when the place moves; not each time the file
  // changes, which would pull a reader back from wherever they scrolled to. Only the peek's own
  // scroller moves: the chat around it stays where it is.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hasText says the editor exists
  useEffect(() => {
    const v = view.current;
    if (!v || !at) return;
    const target = Math.max(1, Math.min(at - skipped, v.state.doc.lines));
    v.requestMeasure({
      read: () => {
        const block = v.lineBlockAt(v.state.doc.line(target).from);
        return block.top - (v.scrollDOM.clientHeight - block.height) / 2;
      },
      write: (top) => {
        v.scrollDOM.scrollTop = Math.max(0, top);
      },
    });
  }, [at, atEnd, skipped, hasText]);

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
    content === null
      ? ''
      : !at
        ? plural(total, 'line')
        : atEnd && atEnd > at && !beyond
          ? tr('Lines {from}–{to} of {total}', { from: at, to: Math.min(atEnd, total), total })
          : tr('Line {line} of {total}', { line: at, total });
  const problem = doc && 'problem' in doc ? doc : null;
  const image = doc && 'image' in doc ? doc.image : null;
  return (
    <div className={cx('code-peek', problem && 'problem')} data-path={path} ref={box} tabIndex={-1} onKeyDown={onKeyDown} role="region" aria-label={tr('Peek at {path}', { path })}>
      <div className="peek-head">
        <button type="button" className="peek-title" title={tr('Open {path} in the editor', { path })} onClick={() => open()} disabled={!!problem?.missing}>
          <FileCode2 size={13} />
          <span className="peek-name">{path.slice(slash + 1)}</span>
          {slash > 0 && <span className="peek-dir">{path.slice(0, slash)}</span>}
        </button>
        {place && (
          <span className="peek-place" title={tr('Read from the project folder just now. It follows the file as it changes.')}>
            {place}
          </span>
        )}
        {found?.verdict === 'match' && (
          <span className="peek-verdict match" title={tr("Right now the file on disk has this change's new text, and not the text it replaced.")}>
            <Check size={12} /> {tr('In the file now')}
          </span>
        )}
        {found?.verdict === 'differs' && (
          <span className="peek-verdict differs" title={tr("Right now the file on disk lacks this change's new text, or still has the text it replaced: it was changed again, undone, or never made.")}>
            <TriangleAlert size={12} /> {tr('Not in the file now')}
          </span>
        )}
        <span className="peek-actions">
          {!problem?.missing && (
            <button type="button" className="icon-btn sm" title={tr('Open in editor')} aria-label={tr('Open in editor')} onClick={() => open()}>
              <ArrowUpRight size={14} />
            </button>
          )}
          <button type="button" className="icon-btn sm" title={tr('Close (Esc)')} aria-label={tr('Close peek')} onClick={onClose}>
            <X size={14} />
          </button>
        </span>
      </div>
      {doc === null && <div className="peek-note">{tr('Reading the file…')}</div>}
      {problem && (
        <div className="peek-note warn">
          <TriangleAlert size={13} /> {problem.problem}
        </div>
      )}
      {beyond && (
        <div className="peek-note warn">
          <TriangleAlert size={13} /> {trn(total, 'There is no line {line}: the file has 1 line.', 'There is no line {line}: the file has {n} lines.', { line: at })}
        </div>
      )}
      {shown?.partial && (
        <div className="peek-note">
          {tr('A long file: lines {from}–{to} of {total} are shown here.', {
            from: shown.first.toLocaleString('en-US'),
            to: (shown.first + text.split('\n').length - 1).toLocaleString('en-US'),
            total: total.toLocaleString('en-US'),
          })}
        </div>
      )}
      {shown?.cut && <div className="peek-note">{tr('Very long lines are cut short here.')}</div>}
      {image && (
        <div className="peek-image">
          <img src={image} alt={path} />
        </div>
      )}
      <div className="peek-body" ref={host} hidden={content === null} />
    </div>
  );
}
