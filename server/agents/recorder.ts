import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TurnFile, TurnRecord, TurnSummary } from '../../shared/types';
import { DATA } from '../config';
import { replaceFile } from '../dataFiles';
import { type DocSnapshot, type DocText, isTextDoc, isUncovered, readDocInfo, snapshotDocs } from '../docText';
import { isBinary } from '../projects';
import { untrusted } from '../untrusted';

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

/** Chat and turn ids are plain names (uid): one from a request that is not leads nowhere. */
const PLAIN_ID = /^[A-Za-z0-9_-]+$/;

function turnDir(chatId: string) {
  if (!PLAIN_ID.test(chatId)) throw new Error('No such chat');
  return path.join(DATA.turns, chatId);
}

/** A turn's record (`.json`) or the summary kept beside it (`.summary`: an older Crew lists every `.json` as a record). */
function turnFile(chatId: string, turnId: string, ext: '.json' | '.summary') {
  if (!PLAIN_ID.test(turnId)) throw new Error('No such turn');
  return path.join(turnDir(chatId), `${turnId}${ext}`);
}

/** New bytes one turn's start may copy into the document backups. */
const MAX_BACKUP_BYTES = 200 * 1024 * 1024;
/** Turns per project whose documents can still be undone; older ones lose their copies. */
const KEEP_TURNS = 100;
/** What one project's copies may take on disk; past it the oldest turns give theirs up. */
const MAX_PROJECT_BYTES = 2 * 1024 * 1024 * 1024;
/** A copy no turn refers to is removed only once it is this old: a turn just starting may be about to. */
const BACKUP_GRACE_MS = 24 * 3600_000;
const HASH = /^[0-9a-f]{64}$/;

/** Where the copies of a project's Word and PowerPoint files are kept, by content hash. */
export function docBackupDir(projectId: string) {
  return path.join(DATA.docBackups, projectId);
}

type BackupIndex = { turns: { id: string; hashes: string[] }[]; latest: string[] };

const hashes = (v: unknown): string[] => (Array.isArray(v) ? v.filter((h): h is string => typeof h === 'string' && HASH.test(h)) : []);

/**
 * The index, keeping only well-formed entries; empty if there is none. One that is damaged no longer
 * says which turn needs which copy: every copy is noted as the oldest turn's, to go when its time comes.
 */
function readIndex(dir: string): BackupIndex {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
    if (!Array.isArray(raw?.turns)) throw new Error('not an index');
    const turns = raw.turns.filter((t: unknown) => typeof (t as { id?: unknown })?.id === 'string');
    return { turns: turns.map((t: { id: string; hashes?: unknown }) => ({ id: t.id, hashes: hashes(t.hashes) })), latest: hashes(raw?.latest) };
  } catch (e) {
    const none = (e as NodeJS.ErrnoException).code === 'ENOENT';
    return { turns: none ? [] : [{ id: 'recovered', hashes: hashes(fs.readdirSync(dir)) }], latest: [] };
  }
}

function writeIndex(dir: string, index: BackupIndex) {
  replaceFile(path.join(dir, 'index.json'), JSON.stringify(index));
}

/**
 * Notes which copies a finished turn needs and which the latest snapshot holds (latest undefined:
 * leave it), then removes the copies nothing needs any more. Past KEEP_TURNS turns, or past
 * maxBytes on disk, the oldest turns give theirs up.
 */
