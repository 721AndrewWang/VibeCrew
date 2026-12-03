import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Claude Code drops a whole MCP server whose tool schema it can't take: z.record becomes JSON
// Schema's propertyNames, and with it every Crew tool vanished from the bots (the demo agent, which
// reads no schema, didn't notice; only the tests with real Claude Code did).

const FILES = ['server/agents/crewTools.ts'];

describe("Crew's tool schemas", () => {
  it('use no map types (z.record) that Claude Code refuses', () => {
    for (const f of FILES) expect(fs.readFileSync(path.join(import.meta.dirname, '..', '..', f), 'utf8'), f).not.toMatch(/z\.record\(/);
  });
});
