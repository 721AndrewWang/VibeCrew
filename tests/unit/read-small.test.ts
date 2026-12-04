import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSmallText } from '../../server/confinedRead';

// A project's small configuration file (package.json, tsconfig.json, pyproject.toml), read on
// every look at the Tests and Problems tabs: whatever the project put at its path instead.

describe('reading a small configuration file', () => {
  it('reads a file, and gives nothing for a pipe, a device or a folder instead of waiting', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-small-'));
    fs.writeFileSync(path.join(dir, 'a.json'), '{"x":1}');
    execFileSync('mkfifo', [path.join(dir, 'fifo')]);
    fs.symlinkSync('/dev/zero', path.join(dir, 'zero'));
    fs.mkdirSync(path.join(dir, 'folder'));
    const t = Date.now();
    expect(readSmallText(path.join(dir, 'a.json'))).toBe('{"x":1}');
    for (const f of ['fifo', 'zero', 'folder', 'missing']) expect(readSmallText(path.join(dir, f)), f).toBe('');
    expect(Date.now() - t).toBeLessThan(1000);
  });
});
