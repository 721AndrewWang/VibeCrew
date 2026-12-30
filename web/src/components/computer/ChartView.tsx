import { Paperclip } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { type ChartSpec, type ChartType, chartData, chartSvg, columnKinds, columnNames, MAX_SERIES, statsLines, suggestChart } from '../../../../shared/chart';
import { tr } from '../../i18n';
import { useDarkMode } from './theme';

/** What attaching a chart hands to the Files tab: the attachment's fields, less id and kind. */
export interface PickedChart {
  type: ChartType;
  x: string;
  ys: string[];
  summary: string;
}

/** The user's choice, by column name, so it holds when columns move or the sheet changes. */
interface Choice {
  type: ChartType;
  x: string;
  ys: string[];
}

/**
 * A sheet's rows as a chart (shared/chart): the one the data suits at first, then the kind, x axis
 * and series the user picks. The choice is kept by column name while the file changes; columns it
 * names that are gone (or no longer numbers) drop out, and with none left it is the suggestion
 * again. The SVG's text is escaped by chartSvg, so it is set as markup. `partial`: the rows are
 * only the file's first ones. `held`: why the chart can't be attached right now.
 */
export function ChartView({ rows, partial, held, onAttach }: { rows: string[][]; partial?: boolean; held?: string; onAttach?: (c: PickedChart) => void }) {
  const dark = useDarkMode();
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const kindsOf = useMemo(() => columnKinds(rows), [rows]);
  const { header, kinds } = kindsOf;
  // Each different, as the chart tool names them back ("Total (D)" for a second Total).
  const names = useMemo(() => columnNames(rows, header), [rows, header]);
  const [choice, setChoice] = useState<Choice | null>(null);

  // The chart drawn: the user's choice mapped onto these columns, or the suggestion.
  const spec = useMemo((): ChartSpec | null => {
    if (choice) {
      const ys = choice.ys.map((n) => names.indexOf(n)).filter((i) => i >= 0 && kinds[i] === 'number');
      const x = choice.x === ROW ? -1 : names.indexOf(choice.x);
      if (ys.length && (x >= 0 || choice.x === ROW)) return { type: choice.type === 'scatter' && (x < 0 || kinds[x] !== 'number') ? 'line' : choice.type, x, ys };
    }
    return suggestChart(rows, kindsOf);
  }, [choice, names, kinds, rows, kindsOf]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(220, Math.floor(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const data = useMemo(() => (spec?.ys.length ? chartData(rows, spec, kindsOf) : null), [rows, spec, kindsOf]);
  const svg = useMemo(() => (data ? chartSvg(data, { width, height: 340, dark }) : ''), [data, width, dark]);
  const numbers = kinds.flatMap((k, i) => (k === 'number' ? [i] : []));

  if (!spec)
    return (
      <div className="chart-view" ref={host}>
        <div className="muted pad">{tr('There is no column of numbers here to chart.')}</div>
      </div>
    );

  const nameOf = (i: number) => (i < 0 ? ROW : names[i]);
  const choose = (patch: Partial<ChartSpec>) => {
    const next = { ...spec, ...patch };
    setChoice({ type: next.type, x: nameOf(next.x), ys: next.ys.map(nameOf) });
  };
  const toggle = (c: number, on: boolean) => {
    const ys = on ? [...spec.ys, c].slice(0, MAX_SERIES) : spec.ys.filter((y) => y !== c);
    choose({ ys: ys.sort((a, b) => a - b) });
  };
  const xIsNumber = spec.x >= 0 && kinds[spec.x] === 'number';
  const attach = () => {
    if (!onAttach || !data) return;
    const lines = statsLines(data);
    if (partial) lines.push(`(drawn from the first ${rows.length} rows of the file only)`);
    onAttach({ type: spec.type, x: data.xLabel, ys: data.series.map((s) => s.name), summary: lines.join('\n') });
  };

  return (
    <div className="chart-view" ref={host}>
      <div className="chart-controls">
        <select aria-label={tr('Chart type')} value={spec.type} onChange={(e) => choose({ type: e.target.value as ChartType })}>
          <option value="line">{tr('Line')}</option>
          <option value="bar">{tr('Bar')}</option>
          <option value="scatter" disabled={!xIsNumber} title={xIsNumber ? undefined : tr('A scatter needs a column of numbers as its x axis')}>
            {tr('Scatter')}
          </option>
        </select>
        <label className="chart-x">
          <span>{tr('by')}</span>
          <select aria-label={tr('X axis')} value={String(spec.x)} onChange={(e) => choose({ x: Number(e.target.value) })}>
            <option value="-1">{tr('Row number')}</option>
            {names.map((n, i) => (
              <option key={i} value={String(i)}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <span className="chart-series">
          {numbers.map((c) => (
            <label key={c} className="chart-check">
              <input type="checkbox" checked={spec.ys.includes(c)} disabled={!spec.ys.includes(c) && spec.ys.length >= MAX_SERIES} onChange={(e) => toggle(c, e.target.checked)} />
              {names[c]}
            </label>
          ))}
        </span>
        <span className="spacer" />
        {onAttach && data && (
          <button type="button" className="btn sm" disabled={!!held} title={held} onClick={attach}>
            <Paperclip size={13} /> {tr('Attach to message')}
          </button>
        )}
      </div>
      {data ? (
        <div
          className="chart-svg"
          role="img"
          aria-label={described(spec.type, { ys: data.series.map((s) => s.name).join(', '), x: data.xLabel })}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: chartSvg escapes every text from the file; the rest is numbers it computed
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="muted pad">{tr('Pick a column of numbers to draw.')}</div>
      )}
      {(data?.sampled || partial || held) && (
        <div className="muted chart-note">
          {[partial && tr('Drawn from the first {n} rows of the file.', { n: rows.length }), data?.sampled && tr('Long series are drawn from evenly chosen points.'), held].filter(Boolean).join(' ')}
        </div>
      )}
    </div>
  );
}

const ROW = '\u0000row';

/** The chart in words, for a screen reader. */
const described = (type: ChartType, names: { ys: string; x: string }) =>
  type === 'line' ? tr('line chart of {ys} by {x}', names) : type === 'bar' ? tr('bar chart of {ys} by {x}', names) : tr('scatter chart of {ys} by {x}', names);
