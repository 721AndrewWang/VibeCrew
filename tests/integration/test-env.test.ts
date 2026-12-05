// A test run's environment: the project's test settings go into every run (the user's and a
// bot's), ahead of the project's .env files; a run that would inherit a database or service
// connection from them is refused until the settings say what the tests should use (server/testEnv).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestRunState } from '../../shared/types';
import { type CrewServer, startServer, waitFor, waitTurn } from '../helpers/server';

let crew: CrewServer;
let projectId: string;
let chatId: string;
let dir: string;

/** Starts a test run and returns how that run (not an earlier one, a bot's included) ended. */
const run = async (): Promise<TestRunState> => {
  const r = await crew.api('POST', `/projects/${projectId}/tests/run`, {});
  if (r.status !== 200) throw Object.assign(new Error(r.error), { status: r.status });
  const startedAt = (r.run as TestRunState).startedAt;
  const s = await waitFor(async () => {
    const now = (await crew.api('GET', `/projects/${projectId}/tests`)).run as TestRunState;
    return now.startedAt !== startedAt || now.status === 'running' ? null : now;
  }, 60_000);
  // Says why, if a run ever ends without results again.
  if (!s.results.length) throw new Error(`The run gave no results: ${JSON.stringify({ status: s.status, error: s.error, commands: s.commands })}`);
  return s;
};

// A test command whose one test fails with the DATABASE_URL it was given as its message.
const COMMAND = `printf '<testsuite><testcase name="db"><failure message="%s"/></testcase></testsuite>' "\${DATABASE_URL:-none}" > report.xml`;

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  const chief = b.bots.find((x: any) => x.name === 'Chief');
  chatId = b.chats.find((c: any) => c.kind === 'dm' && c.botIds[0] === chief.id).id;
  projectId = b.projects[0].id;
  dir = b.projects[0].path;
  await crew.api('PATCH', `/projects/${projectId}`, { testCommand: COMMAND, testReport: 'report.xml' });
  await crew.api('PATCH', `/chats/${chatId}`, { permission: 'auto' });
});
afterAll(() => crew?.stop());

describe("a test run's environment", () => {
  it('is refused when it would connect to what the .env names, saying which variable and where, not its value', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'DATABASE_URL=postgres://app:secret@prod.internal/app\n');
    const r = await crew.api('POST', `/projects/${projectId}/tests/run`, {});
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/DATABASE_URL \(\.env\)/);
    expect(r.error).not.toMatch(/prod\.internal|secret/);
  });

  it("gets the project's test settings, ahead of the .env", async () => {
    expect((await crew.api('PATCH', `/projects/${projectId}`, { testEnv: '# scratch database\nDATABASE_URL=postgres://localhost/app_test\n' })).status).toBe(200);
    const s = await run();
    expect(s.results[0].tests[0].message).toBe('postgres://localhost/app_test');
    // The value is the run's, not its log's or its commands'.
    expect(JSON.stringify(s.commands)).not.toContain('app_test');
  });

  it("goes to a bot's run too", async () => {
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'please run the tests' });
    const reply = await waitTurn(crew.api, chatId, sent.seq, 90_000);
    const part = reply.parts.find((p: any) => p.type === 'tool' && p.name === 'mcp__crew__run_tests');
    expect(part?.status).toBe('done');
    expect(part.result).toContain('postgres://localhost/app_test');
  });

  it('may use the .env when the project says so', async () => {
    await crew.api('PATCH', `/projects/${projectId}`, { testEnv: '', testEnvFromDotenv: true });
    const s = await run();
    // Crew doesn't read the .env into the run: the project's own code does, if it loads one.
    expect(s.results[0].tests[0].message).toBe('none');
    await crew.api('PATCH', `/projects/${projectId}`, { testEnvFromDotenv: false });
    expect((await crew.api('POST', `/projects/${projectId}/tests/run`, {})).status).toBe(400);
  });

  it('refuses settings that are not variables, or that would change how programs are found and loaded', async () => {
    for (const testEnv of ['not a variable', '1X=2', 'PATH=/tmp', 'LD_PRELOAD=/tmp/x.so', 'HOME=/tmp'])
      expect((await crew.api('PATCH', `/projects/${projectId}`, { testEnv })).status, testEnv).toBe(400);
  });
});
