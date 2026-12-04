import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ruffBin } from '../../server/checkRunner';

// Which Ruff the Problems tab runs (server/checkRunner ruffBin): the project's virtualenv's, the
// one on the PATH, or else uv's, at the version the project pins, so its results are the project's.

const project = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ruff-'));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text, { mode: 0o755 });
  }
  return { id: 'p_r', name: 'r', path: dir } as never;
};
const bin = (names: string[]) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-bin-'));
  for (const n of names) fs.writeFileSync(path.join(dir, n), '#!/bin/sh\n', { mode: 0o755 });
  return dir;
};

describe('the Ruff a check runs', () => {
  it("is the project's virtualenv's first", () => {
    expect(ruffBin(project({ '.venv/bin/ruff': '' }), bin(['ruff', 'uvx']))).toBe("'./.venv/bin/ruff'");
  });

  it('is the one on the PATH next', () => {
    expect(ruffBin(project({}), bin(['ruff', 'uvx']))).toBe('ruff');
  });

  it("is uv's when there is no other, at the version the project pins exactly", () => {
    expect(ruffBin(project({}), bin(['uvx']))).toBe('uvx ruff');
    expect(ruffBin(project({ 'pyproject.toml': '[project.optional-dependencies]\ndev = ["pytest>=8", "ruff==0.6.9"]\n' }), bin(['uvx']))).toBe('uvx ruff@0.6.9');
    // Or the pre-commit hook's version, which is what the project's commits are checked with.
    expect(
      ruffBin(project({ '.pre-commit-config.yaml': 'repos:\n  - repo: https://github.com/astral-sh/ruff-pre-commit\n    rev: v0.14.11\n    hooks:\n      - id: ruff-check\n' }), bin(['uvx'])),
    ).toBe('uvx ruff@0.14.11');
    // A range is no one version: uv's latest.
    expect(ruffBin(project({ 'pyproject.toml': 'dev = ["ruff>=0.6,<0.7"]\n' }), bin(['uvx']))).toBe('uvx ruff');
  });

  it('is plain ruff when none is there at all, so the run says it is not installed', () => {
    expect(ruffBin(project({}), bin([]))).toBe('ruff');
  });
});
