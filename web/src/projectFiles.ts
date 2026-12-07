// Which files a project has, for telling a file's name from text that merely looks like one
// ("console.log", "v1.2.3"). One list per project, shared by every message on screen and read
// again, at most every few seconds, as the project's files change.

import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import { useStore } from './store';

const AGAIN_MS = 3000;

interface Entry {
  /** null: the list can't be had (too many files, or the read failed), so nothing is known. */
  files: Set<string> | null | undefined;
  version: number;
  wanted: number;
  busy: boolean;
  at: number;
  timer?: ReturnType<typeof setTimeout>;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function same(a: Set<string> | null | undefined, b: Set<string> | null): boolean {
  if (!a || !b) return a === b;
  if (a.size !== b.size) return false;
  for (const f of a) if (!b.has(f)) return false;
  return true;
}

function ensure(projectId: string, version: number) {
  let e = entries.get(projectId);
  if (!e) {
    e = { files: undefined, version: -1, wanted: version, busy: false, at: 0 };
    entries.set(projectId, e);
  }
  const entry = e;
  entry.wanted = Math.max(entry.wanted, version);
  if (entry.busy || entry.timer || entry.version >= entry.wanted) return;
  const read = () => {
    entry.timer = undefined;
    entry.busy = true;
    entry.at = Date.now();
    const asked = entry.wanted;
    const done = (files: Set<string> | null) => {
      entry.busy = false;
      entry.version = asked;
      // The same list keeps its identity, so nothing that depends on it is drawn again.
      if (!same(entry.files, files)) {
        entry.files = files;
        for (const l of listeners) l();
      }
      if (entry.wanted > asked) ensure(projectId, entry.wanted);
    };
    api.projectFiles(projectId).then(
      (r) => done(r.truncated ? null : new Set(r.files)),
      () => done(null),
    );
  };
  const wait = entry.at + AGAIN_MS - Date.now();
  if (wait > 0) entry.timer = setTimeout(read, wait);
  else read();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** The project's files (paths relative to its folder), or null while, or when, they are not known. */
export function useKnownFiles(projectId: string | null | undefined): Set<string> | null {
  const version = useStore((s) => (projectId ? s.filesVersion[projectId] || 0 : 0));
  const files = useSyncExternalStore(subscribe, () => (projectId ? entries.get(projectId)?.files : undefined));
  useEffect(() => {
    if (projectId) ensure(projectId, version);
  }, [projectId, version]);
  return files ?? null;
}
