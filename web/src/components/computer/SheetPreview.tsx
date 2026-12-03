import { useEffect, useState } from 'react';
import type { Workbook } from '../../../../shared/types';
import { api } from '../../api';
import { cx } from '../../utils';

/** "A", "B", … "Z", "AA", … for a 1-based column number. */
export function columnName(n: number): string {
  let s = '';
  for (let c = n; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s;
  return s;
}

const NUMBER = /^[-(]?[$€£¥]?\s?[\d,]*\.?\d+(%|E[+-]?\d+)?\)?$/i;

/**
 * An Excel file as a grid, one sheet at a time, with a tab for each sheet. The server reads the
 * cells (server/docText) and sends only the sheet asked for; `version` changes when the file
 * changed on disk, which loads it again while the current grid stays on screen. Give it a `key`
 * per file, so another file starts from nothing.
 */
export function SheetPreview({ projectId, path, version }: { projectId: string; path: string; version: number }) {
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
      {shown && shown.rows.length > 0 && (
        <div className="sheet-scroll">
          <table className="sheet-grid" aria-label={wb?.sheets[shown.index]?.name}>
            <thead>
              <tr>
                <th className="corner" />
                {Array.from({ length: cols }, (_, c) => (
                  <th key={c} scope="col">
                    {columnName(c + 1)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.rows.map((row, r) => (
                <tr key={r}>
                  <th scope="row">{r + 1}</th>
                  {Array.from({ length: cols }, (_, c) => {
                    const v = row[c] ?? '';
                    return (
                      <td key={c} className={cx(NUMBER.test(v) && 'num')} title={v.length > 40 ? v : undefined}>
                        {v}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
