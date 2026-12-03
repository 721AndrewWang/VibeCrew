import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { revertTurn, summarize, TurnRecorder, turnFileDiff } from '../../server/agents/recorder';
import { docx, para } from '../fixtures/officeZip';

let root: string;
let chatId: string;
const newTurn = async (opts?: { maxFiles?: number }) => {
  const rec = new TurnRecorder({ id: crypto.randomUUID(), chatId, botId: 'b', messageId: 'm', projectId: 'p' }, root, { docs: opts });
  await rec.start();
  return rec;
};
const write = (rel: string, buf: Buffer) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), buf);
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-docturn-'));
  chatId = `c_${crypto.randomUUID()}`;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('a turn that changes Word or PowerPoint files', () => {
  it("keeps the document's text from before and after a command changed it", async () => {
    write('report.docx', docx(para('Total: 120') + para('Signed, Andrew')));
    const rec = await newTurn();
    write('report.docx', docx(para('Total: 135') + para('Signed, Andrew')));
    rec.watched(['report.docx']);
    const t = await rec.finish();
    expect(t).not.toBeNull();
    const f = t!.files[0];
    expect(f.textBefore).toBe('Total: 120\nSigned, Andrew');
    expect(f.textAfter).toBe('Total: 135\nSigned, Andrew');
    expect(summarize(t!).files[0].status).toBe('modified');
    expect(turnFileDiff(chatId, t!.id, 'report.docx')).toMatchObject({ textBefore: 'Total: 120\nSigned, Andrew', textAfter: 'Total: 135\nSigned, Andrew' });
  });

  it('marks a new document as added and a removed one as deleted', async () => {
    write('old.docx', docx(para('going away')));
    const rec = await newTurn();
    write('new.docx', docx(para('fresh')));
    fs.rmSync(path.join(root, 'old.docx'));
    rec.watched(['new.docx', 'old.docx']);
    const t = (await rec.finish())!;
    const by = Object.fromEntries(t.files.map((f) => [f.path, f]));
    expect(by['new.docx']).toMatchObject({ textBefore: null, textAfter: 'fresh' });
    expect(by['old.docx']).toMatchObject({ textBefore: 'going away', textAfter: null });
    const status = Object.fromEntries(summarize(t).files.map((f) => [f.path, f.status]));
    expect(status).toEqual({ 'new.docx': 'added', 'old.docx': 'deleted' });
  });

  it("doesn't claim a document was new when the snapshot stopped before reaching it", async () => {
    write('a.docx', docx(para('a')));
    write('b.docx', docx(para('b')));
    const rec = await newTurn({ maxFiles: 1 });
    write('a.docx', docx(para('a2')));
    write('b.docx', docx(para('b2')));
    rec.watched(['a.docx', 'b.docx']);
    const files = (await rec.finish())!.files;
    const unknown = files.filter((f) => f.textBefore === undefined);
    expect(unknown).toHaveLength(1);
    expect(unknown[0].textAfter).toMatch(/^[ab]2$/);
  });

  it('lists a change that left the text alone, with equal texts', async () => {
    write('styled.docx', docx(para('same words')));
    const rec = await newTurn();
    write('styled.docx', docx(`<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>same words</w:t></w:r></w:p>`));
    rec.watched(['styled.docx']);
    const f = (await rec.finish())!.files[0];
    expect(f.textBefore).toBe('same words');
    expect(f.textAfter).toBe('same words');
  });

  it('still does not revert a document, since only its text was kept', async () => {
    write('report.docx', docx(para('v1')));
    const rec = await newTurn();
    const v2 = docx(para('v2'));
    write('report.docx', v2);
    rec.watched(['report.docx']);
    const t = (await rec.finish())!;
    const r = revertTurn(chatId, t.id, root);
    expect(r.skipped).toEqual(['report.docx']);
    expect(fs.readFileSync(path.join(root, 'report.docx')).equals(v2)).toBe(true);
  });

  it("doesn't claim a document was new when it sits where the snapshot didn't look", async () => {
    write('build/out.docx', docx(para('v1')));
    const rec = await newTurn();
    write('build/out.docx', docx(para('v2')));
    rec.watched(['build/out.docx']);
    const f = (await rec.finish())!.files[0];
    expect(f.textBefore).toBeUndefined();
    expect(f.textAfter).toBe('v2');
  });

  it('keeps texts in the turn record only up to its budget', async () => {
    const long = (c: string) => docx(Array.from({ length: 19 }, () => para(c.repeat(100_000))).join(''));
    for (const n of ['a', 'b', 'c']) write(`${n}.docx`, long(n));
    const rec = await newTurn();
    for (const n of ['a', 'b', 'c']) write(`${n}.docx`, long(n.toUpperCase()));
    rec.watched(['a.docx', 'b.docx', 'c.docx']);
    const files = (await rec.finish())!.files;
    const kept = files.filter((f) => f.textAfter !== undefined);
    expect(kept).toHaveLength(2);
    expect(files.filter((f) => f.textBefore === undefined && f.textAfter === undefined)).toHaveLength(1);
  });

  it('leaves other files as they were', async () => {
    write('notes.txt', Buffer.from('a'));
    const rec = await newTurn();
    write('notes.txt', Buffer.from('b'));
    rec.watched(['notes.txt']);
    const f = (await rec.finish())!.files[0];
    expect(f.textBefore).toBeUndefined();
    expect(f.textAfter).toBeUndefined();
    expect(summarize({ ...rec.record }).files[0].status).toBe('unknown');
  });
});
