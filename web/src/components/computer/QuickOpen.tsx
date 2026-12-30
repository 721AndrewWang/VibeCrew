import { FileCode2 } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../../api';
import { tr } from '../../i18n';
import { openFileInEditor, toast, useStore } from '../../store';
import { cx } from '../../utils';

const EMPTY: string[] = [];
const SHOWN = 60;

/**
 * How well a path matches what was typed: every typed letter in order (a subsequence), better when
 * they run together, start words, or fall in the file's name. Null: no match.
 */
export function fuzzyScore(path: string, typed: string): { score: number; hits: number[] } | null {
  const t = typed.toLowerCase().replace(/\s+/g, '');
  if (!t) return { score: 0, hits: [] };
  const p = path.toLowerCase();
  const nameAt = path.lastIndexOf('/') + 1;
  // The name first: "widget" should find …/widget.ts by its name, not letters spread over folders.
  const tryFrom = (from: number) => {
    const hits: number[] = [];
    let score = 0;
    let at = from;
    for (const ch of t) {
      const i = p.indexOf(ch, at);
      if (i < 0) return null;
      const prev = hits[hits.length - 1];
      score += 1;
      if (prev !== undefined && i === prev + 1) score += 5;
      if (i === 0 || '/._- '.includes(path[i - 1]) || (path[i] !== p[i] && path[i - 1] === p[i - 1])) score += 3;
      if (i >= nameAt) score += 2;
      hits.push(i);
      at = i + 1;
    }
    // Shorter paths and earlier matches win a tie.
    return { score: score * 10 - path.length / 10 - hits[0] / 100, hits };
  };
  const inName = tryFrom(nameAt);
  const anywhere = tryFrom(0);
  if (!inName) return anywhere;
  if (!anywhere) return inName;
  return inName.score >= anywhere.score ? inName : anywhere;
}

/** Each word typed (in any order) matching the path; the scores add up. */
export function fuzzyMatch(path: string, typed: string): { score: number; hits: number[] } | null {
  const words = typed.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { score: 0, hits: [] };
  let score = 0;
  const hits = new Set<number>();
  for (const w of words) {
    const m = fuzzyScore(path, w);
    if (!m) return null;
    score += m.score;
    for (const h of m.hits) hits.add(h);
  }
  return { score, hits: [...hits] };
}

/** Splits "path:line" (as an editor's quick open takes it). */
export function parseQuery(q: string): { text: string; line?: number } {
  const m = /^(.*?):(\d+)$/.exec(q.trim());
  return m ? { text: m[1], line: Number(m[2]) } : { text: q.trim() };
}

