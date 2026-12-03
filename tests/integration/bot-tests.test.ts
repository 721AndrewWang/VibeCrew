// A bot runs the project's tests with Crew's run_tests tool: the run is the Tests tab's (the user
// sees it, marked with the bot's name), the bot gets a summary, and the bot's permission level and
// gate apply as for its own commands. The demo agent calls the tool when asked to run the tests.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestRunState } from '../../shared/types';
import { type CrewServer, ROOT, startServer, waitFor, waitTurn } from '../helpers/server';

let crew: CrewServer;
let projectId: string;
let chatId: string;

const FAILING = "import { describe, expect, it } from 'vitest';\ndescribe('math', () => {\n  it('compares', () => {\n    expect({ a: 1 }).toEqual({ a: 2 });\n  });\n});\n";

const testRun = async (): Promise<TestRunState> => (await crew.api('GET', `/projects/${projectId}/tests`)).run;
const toolPart = (reply: any) => reply.parts.find((p: any) => p.type === 'tool' && p.name === 'mcp__crew__run_tests');

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  const chief = b.bots.find((x: any) => x.name === 'Chief');
  chatId = b.chats.find((c: any) => c.kind === 'dm' && c.botIds[0] === chief.id).id;
  projectId = b.projects[0].id;
  const dir = b.projects[0].path;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, devDependencies: { vitest: '*' } }));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['tests/**/*.test.mjs'] } };\n");
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'tests', 'math.test.mjs'), FAILING);
  await crew.api('PATCH', `/chats/${chatId}`, { permission: 'auto' });
});
afterAll(() => crew?.stop());

describe('run_tests', () => {
  it("runs the project's tests as the Tests tab's run, and tells the bot what failed", async () => {
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'please run the tests' });
    const reply = await waitTurn(crew.api, chatId, sent.seq, 90_000);
    const part = toolPart(reply);
    expect(part?.status).toBe('done');
    expect(part.result).toMatch(/^Tests failed: 1 failed, 0 passed/);
    expect(part.result).toContain('1. tests/math.test.mjs:3\n<untrusted source="test-output">\nmath › compares\n');
    expect(part.result).toContain('deeply equal');
    const run = await testRun();
    expect(run).toMatchObject({ status: 'failed', by: 'Chief', counts: { passed: 0, failed: 1, skipped: 0 } });
  });

  it('waits for a run already going that covers what it asked for, instead of starting another', async () => {
    const slow = path.join((await crew.api('GET', '/bootstrap')).projects[0].path, 'tests', 'slow.test.mjs');
    fs.writeFileSync(slow, "import { it } from 'vitest';\nit('waits', async () => { await new Promise((r) => setTimeout(r, 3000)); });\n");
    const mine = (await crew.api('POST', `/projects/${projectId}/tests/run`, {})).run;
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'please run the tests' });
    const reply = await waitTurn(crew.api, chatId, sent.seq, 90_000);
    const part = toolPart(reply);
    expect(part?.status).toBe('done');
    expect(part.result).toMatch(/^A run that covers these tests was already going; here is how it ended\.\nTests failed: 1 failed, 1 passed/);
    const run = await testRun();
    expect(run.startedAt).toBe(mine.startedAt);
    expect(run.by).toBeUndefined();
    fs.rmSync(slow);
  });

  it("asks the user first when the bot's commands need asking, as a Bash call would", async () => {
    const before = (await testRun()).startedAt;
    // Bots come with "always allow" rules for npx vitest and the like; without them, the command asks.
    const chief = (await crew.api('GET', '/bootstrap')).bots.find((x: any) => x.name === 'Chief');
    await crew.api('PATCH', `/bots/${chief.id}`, { allowRules: [] });
    await crew.api('PATCH', `/chats/${chatId}`, { permission: 'ask' });
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'please run the tests' });
    const card = await waitFor(async () => {
      const { messages } = await crew.api('GET', `/chats/${chatId}/messages?limit=30`);
      for (const m of messages) for (const p of m.parts || []) if (p.type === 'approval' && p.status === 'pending') return p;
      return null;
    }, 30_000);
    expect(card.toolName).toBe('Bash');
    expect(String(card.input?.command ?? card.detail ?? JSON.stringify(card))).toMatch(/vitest run/);
    await crew.api('POST', `/approvals/${card.id}`, { decision: 'deny' });
    const reply = await waitTurn(crew.api, chatId, sent.seq, 90_000);
    expect(toolPart(reply)?.status).toBe('error');
    expect((await testRun()).startedAt).toBe(before);
    await crew.api('PATCH', `/chats/${chatId}`, { permission: 'auto' });
    await crew.api('PATCH', `/bots/${chief.id}`, { allowRules: chief.allowRules });
  });

  it('is refused to a read-only bot, and runs nothing', async () => {
    const before = (await testRun()).startedAt;
    await crew.api('PATCH', `/chats/${chatId}`, { permission: 'plan' });
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'please run the tests' });
    const reply = await waitTurn(crew.api, chatId, sent.seq, 90_000);
    const part = toolPart(reply);
    expect(part?.status).toBe('error');
    expect(part.result).toMatch(/read-only/);
    expect((await testRun()).startedAt).toBe(before);
    await crew.api('PATCH', `/chats/${chatId}`, { permission: 'auto' });
  });
});