function updateBackups(projectId: string, turn: { id: string; hashes: string[] } | null, latest: string[] | undefined, maxBytes = MAX_PROJECT_BYTES) {
  const dir = docBackupDir(projectId);
  if (!fs.existsSync(dir)) return;
  const index = readIndex(dir);
  if (turn?.hashes.length) index.turns.push(turn);
  if (latest) index.latest = latest;
  index.turns = index.turns.slice(-KEEP_TURNS);
  const size = new Map<string, number>();
  const sizeOf = (h: string) => {
    if (!size.has(h)) {
      let n = 0;
      try {
        n = fs.statSync(path.join(dir, h)).size;
      } catch {
        /* gone */
      }
      size.set(h, n);
    }
    return size.get(h) as number;
  };
  const total = () => [...new Set([...index.latest, ...index.turns.flatMap((t) => t.hashes)])].reduce((a, h) => a + sizeOf(h), 0);
  // The turn just recorded keeps its copies whatever the size: its undo is the one most likely wanted.
  while (index.turns.length > 1 && total() > maxBytes) index.turns.shift();
  writeIndex(dir, index);
  const used = new Set([...index.latest, ...index.turns.flatMap((t) => t.hashes)]);
  const old = Date.now() - BACKUP_GRACE_MS;
  for (const name of fs.readdirSync(dir)) {
    if (name === 'index.json' || used.has(name) || !(HASH.test(name) || name.endsWith('.tmp'))) continue;
    try {
      if (fs.statSync(path.join(dir, name)).mtimeMs < old) fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      /* gone already */
    }
  }
}

/** A project's backups untouched this long, with no such project, are swept. */
const SWEEP_AFTER_MS = 7 * 24 * 3600_000;

/**
 * Removes the backups of projects that no longer exist, e.g. one deleted while a bot was working
 * in it. An empty list is taken as "couldn't read the projects", not "there are none"; and only
 * folders untouched for a week go, so a misread list can't wipe recent backups.
 */
export function sweepDocBackups(liveProjectIds: Iterable<string>) {
  const live = new Set(liveProjectIds);
  if (!live.size) return;
  const old = Date.now() - SWEEP_AFTER_MS;
  let names: string[] = [];
  try {
    names = fs.readdirSync(DATA.docBackups);
  } catch {
    return;
  }
  for (const n of names) {
    if (live.has(n)) continue;
    try {
      if (fs.statSync(path.join(DATA.docBackups, n)).mtimeMs < old) fs.rmSync(path.join(DATA.docBackups, n), { recursive: true, force: true });
    } catch {
      /* gone already */
    }
  }
}

/** Removes a project's document backups, when the project itself goes. */
export function forgetDocBackups(projectId: string) {
  fs.rmSync(docBackupDir(projectId), { recursive: true, force: true });
}

/** Keeps the bytes an undo is about to replace, noted like a turn's own copies. */
function keepCopy(abs: string, hash: string, dir: string, turnId: string) {
  try {
    const dest = path.join(dir, hash);
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.copyFileSync(abs, tmp);
      if (hashOf(tmp) !== hash) return fs.rmSync(tmp, { force: true });
      fs.renameSync(tmp, dest);
    }
    const index = readIndex(dir);
    index.turns.push({ id: `undo:${turnId}:${Date.now()}`, hashes: [hash] });
    index.turns = index.turns.slice(-KEEP_TURNS);
    writeIndex(dir, index);
  } catch {
    /* best effort: the undo itself goes ahead */
  }
}

/** sha256 of a file's bytes; null if there is no such file; undefined if it can't be read. */
function hashOf(abs: string): string | null | undefined {
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile()) return undefined;
    return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
}

/** Tracks the files one bot turn touches so the turn can be reviewed and undone. */
export class TurnRecorder {
  readonly record: TurnRecord;
  private files = new Map<string, TurnFile>();
  /** The text of the project's Word and PowerPoint files when the turn started (see start). */
  private docs: DocSnapshot = { texts: new Map(), saved: new Map(), uncovered: [], complete: false };

  constructor(
    opts: { id: string; chatId: string; botId: string; messageId: string; projectId: string },
    private root: string,
    private limits: { docs?: { maxFiles?: number; ms?: number; maxBytes?: number; maxStoreBytes?: number } } = {},
  ) {
    this.record = { ...opts, startedAt: Date.now(), files: [] };
  }

