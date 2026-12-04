// Records tests/fixtures/claude-stream.golden.json: what TurnStream made of each stream case BEFORE
// ADR 111's mapping, when it read the SDK's messages itself. Run it in a worktree at that commit
// (9a22205), with this file and the fixtures copied in:
//   git worktree add /tmp/crew-9a22205 9a22205
//   cp tests/fixtures/{claude-stream,turn-stream-capture,record-claude-golden}.ts /tmp/crew-9a22205/tests/fixtures/
//   (cd /tmp/crew-9a22205 && ln -s "$OLDPWD/node_modules" node_modules && CREW_HOME=$(mktemp -d) npx tsx tests/fixtures/record-claude-golden.ts)
//   cp /tmp/crew-9a22205/tests/fixtures/claude-stream.golden.json tests/fixtures/
import fs from 'node:fs';
import path from 'node:path';
import { CASES } from './claude-stream';
import { captureTurn } from './turn-stream-capture';

const out: Record<string, unknown> = {};
for (const c of CASES) {
  out[c.name] = captureTurn((stream) => {
    // The old API: SDK messages and the SDK's result, as they were handed to TurnStream.
    const old = stream as unknown as { handle(m: unknown): void; finish(r: unknown): void };
    for (const m of c.messages) old.handle(m);
    old.finish(c.result);
  });
}
fs.writeFileSync(path.join(import.meta.dirname, 'claude-stream.golden.json'), `${JSON.stringify(out, null, 2)}\n`);
console.log(`recorded ${Object.keys(out).length} cases`);
