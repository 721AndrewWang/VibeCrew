import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { Compartment, EditorSelection, EditorState, type Extension } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { EditorView, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { useEffect, useRef } from 'react';
import { tr } from '../../i18n';
import { useDarkMode } from './theme';

export function languageFor(path: string): Extension {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'html':
    case 'htm':
    case 'vue':
    case 'svelte':
    case 'astro':
      return html();
    case 'css':
    case 'scss':
    case 'less':
      return css();
    case 'js':
    case 'mjs':
    case 'cjs':
      return javascript();
    case 'jsx':
      return javascript({ jsx: true });
    case 'ts':
    case 'mts':
      return javascript({ typescript: true });
    case 'tsx':
      return javascript({ typescript: true, jsx: true });
    case 'json':
    case 'webmanifest':
      return json();
    case 'md':
    case 'mdx':
      return markdown();
    default:
      return [];
  }
}

export const baseTheme = EditorView.theme({
  '&': { height: '100%', fontSize: '12.5px' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6' },
  '.cm-gutters': { border: 'none' },
});

export const lightTheme = EditorView.theme({
  '&': { backgroundColor: 'var(--bg-elev)' },
  '.cm-gutters': { backgroundColor: 'var(--bg-elev)', color: 'var(--text-3)' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'rgba(10,132,255,0.06)' },
});

/** The words of CodeMirror's own search box (Ctrl/⌘+F) and "go to line". */
const phrases = EditorState.phrases.of({
  Find: tr('Find'),
  Replace: tr('Replace'),
  next: tr('next'),
  previous: tr('previous'),
  all: tr('all'),
  'match case': tr('match case'),
  regexp: tr('regexp'),
  'by word': tr('by word'),
  replace: tr('replace'),
  'replace all': tr('replace all'),
  close: tr('close'),
  'Go to line': tr('Go to line'),
  go: tr('go'),
  'current match': tr('current match'),
  'on line': tr('on line'),
  'replaced $ matches': tr('replaced $ matches'),
  'replaced match on line $': tr('replaced match on line $'),
  'folded code': tr('folded code'),
  unfold: tr('unfold'),
  'Fold line': tr('Fold line'),
  'Unfold line': tr('Unfold line'),
  'Selection deleted': tr('Selection deleted'),
  'Control character': tr('Control character'),
});

/**
 * A CodeMirror editor. `value` replaces the document only when it changes from outside. `goto`
 * selects a line and scrolls it into view, once per nonce, as soon as the document has that line.
 */
export function CodeEditor({
  path,
  value,
  onChange,
  onSave,
  goto,
  onGoto,
}: {
  path: string;
  value: string;
  onChange: (v: string) => void;
  onSave: () => void;
  goto?: { line: number; nonce: number };
  /** Called once the line is shown, so the request isn't made again when the file is next opened. */
  onGoto?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const themeComp = useRef(new Compartment());
  const cb = useRef({ onChange, onSave, onGoto });
  cb.current = { onChange, onSave, onGoto };
  const dark = useDarkMode();

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new editor per file; later edits to value and theme are applied separately
  useEffect(() => {
    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        phrases,
        languageFor(path),
        baseTheme,
        themeComp.current.of(dark ? oneDark : lightTheme),
        EditorView.lineWrapping,
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              cb.current.onSave();
              return true;
            },
          },
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) cb.current.onChange(u.state.doc.toString());
        }),
      ],
    });
    const v = new EditorView({ state, parent: host.current! });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
    // A new file gets a fresh editor (language, undo history).
  }, [path]);

  useEffect(() => {
    const v = view.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    if (cur !== value) v.dispatch({ changes: { from: 0, to: cur.length, insert: value } });
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: themeComp.current.reconfigure(dark ? oneDark : lightTheme) });
  }, [dark]);

  const went = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tried again when the file's text arrives
  useEffect(() => {
    const v = view.current;
    if (!v || !goto || went.current === goto.nonce || goto.line > v.state.doc.lines) return;
    went.current = goto.nonce;
    const line = v.state.doc.line(goto.line);
    v.dispatch({ selection: EditorSelection.range(line.from, line.to), effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
    v.focus();
    cb.current.onGoto?.();
  }, [goto?.nonce, value, path]);

  return <div className="code-editor" ref={host} />;
}