  /**
   * Reads the project's documents before the bot starts and keeps a copy of each, so their changes
   * can be shown and undone later.
   */
  async start() {
    const { maxBytes = MAX_BACKUP_BYTES, maxStoreBytes: _, ...rest } = this.limits.docs ?? {};
    this.docs = await snapshotDocs(this.root, { ...rest, store: { dir: docBackupDir(this.record.projectId), maxBytes } });
  }

  /** Whether rel surely did not exist when the turn started. */
  private absentBefore(rel: string): boolean {
    return !this.docs.texts.has(rel) && this.docs.complete && !isUncovered(this.docs, rel);
  }

  /** A document's text before the turn: null if it did not exist, undefined if not known. */
  private textBefore(rel: string): DocText {
    if (this.docs.texts.has(rel)) return this.docs.texts.get(rel) ?? undefined;
    return this.absentBefore(rel) ? null : undefined;
  }

  /** The hash a document's earlier copy is kept under: null if it did not exist, undefined if there is none. */
  private copyBefore(rel: string): string | null | undefined {
    return this.docs.saved.get(rel) ?? (this.absentBefore(rel) ? null : undefined);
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
    const docsNow = await readDocInfo(docs.map((rel) => path.join(this.root, rel)));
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
      let doc: Pick<TurnFile, 'textBefore' | 'textAfter' | 'docBefore' | 'docAfter'> = {};
      if (isTextDoc(f.path)) {
        const now = docsNow.get(abs);
        let text: Pick<TurnFile, 'textBefore' | 'textAfter'> = { textBefore: this.textBefore(f.path), textAfter: now?.text };
        // The record is one JSON file read whole: past the budget a document's texts are not kept.
        const size = (text.textBefore?.length ?? 0) + (text.textAfter?.length ?? 0);
        if (kept + size > MAX_TURN_TEXT) text = {};
        else kept += size;
        doc = { ...text, docBefore: this.copyBefore(f.path), docAfter: now?.hash };
      }
      files.push({ ...f, after, binary: f.binary || s.binary, tooLarge: f.tooLarge || s.tooLarge, ...doc });
    }
    const keep = files.flatMap((f) => (f.docBefore ? [f.docBefore] : []));
    try {
      updateBackups(this.record.projectId, files.length ? { id: this.record.id, hashes: keep } : null, [...this.docs.saved.values()], this.limits.docs?.maxStoreBytes);
    } catch {
      /* the backups are a convenience: a failed clean-up must not lose the turn */
    }
    if (!files.length) return null;
    this.record.files = files.sort((a, b) => a.path.localeCompare(b.path));
    fs.mkdirSync(turnDir(this.record.chatId), { recursive: true });
    writeTurn(this.record.chatId, this.record);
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
    return JSON.parse(fs.readFileSync(turnFile(chatId, turnId, '.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * A turn's summary, from the file kept beside its record while that still matches the record's
 * size and time; otherwise from the record, keeping the summary for next time, so listing a chat's
 * turns does not read every file's text in them. Null if no such turn.
 */
export function turnSummary(chatId: string, turnId: string): TurnSummary | null {
  let file: string;
  let sumFile: string;
  let stamp: string;
  try {
    file = turnFile(chatId, turnId, '.json');
    sumFile = turnFile(chatId, turnId, '.summary');
    const st = fs.statSync(file);
    // Whole milliseconds: a record is only ever rewritten by an undo, which changes its size too.
    stamp = `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return null;
  }
  try {
    const kept = JSON.parse(fs.readFileSync(sumFile, 'utf8'));
    if (kept?.stamp === stamp && kept.summary?.id === turnId) return kept.summary;
  } catch {
    /* none yet, or damaged: made again below */
  }
  const t = loadTurn(chatId, turnId);
  // A damaged record is left out, not the whole list.
  if (!Array.isArray(t?.files)) return null;
  return keepSummary(sumFile, stamp, t);
}

/** Writes the summary beside a record; it is only a shortcut, so failing to is no failure. */
function keepSummary(sumFile: string, stamp: string, t: TurnRecord): TurnSummary {
  const summary = summarize(t);
  try {
    const tmp = `${sumFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ stamp, summary }));
    fs.renameSync(tmp, sumFile);
  } catch {
    /* made again at the next listing */
  }
  return summary;
}

/** Writes a turn's record, and its summary with it (records from before summaries get theirs when listed). */
function writeTurn(chatId: string, t: TurnRecord) {
  const file = turnFile(chatId, t.id, '.json');
  fs.writeFileSync(file, JSON.stringify(t));
  try {
    const st = fs.statSync(file);
    keepSummary(turnFile(chatId, t.id, '.summary'), `${st.size}:${Math.floor(st.mtimeMs)}`, t);
  } catch {
    /* made at the next listing */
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
    .map((n) => turnSummary(chatId, n.slice(0, -5)))
    .filter((t): t is TurnSummary => !!t)
    .sort((a, b) => b.startedAt - a.startedAt);
}

export function deleteTurns(chatId: string) {
  // An id that is not a plain name has no turns folder: nothing to remove, and a chat's removal goes on.
  if (!PLAIN_ID.test(chatId)) return;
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
    // A Word or PowerPoint file comes back from its copy in the project's document backups.
    if (f.before === undefined && f.docBefore !== undefined) {
      const dir = docBackupDir(t.projectId);
      const copy = f.docBefore && path.join(dir, f.docBefore);
      // Only a copy whose bytes still match the hash it was kept under is used.
      if (copy && (!HASH.test(f.docBefore ?? '') || hashOf(copy) !== f.docBefore)) {
        // A damaged copy goes, so the next turn that sees this version keeps it afresh.
        if (HASH.test(f.docBefore ?? '')) fs.rmSync(copy, { force: true });
        skipped.push(f.path);
        continue;
      }
      // Never through a link (it could point anywhere), nor over a folder.
      let kind: fs.Stats | null = null;
      try {
        kind = fs.lstatSync(abs);
      } catch {
        /* not there */
      }
      if (kind && !kind.isFile()) {
        skipped.push(f.path);
        continue;
      }
      const current = hashOf(abs);
      // Unless forced, only a file still exactly as the turn left it is replaced.
      if (!force && (f.docAfter === undefined || current !== f.docAfter)) {
        conflicts.push(f.path);
        continue;
      }
      // What is replaced or removed is kept too, in case it held someone else's work.
      if (current) keepCopy(abs, current, dir, t.id);
      if (!copy) fs.rmSync(abs, { force: true });
      else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.copyFileSync(copy, abs);
      }
      reverted.push(f.path);
      continue;
    }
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
    writeTurn(chatId, t);
  }
  return { turn: t, reverted, conflicts, skipped };
}

/** Files each undone turn has named to its chat already: forcing the rest after a conflict rewrites them again. */
const announced = new Map<string, Set<string>>();

/**
 * What the chat is told after the user undoes a turn: whose changes, and which files are back. The
 * files change back quietly (no outside-edit note), so without it the bot goes on as if its edits
 * were still there. A bot chose the file names: they go in as untrusted text. Null when nothing new is back.
 */
export function revertNotice(turn: Pick<TurnRecord, 'id' | 'startedAt'>, bot: string, reverted: string[]): string | null {
  const seen = announced.get(turn.id) ?? new Set<string>();
  const fresh = reverted.filter((f) => !seen.has(f));
  if (!fresh.length) return null;
  for (const f of fresh) seen.add(f);
  announced.set(turn.id, seen);
  const files = fresh.slice(0, 10).join(', ') + (fresh.length > 10 ? `, and ${fresh.length - 10} more` : '');
  const one = fresh.length === 1;
  return `The user undid ${bot}'s changes from ${new Date(turn.startedAt).toISOString()}: ${untrusted('revert', files)} ${one ? 'is' : 'are'} back to how ${one ? 'it was' : 'they were'} before that turn. Work from the files as they are now.`;
}
