import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ADR 111: Claude Code is one engine behind Crew's own types. Only its adapter, under
// server/engines/claude-code/, may import the Claude Agent SDK; everything else uses Crew's types
// (server/engines/types.ts), so a second engine can sit beside it.

const ROOT = path.resolve(import.meta.dirname, '../..');
const ADAPTER = path.join(ROOT, 'server', 'engines', 'claude-code') + path.sep;
/** Any mention of the package as a module specifier: imports, re-exports, side-effect and dynamic imports, subpaths. */
const SDK = /['"`]@anthropic-ai\/claude-agent-sdk(\/[^'"`]*)?['"`]/;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sources(p);
    return /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(e.name) ? [p] : [];
  });
}

describe('the engine boundary', () => {
  it('lets only the Claude Code adapter import the Claude Agent SDK', () => {
    const outside = ['server', 'shared', 'scripts', 'web/src']
      .flatMap((d) => sources(path.join(ROOT, d)))
      .filter((f) => !f.startsWith(ADAPTER))
      .filter((f) => SDK.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f));
    expect(outside).toEqual([]);
  });

  it('has an adapter to hold it', () => {
    expect(fs.existsSync(ADAPTER)).toBe(true);
  });
});
