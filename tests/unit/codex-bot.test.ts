// ADR 111 phase 4: what a bot on Codex needs from this computer: the user's own Codex sign-in
// (read from Codex's auth.json, handed to the jailed app-server over its stdin only), a Codex found
// where only root can put one, and the engine jail. Every test uses its own CODEX_HOME: never the
// developer's real sign-in.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexBotSession, codexCredentials, codexModel, findCodex, forgetCodexState, resumeFor, threadToResume, toolSignature } from '../../server/engines/codex/bot';
import { credentialPath } from '../../server/guard';
import { guardContext } from '../../server/safety';

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
const inHours = (h: number) => Math.floor(Date.now() / 1000) + h * 3600;

function codexHome(auth: unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-codex-home-'));
  if (auth !== undefined) fs.writeFileSync(path.join(dir, 'auth.json'), typeof auth === 'string' ? auth : JSON.stringify(auth));
  return dir;
}

describe("a bot on Codex signs in as the user's Codex does", () => {
  it('uses the ChatGPT sign-in, and a refresh reads the file again (the Codex on this computer keeps it fresh)', async () => {
    const dir = codexHome({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: jwt(inHours(10)), account_id: 'acct-1', refresh_token: 'r', id_token: 'i' } });
    const c = codexCredentials({ CODEX_HOME: dir });
    expect(c).toMatchObject({ type: 'chatgptAuthTokens', accessToken: expect.stringMatching(/^h\./), chatgptAccountId: 'acct-1' });
    const fresh = jwt(inHours(20));
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: fresh, account_id: 'acct-2' } }));
    if (c?.type !== 'chatgptAuthTokens' || !c.refresh) throw new Error('no refresh');
    expect(await c.refresh()).toEqual({ accessToken: fresh, chatgptAccountId: 'acct-2' });
  });

  it('refuses to refresh with a sign-in that has expired, saying how to sign in again', async () => {
    const dir = codexHome({ auth_mode: 'chatgpt', tokens: { access_token: jwt(inHours(1)), account_id: 'a' } });
    const c = codexCredentials({ CODEX_HOME: dir });
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: jwt(inHours(-1)), account_id: 'a' } }));
    if (c?.type !== 'chatgptAuthTokens' || !c.refresh) throw new Error('no refresh');
    await expect(c.refresh()).rejects.toThrow(/expired.*codex/i);
  });

  it('uses an API key sign-in, and has none when Codex is not signed in or its file is unreadable', () => {
    expect(codexCredentials({ CODEX_HOME: codexHome({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-x', tokens: null }) })).toEqual({ type: 'apiKey', apiKey: 'sk-x' });
    expect(codexCredentials({ CODEX_HOME: codexHome(undefined) })).toBeNull();
    expect(codexCredentials({ CODEX_HOME: codexHome('{not json') })).toBeNull();
    expect(codexCredentials({ CODEX_HOME: codexHome({ auth_mode: 'chatgpt', tokens: { access_token: jwt(inHours(-2)), account_id: 'a' } }) })).toBeNull();
    // An expired ChatGPT sign-in beside a stored key: the key.
    expect(codexCredentials({ CODEX_HOME: codexHome({ auth_mode: 'chatgpt', OPENAI_API_KEY: 'sk-y', tokens: { access_token: jwt(inHours(-2)), account_id: 'a' } }) })).toEqual({
      type: 'apiKey',
      apiKey: 'sk-y',
    });
  });
});

describe('the Codex a bot runs', () => {
  it('is found only where root puts programs, or where whoever starts Crew says (CREW_CODEX), never on PATH', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-codex-bin-'));
    const planted = path.join(dir, 'codex');
    fs.writeFileSync(planted, '#!/bin/sh\n', { mode: 0o755 });
    expect(findCodex({ PATH: dir }, [])).toBeNull();
    // In a folder of the system's but a file (or a link to one, like npm's) Crew's user could replace: not trusted.
    expect(findCodex({ PATH: '' }, [dir])).toBeNull();
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-codex-link-'));
    fs.symlinkSync(planted, path.join(linkDir, 'codex'));
    expect(findCodex({ PATH: '' }, [linkDir])).toBeNull();
    // A link in a folder Crew's user can write could be pointed elsewhere, whatever it points at now.
    const rootsLink = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-codex-rootlink-'));
    fs.symlinkSync(fs.realpathSync('/bin/sh'), path.join(rootsLink, 'codex'));
    expect(findCodex({ PATH: '' }, [rootsLink])).toBeNull();
    expect(findCodex({ CREW_CODEX: planted }, [])).toBe(planted);
    expect(findCodex({ CREW_CODEX: 'codex' }, [dir])).toBeNull();
    expect(findCodex({ CREW_CODEX: path.join(dir, 'missing') }, [dir])).toBeNull();
  });

  it("gets the bot's model only when it is one of Codex's (a Claude model leaves Codex its own default)", () => {
    expect(codexModel('gpt-5.5')).toBe('gpt-5.5');
    expect(codexModel('claude-opus-5-5')).toBeUndefined();
    expect(codexModel('opus')).toBeUndefined();
    expect(codexModel('')).toBeUndefined();
  });
});

describe('a thread is resumed', () => {
  it('only on the engine that kept it', () => {
    expect(resumeFor('codex:th@abc', 'codex')).toBe('codex:th@abc');
    expect(resumeFor('codex:th@abc', undefined)).toBeUndefined();
    expect(resumeFor('codex:th@abc', 'claude-code')).toBeUndefined();
    expect(resumeFor('sess-1', undefined)).toBe('sess-1');
    expect(resumeFor('sess-1', 'codex')).toBeUndefined();
    expect(resumeFor(undefined, 'codex')).toBeUndefined();
  });

  it("only with the tools it was started with: Codex keeps a thread's tools, so other tools start a new thread", () => {
    const a = [{ name: 'crew__chart', description: 'x', inputSchema: { type: 'object' }, run: async () => ({ text: '' }) }];
    const b = [...a, { name: 'crew__start', description: 'y', inputSchema: { type: 'object' }, run: async () => ({ text: '' }) }];
    expect(toolSignature(a)).toBe(toolSignature([...a]));
    expect(toolSignature(a)).not.toBe(toolSignature(b));
    expect(threadToResume(`codex:th-1@${toolSignature(a)}`, a)).toBe('th-1');
    expect(threadToResume(`codex:th-1@${toolSignature(a)}`, b)).toBeUndefined();
    expect(threadToResume('sess-1', a)).toBeUndefined();
    expect(threadToResume(undefined, a)).toBeUndefined();
  });
});

describe('a bot on Codex where Codex cannot run', () => {
  const cfg = { cwd: os.tmpdir(), systemAppend: '', permissionMode: 'default', allowRules: [], askRules: [], mcpServers: {}, settingSources: [], env: {} } as never;
  const hooks = { onEvent: () => {}, beforeEdit: () => {}, canUseTool: async () => ({ behavior: 'deny' as const, message: 'no' }) };

  it('fails its turn saying what to do, and ends the session so the next turn checks again', async () => {
    const s = codexBotSession({
      chatId: 'c_1',
      botId: 'b_1',
      project: os.tmpdir(),
      model: '',
      cfg,
      onSessionId: () => {},
      env: { CODEX_HOME: codexHome(undefined), CREW_CODEX: '/nonexistent/codex' },
    });
    await expect(s.run('Hi', hooks)).rejects.toThrow(/Codex isn't installed|engine jail|Linux/);
    expect(s.closed).toBe(true);
  });

  it('refuses to run without a project', async () => {
    const s = codexBotSession({ chatId: 'c_1', botId: 'b_1', project: null, model: '', cfg, onSessionId: () => {} });
    await expect(s.run('Hi', hooks)).rejects.toThrow(/needs a project/);
  });
});

describe("a bot's Codex state", () => {
  it("goes with its chat, and with the bot (a group's or its own), and nothing else's", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-codex-states-'));
    for (const n of ['c_1-b_1', 'c_1-b_2', 'c_2-b_1', 'c_2-b_2', 'c_10-b_3']) fs.mkdirSync(path.join(dir, n, '.codex'), { recursive: true });
    forgetCodexState({ chatId: 'c_1' }, dir);
    expect(fs.readdirSync(dir).sort()).toEqual(['c_10-b_3', 'c_2-b_1', 'c_2-b_2']);
    forgetCodexState({ botId: 'b_1' }, dir);
    expect(fs.readdirSync(dir).sort()).toEqual(['c_10-b_3', 'c_2-b_2']);
    forgetCodexState({ chatId: 'c_2', botId: 'b_2' }, dir);
    expect(fs.readdirSync(dir).sort()).toEqual(['c_10-b_3']);
    // Nothing there yet: nothing to do.
    expect(() => forgetCodexState({ chatId: 'c_1' }, path.join(dir, 'missing'))).not.toThrow();
  });
});

describe("Codex's sign-in where CODEX_HOME puts it", () => {
  it("is a credential to the guard, wherever it is: no bot's command reads it", () => {
    const was = process.env.CODEX_HOME;
    process.env.CODEX_HOME = '/srv/codex-home';
    try {
      expect(credentialPath('/srv/codex-home/auth.json', guardContext('/tmp/p', null))).not.toBeNull();
    } finally {
      if (was === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = was;
    }
  });
});
