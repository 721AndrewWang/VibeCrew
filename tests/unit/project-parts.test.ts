import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findParts } from '../../server/projectParts';

// Which folders of a project are parts of their own (server/projectParts findParts).

const tree = (files: string[]) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-parts-'));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), '{}');
  }
  return dir;
};

describe("a project's parts", () => {
  it('are never a folder a command would read as an option', () => {
    expect(findParts(tree(['-P/package.json', '-/pyproject.toml', 'web/package.json']))).toEqual(['web']);
  });

  it('are found among folders however many files sit beside them', () => {
    const dir = tree(['zfrontend/package.json']);
    for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(dir, `f${i}.txt`), '');
    expect(findParts(dir)).toEqual(['zfrontend']);
  });
});

describe("a part's own tools", () => {
  it("are the part's virtualenv's, else the project's, never a folder of the part's name inside it", async () => {
    const { venvBin } = await import('../../server/testRunner');
    const { partOf } = await import('../../server/projectParts');
    const root = tree(['backend/pyproject.toml', 'backend/backend/.venv/bin/python', '.venv/bin/python']);
    const project = { id: 'p_x', name: 'x', path: root } as never;
    expect(venvBin(partOf(project, 'backend'), 'python')).toBe(`'${path.join(root, '.venv/bin/python')}'`);
    fs.rmSync(path.join(root, '.venv'), { recursive: true });
    expect(venvBin(partOf(project, 'backend'), 'python')).toBeNull();
  });

  it("are installed with the workspace's package manager when the part has no lockfile", async () => {
    const { pmOf, partOf } = await import('../../server/projectParts');
    const root = tree(['pnpm-lock.yaml', 'packages/a/package.json']);
    expect(pmOf(partOf({ id: 'p_y', name: 'y', path: root } as never, 'packages/a'))).toBe('pnpm');
  });
});
