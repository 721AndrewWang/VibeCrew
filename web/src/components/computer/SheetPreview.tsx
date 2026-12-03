import { type KeyboardEvent, type MouseEvent, memo, useEffect, useRef, useState } from 'react';
import type { Workbook } from '../../../../shared/types';
import { api } from '../../api';
import { cx } from '../../utils';
import { asTsv, boundsOf, type Cell, cellsIn, columnName, type PickedCells, rangeName } from './sheetSelection';

const NUMBER = /^[-(]?[$€£¥]?\s?[\d,]*\.?\d+(%|E[+-]?\d+)?\)?$/i;

/**
 * An Excel file as a grid, one sheet at a time, with a tab for each sheet. The server reads the
 * cells (server/docText) and sends only the sheet asked for; `version` changes when the file
 * changed on disk, which loads it again while the current grid stays on screen. Give it a `key`
 * per file, so another file starts from nothing. With `onPick`, cells can be selected (click, drag,
 * Shift+click, or a row or column header) and attached to the message being written.
 */
export function SheetPreview({ projectId, path, version, onPick }: { projectId: string; path: string; version: number; onPick?: (cells: PickedCells) => void }) {
  const [wb, setWb] = useState<Workbook | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // undefined: the first sheet Excel would show.
  const [sheet, setSheet] = useState<number | undefined>(undefined);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the signal to load the file again
  useEffect(() => {
    let current = true;
    setLoading(true);
    api
      .sheetPreview(projectId, path, sheet)
      .then((w) => {
        if (!current) return;
        setWb(w);
        setError(null);
      })
      .catch((e: Error) => {
        if (!current) return;
        setWb(null);
        setError(e.message);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    // A slower answer for an earlier file, sheet or version must not replace a newer one.
    return () => {
      current = false;
    };
  }, [projectId, path, version, sheet]);

  const shown = wb?.shown;
  const cols = shown?.rows.reduce((m, r) => Math.max(m, r.length), 0) ?? 0;
  const rowCount = shown?.rows.length ?? 0;

  // The selection: where it started and where it ends now, on the sheet shown.
  const [sel, setSel] = useState<{ anchor: Cell; focus: Cell } | null>(null);
  const dragging = useRef(false);
  useEffect(() => {
    const up = () => {
      dragging.current = false;
    };
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, []);
  const bounds = sel && onPick ? boundsOf(sel.anchor, sel.focus) : null;
  const live = bounds && bounds.r1 < rowCount && bounds.c1 < cols ? bounds : null;
  // Another sheet, or a reload that no longer reaches the selection, starts without one.
  const shownIndex = shown?.index;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a different sheet is the signal to drop it
  useEffect(() => setSel(null), [shownIndex]);
  const stale = !!bounds && !live;
  useEffect(() => {
    if (stale) setSel(null);
  }, [stale]);

  const cellAt = (e: MouseEvent): Cell | null => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-r]');
    if (!el) return null;
    const r = Number(el.dataset.r);
    const c = Number(el.dataset.c);
    return { r: r < 0 ? rowCount - 1 : r, c: c < 0 ? cols - 1 : c };
  };
  const onDown = (e: MouseEvent) => {
    if (!onPick || e.button !== 0) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-r]');
    const at = cellAt(e);
    if (!el || !at) return;
    e.preventDefault();
    // Keys (copy, Escape) go to the grid; preventDefault above would keep focus away.
    (e.currentTarget as HTMLElement).focus({ preventScroll: true });
    // A header picks its whole row or column (from the anchor's, with Shift); the corner, everything.
    const whole = { r: Number(el.dataset.r) < 0, c: Number(el.dataset.c) < 0 };
    const from = e.shiftKey && live && sel ? sel.anchor : at;
    setSel({ anchor: { r: whole.r ? 0 : from.r, c: whole.c ? 0 : from.c }, focus: at });
    dragging.current = !whole.r && !whole.c;
  };
  const onMove = (e: MouseEvent) => {
    // A mouseup lost outside the window (alt-tab mid-drag) must not leave the drag on.
    if (!dragging.current || !(e.buttons & 1)) return;
    // Passing over a header while dragging doesn't jump to the sheet's edge.
    if ((e.target as HTMLElement).closest('th')) return;
    const at = cellAt(e);
    if (at && (at.r !== sel?.focus.r || at.c !== sel?.focus.c)) setSel((s) => s && { anchor: s.anchor, focus: at });
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && sel) {
      setSel(null);
      e.stopPropagation();
    } else if (live && shown && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      // The grid's own text can't be selected while it picks cells, so Ctrl+C copies the selection.
      const block = shown.rows.slice(live.r0, live.r1 + 1).map((r) => Array.from({ length: live.c1 - live.c0 + 1 }, (_, i) => r[live.c0 + i] ?? ''));
      navigator.clipboard?.writeText(asTsv(block)).catch(() => {});
    }
  };
  const attach = () => {
    if (!live || !shown || !wb || !onPick) return;
    const { rows, cut } = cellsIn(shown.rows, live);
    onPick({ sheet: wb.sheets[shown.index]?.name ?? '', range: rangeName(live), rows, cut });
  };

  return (
    <div className="sheet-preview">
      {wb && wb.sheets.length > 1 && (
        <div className="sheet-tabs" role="tablist" aria-label="Sheets">
          {wb.sheets.map((s, i) => (
            <button
              key={i}
              type="button"
              role="tab"
              aria-selected={i === shown?.index}
              className={cx('sheet-tab', i === shown?.index && 'active', s.hidden && 'hidden-sheet')}
              title={s.hidden ? 'Hidden in Excel' : undefined}
              onClick={() => setSheet(i)}
            >
              {s.name}
              {s.hidden && ' (hidden)'}
            </button>
          ))}
        </div>
      )}
      {loading && (
        <div className="doc-preview-status" role="status">
          <span className="spinner" aria-hidden /> {wb ? 'Updating…' : 'Reading the workbook…'}
        </div>
      )}
      {error && !loading && (
        <div className="doc-preview-error" role="alert">
          {error}
        </div>
      )}
      {shown?.truncated && (
        <p className="doc-preview-note">
          Showing the first {shown.rows.length} rows and {cols} columns of {shown.rowCount} × {shown.colCount}.
        </p>
      )}
      {wb && shown && !shown.rows.length && <p className="doc-preview-note">This sheet is empty.</p>}
      {shown && shown.rows.length > 0 && onPick && (
        <div className="sheet-selbar">
          {live ? (
            <>
              <span className="sheet-range">{rangeName(live)}</span>
              <span className="sheet-count">{(live.r1 - live.r0 + 1) * (live.c1 - live.c0 + 1) === 1 ? '1 cell' : `${(live.r1 - live.r0 + 1) * (live.c1 - live.c0 + 1)} cells`}</span>
              <button type="button" className="btn sm" onClick={attach}>
                Attach to message
              </button>
              <button type="button" className="btn sm ghost" onClick={() => setSel(null)}>
                Clear
              </button>
            </>
          ) : (
            <span className="sheet-hint">Select cells to attach them to your message.</span>
          )}
        </div>
      )}
      {shown && shown.rows.length > 0 && (
        <div className="sheet-scroll">
          <table
            className={cx('sheet-grid', onPick && 'pickable')}
            aria-label={wb?.sheets[shown.index]?.name}
            onMouseDown={onDown}
            onMouseMove={onMove}
            onKeyDown={onPick ? onKey : undefined}
            tabIndex={onPick ? 0 : undefined}
          >
            <thead>
              <tr>
                <th className="corner" data-r={-1} data-c={-1} title={onPick ? 'Select the whole sheet' : undefined} />
                {Array.from({ length: cols }, (_, c) => (
                  <th key={c} scope="col" data-r={-1} data-c={c} className={cx(live && c >= live.c0 && c <= live.c1 && 'in-sel')}>
                    {columnName(c + 1)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.rows.map((row, r) => (
                <SheetRow key={r} r={r} row={row} cols={cols} c0={live && r >= live.r0 && r <= live.r1 ? live.c0 : -1} c1={live && r >= live.r0 && r <= live.r1 ? live.c1 : -1} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** One row of the grid; it renders again only when its values or its part of the selection change. */
const SheetRow = memo(function SheetRow({ r, row, cols, c0, c1 }: { r: number; row: string[]; cols: number; c0: number; c1: number }) {
  return (
    <tr>
      <th scope="row" data-r={r} data-c={-1} className={cx(c0 >= 0 && 'in-sel')}>
        {r + 1}
      </th>
      {Array.from({ length: cols }, (_, c) => {
        const v = row[c] ?? '';
        const picked = c0 >= 0 && c >= c0 && c <= c1;
        return (
          <td key={c} data-r={r} data-c={c} className={cx(NUMBER.test(v) && 'num', picked && 'sel')} title={v.length > 40 ? v : undefined}>
            {v}
          </td>
        );
      })}
    </tr>
  );
});
