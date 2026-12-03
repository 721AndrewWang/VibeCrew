import fs from 'node:fs';
import path from 'node:path';
import type { TurnFile, TurnRecord, TurnSummary } from '../../shared/types';
import { DATA } from '../config';
import { type DocSnapshot, type DocText, isTextDoc, isUncovered, readDocs, snapshotDocs } from '../docText';
import { isBinary } from '../projects';

const MAX_SNAPSHOT = 1024 * 1024;
/** The document text one turn record may hold, before and after together. */
const MAX_TURN_TEXT = 8 * 1024 * 1024;

type Snapshot = { content: string | null; binary?: boolean; tooLarge?: boolean };

function snapshot(abs: string): Snapshot {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return { content: null };
    if (st.size > MAX_SNAPSHOT) return { content: null, tooLarge: true };
    const buf = fs.readFileSync(abs);
    if (isBinary(buf)) return { content: null, binary: true };
    return { content: buf.toString('utf8') };
  } catch {
    return { content: null };
  }
}

function turnDir(chatId: string) {
  return path.join(DATA.turns, chatId);
}

/** Tracks the files one bot turn touches so the turn can be reviewed and undone. */
export class TurnRecorder {
  readonly record: TurnRecord;
  private files = new Map<string, TurnFile>();
  /** The text of the project's Word and PowerPoint files when the turn started (see start). */
  private docs: DocSnapshot = { texts: new Map(), uncovered: [], complete: false };

  constructor(
    opts: { id: string; chatId: string; botId: string; messageId: string; projectId: string },
    private root: string,
    private limits: { docs?: { maxFiles?: number; ms?: number } } = {},
  ) {
    this.record = { ...opts, startedAt: Date.now(), files: [] };
  }

  /** Reads the project's documents before the bot starts, so their changes can be shown later. */
  async start() {
    this.docs = await snapshotDocs(this.root, this.limits.docs);
  }

  /** A document's text before the turn: null if it did not exist, undefined if not known. */
  private docBefore(rel: string): DocText {
    if (this.docs.texts.has(rel)) return this.docs.texts.get(rel) ?? undefined;
    return this.docs.complete && !isUncovered(this.docs, rel) ? null : undefined;
  }

  private rel(p: string): string | null {
    const abs = path.resolve(this.root, p);
    const root = path.resolve(this.root);
    if (!abs.startsWith(root + path.sep)) return null;
    return path.relative(root, abs).split(path.sep).join('/');
  }

  /** Called before an edit tool runs. */
  beforeEdit(filePath: string | undefined) {
    if (!filePath) return;
    const rel = this.rel(filePath);
    if (!rel || this.files.has(rel)) return;
    const s = snapshot(path.join(this.root, rel));
    this.files.set(rel, { path: rel, before: s.binary || s.tooLarge ? undefined : s.content, binary: s.binary, tooLarge: s.tooLarge, source: 'tool' });
  }

  /** Files that changed on disk during the turn (e.g. by a shell command). */
  watched(paths: string[]) {
    for (const rel of paths) {
      if (this.files.has(rel)) continue;
      this.files.set(rel, { path: rel, before: undefined, source: 'watch' });
    }
  }

