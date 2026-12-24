import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { docBackupDir, revertTurn, summarize, sweepDocBackups, TurnRecorder, turnFileDiff } from '../../server/agents/recorder';
import { docx, para } from '../fixtures/officeZip';

let root: string;
let chatId: string;
let projectId: string;
const newTurn = async (opts?: { maxFiles?: number; maxBytes?: number; maxStoreBytes?: number }) => {
  const rec = new TurnRecorder({ id: crypto.randomUUID(), chatId, botId: 'b', messageId: 'm', projectId }, root, { docs: opts });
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
  projectId = `p_${crypto.randomUUID()}`;
});
const read = (rel: string) => fs.readFileSync(path.join(root, rel));
const exists = (rel: string) => fs.existsSync(path.join(root, rel));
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

describe('undoing a turn that changed Word or PowerPoint files', () => {
  it('puts back the exact file a command rewrote', async () => {
    const v1 = docx(para('v1'));
    write('report.docx', v1);
    const rec = await newTurn();
    write('report.docx', docx(para('v2')));
    rec.watched(['report.docx']);
    const t = (await rec.finish())!;
    const r = revertTurn(chatId, t.id, root);
    expect(r).toMatchObject({ reverted: ['report.docx'], skipped: [], conflicts: [] });
    expect(read('report.docx').equals(v1)).toBe(true);
  });

  it('removes a document the turn created and brings back one it deleted', async () => {
    const old = docx(para('going away'));
    write('old.docx', old);
    const rec = await newTurn();
    write('new.deck.pptx', docx(para('fresh')));
    fs.rmSync(path.join(root, 'old.docx'));
    rec.watched(['new.deck.pptx', 'old.docx']);
    const t = (await rec.finish())!;
    expect(revertTurn(chatId, t.id, root).reverted.sort()).toEqual(['new.deck.pptx', 'old.docx']);
    expect(exists('new.deck.pptx')).toBe(false);
    expect(read('old.docx').equals(old)).toBe(true);
  });

  it('restores a document whose text could not be read, since it keeps the bytes', async () => {
    const odd = Buffer.from('not really a zip');
    write('odd.docx', odd);
    const rec = await newTurn();
    write('odd.docx', docx(para('now a real one')));
    rec.watched(['odd.docx']);
    const t = (await rec.finish())!;
    expect(revertTurn(chatId, t.id, root).reverted).toEqual(['odd.docx']);
    expect(read('odd.docx').equals(odd)).toBe(true);
  });

  it('leaves a document changed again later alone unless forced', async () => {
    const v1 = docx(para('v1'));
    write('report.docx', v1);
    const rec = await newTurn();
    write('report.docx', docx(para('v2')));
    rec.watched(['report.docx']);
    const t = (await rec.finish())!;
    const v3 = docx(para('v3 by hand'));
    write('report.docx', v3);
    expect(revertTurn(chatId, t.id, root)).toMatchObject({ reverted: [], conflicts: ['report.docx'] });
    expect(read('report.docx').equals(v3)).toBe(true);
    expect(revertTurn(chatId, t.id, root, true).reverted).toEqual(['report.docx']);
    expect(read('report.docx').equals(v1)).toBe(true);
  });

  it('skips a document it could not back up within its budget', async () => {
    write('big.docx', docx(para('x'.repeat(5000))));
    const rec = await newTurn({ maxBytes: 10 });
    write('big.docx', docx(para('changed')));
    rec.watched(['big.docx']);
    const t = (await rec.finish())!;
    expect(revertTurn(chatId, t.id, root).skipped).toEqual(['big.docx']);
  });

  it('stores an unchanged document once across turns, and drops backups nothing needs', async () => {
    write('keep.docx', docx(para('same')));
    write('edit.docx', docx(para('e0')));
    const dir = docBackupDir(projectId);
    const blobs = () => fs.readdirSync(dir).filter((n) => /^[0-9a-f]{64}$/.test(n));
    for (let i = 1; i <= 3; i++) {
      const rec = await newTurn();
      write('edit.docx', docx(para(`e${i}`)));
      rec.watched(['edit.docx']);
      await rec.finish();
    }
    // keep.docx once, and every version of edit.docx a turn can still undo to (e0, e1, e2).
    expect(blobs()).toHaveLength(4);
    // A backup no turn refers to, old enough not to belong to a turn still starting, is removed.
    const stray = path.join(dir, 'f'.repeat(64));
    fs.writeFileSync(stray, 'x');
    const day = (Date.now() - 2 * 24 * 3600_000) / 1000;
    fs.utimesSync(stray, day, day);
    const rec = await newTurn();
    rec.watched([]);
    await rec.finish();
    expect(fs.existsSync(stray)).toBe(false);
    // The new turn's start copied the latest edit.docx (e3) too.
    expect(blobs()).toHaveLength(5);
  });

  it('backs up the bytes on disk, even when a new version kept the old size and time', async () => {
    // As cp -p or rsync -t leave it: new bytes, same size, same whole-second time.
    const t0 = new Date('2026-01-01T00:00:00Z');
    write('a.docx', Buffer.from('AAAAAAAA'));
    fs.utimesSync(path.join(root, 'a.docx'), t0, t0);
    await (await newTurn()).finish();
    write('a.docx', Buffer.from('BBBBBBBB'));
    fs.utimesSync(path.join(root, 'a.docx'), t0, t0);
    const rec = await newTurn();
    write('a.docx', Buffer.from('CCCCCCCCCC'));
    rec.watched(['a.docx']);
    const t = (await rec.finish())!;
    expect(revertTurn(chatId, t.id, root).reverted).toEqual(['a.docx']);
    expect(read('a.docx').toString()).toBe('BBBBBBBB');
  });

  it("won't restore from a copy whose bytes don't match", async () => {
    write('report.docx', docx(para('v1')));
    const rec = await newTurn();
    write('report.docx', docx(para('v2')));
    rec.watched(['report.docx']);
    const t = (await rec.finish())!;
    fs.writeFileSync(path.join(docBackupDir(projectId), t.files[0].docBefore!), 'damaged');
    expect(revertTurn(chatId, t.id, root).skipped).toEqual(['report.docx']);
    expect(read('report.docx').equals(docx(para('v2')))).toBe(true);
  });

  it('keeps a copy of what undoing replaces or removes', async () => {
    write('report.docx', docx(para('v1')));
    const rec = await newTurn();
    const v2 = docx(para('v2'));
    write('report.docx', v2);
    const other = docx(para('someone else saved this meanwhile'));
    write('other.docx', other);
    rec.watched(['report.docx', 'other.docx']);
    const t = (await rec.finish())!;
    expect(revertTurn(chatId, t.id, root).reverted.sort()).toEqual(['other.docx', 'report.docx']);
    const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
    for (const b of [v2, other]) expect(fs.readFileSync(path.join(docBackupDir(projectId), sha(b))).equals(b)).toBe(true);
  });

  it('never writes through a link, even when forced', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-outside-'));
    try {
      write('report.docx', docx(para('v1')));
      const rec = await newTurn();
      write('report.docx', docx(para('v2')));
      rec.watched(['report.docx']);
      const t = (await rec.finish())!;
      fs.rmSync(path.join(root, 'report.docx'));
      fs.writeFileSync(path.join(outside, 'target.docx'), 'outside');
      fs.symlinkSync(path.join(outside, 'target.docx'), path.join(root, 'report.docx'));
      const r = revertTurn(chatId, t.id, root, true);
      expect(r.reverted).toEqual([]);
      expect(fs.readFileSync(path.join(outside, 'target.docx'), 'utf8')).toBe('outside');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('gives up the oldest turns once the backups pass their size limit', async () => {
    write('deck.pptx', Buffer.alloc(4000, 1));
    const ids: string[] = [];
    for (let i = 2; i <= 5; i++) {
      const rec = await newTurn({ maxStoreBytes: 10_000 });
      write('deck.pptx', Buffer.alloc(4000, i));
      rec.watched(['deck.pptx']);
      ids.push((await rec.finish())!.id);
    }
    // Copies older than the grace period are what the limit removes; age them all.
    const dir = docBackupDir(projectId);
    const day = (Date.now() - 2 * 24 * 3600_000) / 1000;
    for (const n of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, n), day, day);
    const rec = await newTurn({ maxStoreBytes: 10_000 });
    rec.watched([]);
    await rec.finish();
    const bytes = fs
      .readdirSync(dir)
      .filter((n) => /^[0-9a-f]{64}$/.test(n))
      .reduce((a, n) => a + fs.statSync(path.join(dir, n)).size, 0);
    expect(bytes).toBeLessThanOrEqual(10_000);
    write('deck.pptx', Buffer.alloc(4000, 5));
    expect(revertTurn(chatId, ids[0], root).skipped).toEqual(['deck.pptx']);
  });

  it('sweeps away the backups of projects long gone, and never on an empty project list', () => {
    const gone = docBackupDir(`p_gone_${crypto.randomUUID()}`);
    const recent = docBackupDir(`p_recent_${crypto.randomUUID()}`);
    for (const d of [gone, recent, docBackupDir(projectId)]) fs.mkdirSync(d, { recursive: true });
    const week = (Date.now() - 8 * 24 * 3600_000) / 1000;
    fs.utimesSync(gone, week, week);
    fs.utimesSync(docBackupDir(projectId), week, week);
    sweepDocBackups([]);
    expect(fs.existsSync(gone), 'an empty list means the projects could not be read').toBe(true);
    sweepDocBackups([projectId]);
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.existsSync(recent), 'recent backups wait').toBe(true);
    expect(fs.existsSync(docBackupDir(projectId))).toBe(true);
  });

  it('replaces a damaged copy once undo has found it out', async () => {
    const v1 = docx(para('v1'));
    write('report.docx', v1);
    const rec = await newTurn();
    write('report.docx', docx(para('v2')));
    rec.watched(['report.docx']);
    const t = (await rec.finish())!;
    const copy = path.join(docBackupDir(projectId), t.files[0].docBefore!);
    fs.writeFileSync(copy, Buffer.alloc(v1.length, 0));
    expect(revertTurn(chatId, t.id, root).skipped).toEqual(['report.docx']);
    // The next turn that sees v1 keeps it again.
    write('report.docx', v1);
    const rec2 = await newTurn();
    write('report.docx', docx(para('v3')));
    rec2.watched(['report.docx']);
    const t2 = (await rec2.finish())!;
    expect(revertTurn(chatId, t2.id, root).reverted).toEqual(['report.docx']);
    expect(read('report.docx').equals(v1)).toBe(true);
  });

  it.each(['', '{"turns":[{"id":"a","ha', '{}'])('can still undo older turns after the index was damaged (%j)', async (text) => {
    write('a.docx', docx(para('one')));
    const first = await newTurn();
    write('a.docx', docx(para('two')));
    first.watched(['a.docx']);
    const t = (await first.finish())!;
    const dir = docBackupDir(projectId);
    fs.writeFileSync(path.join(dir, 'index.json'), text);
    const day = (Date.now() - 2 * 24 * 3600_000) / 1000;
    for (const n of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, n), day, day);
    const second = await newTurn();
    write('a.docx', docx(para('three')));
    second.watched(['a.docx']);
    const t2 = (await second.finish())!;
    revertTurn(chatId, t2.id, root);
    revertTurn(chatId, t.id, root);
    expect(read('a.docx').equals(docx(para('one')))).toBe(true);
  });

  it('keeps cleaning up when the index holds malformed entries', async () => {
    write('a.docx', docx(para('a')));
    await (await newTurn()).finish();
    const dir = docBackupDir(projectId);
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ turns: [{ id: 'x' }, { hashes: ['../../etc'] }, null], latest: 'nope' }));
    const stray = path.join(dir, 'e'.repeat(64));
    fs.writeFileSync(stray, 'x');
    const day = (Date.now() - 2 * 24 * 3600_000) / 1000;
    fs.utimesSync(stray, day, day);
    await (await newTurn()).finish();
    expect(fs.existsSync(stray)).toBe(false);
  });
});