/** Ctrl+P: type part of a file's name or path to open it (`name:12` opens it at line 12). */
export function QuickOpen({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const open = useStore((s) => s.openDocs[projectId]?.paths ?? EMPTY);
  const [files, setFiles] = useState<string[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  /** Enter pressed before the list arrived: the best match opens as soon as it is there. */
  const [enterPending, setEnterPending] = useState(false);
  // Where the focus was (the composer, an editor): it goes back there when the palette closes.
  const opener = useRef<Element | null>(document.activeElement);
  /** The file picked: the focus goes to it, not back where it was. */
  const picked = useRef<string | null>(null);
  useEffect(
    () => () => {
      const path = picked.current;
      if (path) {
        // Its editor, once it is shown: the file loads first, so look again for up to two seconds.
        let tries = 0;
        const tick = () => {
          const editor = [...document.querySelectorAll<HTMLElement>('.doc-editor:not(.hidden)')].find((d) => d.dataset.path === path);
          const content = editor?.querySelector<HTMLElement>('.cm-content');
          if (content) content.focus();
          else if (++tries < 40) setTimeout(tick, 50);
        };
        setTimeout(tick, 0);
        return;
      }
      const back = opener.current;
      if (back instanceof HTMLElement && back.isConnected) back.focus();
    },
    [],
  );

  useEffect(() => {
    let live = true;
    api
      .projectFiles(projectId)
      .then((r) => {
        if (!live) return;
        setFiles(r.files);
        setTruncated(r.truncated);
      })
      .catch((e) => {
        if (!live) return;
        toast(tr("Couldn't list the project's files"), (e as Error).message, 'error');
        setFiles([]);
      });
    return () => {
      live = false;
    };
  }, [projectId]);

  const { text: typed, line } = parseQuery(query);
  // Scoring 50,000 paths takes a while: typing stays quick, the list follows a moment later.
  const text = useDeferredValue(typed);
  /** The paths matching the last query: a longer one (typed on) only ever matches fewer of them. */
  const narrowed = useRef<{ text: string; files: string[]; from: string[] | null } | null>(null);
  const results = useMemo(() => {
    if (!files) return [];
    // Nothing typed: the files open now, most recent last as in the tab row, then the rest.
    if (!text.trim()) return [...[...open].reverse().filter((p) => files.includes(p)), ...files.filter((f) => !open.includes(f))].slice(0, SHOWN).map((path) => ({ path, hits: [] as number[] }));
    const prev = narrowed.current;
    const pool = prev && prev.from === files && text.startsWith(prev.text) ? prev.files : files;
    const scored: { path: string; hits: number[]; score: number }[] = [];
    for (const path of pool) {
      const s = fuzzyMatch(path, text);
      if (s) scored.push({ path, ...s, score: s.score + (open.includes(path) ? 5 : 0) });
    }
    narrowed.current = { text, files: scored.map((r) => r.path), from: files };
    return scored.sort((a, b) => b.score - a.score).slice(0, SHOWN);
  }, [files, text, open]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pick once the list is there
  useEffect(() => {
    if (enterPending && files && text === typed) {
      setEnterPending(false);
      pick(results[0]?.path);
    }
  }, [enterPending, files, results, text]);

  // The chosen row kept in view as the arrows move it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: run when the chosen row changes
  useEffect(() => {
    list.current?.querySelector('.qo-row.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const pick = (path: string | undefined) => {
    if (!path) return;
    picked.current = path;
    onClose();
    openFileInEditor(projectId, path, line);
  };

  // On the page itself: the pane is a container (its own box for fixed things), the palette is the window's.
  return createPortal(
    <div className="qo-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="qo" role="dialog" aria-modal="true" aria-label={tr('Go to file')}>
        <input
          autoFocus
          className="qo-input"
          placeholder={tr('Go to file (name, or name:line)')}
          value={query}
          aria-label={tr('File name')}
          aria-controls="qo-list"
          aria-activedescendant={results[sel] ? `qo-${sel}` : undefined}
          onChange={(e) => {
            setQuery(e.target.value);
            setSel(0);
            // Typed on after Enter: that Enter was for a query no longer there.
            setEnterPending(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              // Only the palette closes, not a dialog under it.
              e.preventDefault();
              e.stopPropagation();
              onClose();
            } else if (e.key === 'Tab') {
              // The input is all there is to focus in it: Tab stays.
              e.preventDefault();
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSel((s) => Math.max(0, Math.min(results.length - 1, s + 1)));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSel((s) => Math.max(0, s - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              // The list isn't there yet, or not for what was typed last: open the best match once it is.
              if (!files || text !== typed) setEnterPending(true);
              else pick(results[sel]?.path);
            }
          }}
        />
        <div className="qo-list" id="qo-list" role="listbox" ref={list}>
          {files === null ? (
            <div className="qo-note">
              <span className="spinner" />
            </div>
          ) : results.length === 0 ? (
            <div className="qo-note">{tr('No matching files')}</div>
          ) : (
            results.map((r, i) => (
              <div
                key={r.path}
                id={`qo-${i}`}
                role="option"
                tabIndex={-1}
                aria-selected={i === sel}
                className={cx('qo-row', i === sel && 'on')}
                onMouseMove={() => setSel(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(r.path);
                }}
              >
                <FileCode2 size={14} className="muted" />
                <Highlighted path={r.path} hits={r.hits} />
              </div>
            ))
          )}
          {truncated && <div className="qo-note">{tr('Only the first 50,000 files are listed.')}</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The file's name, then its folder, with the typed letters marked. */
function Highlighted({ path, hits }: { path: string; hits: number[] }) {
  const nameAt = path.lastIndexOf('/') + 1;
  const set = new Set(hits);
  const mark = (from: number, to: number) => [...path.slice(from, to)].map((ch, i) => (set.has(from + i) ? <b key={i}>{ch}</b> : ch));
  return (
    <span className="qo-path">
      <span className="qo-name">{mark(nameAt, path.length)}</span>
      {nameAt > 0 && <span className="qo-dir">{mark(0, nameAt - 1)}</span>}
    </span>
  );
}
