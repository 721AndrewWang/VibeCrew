import { describe, expect, it } from 'vitest';
import { chartData, chartStats, chartSvg, columnKinds, parseNumber, suggestChart } from '../../shared/chart';

// Charts of a sheet or CSV file (shared/chart): what a column holds, which chart suits it, the
// numbers of each series, and the picture as SVG. The same for the Files tab and a bot's chart tool.

const SALES = [
  ['Month', 'Revenue', 'Cost', 'Note'],
  ['2026-01', '1,200', '$800', 'ok'],
  ['2026-02', '1,350', '$820', ''],
  ['2026-03', '980', '$900', 'dip'],
  ['2026-04', '1,600', '$870', ''],
];

describe('reading a cell as a number', () => {
  it('takes the ways sheets write numbers', () => {
    expect(['1,234', '$5', '-3.5', '12.5%', '(42)', '1e3', ' 7 ', '€1.234,5'].map(parseNumber)).toEqual([1234, 5, -3.5, 12.5, -42, 1000, 7, null]);
    expect(['', 'n/a', '2026-01-02', '12abc', '--'].map(parseNumber)).toEqual([null, null, null, null, null]);
  });
});

describe('what a column holds', () => {
  it('tells numbers, dates and text apart, by most of its cells', () => {
    expect(columnKinds(SALES)).toEqual({ header: true, kinds: ['date', 'number', 'number', 'text'] });
  });

  it('sees that a sheet has no header row', () => {
    expect(
      columnKinds([
        ['1', '2'],
        ['3', '4'],
      ]).header,
    ).toBe(false);
  });
});

describe('the chart suggested', () => {
  it('is a line over time for dates, with the number columns as its lines', () => {
    expect(suggestChart(SALES)).toEqual({ type: 'line', x: 0, ys: [1, 2] });
  });

  it('is bars for categories, and a scatter for two number columns', () => {
    expect(
      suggestChart([
        ['City', 'People'],
        ['A', '3'],
        ['B', '5'],
      ]),
    ).toEqual({ type: 'bar', x: 1 - 1, ys: [1] });
    expect(
      suggestChart([
        ['h', 'w'],
        ['1.7', '60'],
        ['1.8', '72'],
      ]),
    ).toEqual({ type: 'scatter', x: 0, ys: [1] });
  });

  it('is nothing when there is no number to draw', () => {
    expect(
      suggestChart([
        ['a', 'b'],
        ['x', 'y'],
      ]),
    ).toBeNull();
    expect(suggestChart([])).toBeNull();
  });
});

describe("a chart's data and numbers", () => {
  it('takes each series from its column, leaving out cells that are not numbers', () => {
    const d = chartData(SALES, { type: 'line', x: 0, ys: [1, 2] });
    expect(d.xLabel).toBe('Month');
    expect(d.series.map((s) => s.name)).toEqual(['Revenue', 'Cost']);
    expect(d.series[0].points).toEqual([
      { x: '2026-01', y: 1200 },
      { x: '2026-02', y: 1350 },
      { x: '2026-03', y: 980 },
      { x: '2026-04', y: 1600 },
    ]);
  });

  it('gives each series its count, range, mean, total, and first and last values', () => {
    const [rev] = chartStats(chartData(SALES, { type: 'line', x: 0, ys: [1] }));
    expect(rev).toEqual({ name: 'Revenue', count: 4, min: 1200 - 220, max: 1600, mean: 1282.5, sum: 5130, first: 1200, last: 1600, minAt: '2026-03', maxAt: '2026-04' });
  });

  it('samples a long sheet down to a size that draws', () => {
    const rows = [['i', 'v'], ...Array.from({ length: 10_000 }, (_, i) => [String(i), String(i * 2)])];
    const d = chartData(rows, { type: 'line', x: 0, ys: [1] });
    expect(d.series[0].points.length).toBeLessThanOrEqual(2000);
    expect(d.sampled).toBe(true);
    expect(d.series[0].points.at(-1)).toEqual({ x: '9999', y: 19998 });
    expect(chartStats(d)[0].count).toBe(10_000);
  });
});

