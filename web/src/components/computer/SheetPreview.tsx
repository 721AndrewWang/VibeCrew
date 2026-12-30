import { type KeyboardEvent, type MouseEvent, memo, useEffect, useMemo, useRef, useState } from 'react';
import { parseCsv } from '../../../../shared/csv';
import type { Workbook } from '../../../../shared/types';
import { api } from '../../api';
import { fromServer, tr, trn } from '../../i18n';
import { cx } from '../../utils';
import { ChartView, type PickedChart } from './ChartView';
import { asTsv, boundsOf, type Cell, cellsIn, columnName, type PickedCells, rangeName } from './sheetSelection';

const NUMBER = /^[-(]?[$€£¥]?\s?[\d,]*\.?\d+(%|E[+-]?\d+)?\)?$/i;

/**
 * An Excel file as a grid, one sheet at a time, with a tab for each sheet. The server reads the
 * cells (server/docText) and sends only the sheet asked for; `version` changes when the file
 * changed on disk, which loads it again while the current grid stays on screen. Give it a `key`
 * per file, so another file starts from nothing. With `onPick`, cells can be picked (see SheetGrid).
 */
export function SheetPreview({
  projectId,
  path,
  version,
  empty,
  onPick,
  chart,
}: {
  projectId: string;
  path: string;
  version: number;
  /** What an empty sheet says. */
  empty?: string;
  onPick?: (cells: PickedCells) => void;
  /** Shown as a chart instead of a grid; attaching one hands it here, with the sheet's name. */
  chart?: { onAttach: (c: PickedChart, sheet?: string) => void };
}) {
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
  return (
    <div className="sheet-preview">
      {wb && wb.sheets.length > 1 && (
        <div className="sheet-tabs" role="tablist" aria-label={tr('Sheets')}>
          {wb.sheets.map((s, i) => (
            <button
              key={i}
              type="button"
              role="tab"
              aria-selected={i === shown?.index}
              className={cx('sheet-tab', i === shown?.index && 'active', s.hidden && 'hidden-sheet')}
              title={s.hidden ? tr('Hidden in Excel') : undefined}
              onClick={() => setSheet(i)}
            >
              {s.hidden ? tr('{name} (hidden)', { name: s.name }) : s.name}
            </button>
          ))}
        </div>
      )}
      {loading && (
        <div className="doc-preview-status" role="status">
          <span className="spinner" aria-hidden /> {wb ? tr('Updating…') : tr('Reading the file…')}
        </div>
      )}
      {error && !loading && (
        <div className="doc-preview-error" role="alert">
          {fromServer(error)}
        </div>
      )}
      {wb && shown && chart && (
        <ChartView
          key={shown.index}
          rows={shown.rows}
          partial={shown.truncated || !!shown.more}
          onAttach={(c) => chart.onAttach(c, wb.sheets.length > 1 || !/\.(csv|tsv)$/i.test(path) ? wb.sheets[shown.index]?.name : undefined)}
        />
      )}
      {wb && shown && !chart && <SheetGrid key={shown.index} shown={shown} name={wb.sheets[shown.index]?.name ?? ''} empty={empty} onPick={onPick} />}
    </div>
  );
}

/**
 * A CSV or TSV file's text as a table, parsed here (shared/csv), so it follows edits made in the
 * text view before they are saved.
 */
export function CsvTable({
  text,
  path,
  unsaved,
  onPick,
  chart,
}: {
  text: string;
  path: string;
  unsaved?: boolean;
  onPick?: (cells: PickedCells) => void;
  chart?: { onAttach: (c: PickedChart) => void };
}) {
  const shown = useMemo((): Workbook['shown'] => {
    const t = parseCsv(text, { delimiter: /\.tsv$/i.test(path) ? '\t' : undefined, maxRows: 1000, maxCols: 100 });
    return { index: 0, rows: t.rows, rowCount: t.rows.length, colCount: t.colCount, truncated: t.more || t.colCount > 100, ...(t.more && { more: true }) };
  }, [text, path]);
  const name = (path.split('/').pop() ?? path).replace(/\.(csv|tsv)$/i, '');
  return (
    <div className="sheet-preview">
      {chart ? (
        <ChartView
          rows={shown.rows}
          partial={shown.truncated}
          held={unsaved ? tr('Save the file to attach the chart: the bot reads the file, not these unsaved edits.') : undefined}
          onAttach={chart.onAttach}
        />
      ) : (
        <SheetGrid
          shown={shown}
          name={name}
          onPick={onPick}
          empty={tr('This file is empty.')}
          held={unsaved ? tr('Save the file to attach its cells: the bot reads the file, not these unsaved edits.') : undefined}
        />
      )}
    </div>
  );
}

