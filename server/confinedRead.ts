// Reading a file in a project that the project's own code (or a bot) may have arranged: Crew reads
// it outside any sandbox, so it must not be steered elsewhere. The path is resolved to where it
// really is and must stay in the project, and the file is read through one handle that is checked
// again (/proc/self/fd) after opening, so a folder swapped for a link between the check and the
// read can't point it out of the project. Shared by the chart tool and test reports.

import fs from 'node:fs';
import path from 'node:path';

/**
 * A small text file of the project's (package.json, tsconfig.json, pyproject.toml), or '' when what
 * is at the path is not a regular file of at most `max` bytes. Read on every look at the Tests and
 * Problems tabs, so a pipe there must not block the server (O_NONBLOCK, then fstat), nor a link to
 * a device read forever.
 */
export function readSmallText(file: string, max = 2 ** 20): string {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return '';
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > max) return '';
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (!n) break;
      off += n;
    }
    return buf.subarray(0, off).toString('utf8');
  } catch {
    return '';
  } finally {
    fs.closeSync(fd);
  }
}

const within = (p: string, root: string) => p === root || p.startsWith(root + path.sep);

/** Where `rel` really is, inside the project at `projectPath`; throws when it leads out or is not there. */
export function realInProject(projectPath: string, rel: string): { real: string; root: string } {
  const root = fs.realpathSync(path.resolve(projectPath));
  const abs = path.resolve(root, rel.replace(/^[/\\]+/, ''));
  if (!within(abs, root)) throw new Error('That path is outside the project');
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new Error('There is no such file in the project');
  }
  if (real === root || !within(real, root)) throw new Error('That path is outside the project (through a link)');
  return { real, root };
}

/** Which file is at a path, as written last: changes with each write, unlike mtime (`cp -p` keeps that). */
export const stampOf = (st: fs.Stats) => `${st.dev}:${st.ino}:${st.ctimeMs}`;

/** The bytes of the regular file at `real` (from realInProject), at most `max`, and its stampOf. */
export function readFileIn(real: string, root: string, max: number): { bytes: Buffer; stamp: string } {
  let fd: number;
  try {
    // O_NONBLOCK: a named pipe at that path would otherwise block the server on open.
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    throw new Error('The file is not there, or not a file Crew may read');
  }
  try {
    let opened = real;
    try {
      opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      /* no /proc (not Linux): the realpath check stands */
    }
    if (!within(opened, fs.realpathSync(root))) throw new Error('That path is outside the project (through a link)');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('That is not a file');
    // A hard link is the same file under a second name: the name inside the project says nothing of where else it is.
    if (st.nlink > 1) throw new Error('That file is hard-linked elsewhere, so Crew does not read it');
    if (st.size > max) throw new Error(`The file is too large to read (over ${Math.round(max / 2 ** 20)} MB)`);
    let bytes = Buffer.alloc(st.size);
    let off = 0;
    while (off < bytes.length) {
      const n = fs.readSync(fd, bytes, off, bytes.length - off, off);
      if (!n) break;
      off += n;
    }
    bytes = bytes.subarray(0, off);
    return { bytes, stamp: stampOf(st) };
  } finally {
    fs.closeSync(fd);
  }
}
