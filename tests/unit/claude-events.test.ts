import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeEvents } from '../../server/engines/claude-code/events';
import { CASES } from '../fixtures/claude-stream';
import { captureTurn } from '../fixtures/turn-stream-capture';

// ADR 111: the Claude Code engine turns its SDK's messages into Crew's turn events, and the chat
// stream reads only those. What a turn shows must not change: each case is compared with what
// TurnStream made of the same SDK messages before the mapping existed (the golden file, recorded
// at 9a22205).

const golden = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/claude-stream.golden.json'), 'utf8'));

describe("Claude Code's messages as Crew's turn events", () => {
  for (const c of CASES) {
    it(c.name, () => {
      const got = captureTurn((stream) => {
        const map = new ClaudeEvents();
        for (const m of c.messages) for (const e of map.events(m)) stream.handle(e);
        stream.finish(map.result(c.result));
      });
      expect(got).toEqual(golden[c.name]);
    });
  }

  it('covers every case in the recording', () => {
    expect(Object.keys(golden).sort()).toEqual(CASES.map((c) => c.name).sort());
  });
});
