import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { documentText, isTextDoc, readSheets, snapshotDocs } from '../../server/docText';
import { docx, para, xlsx, xlsxSameSheet } from '../fixtures/officeZip';

const FIX = path.join(__dirname, '../fixtures/docs');

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-sheet-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const put = (name: string, buf: Buffer) => {
  const abs = path.join(dir, name);
  fs.writeFileSync(abs, buf);
  return abs;
};
const BUDGET = [
  ['Item', 'Amount', 'Due', 'Share'],
  ['Rent', '3400', '2026-12-01', '12.5%'],
  ['Groceries', '612.5'],
  ['销售汇总', '-12'],
  ['Total', '4000.5'],
];
/** Rows without their trailing empty cells, to compare with what was typed. */
/** Every sheet of a workbook, each read on its own as the preview does. */
async function allSheets(abs: string, opts: { maxRows?: number; maxCols?: number } = {}) {
  const first = await readSheets(abs, opts);
  if (!first) return first;
  const sheets = [];
  for (let i = 0; i < first.sheets.length; i++) {
    const r = await readSheets(abs, { ...opts, sheet: i });
    sheets.push({ ...first.sheets[i], ...r!.shown });
  }
  return { sheets };
}
const trimmed = (rows: string[][]) => rows.map((r) => r.slice(0, r.length - [...r].reverse().findIndex((c) => c !== '')));

