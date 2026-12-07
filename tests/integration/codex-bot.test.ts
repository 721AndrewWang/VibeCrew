// ADR 111 phase 4: a bot set to run on Codex, end to end in Crew. Its turn runs on the jailed
// app-server (here the stand-in, tests/fixtures/fake-codex-app-server.mjs, named by CREW_CODEX and
// jailed as Codex is), its commands and patches go through Crew's gate, its patch lands in the
// project, Crew's tools answer it, its sign-in reaches Codex only over stdin, and its thread is kept
// for the chat apart from Claude Code's sessions. Switching the bot back to Claude Code takes effect
// at its next turn.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { locateTool, toolFile } from '../../web/src/peek';
import { type CrewServer, startServer, tempDir, waitTurn } from '../helpers/server';

const FAKE = path.resolve(import.meta.dirname, '../fixtures/fake-codex-app-server.mjs');
const works = (() => {
  if (!fs.existsSync('/usr/bin/socat')) return false;
  const r = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--unshare-pid', '--proc', '/proc', '--', 'true'], { stdio: 'ignore' });
  return r.status === 0;
})();

describe.skipIf(!works)('a bot on Codex', () => {
  let crew: CrewServer;
  let project = '';
  let chief: any;
  let chat: any;

  beforeAll(async () => {
    const codexHome = tempDir('crew-codex-home');
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-fake-SECRET', tokens: null }));
    crew = await startServer({ env: { CODEX_HOME: codexHome, CREW_CODEX: FAKE } });
    project = tempDir('crew-codex-proj');
    fs.writeFileSync(path.join(project, '.fake-codex-scenario'), 'crew');
    const p = await crew.api('POST', '/projects', { mode: 'open', path: project });
    const b = await crew.api('GET', '/bootstrap');
    chief = b.bots.find((x: any) => x.name === 'Chief');
    chat = b.chats.find((c: any) => c.kind === 'dm' && c.botIds[0] === chief.id);
    await crew.api('PATCH', `/chats/${chat.id}`, { projectId: p.id, permission: 'auto' });
  });
  afterAll(() => crew?.stop());

  it('says whether Codex can run here, never what it signs in with', async () => {
    const r = await crew.api('GET', '/engines/codex');
    expect(r).toMatchObject({ status: 200, ok: true });
    expect(JSON.stringify(r)).not.toContain('sk-fake-SECRET');
  });

  it('is a setting of the bot: Claude Code or Codex, nothing else', async () => {
    expect(chief.engine).toBeUndefined();
    expect((await crew.api('PATCH', `/bots/${chief.id}`, { engine: 'gpt' })).status).toBe(400);
    expect((await crew.api('PATCH', `/bots/${chief.id}`, { engine: 'codex' })).engine).toBe('codex');
  });

  it("takes its turn on Codex: Crew's gate, a patch in the project, Crew's tools, the sign-in over stdin only", async () => {
    const sent = await crew.api('POST', `/chats/${chat.id}/messages`, { text: 'Hello Codex' });
    const reply = await waitTurn(crew.api, chat.id, sent.seq, 60_000);
    expect(reply.status, JSON.stringify(reply.parts?.slice(-2))).toBe('done');
    expect(reply.text).toContain('Codex here.');
    expect(reply.parts.some((p: any) => p.type === 'tool' && p.name === 'mcp__crew__chat_history')).toBe(true);
    // The patch, allowed by the gate, was written by the jailed app-server into the project.
    expect(fs.readFileSync(path.join(project, 'notes.md'), 'utf8')).toBe('from codex\n');
    // The chat's record of the patch says what it wrote, so a peek can check it against the file: it is there.
    const write = reply.parts.find((p: any) => p.type === 'tool' && p.name === 'Write');
    expect(write.input.content).toBe('from codex\n');
    expect(toolFile(write.input.file_path, project)).toBe('notes.md');
    expect(locateTool(write.name, write.input, fs.readFileSync(path.join(project, 'notes.md'), 'utf8'))).toEqual({ verdict: 'match' });

    const stateDir = path.join(crew.home, 'codex', `${chat.id}-${chief.id}`);
    const log = fs
      .readFileSync(path.join(stateDir, 'fake-codex.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const req = (m: string) => log.find((e) => e.request === m)?.params;
    expect(req('account/login/start')).toEqual({ type: 'apiKey', apiKey: 'sk-fake-SECRET' });
    expect(JSON.stringify(log.find((e) => e.started))).not.toContain('sk-fake-SECRET');
    // Jailed as Codex is: its only network the egress proxy, and none of Crew's environment (but the jail's own command).
    const started = log.find((e) => e.started);
    expect(started.argv[0]).toBe('app-server');
    expect(started.env).toContain('HTTPS_PROXY');
    expect(started.env.filter((k: string) => /^CREW_(?!JAIL_COMMAND$)|KEY|TOKEN|SECRET|ANTHROPIC|OPENAI|CLAUDE/i.test(k))).toEqual([]);
    expect(req('thread/start')).toMatchObject({ approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'workspace-write', cwd: project });
    expect(req('thread/start').dynamicTools.map((t: any) => t.name)).toContain('crew__chat_history');
    expect(req('thread/start').developerInstructions).toContain('crew__<name>');
    expect(log.filter((e) => e.decision).map((e) => [e.decision.id, e.decision.decision])).toEqual([
      ['c1', 'accept'],
      ['f1', 'accept'],
    ]);
    expect(log.find((e) => e.toolAnswer)?.toolAnswer.success).toBe(true);
    // The thread is kept for the chat, marked as Codex's.
    const c = (await crew.api('GET', '/bootstrap')).chats.find((x: any) => x.id === chat.id);
    // With what its tools were: Codex keeps a thread's tools, so other tools start a new thread.
    expect(c.sessions[chief.id]).toMatch(/^codex:th-fake@[0-9a-f]{12}$/);
  });

  it('in plan mode, has its patch refused outright by the gate, while a command that only reads runs', async () => {
    await crew.api('PATCH', `/chats/${chat.id}`, { permission: 'plan' });
    const stateDir = path.join(crew.home, 'codex', `${chat.id}-${chief.id}`);
    const before = fs.readFileSync(path.join(stateDir, 'fake-codex.log'), 'utf8').length;
    fs.rmSync(path.join(project, 'notes.md'), { force: true });
    const sent = await crew.api('POST', `/chats/${chat.id}/messages`, { text: 'Plan it' });
    const reply = await waitTurn(crew.api, chat.id, sent.seq, 60_000);
    expect(reply.status).toBe('done');
    const log = fs
      .readFileSync(path.join(stateDir, 'fake-codex.log'), 'utf8')
      .slice(before)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(log.filter((e) => e.decision).map((e) => [e.decision.id, e.decision.decision])).toEqual([
      ['c1', 'accept'],
      ['f1', 'decline'],
    ]);
    // No approval card was put to the user: refused, not asked.
    expect(reply.parts.some((p: any) => p.type === 'approval')).toBe(false);
    expect(fs.existsSync(path.join(project, 'notes.md'))).toBe(false);
    await crew.api('PATCH', `/chats/${chat.id}`, { permission: 'auto' });
  });

  it('goes back to Claude Code at its next turn, without handing it the Codex thread', async () => {
    expect((await crew.api('PATCH', `/bots/${chief.id}`, { engine: 'claude-code' })).engine).toBeUndefined();
    const sent = await crew.api('POST', `/chats/${chat.id}/messages`, { text: 'Hello again' });
    const reply = await waitTurn(crew.api, chat.id, sent.seq, 60_000);
    expect(reply.status).toBe('done');
    expect(reply.text).not.toContain('Codex here.');
    const c = (await crew.api('GET', '/bootstrap')).chats.find((x: any) => x.id === chat.id);
    expect(c.sessions[chief.id]).not.toMatch(/^codex:/);
  });
});
