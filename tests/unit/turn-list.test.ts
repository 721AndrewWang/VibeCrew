// The Changes list names each turn's files, but a turn record holds every file's text before and
// after (35 MB for one turn that touched a package cache). Listing a chat's turns read and parsed
// every record whole, on the event loop: about 1 s and 280 MB more server memory for one chat on
// this machine. A listing reads a small summary kept beside each record instead.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listTurns, revertTurn, TurnRecorder, turnSummary } from '../../server/agents/recorder';
import { DATA } from '../../server/config';

let root: string;
let chatId: string;
const projectId = 'p_turnlist';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-turnlist-'));
  chatId = `c_${crypto.randomUUID()}`;
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.join(DATA.turns, chatId), { recursive: true, force: true });
});

/** A finished turn that wrote each of `files` (relative path → new text). */
async function turn(files: Record<string, string>, startedAt?: number) {
  const rec = new TurnRecorder({ id: `t_${crypto.randomUUID().slice(0, 8)}`, chatId, botId: 'b', messageId: 'm', projectId }, root);
  await rec.start();
  if (startedAt) rec.record.startedAt = startedAt;
  for (const [rel, text] of Object.entries(files)) {
    rec.beforeEdit(path.join(root, rel));
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return (await rec.finish())!;
}

const turnFileOf = (id: string, ext: string) => path.join(DATA.turns, chatId, `${id}${ext}`);
const recordFile = (id: string) => turnFileOf(id, '.json');

describe("a chat's list of turns", () => {
  it('lists each turn once, newest first, with its files and their status', async () => {
    fs.writeFileSync(path.join(root, 'keep.txt'), 'old');
    const a = await turn({ 'keep.txt': 'new' }, 1000);
    const b = await turn({ 'made.txt': 'hello' }, 2000);
    const list = listTurns(chatId);
    expect(list.map((t) => t.id)).toEqual([b.id, a.id]);
    expect(list[1].files).toEqual([{ path: 'keep.txt', source: 'tool', status: 'modified' }]);
    expect(list[0].files).toEqual([{ path: 'made.txt', source: 'tool', status: 'added' }]);
    // Listing again gives the same, and what is kept beside the records is not taken for a turn.
    expect(listTurns(chatId)).toEqual(list);
  });

  it('does not read the records again to list them', async () => {
    const a = await turn({ 'x.txt': 'a'.repeat(1000) });
    const first = listTurns(chatId);
    // The record now says something else, at the same size and time: a listing that read it would show that.
    const file = recordFile(a.id);
    const st = fs.statSync(file);
    const other = JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), botId: 'X' });
    fs.writeFileSync(file, other.padEnd(st.size, ' ').slice(0, st.size));
    fs.utimesSync(file, st.atimeMs / 1000, st.mtimeMs / 1000);
    expect(listTurns(chatId)).toEqual(first);
  });

  it('shows a turn as undone once it is', async () => {
    fs.writeFileSync(path.join(root, 'u.txt'), 'before');
    const a = await turn({ 'u.txt': 'after' });
    expect(listTurns(chatId)[0].reverted).toBeUndefined();
    revertTurn(chatId, a.id, root);
    expect(listTurns(chatId)[0].reverted).toBe(true);
  });

  it('lists records written before summaries were kept, or whose summary is damaged', async () => {
    const a = await turn({ 'one.txt': '1' }, 1000);
    const b = await turn({ 'two.txt': '2' }, 2000);
    listTurns(chatId);
    const dir = path.join(DATA.turns, chatId);
    const kept = fs.readdirSync(dir).filter((n) => n !== `${a.id}.json` && n !== `${b.id}.json`);
    expect(kept.length).toBeGreaterThan(0);
    for (const n of kept) fs.rmSync(path.join(dir, n));
    fs.writeFileSync(path.join(dir, `${b.id}.json`).replace(/\.json$/, '.summary'), '{not json');
    const list = listTurns(chatId);
    expect(list.map((t) => [t.id, t.files.map((f) => f.path)])).toEqual([
      [b.id, ['two.txt']],
      [a.id, ['one.txt']],
    ]);
  });

  it('keeps nothing beside the records that an older Crew would take for a record', async () => {
    await turn({ 'o.txt': 'x' });
    listTurns(chatId);
    const dir = path.join(DATA.turns, chatId);
    const records = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    expect(records.map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).files).every(Array.isArray)).toBe(true);
    expect(fs.readdirSync(dir).length).toBeGreaterThan(records.length);
  });

  it('reads and writes nothing outside the turns folder, whatever ids a request names', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-turnlist-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'cfg.json'), JSON.stringify({ id: 'cfg', files: [], startedAt: 1 }));
      const up = path.relative(path.join(DATA.turns, chatId), outside);
      expect(turnSummary(chatId, path.join(up, 'cfg'))).toBeNull();
      expect(listTurns(path.relative(DATA.turns, outside))).toEqual([]);
      expect(turnSummary(path.relative(DATA.turns, outside), 'cfg')).toBeNull();
      expect(fs.readdirSync(outside)).toEqual(['cfg.json']);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('skips a damaged record instead of failing the whole list', async () => {
    const a = await turn({ 'ok.txt': 'x' });
    fs.writeFileSync(path.join(DATA.turns, chatId, 't_broken.json'), JSON.stringify({ id: 't_broken', startedAt: 5 }));
    expect(listTurns(chatId).map((t) => t.id)).toEqual([a.id]);
  });

  it('keeps the summary as the record is written, so the first listing reads no record either', async () => {
    const a = await turn({ 'w.txt': 'x' });
    expect(fs.existsSync(turnFileOf(a.id, '.summary'))).toBe(true);
  });

  it("tells which project a turn happened in without reading its record's texts", async () => {
    const a = await turn({ 'p.txt': 'x' });
    expect(turnSummary(chatId, a.id)?.projectId).toBe(projectId);
    expect(turnSummary(chatId, 't_missing')).toBeNull();
  });
});