describe('readSheets', () => {
  for (const [file, how] of [
    ['budget.xlsx', 'written by officecli, with prefixed tags and inline strings'],
    ['budget-libreoffice.xlsx', 'saved by LibreOffice, with shared strings and number formats of its own'],
  ]) {
    it(`reads a real workbook ${how}`, async () => {
      const r = await allSheets(path.join(FIX, file));
      expect(r?.sheets.map((s) => s.name)).toEqual(['Budget', 'Notes']);
      expect(trimmed(r!.sheets[0].rows)).toEqual(BUDGET);
      expect(r!.sheets[0]).toMatchObject({ rowCount: 5, colCount: 4, truncated: false });
      expect(r!.sheets[1].rows).toEqual([['Checked by Andrew']]);
    });
  }

  it('reads every kind of cell, in its place', async () => {
    const data =
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>inline</t></is></c><c r="D1" t="b"><v>1</v></c><c r="E1" t="e"><v>#DIV/0!</v></c></row>' +
      '<row r="3"><c r="B3"><f>A1*2</f></c><c r="C3" t="str"><f>"a"&amp;"b"</f><v>ab</v></c><c r="D3"><v>0.1</v></c><c r="E3"><v>1.0000000000000002</v></c></row>';
    const strings = ['<r><t>shared </t></r><r><t>rich</t></r><rPh><t>ignored reading</t></rPh>'];
    const r = await allSheets(put('k.xlsx', xlsx([{ name: 'S', data }], { strings })));
    expect(r?.sheets[0].rows).toEqual([
      ['shared rich', '', 'inline', 'TRUE', '#DIV/0!'],
      ['', '', '', '', ''],
      // A formula with no saved result shows itself.
      ['', '=A1*2', 'ab', '0.1', '1'],
    ]);
  });

  it('formats dates, times, percentages and fixed decimals as Excel shows them', async () => {
    const styles =
      '<numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/><numFmt numFmtId="165" formatCode="&quot;Due&quot; d"/></numFmts>' +
      '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="10"/><xf numFmtId="4"/><xf numFmtId="165"/><xf numFmtId="49"/></cellXfs>';
    const data =
      '<row r="1"><c r="A1" s="1"><v>46357</v></c><c r="B1" s="2"><v>46357.6041666667</v></c><c r="C1" s="3"><v>0.5</v></c><c r="D1" s="4"><v>1234.5</v></c><c r="E1" s="5"><v>46357</v></c><c r="F1" s="6"><v>007</v></c></row>';
    const r = await allSheets(put('f.xlsx', xlsx([{ name: 'S', data }], { styles })));
    expect(r?.sheets[0].rows[0]).toEqual(['2026-12-01', '2026-12-01 14:30', '50.00%', '1,234.50', 'Due 1', '007']);
  });

  /** One cell per format, each holding value; the formats as Excel would show them. */
  async function shown(cells: [format: string | number, value: string][]) {
    const custom = cells.filter(([f]) => typeof f === 'string').map(([f], i) => `<numFmt numFmtId="${200 + i}" formatCode="${String(f).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"/>`);
    let k = 0;
    const ids = cells.map(([f]) => (typeof f === 'number' ? f : 200 + k++));
    const styles = `<numFmts>${custom.join('')}</numFmts><cellXfs><xf numFmtId="0"/>${ids.map((id) => `<xf numFmtId="${id}"/>`).join('')}</cellXfs>`;
    const data = `<row r="1">${cells.map(([, v], i) => `<c r="${String.fromCharCode(65 + i)}1" s="${i + 1}"><v>${v}</v></c>`).join('')}</row>`;
    const r = await allSheets(put(`fmt${Math.random()}.xlsx`, xlsx([{ name: 'S', data }], { styles })));
    return r?.sheets[0].rows[0];
  }

  it('rounds half up the way Excel does', async () => {
    expect(
      await shown([
        ['0.00', '1.005'],
        ['#,##0.00', '2.675'],
        ['0', '2.5'],
        ['0.0', '-0.25'],
      ]),
    ).toEqual(['1.01', '2.68', '3', '-0.3']);
  });

  it('shows elapsed times past a day', async () => {
    expect(
      await shown([
        ['[h]:mm:ss', '1.5'],
        ['[mm]:ss', '0.0625'],
        [46, '1.25'],
      ]),
    ).toEqual(['36:00:00', '90:00', '30:00:00']);
  });

  it('shows accounting, currency, negative, scaled and scientific formats', async () => {
    expect(
      await shown([
        ['_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)', '1234.5'],
        ['_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_);_(@_)', '-1234.5'],
        ['$#,##0.00', '1234.5'],
        ['#,##0.00;[Red](#,##0.00)', '-1234.5'],
        [37, '-1234'],
        ['#,##0,"K"', '1234567'],
        ['0.00E+00', '12345'],
        [11, '0.000123'],
        ['[$€-407] #,##0.00', '9.5'],
        ['0;-0;"zero"', '0'],
      ]),
    ).toEqual(['1,234.50', '$(1,234.50)', '$1,234.50', '(1,234.50)', '(1,234)', '1,235K', '1.23E+04', '1.23E-04', '€ 9.50', 'zero']);
  });

  it('lays out signs, optional decimals, masks, scaling and big numbers as Excel does', async () => {
    expect(
      await shown([
        ['$#,##0', '-5'],
        ['mm:ss', '0.01'],
        [45, '0.01'],
        ['#.##', '1.5'],
        ['#.##', '0'],
        ['0.0#', '1.5'],
        ['#,##0.0,,"M"', '1234567'],
        ['000-00-0000', '123456789'],
        ['(###) ###-####', '3105551234'],
        ['#,##0.00;;"-"', '-5'],
        ['0', '1e21'],
        ['0', '1234567890123456789'],
      ]),
    ).toEqual(['-$5', '14:24', '14:24', '1.5', '', '1.5', '1.2M', '123-45-6789', '(310) 555-1234', '', '1000000000000000000000', '1234567890123460000']);
  });

  it('lays out dates and times by their format code', async () => {
    expect(
      await shown([
        ['dd/mm/yyyy', '46357'],
        ['mmm d, yyyy', '46357'],
        ['mmmm d', '46357'],
        ['dddd', '46357'],
        ['h:mm AM/PM', '0.6'],
        ['[$-409]h:mm:ss AM/PM', '0.6'],
        ['yyyy"年"m"月"d"日"', '46357'],
        ['yy-m-d hh:mm', '46357.5'],
      ]),
    ).toEqual(['01/12/2026', 'Dec 1, 2026', 'December 1', 'Tuesday', '2:24 PM', '2:24:00 PM', '2026年12月1日', '26-12-1 12:00']);
  });

  it('shows days in early 1900 as Excel does', async () => {
    expect(
      await shown([
        [14, '1'],
        [14, '59'],
        [14, '60'],
        [14, '61'],
        ['dddd mmm d', '60'],
      ]),
    ).toEqual(['1900-01-01', '1900-02-28', '1900-02-29', '1900-03-01', 'Wednesday Feb 29']);
  });

  it('leaves a formula cell blank when its saved result is an empty string', async () => {
    const data = '<row r="1"><c r="A1" t="str"><f>IF(B1=2,"x","")</f><v></v></c><c r="B1" t="str"><f>"y"</f><v/></c><c r="C1"><f>1+1</f></c></row>';
    const r = await allSheets(put('e.xlsx', xlsx([{ name: 'S', data }])));
    expect(r?.sheets[0].rows[0]).toEqual(['', '', '=1+1']);
  });

  it('decodes the _xHHHH_ escapes Excel writes for control characters', async () => {
    const data = '<row r="1"><c r="A1" t="inlineStr"><is><t>line1_x000D_\nline2</t></is></c><c r="B1" t="s"><v>0</v></c></row>';
    const r = await allSheets(put('x.xlsx', xlsx([{ name: 'S', data }], { strings: ['<t>Tab_x0009_X and _x005F_x0041_</t>'] })));
    expect(r?.sheets[0].rows[0]).toEqual(['line1\r\nline2', 'Tab\tX and _x0041_']);
  });

  it('counts dates from 1904 when the workbook says so', async () => {
    const r = await allSheets(
      put(
        'm.xlsx',
        xlsx([{ name: 'S', data: '<row r="1"><c r="A1" s="1"><v>44895</v></c></row>' }], {
          styles: '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>',
          workbookPr: '<workbookPr date1904="1"/>',
        }),
      ),
    );
    expect(r?.sheets[0].rows[0]).toEqual(['2026-12-01']);
  });

  it('marks hidden sheets and finds cells that carry no reference', async () => {
    const data = '<row><c t="inlineStr"><is><t>a</t></is></c><c t="inlineStr"><is><t>b</t></is></c></row><row><c r="C2" t="inlineStr"><is><t>c</t></is></c></row>';
    const r = await allSheets(
      put(
        'h.xlsx',
        xlsx([
          { name: 'Shown', data },
          { name: 'Secret', data: '', state: 'hidden' },
        ]),
      ),
    );
    expect(r?.sheets.map((s) => [s.name, !!s.hidden])).toEqual([
      ['Shown', false],
      ['Secret', true],
    ]);
    expect(r?.sheets[0].rows).toEqual([
      ['a', 'b', ''],
      ['', '', 'c'],
    ]);
  });

  it('shows the top left of a sheet too big to show whole, and says so', async () => {
    const r = await allSheets(put('big.xlsx', xlsx([{ name: 'S', data: '<row r="1"><c r="A1"><v>1</v></c></row><row r="1048576"><c r="XFD1048576"><v>2</v></c></row>' }])), {
      maxRows: 50,
      maxCols: 10,
    });
    expect(r?.sheets[0]).toMatchObject({ rowCount: 1048576, colCount: 16384, truncated: true });
    // Only as far as there are cells: the size a sheet claims is never filled in.
    expect(r?.sheets[0].rows).toEqual([['1']]);
  });

  it('says a file is missing (null) apart from one it cannot read (undefined)', async () => {
    expect(await readSheets(path.join(dir, 'none.xlsx'))).toBeNull();
    expect(await readSheets(put('bad.xlsx', Buffer.from('nope')))).toBeUndefined();
  });

  it('reads hostile sheets in linear time', async () => {
    // Sized so a quadratic reader would take minutes and a linear one about a second: the limit
    // stays far from both, so a busy CI machine can't flip the result.
    for (const [name, data] of [
      ['h1.xlsx', '<c '.repeat(600_000)],
      ['h2.xlsx', `<row r="1">${'<c r="A1"><v>1</v></c>'.repeat(400_000)}</row>`],
    ]) {
      const t0 = Date.now();
      await readSheets(put(name, xlsx([{ name: 'S', data }])));
      expect(Date.now() - t0, name).toBeLessThan(20_000);
    }
  });
});