/**
 * One sheet's cells as a grid with row and column headers. With `onPick`, cells can be selected
 * (click, drag, Shift+click, or a row or column header), copied with Ctrl/Cmd+C, and attached to
 * the message being written. Give it a `key` per sheet, so another sheet starts unselected.
 */
function SheetGrid({
  shown,
  name,
  onPick,
  empty = tr('This sheet is empty.'),
  held,
}: {
  shown: Workbook['shown'];
  name: string;
  onPick?: (cells: PickedCells) => void;
  empty?: string;
  /** Why the cells can't be attached right now; selecting and copying still work. */
  held?: string;
}) {
  const cols = shown.rows.reduce((m, r) => Math.max(m, r.length), 0);
  const rowCount = shown.rows.length;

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
  // A reload that no longer reaches the selection drops it (another sheet is another grid: see `key`).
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
    } else if (live && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      // The grid's own text can't be selected while it picks cells, so Ctrl+C copies the selection.
      const block = shown.rows.slice(live.r0, live.r1 + 1).map((r) => Array.from({ length: live.c1 - live.c0 + 1 }, (_, i) => r[live.c0 + i] ?? ''));
      navigator.clipboard?.writeText(asTsv(block)).catch(() => {});
    }
  };
  const attach = () => {
    if (!live || !onPick || held) return;
    const { rows, cut } = cellsIn(shown.rows, live);
    onPick({ sheet: name, range: rangeName(live), rows, cut });
  };

  const count = live ? (live.r1 - live.r0 + 1) * (live.c1 - live.c0 + 1) : 0;
  return (
    <>
      {shown.truncated && shown.rows.length > 0 && (
        <p className="doc-preview-note">
          {shown.more
            ? cols < shown.colCount
              ? tr('Showing the first {rows} rows and {cols} of {colCount} columns; the file has more.', { rows: rowCount, cols, colCount: shown.colCount })
              : tr('Showing the first {rows} rows; the file has more.', { rows: rowCount })
            : tr('Showing the first {rows} rows and {cols} columns of {rowCount} × {colCount}.', { rows: rowCount, cols, rowCount: shown.rowCount, colCount: shown.colCount })}
        </p>
      )}
      {!shown.rows.length && <p className="doc-preview-note">{shown.more ? tr('The first row is too long to show here.') : empty}</p>}
      {shown.rows.length > 0 && onPick && (
        <div className="sheet-selbar">
          {live ? (
            <>
              <span className="sheet-range">{rangeName(live)}</span>
              <span className="sheet-count">{trn(count, '1 cell', '{n} cells')}</span>
              <button type="button" className="btn sm" onClick={attach} disabled={!!held} title={held}>
                {tr('Attach to message')}
              </button>
              <button type="button" className="btn sm ghost" onClick={() => setSel(null)}>
                {tr('Clear')}
              </button>
              {held && <span className="sheet-hint">{held}</span>}
            </>
          ) : (
            <span className="sheet-hint">{tr('Select cells to attach them to your message.')}</span>
          )}
        </div>
      )}
      {shown.rows.length > 0 && (
        <div className="sheet-scroll">
          <table
            className={cx('sheet-grid', onPick && 'pickable')}
            aria-label={name}
            onMouseDown={onDown}
            onMouseMove={onMove}
            onKeyDown={onPick ? onKey : undefined}
            tabIndex={onPick ? 0 : undefined}
          >
            <thead>
              <tr>
                <th className="corner" data-r={-1} data-c={-1} title={onPick ? tr('Select the whole sheet') : undefined} />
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
    </>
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
