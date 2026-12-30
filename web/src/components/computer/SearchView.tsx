import { CaseSensitive, ChevronRight, Regex, WholeWord } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Project } from '../../../../shared/types';
import { ApiError, api, type SearchResult } from '../../api';
import { fromServer, tr, trn } from '../../i18n';
import { openFileInEditor, useStore } from '../../store';
import { cx } from '../../utils';

/**
 * Search across the project's files (Ctrl+Shift+F), as an editor's search view: matches grouped by
 * file, each opening the file at its line. Secret files and what git ignores are never searched
 * (server/projectSearch.ts). Searched again when files change on disk while a query is shown.
 */
export function SearchView({ project, active, focus }: { project: Project; active: boolean; focus?: number }) {
  const filesVersion = useStore((s) => s.filesVersion[project.id] || 0);
  const [query, setQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const input = useRef<HTMLInputElement>(null);
  const seq = useRef(0);

  // Asked for by the shortcut: the box gets the focus, its text selected to type over, as soon as it
  // is on screen (a narrow pane becomes the workbench a moment after).
  const focused = useRef(0);
  useEffect(() => {
    if (!focus || !active || focused.current === focus) return;
    focused.current = focus;
    input.current?.focus();
    input.current?.select();
  }, [focus, active]);

  /**
   * Runs the search as it stands now; an answer to an older one is dropped. `refresh`: files changed,
   * the query did not: a search already under way is left to finish (cancelling it each time would
   * starve the view while files keep changing faster than a search takes) and one more runs after it.
   */
  const run = useRef((_refresh?: boolean) => {});
  /** The search under way: a newer query stops it (on the server too). */
  const inFlight = useRef<AbortController | null>(null);
  /** Files changed while a search was under way: search again once it is done. */
  const stale = useRef(false);
  run.current = (refresh = false) => {
    if (refresh && inFlight.current) {
      stale.current = true;
      return;
    }
    stale.current = false;
    const n = ++seq.current;
    inFlight.current?.abort();
    const ctl = new AbortController();
    inFlight.current = ctl;
    setBusy(true);
    api
      .search(project.id, { query, matchCase, wholeWord, regex }, ctl.signal)
      .then((r) => {
        if (seq.current !== n) return;
        setResult(r);
        setError('');
      })
      .catch((e) => {
        if (seq.current !== n || ctl.signal.aborted) return;
        setResult(null);
        setError(e instanceof ApiError ? fromServer(e.message) : tr('Search failed: {error}', { error: (e as Error).message }));
      })
      .finally(() => {
        if (seq.current !== n) return;
        inFlight.current = null;
        if (stale.current) run.current(true);
        else setBusy(false);
      });
  };

  // What is typed (or an option) changed: searched a moment after the typing stops, while shown.
  // biome-ignore lint/correctness/useExhaustiveDependencies: run (a ref) reads these; they say when
  useEffect(() => {
    if (!query) {
      seq.current++;
      stale.current = false;
      inFlight.current?.abort();
      inFlight.current = null;
      setResult(null);
      setError('');
      setBusy(false);
      return;
    }
    if (!active) return;
    setBusy(true);
    const t = setTimeout(() => run.current(), 250);
    return () => clearTimeout(t);
  }, [project.id, query, matchCase, wholeWord, regex, active]);

  // Files changed on disk: searched again, at most twice a second however often they change (a bot
  // writing many files would otherwise put it off for good).
  const refresh = useRef<ReturnType<typeof setTimeout> | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: on each change on disk
  useEffect(() => {
    if (!filesVersion || !query || !active || refresh.current) return;
    refresh.current = setTimeout(() => {
      refresh.current = null;
      run.current(true);
    }, 500);
  }, [filesVersion]);
  useEffect(
    () => () => {
      if (refresh.current) clearTimeout(refresh.current);
      inFlight.current?.abort();
    },
    [],
  );

  const count = result?.files.reduce((n, f) => n + f.matches.length, 0) ?? 0;
  /** The count as shown: "200+" when the search stopped before it had them all. */
  const found = `${count}${result?.truncated ? '+' : ''}`;
  const toggle = (on: boolean, set: (v: boolean) => void, label: string, Icon: typeof Regex) => (
    <button type="button" className={cx('search-opt', on && 'on')} aria-pressed={on} title={label} aria-label={label} onClick={() => set(!on)}>
      <Icon size={15} />
    </button>
  );

  return (
    <div className="search-view">
      <div className="search-box">
        <input
          ref={input}
          className="search-input"
          placeholder={tr('Search')}
          aria-label={tr('Search the project')}
          value={query}
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) {
              e.stopPropagation();
              setQuery('');
            }
          }}
        />
        {toggle(matchCase, setMatchCase, tr('Match case'), CaseSensitive)}
        {toggle(wholeWord, setWholeWord, tr('Match whole word'), WholeWord)}
        {toggle(regex, setRegex, tr('Use regular expression'), Regex)}
      </div>
      {error ? (
        <div className="search-note error">{error}</div>
      ) : query && result ? (
        <div className="search-note">
          {count === 0
            ? tr('No results.')
            : result.files.length === 1
              ? trn(count, '{found} result in 1 file', '{found} results in 1 file', { found })
              : trn(count, '{found} result in {files} files', '{found} results in {files} files', { found, files: result.files.length })}
          {result.truncated && ` ${tr('(stopped early: narrow the search to see all)')}`}
          {busy && <span className="spinner" />}
        </div>
      ) : query && busy ? (
        <div className="search-note">
          <span className="spinner" />
        </div>
      ) : null}
      <div className="search-results" role="tree" aria-label={tr('Search results')}>
        {result?.files.map((f) => {
          const open = !folded.has(f.path);
          const slash = f.path.lastIndexOf('/');
          return (
            <div key={f.path} role="treeitem" aria-expanded={open} aria-selected={false}>
              <button
                type="button"
                className="search-file"
                title={f.path}
                onClick={() =>
                  setFolded((s) => {
                    const next = new Set(s);
                    if (open) next.add(f.path);
                    else next.delete(f.path);
                    return next;
                  })
                }
              >
                <ChevronRight size={12} className={cx('chev', open && 'open')} />
                <span className="search-file-name">{f.path.slice(slash + 1)}</span>
                {slash > 0 && <span className="search-file-dir">{f.path.slice(0, slash)}</span>}
                <span className="search-count">{f.matches.length}</span>
              </button>
              {open &&
                f.matches.map((m) => (
                  <button type="button" key={`${m.line}:${m.col}`} className="search-hit" title={`${f.path}:${m.line}`} onClick={() => openFileInEditor(project.id, f.path, m.line)}>
                    <span className="search-line">{m.line}</span>
                    <span className="search-text">
                      {before(m.text.slice(0, m.at))}
                      <mark>{m.text.slice(m.at, m.at + m.len)}</mark>
                      {m.text.slice(m.at + m.len)}
                    </span>
                  </button>
                ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The text before a match, cut to its last words so the match itself stays in view in a narrow list. */
function before(text: string): string {
  const t = text.trimStart();
  return t.length > 24 ? `…${t.slice(-20)}` : t;
}
