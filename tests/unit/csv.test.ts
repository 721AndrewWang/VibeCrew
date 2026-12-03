import { describe, expect, it } from 'vitest';
import { parseCsv, sniffDelimiter } from '../../shared/csv';

// CSV and TSV files as tables, for the Files tab (shared/csv).

describe('parseCsv', () => {
  it('reads plain rows, with either line ending', () => {
    expect(parseCsv('a,b,c\r\n1,2,3\n4,5,6\r7,8,9\n').rows).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
      ['4', '5', '6'],
      ['7', '8', '9'],
    ]);
  });

  it('reads quoted fields with commas, doubled quotes and line breaks', () => {
    const t = parseCsv('name,note\n"Smith, J","said ""hi""\nthen left"\nx,""\n');
    expect(t.rows).toEqual([
      ['name', 'note'],
      ['Smith, J', 'said "hi"\nthen left'],
      ['x', ''],
    ]);
    expect(t.more).toBe(false);
  });

  it("drops Excel's byte order mark", () => {
    expect(parseCsv('﻿Item,Amount\nRent,3400').rows[0]).toEqual(['Item', 'Amount']);
  });

  it('keeps empty lines in the middle as empty rows, but not the last line break', () => {
    expect(parseCsv('a\n\nb\n').rows).toEqual([['a'], [''], ['b']]);
    expect(parseCsv('').rows).toEqual([]);
  });

  it('counts the widest row, and pads nothing', () => {
    const t = parseCsv('a\nb,c,d\ne,f');
    expect(t.colCount).toBe(3);
    expect(t.rows).toEqual([['a'], ['b', 'c', 'd'], ['e', 'f']]);
  });

  it('stops after maxRows and says there is more', () => {
    const text = Array.from({ length: 50 }, (_, i) => `${i},x`).join('\n');
    const t = parseCsv(text, { maxRows: 10 });
    expect(t.rows).toHaveLength(10);
    expect(t.rows[9]).toEqual(['9', 'x']);
    expect(t.more).toBe(true);
    expect(parseCsv('1\n2\n', { maxRows: 2 }).more).toBe(false);
  });

  it('keeps maxCols values a row, still counting the real width', () => {
    const t = parseCsv('1,2,3,4,5\n6,7', { maxCols: 2 });
    expect(t.rows).toEqual([
      ['1', '2'],
      ['6', '7'],
    ]);
    expect(t.colCount).toBe(5);
  });

  it('cuts a long value', () => {
    expect(parseCsv(`${'x'.repeat(100)},y`, { maxCell: 10 }).rows[0]).toEqual(['x'.repeat(9) + '…', 'y']);
  });

  it('drops a row the end of a partial read cut through', () => {
    const t = parseCsv('a,b\nc,d\ne,f', { partial: true });
    expect(t.rows).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
    expect(t.more).toBe(true);
    // Nor one inside an open quote.
    expect(parseCsv('a,b\n"c\nd', { partial: true }).rows).toEqual([['a', 'b']]);
  });

  it('never cuts a value inside a character', () => {
    expect(parseCsv('😀😀😀', { maxCell: 2 }).rows[0][0]).toBe('…');
    expect(parseCsv('a😀😀', { maxCell: 3 }).rows[0][0]).toBe('a…');
  });

  it('reads an unclosed quote to the end instead of failing', () => {
    expect(parseCsv('a,"b\nc').rows).toEqual([['a', 'b\nc']]);
  });

  it('takes text after a closing quote as part of the value', () => {
    expect(parseCsv('"a"b,c').rows).toEqual([['ab', 'c']]);
  });

  it('uses the delimiter it is given', () => {
    expect(parseCsv('a\tb,c\n1\t2', { delimiter: '\t' }).rows).toEqual([
      ['a', 'b,c'],
      ['1', '2'],
    ]);
  });

  it('runs in linear time on hostile input', () => {
    const wide = Array.from({ length: 200_000 }, () => 'x').join(',');
    const quotes = '"'.repeat(2_000_000);
    const lines = '\n'.repeat(2_000_000);
    const t0 = performance.now();
    expect(parseCsv(wide).colCount).toBe(200_000);
    parseCsv(quotes);
    parseCsv(lines);
    parseCsv(`"${'""'.repeat(500_000)}`);
    expect(performance.now() - t0).toBeLessThan(5_000);
  });
});

describe('sniffDelimiter', () => {
  it('finds what a file is separated by', () => {
    expect(sniffDelimiter('a,b,c\n1,2,3')).toBe(',');
    expect(sniffDelimiter('Artikel;Preis;Datum\nBrot;2,50;01.12.2026\nMilch;1,10;02.12.2026')).toBe(';');
    expect(sniffDelimiter('a\tb\tc\n1\t2\t3')).toBe('\t');
    expect(sniffDelimiter('a|b\n1|2')).toBe('|');
  });

  it('prefers another separator to a comma when both fit, since commas also sit inside values', () => {
    expect(sniffDelimiter('A;1,5;2,5\nB;2,25;3,5\n')).toBe(';');
    expect(sniffDelimiter('Müller;Hauptstr. 1, Berlin;1,50\nSchmidt;Weg 2, Hamburg;2,75\n')).toBe(';');
    expect(sniffDelimiter('1\ta, b\n2\tc, d\n')).toBe('\t');
  });

  it('is not fooled by separators inside quotes', () => {
    expect(sniffDelimiter('"a,b,c";d\n"e,f,g";h')).toBe(';');
  });

  it('falls back to a comma', () => {
    expect(sniffDelimiter('just one column\nand another')).toBe(',');
    expect(sniffDelimiter('')).toBe(',');
  });
});
