// ADR 111 phase 4: a Codex session against a stand-in app-server (tests/fixtures/fake-codex-app-server.mjs).
// It checks the contract the spike established: the thread asks before everything (untrusted, no
// reviewer), every command and patch goes to Crew's gate as canonical calls and gets its decision,
// Crew's tools run in Crew, the credential reaches Codex only through the login request, and the
// turn arrives as Crew's events and result.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexSession } from '../../server/engines/codex/session';
import type { TurnEvent } from '../../server/engines/types';

const FAKE = path.resolve(import.meta.dirname, '../fixtures/fake-codex-app-server.mjs');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-codex-'));
  const logFile = path.join(dir, 'log.jsonl');
  const session = new CodexSession({
    cwd: dir,
    model: 'gpt-5.5',
    systemAppend: 'You are a Crew bot.',
    credentials: { type: 'apiKey', apiKey: 'sk-test-SECRET' },
    tools: [
      {
        name: 'echo',
        description: 'Says it back.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        run: async (args) => ({ text: `echo: ${String((args as { text?: string }).text)}` }),
      },
    ],
    // The stand-in instead of the jailed `codex app-server`.
    launch: () => spawn(process.execPath, [FAKE], { env: { PATH: process.env.PATH ?? '', FAKE_CODEX_LOG: logFile }, stdio: ['pipe', 'pipe', 'pipe'] }),
  });
  const entries = () =>
    fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
  return { session, entries };
}

describe('a Codex session (against a stand-in app-server)', () => {
  it("asks before everything, puts every command and patch to Crew's gate, runs Crew's tools in Crew, and reports the turn", async () => {
    const { session, entries } = setup();
    const events: TurnEvent[] = [];
    const gate: [string, unknown][] = [];
    const result = await session.run('Do the thing.', {
      onEvent: (e) => events.push(e),
      beforeEdit: () => {},
      canUseTool: async (name, input) => {
        gate.push([name, input]);
        const cmd = String((input as { command?: string }).command ?? '');
        return cmd.startsWith('rm ') ? { behavior: 'deny', message: 'no' } : { behavior: 'allow', updatedInput: input as Record<string, unknown> };
      },
    });
    session.close();

    const log = entries();
    const req = (m: string) => log.find((e) => e.request === m)?.params;
    // The thread asks before every command and patch, nobody but Crew reviews, and Crew's tools are its own.
    expect(req('thread/start')).toMatchObject({ approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'workspace-write', cwd: expect.any(String) });
    expect(req('thread/start').dynamicTools.map((t: { name: string }) => t.name)).toEqual(['echo']);
    expect(req('thread/start').developerInstructions).toContain('You are a Crew bot.');
    // Every command and the patch went to Crew's gate as canonical calls, and the decisions came back.
    expect(gate).toEqual([
      ['Bash', { command: 'touch made.txt' }],
      ['Bash', { command: 'rm -rf ~' }],
      ['Write', { file_path: 'notes.md' }],
    ]);
    expect(log.filter((e) => e.decision).map((e) => [e.decision.id, e.decision.decision])).toEqual([
      ['c1', 'accept'],
      ['c2', 'decline'],
      ['f1', 'accept'],
    ]);
    // Crew's tool ran in Crew, and Codex got its answer.
    expect(log.find((e) => e.toolAnswer)?.toolAnswer).toEqual({ success: true, contentItems: [{ type: 'inputText', text: 'echo: hi' }] });
    // The key went only through the login request: not in the command line, not in the environment.
    expect(req('account/login/start')).toEqual({ type: 'apiKey', apiKey: 'sk-test-SECRET' });
    const started = log.find((e) => e.started);
    expect(JSON.stringify(started)).not.toContain('sk-test-SECRET');
    // The turn, as Crew's events and result.
    expect(events).toContainEqual({ t: 'tool_call', id: 'c1', name: 'Bash', input: { command: 'touch made.txt' } });
    expect(events).toContainEqual({ t: 'tool_result', id: 'c2', isError: true, content: '' });
    expect(events).toContainEqual({ t: 'tool_call', id: 'd1', name: 'mcp__crew__echo', input: { text: 'hi' } });
    expect(
      events
        .filter((e) => e.t === 'delta')
        .map((e) => (e as { text: string }).text)
        .join(''),
    ).toBe('All done.');
    expect(result).toMatchObject({ ok: true, kind: 'success', model: 'gpt-5.5', sessionTokens: { input: 200, cacheRead: 500, cacheWrite: 0, output: 200 } });
    expect(session.resumeId).toBe('th-fake');
  });

  it("declines when Crew's gate fails to decide: an error is a refusal, never an approval", async () => {
    const { session, entries } = setup();
    await session.run('Do the thing.', {
      onEvent: () => {},
      beforeEdit: () => {},
      canUseTool: async () => {
        throw new Error('the gate broke');
      },
    });
    session.close();
    expect(
      entries()
        .filter((e) => e.decision)
        .map((e) => e.decision.decision),
    ).toEqual(['decline', 'decline', 'decline']);
  });
});
