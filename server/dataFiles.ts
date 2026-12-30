// Reading and writing the JSON files Crew keeps its data in (settings, bots, chats, projects…).
//
// "Not there yet" and "damaged" are different things: taking a damaged file for an empty one would
// save an empty list over the user's chats a moment later. So a good copy of each file is kept
// (backups/last-good: as it was at the last start or before the last save, whichever is later; the
// settings' is always the current one, so a key the user removed doesn't stay behind). A load that
// finds a damaged file sets it aside (backups/damaged), recovers what it can and leaves a notice. A
// file that is gone while its good copy is there starts empty, as whoever deleted it may want, but the
// copy is set aside too: the saves that follow would replace it. A file that can't be read at all (no
// permission, a disk error) stops the start: nothing is known about it, so nothing may replace it. One
// that Crew can do without is moved aside instead.
//
// Imports nothing of Crew's: config.ts needs it before the data folder is settled.

import fs from 'node:fs';
import path from 'node:path';

export type Shape = 'object' | 'list';

export interface Damaged {
  /** Relative to the data folder. */
  file: string;
  /** Where the damaged file is kept; for one that is gone, its good copy. */
  kept: string;
  /** What took its place: the good copy, the entries of the list that were whole, or nothing. 'gone': there was no file. */
  from: 'copy' | 'entries' | 'gone' | null;
}

export class DataFileError extends Error {}

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

const isEntry = (x: unknown) => isObject(x) && typeof x.id === 'string';

interface Content {
  text: string;
  /** Undefined when nothing in the file can be used. */
  data?: unknown;
  whole: boolean;
}

/** Reads a file and judges it; the read's own errors are thrown. */
function readContent(file: string, shape: Shape): Content {
  const text = fs.readFileSync(file, 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { text, whole: false };
  }
  if (shape === 'object') return isObject(data) ? { text, data, whole: true } : { text, whole: false };
  if (!Array.isArray(data)) return { text, whole: false };
  const entries = data.filter(isEntry);
  if (entries.length === data.length) return { text, data, whole: true };
  return { text, data: entries.length ? entries : undefined, whole: false };
}

/** Where a file's good copy is kept; null for a file outside the data folder. */
function lastGoodOf(home: string, file: string): string | null {
  const rel = path.relative(home, file);
  return rel.startsWith('..') || path.isAbsolute(rel) ? null : path.join(home, 'backups', 'last-good', rel);
}

/** Copies hold keys, as the settings do: the folder is the user's alone. */
function privateDir(home: string, dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(home, 'backups'), 0o700);
}

/** Replaces a file whole: on disk before it takes the name, so a power cut leaves the old or the new one. */
export function replaceFile(file: string, text: string, opts: { mode?: number; beforeRename?: () => void } = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', opts.mode);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    opts.beforeRename?.();
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** The good copy, or a save's own step, never costs the save: what fails here is only the copy. */
function attempt(copy: () => void) {
  try {
    copy();
  } catch {
    /* no copy this time */
  }
}

function writeGood(home: string, file: string, text: string) {
  const good = lastGoodOf(home, file);
  if (!good) return;
  privateDir(home, path.dirname(good));
  replaceFile(good, text, { mode: 0o600 });
}

/** Makes the version about to be replaced the good copy. */
function rotate(home: string, file: string) {
  const good = lastGoodOf(home, file);
  if (!good || !fs.existsSync(file)) return;
  privateDir(home, path.dirname(good));
  // A copy, not a hard link: an editor that writes the file in place would damage both.
  const tmp = `${good}.${process.pid}.tmp`;
  fs.copyFileSync(file, tmp);
  fs.renameSync(tmp, good);
}

/** Saves a list; the version it replaces becomes its good copy, once the new one is safely on disk. */
export function writeList(home: string, file: string, data: unknown[]) {
  replaceFile(file, JSON.stringify(data, null, 1), { beforeRename: () => attempt(() => rotate(home, file)) });
}

/** Saves the settings; they hold keys, so the copy follows at once and keeps none that was removed. */
export function writeSettings(home: string, file: string, data: object) {
  const text = JSON.stringify(data, null, 1);
  replaceFile(file, text, { mode: 0o600 });
  attempt(() => writeGood(home, file, text));
}

/** The damaged files met since the start. */
const found: Damaged[] = [];

function read(file: string, shape: Shape): Content | null {
  try {
    return readContent(file, shape);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new DataFileError(`Crew can't read ${file} (${(e as Error).message}). It did not start, so that no data is replaced by an empty file.`);
  }
}

/**
 * Loads a file; a damaged one is set aside and replaced by what can be recovered. `copy`: refresh its
 * good copy when it is whole. `vital`: one that can't be read stops the start; another is moved aside.
 */
export function loadJson(home: string, file: string, shape: Shape, { copy: refresh = true, vital = true } = {}): { data: unknown; damaged?: Damaged } {
  const empty = shape === 'object' ? {} : [];
  let now: Content | null;
  let unreadable = false;
  try {
    now = read(file, shape);
  } catch (e) {
    if (vital) throw e;
    unreadable = true;
    now = { text: '', whole: false };
  }
  if (!now) {
    const good = lastGoodOf(home, file);
    const copy = good ? read(good, shape) : null;
    // Not there yet, or nothing in it to lose.
    if (!good || !copy || (copy.whole && !Object.keys(copy.data as object).length)) return { data: empty };
    return { data: empty, damaged: setAside(home, file, 'gone', (kept) => fs.renameSync(good, kept)) };
  }
  if (now.whole) {
    // Saved only once, or by an older Crew that kept no copies: from here on there is one.
    if (refresh) attempt(() => writeGood(home, file, now.text));
    return { data: now.data };
  }

  const good = lastGoodOf(home, file);
  const copy = good ? read(good, shape) : null;
  const copied = copy?.data && Object.keys(copy.data).length ? copy.data : undefined;
  // Entries that are still there are newer than any copy.
  const data = now.data ?? copied;
  const from = now.data ? 'entries' : copied ? 'copy' : null;
  // What the good copy holds beyond that is kept as well: the next load makes a copy of what was recovered.
  const idsOf = (list: unknown) => (list as { id: string }[]).map((x) => x.id);
  const more = !!copy && (copy.whole ? !!(now.data && copied) && idsOf(copied).some((id) => !idsOf(now.data).includes(id)) : !!copy.text);
  const damaged = setAside(home, file, from, (kept) => {
    // Copied, not moved: cut off here, the next start finds the damaged file again, not a missing one.
    if (unreadable) fs.renameSync(file, kept);
    else fs.copyFileSync(file, kept);
    if (good && more) fs.copyFileSync(good, path.join(path.dirname(kept), `last-good-${path.basename(kept)}`));
    replaceFile(file, JSON.stringify(data ?? empty, null, 1), { mode: unreadable ? undefined : fs.statSync(file).mode & 0o777 });
  });
  return { data: data ?? empty, damaged };
}

/** Runs `keep` with the place to keep the file at, and notes it for the notice. */
function setAside(home: string, file: string, from: Damaged['from'], keep: (kept: string) => void): Damaged {
  const dir = damagedDir(home);
  const kept = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${path.basename(file)}`);
  try {
    privateDir(home, dir);
    keep(kept);
  } catch (e) {
    throw new DataFileError(`${file} is damaged or gone, and Crew can't set aside what is left of it in ${dir} (${(e as Error).message}). It did not start, so that nothing is lost.`);
  }
  const damaged = { file: path.relative(home, file), kept, from };
  found.push(damaged);
  return damaged;
}

