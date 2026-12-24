// The data folder carries a schema version (settings.json → schemaVersion). Each change to the
// shape of the stored JSON is one entry below; on start the ones newer than the folder run in
// order, after the JSON files are backed up. Folder moves from the VibeCrew days are handled
// earlier, in config.ts, because they decide where the data folder is at all.

import fs from 'node:fs';
import path from 'node:path';
import { loadJson, recoverAll, replaceFile, retireLastGood } from './dataFiles';

export interface Migration {
  /** The schema version this migration brings the folder up to. */
  version: number;
  title: string;
  /** Edits the files. Read them with loadJson (server/dataFiles): a damaged one is not an empty one. */
  run(home: string): void;
}

export const MIGRATIONS: Migration[] = [];

export const SCHEMA_VERSION = Math.max(1, ...MIGRATIONS.map((m) => m.version));

export class NewerDataError extends Error {
  constructor(found: number, supported: number) {
    super(`The data directory was written by a newer version of Crew (schema ${found}; this version supports up to ${supported}). Upgrade Crew, or use a different data directory (CREW_HOME).`);
  }
}

function readSettings(home: string): Record<string, unknown> {
  return loadJson(home, path.join(home, 'settings.json'), 'object', { copy: false }).data as Record<string, unknown>;
}

/** Backs up the JSON files (not messages or worktrees) before a migration touches them. */
function backup(home: string, fromVersion: number): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(home, 'backups', `schema-${fromVersion}-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(home)) if (f.endsWith('.json')) fs.copyFileSync(path.join(home, f), path.join(dir, f));
  return dir;
}

/**
 * Brings the data folder up to date. Returns the migrations that ran (none on a fresh or current
 * folder). Throws NewerDataError when the folder is ahead of this build.
 */
export function migrate(home: string, migrations: Migration[] = MIGRATIONS, target = SCHEMA_VERSION): Migration[] {
  const file = path.join(home, 'settings.json');
  const settings = readSettings(home);
  const fresh = !fs.existsSync(file);
  const from = fresh ? target : Number(settings.schemaVersion) || 0;
  if (from > target) throw new NewerDataError(from, target);
  const pending = migrations.filter((m) => m.version > from && m.version <= target).sort((a, b) => a.version - b.version);
  const stamp = (version: number) => {
    replaceFile(file, JSON.stringify({ ...readSettings(home), schemaVersion: version }, null, 1), { mode: 0o600 });
  };
  if (pending.length) {
    // While the copies still have the shape of the files: a list damaged now is recovered, whether a step looks at it or not.
    recoverAll(home);
    retireLastGood(home, path.join(backup(home, from), 'last-good'));
  }
  for (const m of pending) {
    m.run(home);
    // Each step is stamped as it lands, so a crash in the middle resumes from the right place.
    stamp(m.version);
  }
  if (from < target && !fresh) stamp(target);
  return pending;
}
