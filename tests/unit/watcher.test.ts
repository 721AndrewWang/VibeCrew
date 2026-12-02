// A project's file watcher when the system has no inotify left: Linux caps inotify instances (128
// per user by default) and watches; past the cap fs.watch fails with EMFILE or ENOSPC, chokidar only
// emits an 'error', and edits would go unseen. The watcher must switch to polling instead.
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import chokidar, { type ChokidarOptions, type FSWatcher } from 'chokidar';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countEntries, fallbackNotice, forgetFallback, noteFallback, type TreeWatch, watchTree } from '../../server/watcher';

const ROOT = path.join(__dirname, '..', '..');

let dir: string;
let tree: TreeWatch | null = null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-watch-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one');
});
afterEach(async () => {
  await tree?.close();
  tree = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Made {
  polling: boolean;
  closed: boolean;
}

/**
 * A native watcher on a system out of inotify: it reports the error code `times` times, then, like
 * one that got some directories watched before the limit, reports a change to ghost.txt.
 */
function exhausted(code: string, made: Made, times: number): FSWatcher {
  const w = new EventEmitter() as EventEmitter & { close(): Promise<void> };
  w.close = async () => {
    made.closed = true;
  };
  setTimeout(() => {
    for (let i = 0; i < times; i++) w.emit('error', Object.assign(new Error(`${code}: inotify`), { code }));
    w.emit('all', 'change', path.join(dir, 'ghost.txt'));
  }, 10);
  return w as unknown as FSWatcher;
}

/** Native watchers fail with `code`; polling ones are real. Records each watcher made and its options. */
function failingNative(code: string, calls: ChokidarOptions[], times = 1, made: Made[] = []) {
  return (root: string, options: ChokidarOptions) => {
    calls.push(options);
    const m: Made = { polling: !!options.usePolling, closed: false };
    made.push(m);
    if (!options.usePolling) return exhausted(code, m, times);
    const real = chokidar.watch(root, options);
    const close = real.close.bind(real);
    real.close = () => {
      m.closed = true;
      return close();
    };
    return real;
  };
}

/** Writes `rel` again every 300 ms until `seen` has it (polling needs a first scan before it sees changes). */
async function editUntilSeen(rel: string, seen: string[], ms = 8000) {
  const end = Date.now() + ms;
  let n = 0;
  while (Date.now() < end) {
    if (seen.includes(rel)) return;
    fs.writeFileSync(path.join(dir, rel), `edit ${n++}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

describe('a project watcher out of inotify', () => {
  for (const code of ['EMFILE', 'ENOSPC']) {
    it(`switches to polling on ${code} and still sees edits`, async () => {
      const seen: string[] = [];
      const calls: ChokidarOptions[] = [];
      const fallbacks: [string | undefined, boolean][] = [];
      // Every directory's watch fails, so chokidar reports the error many times: one switch, one notice.
      const made: Made[] = [];
      tree = watchTree(dir, (rel) => seen.push(rel), {
        watch: failingNative(code, calls, 3, made),
        pollMs: 100,
        onFallback: (e, polled) => fallbacks.push([(e as NodeJS.ErrnoException).code, polled]),
      });
      await new Promise((r) => setTimeout(r, 100));
      await editUntilSeen('a.txt', seen);
      expect(seen).toContain('a.txt');
      expect(calls.map((c) => !!c.usePolling)).toEqual([false, true]);
      expect(fallbacks).toEqual([[code, true]]);
      expect(tree.mode).toBe('polling');
      // The native watcher is released, and what it still reports is ignored.
      expect(made.map((m) => [m.polling, m.closed])).toEqual([
        [false, true],
        [true, false],
      ]);
      expect(seen).not.toContain('ghost.txt');
    });
  }

  it('keeps the native watcher on other errors', async () => {
    const calls: ChokidarOptions[] = [];
    const fallbacks: Error[] = [];
    tree = watchTree(dir, () => {}, { watch: failingNative('EACCES', calls), pollMs: 100, onFallback: (e) => fallbacks.push(e) });
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toHaveLength(1);
    expect(fallbacks).toEqual([]);
    expect(tree.mode).toBe('native');
  });

  // Polling stats every file each interval (20,000 files: about 11% of a core and 330 MB), so a
  // large project is left untracked instead.
  it('does not poll a project with more files than the cap', async () => {
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), 'x');
    const seen: string[] = [];
    const calls: ChokidarOptions[] = [];
    const fallbacks: boolean[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel), { watch: failingNative('EMFILE', calls), pollMs: 100, maxPolled: 3, onFallback: (_e, polled) => fallbacks.push(polled) });
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toHaveLength(1);
    expect(fallbacks).toEqual([false]);
    expect(tree.mode).toBe('off');
  });

  // countEntries does not follow symlinks, so polling must not either: a link to a large folder
  // (a dataset, say) would otherwise be polled without counting against the cap.
  it('does not follow symlinks when polling', async () => {
    const big = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-watch-big-'));
    try {
      for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(big, `d${i}.txt`), 'x');
      fs.symlinkSync(big, path.join(dir, 'data'));
      const calls: ChokidarOptions[] = [];
      tree = watchTree(dir, () => {}, { watch: failingNative('EMFILE', calls), pollMs: 100, maxPolled: 3 });
      await new Promise((r) => setTimeout(r, 100));
      expect(tree.mode).toBe('polling');
      expect(calls[1]?.followSymlinks).toBe(false);
    } finally {
      fs.rmSync(big, { recursive: true, force: true });
    }
  });

  it('does not count heavy folders against the cap', async () => {
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', `m${i}.js`), 'x');
    const calls: ChokidarOptions[] = [];
    tree = watchTree(dir, () => {}, { watch: failingNative('EMFILE', calls), pollMs: 100, maxPolled: 3 });
    await new Promise((r) => setTimeout(r, 100));
    expect(tree.mode).toBe('polling');
    expect(calls).toHaveLength(2);
  });

  it('stays closed when closed before the error arrives', async () => {
    const calls: ChokidarOptions[] = [];
    tree = watchTree(dir, () => {}, { watch: failingNative('EMFILE', calls), pollMs: 100 });
    await tree.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toHaveLength(1);
  });

  it('stops polling when closed', async () => {
    const seen: string[] = [];
    const made: Made[] = [];
    tree = watchTree(dir, (rel) => seen.push(rel), { watch: failingNative('EMFILE', [], 1, made), pollMs: 100 });
    await new Promise((r) => setTimeout(r, 100));
    await editUntilSeen('a.txt', seen);
    expect(seen).toContain('a.txt');
    await tree.close();
    tree = null;
    expect(made.every((m) => m.closed)).toBe(true);
    seen.length = 0;
    fs.writeFileSync(path.join(dir, 'a.txt'), 'after close');
    await new Promise((r) => setTimeout(r, 500));
    expect(seen).toEqual([]);
  });
});

// Counting runs on the event loop when the fallback happens: it must stop early inside one huge
// folder, and give up after a time limit (a slow or network file system) as if the folder were too large.
describe('counting what polling would watch', () => {
  it('stops one past the cap, even inside a single large folder', () => {
    for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), 'x');
    expect(countEntries(dir, 3)).toBe(4);
    expect(countEntries(dir, 100)).toBe(51);
  });

  it('counts as over the cap when it runs out of time', () => {
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), 'x');
    expect(countEntries(dir, 100, 0)).toBe(101);
  });

  it('leaves the folder unwatched when counting runs out of time', async () => {
    const calls: ChokidarOptions[] = [];
    tree = watchTree(dir, () => {}, { watch: failingNative('EMFILE', calls), pollMs: 100, countMs: 0 });
    await new Promise((r) => setTimeout(r, 100));
    expect(tree.mode).toBe('off');
    expect(calls).toHaveLength(1);
  });
});

// The server is usually out of inotify at startup, before any browser is connected: the notice is
// kept and sent to each browser that connects.
describe('the fallback notice', () => {
  it('is kept, names the error, and lists projects left untracked', () => {
    expect(fallbackNotice()).toBeNull();
    noteFallback('Shop', 'EMFILE', true);
    const first = fallbackNotice();
    expect(first).toMatchObject({ t: 'notify', level: 'warn' });
    expect(first?.body).toContain('EMFILE');
    expect(first?.body).not.toContain('Shop');
    noteFallback('Monorepo', 'EMFILE', false);
    noteFallback('Monorepo', 'EMFILE', false);
    const second = fallbackNotice();
    expect(second?.body.match(/Monorepo/g)).toHaveLength(1);
    expect(second?.body).not.toContain('Shop');
    // A browser that reconnects gets the same notice again; the key lets it show the notice once.
    expect(second?.key).toBeTruthy();
    expect(second?.key).not.toBe(first?.key);
    expect(fallbackNotice()?.key).toBe(second?.key);
    // A project no longer watched leaves the list.
    forgetFallback('Monorepo');
    expect(fallbackNotice()?.body).not.toContain('Monorepo');
  });
});

// The real failure, not a stand-in: a user namespace whose inotify instance cap is 0 makes fs.watch
// throw EMFILE for real. Machines that refuse unprivileged user namespaces skip it.
function canCapInotify(): boolean {
  try {
    execFileSync('unshare', ['-r', 'sh', '-c', 'echo 0 > /proc/sys/user/max_inotify_instances'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!canCapInotify())('with no inotify instance left (real EMFILE)', () => {
  it('still reports an edit', async () => {
    const probe = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { watchTree } from './server/watcher.ts';
      const dir = process.argv[1];
      let fellBack = '';
      const seen = new Set();
      const tree = watchTree(dir, (rel) => seen.add(rel), { pollMs: 100, onFallback: (e) => { fellBack = e.code; } });
      const end = Date.now() + 8000;
      let n = 0;
      while (Date.now() < end && !seen.has('a.txt')) {
        await new Promise((r) => setTimeout(r, 300));
        fs.writeFileSync(path.join(dir, 'a.txt'), 'edit ' + n++);
      }
      console.log(JSON.stringify({ seen: [...seen], fellBack, mode: tree.mode }));
      await tree.close();
      process.exit(0);
    `;
    const out = await new Promise<string>((resolve, reject) => {
      const p = spawn('unshare', ['-r', 'sh', '-c', 'echo 0 > /proc/sys/user/max_inotify_instances && exec "$0" --import tsx --input-type=module -e "$1" "$2"', process.execPath, probe, dir], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      p.stdout.on('data', (d) => (stdout += d));
      p.stderr.on('data', (d) => (stderr += d));
      const timer = setTimeout(() => p.kill('SIGKILL'), 30_000);
      p.on('error', reject);
      p.on('close', () => clearTimeout(timer));
      p.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`probe exited ${code}: ${stderr}`))));
    });
    const result = JSON.parse(out.trim().split('\n').pop() || '{}');
    expect(result).toEqual({ seen: expect.arrayContaining(['a.txt']), fellBack: 'EMFILE', mode: 'polling' });
  });
});
