// bwrap and socat run outside the sandbox, so a fake one first on PATH (~/.local/bin, which an agent
// may write to) would run unconfined as the agents' "sandbox". Claude Code looks both up on its own
// PATH (its `sandbox.bwrapPath` is honored only from managed settings), and runs bwrap as soon as it
// starts. A session with the sandbox on must run the system's, never the planted one. Needs the real
// Claude Code CLI and bubblewrap in the system folders; skipped where they are missing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BotSession } from '../../server/agents/session';
import { cleanEnv } from '../../server/config';
import { findTrustedBin, sandboxSettings } from '../../server/sandbox';
import { type MockProvider, startMockProvider } from '../helpers/mockProvider';
import { claudeCli } from '../helpers/server';

const TOKEN = 'mock-secret-token';

describe.skipIf(process.platform !== 'linux' || !claudeCli() || !findTrustedBin('bwrap') || !findTrustedBin('socat'))('the bwrap a sandboxed session runs', () => {
  let mock: MockProvider;
  let dir: string;
  let planted: string;
  let log: string;

  beforeAll(async () => {
    mock = await startMockProvider({ token: TOKEN, reply: () => ({ text: 'OK.' }) });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-planted-'));
    planted = path.join(dir, 'bin');
    log = path.join(dir, 'ran.log');
    fs.mkdirSync(planted);
    fs.mkdirSync(path.join(dir, 'work'));
    // Fakes that would pass for the real ones: they note that they ran, then hand over.
    for (const bin of ['bwrap', 'socat']) {
      fs.writeFileSync(path.join(planted, bin), `#!/bin/sh\necho "${bin} $*" >> '${log}'\nexec /usr/bin/${bin} "$@"\n`, { mode: 0o755 });
    }
  });
  afterAll(async () => {
    await mock?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is the one in the system folders, though a fake comes first on PATH', async () => {
    const session = new BotSession(
      {
        cwd: path.join(dir, 'work'),
        model: 'mock-model',
        systemAppend: '',
        permissionMode: 'default',
        allowRules: [],
        askRules: [],
        sandbox: sandboxSettings([]),
        mcpServers: {},
        settingSources: [],
        tools: [],
        env: cleanEnv({ PATH: `${planted}:${process.env.PATH}`, ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: TOKEN }),
      },
      () => {},
    );
    try {
      // Claude Code checks and runs bwrap as it starts, before it asks the model anything (whether or
      // not the sandbox can start on this machine): once a request has come in, it has.
      void session.run('hi', { onMessage: () => {}, canUseTool: async () => ({ behavior: 'deny', message: 'no' }), beforeEdit: () => {} }).catch(() => {});
      const until = Date.now() + 60_000;
      while (!mock.requests.length && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
      expect(mock.requests.length).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 1000));
    } finally {
      session.close();
    }
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').toBe('');
  });
});

describe.skipIf(process.platform !== 'linux')('a sandboxed session without a trusted bwrap', () => {
  it('fails its turn instead of starting Claude Code to search PATH', async () => {
    const saved = process.env.CREW_BWRAP;
    process.env.CREW_BWRAP = '/nowhere/bwrap';
    try {
      const session = new BotSession(
        { cwd: os.tmpdir(), systemAppend: '', permissionMode: 'default', allowRules: [], askRules: [], sandbox: sandboxSettings([]), mcpServers: {}, settingSources: [], env: cleanEnv() },
        () => {},
      );
      await expect(session.run('hi', { onMessage: () => {}, canUseTool: async () => ({ behavior: 'deny', message: 'no' }), beforeEdit: () => {} })).rejects.toThrow(/sandbox cannot start.*CREW_BWRAP/);
      session.close();
    } finally {
      if (saved === undefined) delete process.env.CREW_BWRAP;
      else process.env.CREW_BWRAP = saved;
    }
  });
});