describe('the picture', () => {
  it('is an SVG with the series and labels', () => {
    const svg = chartSvg(chartData(SALES, { type: 'bar', x: 0, ys: [1, 2] }), { width: 600, height: 300 });
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"')).toBe(true);
    expect(svg.match(/<rect class="bar"/g)).toHaveLength(8);
    expect(svg).toContain('>Revenue<');
    expect(svg).toContain('>2026-03<');
  });

  it('keeps text from the file from becoming markup', () => {
    const rows = [
      ['x', '<script>alert(1)</script>'],
      ['"a" & <b>', '1'],
      ['c', '2'],
    ];
    const svg = chartSvg(chartData(rows, { type: 'bar', x: 0, ys: [1] }), { width: 300, height: 200 });
    expect(svg).not.toMatch(/<script|<b>/);
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toContain('&quot;a&quot; &amp; &lt;b&gt;');
  });

  it('draws lines and scatters, and an empty chart without failing', () => {
    expect(chartSvg(chartData(SALES, { type: 'line', x: 0, ys: [1] }), { width: 400, height: 200 })).toContain('<polyline');
    expect(
      chartSvg(
        chartData(
          [
            ['a', 'b'],
            ['1', '2'],
            ['3', '4'],
          ],
          { type: 'scatter', x: 0, ys: [1] },
        ),
        { width: 400, height: 200 },
      ).match(/<circle/g),
    ).toHaveLength(2);
    expect(chartSvg(chartData([['a', 'b']], { type: 'line', x: 0, ys: [1] }), { width: 400, height: 200 })).toContain('No numbers to draw');
  });
});

describe('numbers that are hard to draw', () => {
  const draw = (a: string, b: string, type: 'line' | 'scatter' = 'line') =>
    chartSvg(
      chartData(
        [
          ['k', 'v'],
          [type === 'scatter' ? a : '2024-01-01', a],
          [type === 'scatter' ? b : '2024-01-02', b],
        ],
        { type, x: 0, ys: [1] },
      ),
      { width: 400, height: 200 },
    );

  it('draw at once, with no NaN or Infinity, however close or far apart they are', () => {
    for (const [a, b, type] of [
      ['0.3', '0.30000000000000004', 'line'],
      ['1', '1.0000000000000002', 'line'],
      ['1', '1.0000000000000002', 'scatter'],
      ['1e308', '-1e308', 'line'],
      ['1.7e308', '1.7e308', 'line'],
      ['5', '5', 'line'],
    ] as const) {
      const t = Date.now();
      const svg = draw(a, b, type);
      expect(Date.now() - t, `${a} ${b}`).toBeLessThan(200);
      expect(svg, `${a} ${b}`).not.toMatch(/NaN|Infinity/);
    }
  });

  it('take one sign only', () => {
    expect(['--5', '-$-5', '(-5)', '-(5)'].map(parseNumber)).toEqual([null, null, null, null]);
    expect(['-$5', '$-5', '(5)'].map(parseNumber)).toEqual([-5, -5, -5]);
  });
});

describe('axis labels', () => {
  it('are never the same twice, however close the values', () => {
    const labels = (vals: string[]) => {
      const svg = chartSvg(chartData([['k', 'v'], ...vals.map((v, i) => [`c${i}`, v])], { type: 'line', x: 0, ys: [1] }), { width: 400, height: 200 });
      return [...svg.matchAll(/text-anchor="end"[^>]*>([^<]*)</g)].map((m) => m[1]);
    };
    for (const vals of [
      ['0.001', '0.004'],
      ['-3.8416', '-3.8412'],
      ['0.00012', '0.00019'],
    ]) {
      const l = labels(vals);
      expect(new Set(l).size, l.join(' ')).toBe(l.length);
    }
  });

  it('stay finite at the edge of what numbers can hold', () => {
    const svg = chartSvg(
      chartData(
        [
          ['k', 'v'],
          ['a', '0'],
          ['b', '1.7976931348623157e308'],
        ],
        { type: 'line', x: 0, ys: [1] },
      ),
      { width: 400, height: 200 },
    );
    expect(svg).not.toMatch(/NaN|Infinity/);
  });
});
