// CSV and TSV files as tables through the sheet preview route (server/csvPreview): the files the
// browser can't read as text, or that are too large to send whole.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CrewServer, startServer } from '../helpers/server';

let crew: CrewServer;
let projectId: string;
let root: string;

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  projectId = b.projects[0].id;
  root = b.projects[0].path;
});
afterAll(() => crew?.stop());

const write = (rel: string, data: Buffer | string) => {
  fs.writeFileSync(path.join(root, rel), data);
  return rel;
};
const preview = (rel: string) => crew.api('GET', `/projects/${projectId}/sheet-preview?path=${encodeURIComponent(rel)}`);

describe('a CSV file as a table', () => {
  it('reads UTF-8, naming its one sheet after the file', async () => {
    fs.writeFileSync(path.join(root, 'budget.csv'), '﻿Item,Amount\r\nRent,3400\r\n"Food, misc",612.5\r\n');
    const r = await preview('budget.csv');
    expect(r.status).toBe(200);
    expect(r.sheets).toEqual([{ name: 'budget' }]);
    expect(r.shown).toMatchObject({
      index: 0,
      rows: [
        ['Item', 'Amount'],
        ['Rent', '3400'],
        ['Food, misc', '612.5'],
      ],
      rowCount: 3,
      colCount: 2,
      truncated: false,
    });
  });

  it('reads what Excel saves on a Chinese system (GB18030) and its "Unicode text" (UTF-16)', async () => {
    // 项目,金额 / 房租,3400 in GB18030.
    const gb = Buffer.from([0xcf, 0xee, 0xc4, 0xbf, 0x2c, 0xbd, 0xf0, 0xb6, 0xee, 0x0a, 0xb7, 0xbf, 0xd7, 0xe2, 0x2c, 0x33, 0x34, 0x30, 0x30, 0x0a]);
    fs.writeFileSync(path.join(root, 'gb.csv'), gb);
    expect((await preview('gb.csv')).shown.rows).toEqual([
      ['项目', '金额'],
      ['房租', '3400'],
    ]);
    fs.writeFileSync(path.join(root, 'unicode.txt.csv'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('项目\t金额\r\n房租\t3400\r\n', 'utf16le')]));
    expect((await preview('unicode.txt.csv')).shown.rows).toEqual([
      ['项目', '金额'],
      ['房租', '3400'],
    ]);
  });

  it('reads traditional Chinese saved as GBK', async () => {
    // 這個會議記錄,123 in GBK: most of these characters have an ASCII second byte.
    const gbk = Buffer.from('30CCgJX+12jTm+SbLDEyMwo=', 'base64');
    expect(new TextDecoder('gb18030').decode(gbk)).toBe('這個會議記錄,123\n');
    expect((await preview(write('trad.csv', gbk))).shown.rows).toEqual([['這個會議記錄', '123']]);
  });

  it('reads what Excel saves on a Western system (Windows-1252), not as Chinese', async () => {
    fs.writeFileSync(path.join(root, 'west.csv'), Buffer.from('Name|City\nR\xe9my|M\xfcnchen\nCaf\xe9|Paris\n', 'latin1'));
    expect((await preview('west.csv')).shown.rows).toEqual([
      ['Name', 'City'],
      ['Rémy', 'München'],
      ['Café', 'Paris'],
    ]);
  });

  it('keeps UTF-8 when the first part of a large file has no line break to stop at', async () => {
    // Old Mac Excel ends lines with CR alone; whatever byte the read stops at, it stays UTF-8.
    for (const pad of ['', 'x', 'xx']) {
      fs.writeFileSync(path.join(root, 'mac.csv'), pad + '项目,金额\r'.repeat(400_000));
      const r = await preview('mac.csv');
      expect(r.shown.rows[1], JSON.stringify(pad)).toEqual(['项目', '金额']);
      expect(r.shown.more).toBe(true);
    }
  });

  it('says a first row too long to show is too long, not that the file is empty', async () => {
    fs.writeFileSync(path.join(root, 'wide.csv'), 'a,'.repeat(2_500_000));
    const r = await preview('wide.csv');
    expect(r.shown.rows).toEqual([]);
    expect(r.shown.more).toBe(true);
  });

  it('separates a .tsv by tabs', async () => {
    fs.writeFileSync(path.join(root, 'data.tsv'), 'a,b\tc\n1\t2\n');
    expect((await preview('data.tsv')).shown.rows).toEqual([
      ['a,b', 'c'],
      ['1', '2'],
    ]);
  });

  it('shows the first part of a large file, whole rows only, and says there is more', async () => {
    const line = `${'x'.repeat(5000)},${'y'.repeat(5000)}\n`;
    fs.writeFileSync(path.join(root, 'big.csv'), line.repeat(1000)); // about 10 MB
    const r = await preview('big.csv');
    expect(r.status).toBe(200);
    expect(r.shown.more).toBe(true);
    expect(r.shown.truncated).toBe(true);
    expect(r.shown.rows.length).toBeGreaterThan(100);
    expect(r.shown.rows.length).toBeLessThan(1000);
    expect(r.shown.rows.every((row: string[]) => row.length === 2 && row[1] === 'y'.repeat(5000))).toBe(true);
  });

  it('says why it cannot show a file', async () => {
    expect((await preview('nope.csv')).status).toBe(404);
    fs.symlinkSync('/etc/hosts', path.join(root, 'link.csv'));
    expect((await preview('link.csv')).status).toBe(422);
    fs.mkdirSync(path.join(root, 'folder.csv'));
    expect((await preview('folder.csv')).status).toBe(400);
    expect((await preview('../../etc/passwd.csv')).status).toBe(400);
    fs.writeFileSync(path.join(root, 'locked.csv'), 'a,b\n');
    fs.chmodSync(path.join(root, 'locked.csv'), 0o000);
    const locked = await preview('locked.csv');
    // Root reads it anyway; anyone else is told plainly, not about Excel.
    if (locked.status !== 200) {
      expect(locked.status).toBe(422);
      expect(locked.error ?? locked.message ?? JSON.stringify(locked)).not.toMatch(/Excel/);
    }
  });
});
