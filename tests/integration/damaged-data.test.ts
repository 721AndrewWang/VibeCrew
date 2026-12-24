// A data file damaged while Crew was off (a power cut): the server comes back with the
// last good copy, keeps the damaged file and tells the browser.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type CrewServer, git, startServer, tempDir, waitFor } from '../helpers/server';

describe('a server started on damaged files', () => {
  const dir = tempDir();
  let crew: CrewServer | undefined;
  afterAll(async () => {
    await crew?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the chats, the key and the token, and says what happened', async () => {
    crew = await startServer({ dir });
    const token = crew.token;
    await crew.api('PATCH', '/settings', { authMode: 'api-key', apiKey: 'dummy-key' });
    await crew.api('PATCH', '/settings', { maxHops: 3 });
    const before = (await crew.api('GET', '/bootstrap')).chats.map((c: any) => c.id).sort();
    expect(before.length).toBeGreaterThan(0);
    const home = crew.home;
    // A second save of the chats, after the first landed, so there is an earlier good copy.
    await waitFor(async () => fs.existsSync(path.join(home, 'chats.json')));
    await crew.api('PATCH', `/chats/${before[0]}`, { title: 'Renamed' });
    await waitFor(async () => fs.existsSync(path.join(home, 'backups', 'last-good', 'chats.json')));
    const log = path.join(home, 'messages', `${before[0]}.jsonl`);
    await crew.stop();
    // The log went on after the copy of the chats was made.
    fs.appendFileSync(log, `${JSON.stringify({ id: 'm_late', chatId: before[0], seq: 500, ts: 1, role: 'user', text: 'late', status: 'done' })}\n`);
    for (const name of ['chats.json', 'settings.json']) {
      const file = path.join(home, name);
      fs.truncateSync(file, Math.floor(fs.statSync(file).size / 2));
    }

    crew = await startServer({ dir });
    expect(crew.token).toBe(token);
    const b = await crew.api('GET', '/bootstrap');
    expect(b.chats.map((c: any) => c.id).sort()).toEqual(before);
    expect(b.settings.hasApiKey).toBe(true);
    expect(fs.readdirSync(path.join(home, 'backups', 'damaged'))).toHaveLength(2);

    // So the next message comes after it.
    expect(b.chats.find((c: any) => c.id === before[0]).seq).toBe(500);

    const ws = new WebSocket(`ws://127.0.0.1:${crew.port}/ws`, { headers: { 'x-crew-token': token } });
    const notice = await new Promise<any>((resolve, reject) => {
      ws.on('message', (raw) => {
        const ev = JSON.parse(String(raw));
        if (ev.t === 'notify') resolve(ev);
      });
      ws.on('error', reject);
      setTimeout(() => reject(new Error('no notice')), 10_000);
    });
    ws.close();
    expect(notice.body).toContain('chats.json');
    expect(notice.body).toContain('settings.json');
  });
});

describe('a chat lost to a damaged file', () => {
  const dir = tempDir();
  let crew: CrewServer | undefined;
  afterAll(async () => {
    await crew?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps its separate workspace, at later starts too, until the damaged file is deleted', async () => {
    crew = await startServer({ dir });
    const b = await crew.api('GET', '/bootstrap');
    const chat = b.chats.find((c: any) => c.kind === 'group');
    const { worktree } = (await crew.api('POST', `/chats/${chat.id}/workspace`)).workspace;
    fs.writeFileSync(path.join(worktree, 'draft.txt'), 'not committed');
    const { home, env } = crew;
    await crew.stop();
    // No good copy either: the worst case.
    fs.rmSync(path.join(home, 'backups', 'last-good'), { recursive: true, force: true });
    fs.truncateSync(path.join(home, 'chats.json'), 5);
    for (let start = 0; start < 2; start++) {
      crew = await startServer({ dir });
      expect((await crew.api('GET', '/bootstrap')).chats.some((c: any) => c.id === chat.id)).toBe(false);
      await crew.stop();
      expect(fs.readFileSync(path.join(worktree, 'draft.txt'), 'utf8')).toBe('not committed');
      expect(JSON.parse(fs.readFileSync(path.join(home, 'projects.json'), 'utf8')).some((p: any) => p.workspace?.chatId === chat.id)).toBe(true);
    }
    // Settled by the user: now it is cleaned up as any other, its work kept on the branch.
    fs.rmSync(path.join(home, 'backups', 'damaged'), { recursive: true });
    crew = await startServer({ dir });
    expect(fs.existsSync(worktree)).toBe(false);
    expect(git(b.projects[0].path, env, 'log', '--all', '--name-only', '--format=')).toContain('draft.txt');
  });
});

describe('a chat lost with its whole file', () => {
  const dir = tempDir();
  let crew: CrewServer | undefined;
  afterAll(async () => {
    await crew?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps its separate workspace', async () => {
    crew = await startServer({ dir });
    const chat = (await crew.api('GET', '/bootstrap')).chats.find((c: any) => c.kind === 'group');
    const { worktree } = (await crew.api('POST', `/chats/${chat.id}/workspace`)).workspace;
    fs.writeFileSync(path.join(worktree, 'draft.txt'), 'not committed');
    const { home } = crew;
    // A second save, after the first landed, so there is a good copy.
    await waitFor(async () => fs.existsSync(path.join(home, 'chats.json')));
    await crew.api('PATCH', `/chats/${chat.id}`, { title: 'Renamed' });
    await waitFor(async () => fs.existsSync(path.join(home, 'backups', 'last-good', 'chats.json')));
    await crew.stop();
    fs.rmSync(path.join(home, 'chats.json'));
    crew = await startServer({ dir });
    expect((await crew.api('GET', '/bootstrap')).chats.some((c: any) => c.id === chat.id)).toBe(false);
    expect(fs.readFileSync(path.join(worktree, 'draft.txt'), 'utf8')).toBe('not committed');
  });
});