describe('Excel files in diffs and undo', () => {
  it('counts as a document', () => {
    expect(isTextDoc('money/Budget.XLSX')).toBe(true);
    expect(isTextDoc('~$Budget.xlsx')).toBe(false);
  });

  it('turns into text a row per line, sheet by sheet', async () => {
    expect(await documentText(path.join(FIX, 'budget.xlsx'))).toBe(
      ['## Budget', 'Item | Amount | Due | Share', 'Rent | 3400 | 2026-12-01 | 12.5%', 'Groceries | 612.5', '销售汇总 | -12', 'Total | 4000.5', '', '## Notes', 'Checked by Andrew'].join('\n'),
    );
  });

  it("doesn't build a grid from the size a sheet claims", async () => {
    // One cell at the top left and one far away, on many sheets: a few KB that claim millions of cells.
    const sheets = Array.from({ length: 50 }, (_, i) => ({ name: `S${i}`, data: '<row r="1"><c r="A1"><v>1</v></c></row><row r="20000"><c r="SF20000"><v>2</v></c></row>' }));
    const abs = put('wide.xlsx', xlsx(sheets));
    const t0 = Date.now();
    const before = process.memoryUsage().rss;
    const text = await documentText(abs);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(process.memoryUsage().rss - before).toBeLessThan(300 * 1024 * 1024);
    expect(text).toContain('## S49');
  });

  it('says where a sheet stops being compared', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${'z'.repeat(100_000)}</t></is></c></row>`).join('');
    const text = await documentText(put('long.xlsx', xlsx([{ name: 'Data', data: rows }])));
    expect(text).toMatch(/^## Data\n/);
    expect(text).toMatch(/not compared/);
  });
});

describe('the preview of a big workbook', () => {
  it('sends one sheet at a time, with the names of all', async () => {
    const sheets = Array.from({ length: 20 }, (_, i) => ({ name: `S${i}`, data: Array.from({ length: 50 }, (_, r) => `<row r="${r + 1}"><c r="A${r + 1}"><v>${i}</v></c></row>`).join('') }));
    const abs = put('many.xlsx', xlsx(sheets));
    const r = await readSheets(abs, { sheet: 3 });
    expect(r?.sheets.map((s) => s.name)).toHaveLength(20);
    expect(r?.shown.index).toBe(3);
    expect(r?.shown.rows[0]).toEqual(['3']);
    expect(JSON.stringify(r).length).toBeLessThan(10_000);
  });
});

describe('a project with many spreadsheets', () => {
  it('reads Word and PowerPoint files first, so data sheets cannot crowd them out', async () => {
    const big = Array.from({ length: 10 }, (_, r) => `<row r="${r + 1}"><c r="A${r + 1}" t="inlineStr"><is><t>${'q'.repeat(1000)}</t></is></c></row>`).join('');
    for (let i = 0; i < 5; i++) put(`a${i}.xlsx`, xlsx([{ name: 'S', data: big }]));
    put('z-report.docx', docx(para('the report')));
    const s = await snapshotDocs(dir, { maxChars: 15_000 });
    expect(s.texts.get('z-report.docx')).toBe('the report');
  });

  it('keeps the text small when cells sit far apart, or sheets repeat', async () => {
    const far = Array.from({ length: 20_000 }, (_, r) => `<row r="${r + 1}"><c r="SF${r + 1}"><v>1</v></c></row>`).join('');
    const t1 = await documentText(put('far.xlsx', xlsx([{ name: 'S', data: far }])));
    expect(t1?.length ?? 0).toBeLessThanOrEqual(2.1 * 1024 * 1024);
    // Twelve sheet entries pointing at one sheet part: read once.
    const text = await documentText(put('same.xlsx', xlsxSameSheet(12, '<row r="1"><c r="A1"><v>7</v></c></row>')));
    expect(text).toBe('## S0\n7');
  });
});