  async finish(): Promise<TurnRecord | null> {
    this.record.endedAt = Date.now();
    const files: TurnFile[] = [];
    const docs = [...this.files.keys()].filter(isTextDoc);
    const docsNow = await readDocs(docs.map((rel) => path.join(this.root, rel)));
    let kept = 0;
    for (const f of this.files.values()) {
      const abs = path.join(this.root, f.path);
      let isDir = false;
      try {
        isDir = fs.statSync(abs).isDirectory();
      } catch {
        /* deleted */
      }
      if (isDir) continue;
      const s = snapshot(abs);
      const after = s.binary || s.tooLarge ? undefined : s.content;
      if (f.source === 'tool' && f.before !== undefined && f.before === after) continue;
      if (f.source === 'watch' && f.before === undefined && after === null && !fs.existsSync(abs) && !this.docs.texts.has(f.path)) {
        // Created and removed again within the turn (temp files); a document seen at the start was really deleted.
        continue;
      }
      let doc: Pick<TurnFile, 'textBefore' | 'textAfter'> = {};
      if (isTextDoc(f.path)) {
        doc = { textBefore: this.docBefore(f.path), textAfter: docsNow.get(abs) };
        // The record is one JSON file read whole: past the budget a document's texts are not kept.
        const size = (doc.textBefore?.length ?? 0) + (doc.textAfter?.length ?? 0);
        if (kept + size > MAX_TURN_TEXT) doc = {};
        else kept += size;
      }
      files.push({ ...f, after, binary: f.binary || s.binary, tooLarge: f.tooLarge || s.tooLarge, ...doc });
    }
    if (!files.length) return null;
    this.record.files = files.sort((a, b) => a.path.localeCompare(b.path));
    fs.mkdirSync(turnDir(this.record.chatId), { recursive: true });
    fs.writeFileSync(path.join(turnDir(this.record.chatId), `${this.record.id}.json`), JSON.stringify(this.record));
    return this.record;
  }
}

function statusOf(f: { before?: string | null; after?: string | null }) {
  return f.before === undefined ? 'unknown' : f.before === null ? 'added' : f.after === null ? 'deleted' : 'modified';
}

export function summarize(t: TurnRecord): TurnSummary {
  return {
    ...t,
    files: t.files.map((f) => ({
      path: f.path,
      source: f.source,
      status: statusOf(f.before === undefined && f.textBefore !== undefined ? { before: f.textBefore, after: f.textAfter } : f),
    })),
  };
}

export function loadTurn(chatId: string, turnId: string): TurnRecord | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(turnDir(chatId), `${turnId}.json`), 'utf8'));
  } catch {
    return null;
  }
}

export function listTurns(chatId: string): TurnSummary[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(turnDir(chatId)).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map((n) => loadTurn(chatId, n.slice(0, -5)))
    .filter((t): t is TurnRecord => !!t)
    .sort((a, b) => b.startedAt - a.startedAt)
    .map(summarize);
}

export function deleteTurns(chatId: string) {
  fs.rmSync(turnDir(chatId), { recursive: true, force: true });
}

export function turnFileDiff(chatId: string, turnId: string, rel: string) {
  const t = loadTurn(chatId, turnId);
  const f = t?.files.find((x) => x.path === rel);
  if (!t || !f) return null;
  return { path: rel, before: f.before, after: f.after, binary: f.binary, tooLarge: f.tooLarge, source: f.source, textBefore: f.textBefore, textAfter: f.textAfter };
}

/**
 * Restores the files of a turn. Files edited again since the turn are reported as conflicts
 * and left alone unless force is set.
 */
export function revertTurn(chatId: string, turnId: string, root: string, force = false) {
  const t = loadTurn(chatId, turnId);
  if (!t) throw new Error('No record found for this turn');
  const reverted: string[] = [];
  const conflicts: string[] = [];
  const skipped: string[] = [];
  for (const f of t.files) {
    const abs = path.join(root, f.path);
    if (f.before === undefined) {
      skipped.push(f.path);
      continue;
    }
    const now = snapshot(abs);
    const current = now.binary || now.tooLarge ? undefined : now.content;
    if (!force && f.after !== undefined && current !== f.after) {
      conflicts.push(f.path);
      continue;
    }
    if (f.before === null) fs.rmSync(abs, { force: true });
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.before);
    }
    reverted.push(f.path);
  }
  if (!conflicts.length) {
    t.reverted = true;
    fs.writeFileSync(path.join(turnDir(chatId), `${turnId}.json`), JSON.stringify(t));
  }
  return { turn: t, reverted, conflicts, skipped };
}
