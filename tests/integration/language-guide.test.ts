// The settings behind the interface's language and the first-use guide.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type CrewServer, startServer, tempDir, waitFor } from '../helpers/server';

let crew: CrewServer | undefined;
afterEach(async () => {
  await crew?.stop();
  crew = undefined;
});
const settings = async () => (await crew!.api('GET', '/bootstrap')).settings;

describe('the language', () => {
  it('follows the browser until one is chosen, and only a language there is can be', async () => {
    crew = await startServer();
    expect(await settings()).toMatchObject({ language: '' });
    expect((await crew.api('PATCH', '/settings', { language: 'zh' })).settings).toMatchObject({ language: 'zh' });
    expect((await crew.api('PATCH', '/settings', { language: 'xx' })).status).toBe(400);
    expect((await crew.api('PATCH', '/settings', { language: '' })).settings).toMatchObject({ language: '' });
  });
});

describe('the first-use guide', () => {
  it('is due on a new installation until it is done', async () => {
    crew = await startServer();
    expect(await settings()).toMatchObject({ guideDone: false });
    expect((await crew.api('PATCH', '/settings', { guideDone: true })).settings).toMatchObject({ guideDone: true });
  });
  it('is not shown to someone who used Crew before there was one, even with a setting that makes no sense', async () => {
    const dir = tempDir();
    try {
      fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'home', 'settings.json'), JSON.stringify({ initialized: true, token: 'x'.repeat(24), language: 'klingon' }));
      crew = await startServer({ dir });
      expect(await settings()).toMatchObject({ guideDone: true, language: '' });
    } finally {
      await crew?.stop();
      crew = undefined;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('asking whether the model is connected', () => {
  it('answers for the connection as it is now, also while an earlier question is still under way', async () => {
    const dir = tempDir();
    try {
      // A Claude Code that takes its time and is not signed in; it writes down each time it is started.
      const cli = path.join(dir, 'slow-claude');
      fs.writeFileSync(cli, `#!/bin/sh\necho "$1" >> ${dir}/started\nsleep 1\n[ "$1" = --version ] && echo 9.9.9 || echo '{"loggedIn":false,"authMethod":"none"}'\n`, { mode: 0o755 });
      crew = await startServer({ dir, env: { CREW_CLAUDE_PATH: cli } });
      await crew.api('GET', '/auth?refresh=1');
      const earlier = crew.api('GET', '/auth?refresh=signed-in');
      const lines = () => fs.readFileSync(path.join(dir, 'started'), 'utf8').split('\n').length;
      const before = lines();
      await waitFor(() => lines() > before || null);
      await crew.api('PATCH', '/settings', { authMode: 'api-key', apiKey: 'sk-ant-test-only' });
      expect(await crew.api('GET', '/auth?refresh=1')).toMatchObject({ ready: true, method: 'api-key' });
      expect(await earlier).toMatchObject({ ready: false });
    } finally {
      await crew?.stop();
      crew = undefined;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
