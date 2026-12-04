// A bot checks the code with Crew's check_code tool: the run is the Problems tab's (the user sees
// it, marked with the bot's name), the bot gets a summary, and the bot's permission level applies
// as for its own commands. The demo agent calls the tool when asked to check the code.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckRunState } from '../../shared/types';
import { type CrewServer, ROOT, startServer, waitTurn } from '../helpers/server';

let crew: CrewServer;
let projectId: string;
let chatId: string;

const checkRun = async (): Promise<CheckRunState> => (await crew.api('GET', `/projects/${projectId}/checks`)).run;
const toolPart = (reply: any) => reply.parts.find((p: any) => p.type === 'tool' && p.name === 'mcp__crew__check_code');

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  const chief = b.bots.find((x: any) => x.name === 'Chief');
  chatId = b.chats.find((c: any) => c.kind === 'dm' && c.botIds[0] === chief.id).id;
  projectId = b.projects[0].id;
  const dir = b.projects[0].path;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, devDependencies: { typescript: '*' } }));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ['src'] }));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const n: number = "s";\n');
  await crew.api('PATCH', `/chats/${chatId}`, { permission: 'auto' });
});
afterAll(() => crew?.stop());

describe('check_code', () => {
  it("runs the project's checkers as the Problems tab's run, and tells the bot what they found", async () => {
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'please check the code' });
    const reply = await waitTurn(crew.api, chatId, sent.seq, 90_000);
    const part = toolPart(reply);
    expect(part?.status).toBe('done');
    expect(part.result).toMatch(/^Checks found 1 error/);
    expect(part.result).toContain('1. src/b.ts:1:14 error TS2322\n<untrusted source="check-output">\nType ');
    expect(await checkRun()).toMatchObject({ status: 'problems', by: 'Chief', counts: { errors: 1, warnings: 0, notes: 0 } });
  });

  it('is refused to a read-only bot, and runs nothing', async () => {
    const before = (await checkRun()).startedAt;
    await crew.api('PATCH', `/chats/${chatId}`, { permission: 'plan' });
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'please check the code' });
    const reply = await waitTurn(crew.api, chatId, sent.seq, 90_000);
    const part = toolPart(reply);
    expect(part?.status).toBe('error');
    expect(part.result).toMatch(/read-only/);
    expect((await checkRun()).startedAt).toBe(before);
    await crew.api('PATCH', `/chats/${chatId}`, { permission: 'auto' });
  });
});
