import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CANONICAL_TOOLS } from '../../server/engines/types';

// ADR 111: Crew's gates read tool calls in one vocabulary, Claude Code's tool names and input
// shapes; every engine's adapter translates its own calls into it. A gate that checks a name outside
// the vocabulary would never fire for any engine but one: this keeps the two in step.

const ROOT = path.resolve(import.meta.dirname, '../..');
/** Where Crew decides what a tool call may do. */
const GATES = ['server/guard.ts', 'server/agents/permissions.ts', 'server/orchestrator/permissionGate.ts', 'server/hardening/commands.ts', 'server/untrusted.ts', 'server/safety.ts'];

/** Tool names a file compares a call's name with, or lists in a set of tools. */
function checkedNames(src: string): string[] {
  const names = new Set<string>();
  for (const m of src.matchAll(/\b(?:toolName|tool|name)\s*[!=]==\s*'([A-Za-z]+)'/g)) names.add(m[1]);
  for (const m of src.matchAll(/case '([A-Za-z]+)':/g)) names.add(m[1]);
  for (const m of src.matchAll(/\b(?:[A-Z_]*TOOLS|READ_ONLY)\s*=\s*new Set\(\[([^\]]*)\]\)/g)) for (const n of m[1].matchAll(/'([A-Za-z]+)'/g)) names.add(n[1]);
  // Tool names are capitalized; the gates also compare command names (rm, npm) and permission levels.
  return [...names].filter((n) => /^[A-Z]/.test(n));
}

describe("Crew's canonical tool vocabulary", () => {
  it('holds every tool name a gate checks', () => {
    const vocabulary = new Set<string>(CANONICAL_TOOLS);
    const outside = GATES.flatMap((f) => checkedNames(fs.readFileSync(path.join(ROOT, f), 'utf8')).map((n) => `${f}: ${n}`)).filter((x) => !vocabulary.has(x.split(': ')[1]));
    expect(outside).toEqual([]);
  });

  it('finds the names the gates check (the scan itself works)', () => {
    const seen = new Set(GATES.flatMap((f) => checkedNames(fs.readFileSync(path.join(ROOT, f), 'utf8'))));
    for (const n of ['Bash', 'Edit', 'Write', 'Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']) expect(seen.has(n), n).toBe(true);
  });
});