const damagedDir = (home: string) => path.join(home, 'backups', 'damaged');

/**
 * Whether one of these files was found damaged or gone, now or at an earlier start, and what was set
 * aside for it is still kept. Entries may be missing from it then, so what they point at must not be
 * cleaned up as nobody's. Deleting what was set aside settles it.
 */
export function mayMissEntries(home: string, names: string[]): boolean {
  let kept: string[];
  try {
    kept = fs.readdirSync(damagedDir(home));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return kept.some((k) => names.some((n) => k.endsWith(`Z-${n}`)));
}

/** Loads every list that has a good copy, so that a damaged one is recovered now. */
export function recoverAll(home: string) {
  const dir = path.join(home, 'backups', 'last-good');
  if (!fs.existsSync(dir)) return;
  for (const rel of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (rel.endsWith('.json') && rel !== 'settings.json') loadJson(home, path.join(home, rel), 'list', { copy: false });
  }
}

/** Moves the good copies to `to`: a migration changes the shape, so one from before must not come back by itself. */
export function retireLastGood(home: string, to: string) {
  const dir = path.join(home, 'backups', 'last-good');
  if (fs.existsSync(dir)) fs.renameSync(dir, to);
}

/** What the browser is told about the damaged files, or null. `waiting`: clean-up waits for them (mayMissEntries), also from an earlier start. */
export function damagedNotice(home: string, waiting: boolean) {
  if (!found.length) {
    if (!waiting) return null;
    return {
      t: 'notify' as const,
      key: 'damaged:earlier',
      level: 'warn' as const,
      title: 'Files from an earlier damage are still set aside',
      body: [`They are in ${damagedDir(home)}.`, "Until you delete that folder, Crew doesn't clean up separate workspaces, speculative fixes or threads it can't match to a chat or Worker."].join(
        '\n',
      ),
    };
  }
  const names = (from: Damaged['from']) =>
    found
      .filter((d) => d.from === from)
      .map((d) => d.file)
      .join(', ');
  const [copy, entries, gone, lost] = [names('copy'), names('entries'), names('gone'), names(null)];
  return {
    t: 'notify' as const,
    key: `damaged:${found.map((d) => d.kept).join('\n')}`,
    level: 'error' as const,
    title: "Some of Crew's data files were damaged or missing",
    body: [
      copy && `Restored from the last good copy: ${copy}. The latest changes may be missing.`,
      entries && `Kept the entries that could still be read: ${entries}.`,
      gone && `Missing, so started empty, with the last good copy set aside: ${gone}.`,
      lost && `Nothing to restore from, so started empty: ${lost}.`,
      `What was set aside is in ${damagedDir(home)}.`,
      waiting && "Until you delete that folder, Crew doesn't clean up separate workspaces, speculative fixes or threads it can't match to a chat or Worker.",
    ]
      .filter(Boolean)
      .join('\n'),
  };
}
