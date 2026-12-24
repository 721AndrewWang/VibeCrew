// A start after chats.json was found damaged, while the damaged file is still kept.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ChatMessage, Project, Speculation, Thread } from '../../shared/types';
import { tempDir } from '../helpers/server';

// Its own data folder, set before anything reads it: the other test files share one.
const home = tempDir('crew-sweep');
Object.assign(process.env, { CREW_HOME: home, CREW_PROJECTS: path.join(home, 'projects') });
// Recovered from a copy at an earlier start, which was cut off right after: the chat's log is ahead.
const aside = path.join(home, 'backups', 'damaged', '2026-12-23T00-00-00-000Z-chats.json');
fs.mkdirSync(path.dirname(aside), { recursive: true });
fs.writeFileSync(aside, '[');
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ schemaVersion: 1, superAgent: { enabled: true, router: { enabled: true } } }));
fs.writeFileSync(path.join(home, 'chats.json'), '[{"id":"c","kind":"group","seq":1,"cursors":{},"botIds":[],"router":{"cursor":1}}]');
fs.mkdirSync(path.join(home, 'messages'));
const said = (id: string, seq: number) => `${JSON.stringify({ id, chatId: 'c', seq, ts: Date.now(), role: 'user', text: id })}\n`;
fs.writeFileSync(path.join(home, 'messages', 'c.jsonl'), said('m_before', 1) + said('m_taken', 8) + said('m_waiting', 9));
const { sweepSpeculations } = await import('../../server/speculative');
const { reconcileWorkspaces } = await import('../../server/workspaces');
const { damagedNotice } = await import('../../server/dataFiles');
const { startTriggers } = await import('../../server/triggers');
const { resumeRouters } = await import('../../server/layers/router');
const { BatchQueue } = await import('../../server/layers/batch');
const { chats, entriesMayBeMissing, messages, projects, routerLogId, speculationLog, threads } = await import('../../server/store');

const ready = (id: string, updatedAt: number): Speculation => ({
  id,
  at: updatedAt,
  updatedAt,
  signal: 'failing-checks' as Speculation['signal'],
  triggerId: 't',
  fingerprint: id,
  summary: 'a fix',
  reasons: [],
  projectId: null,
  chatId: 'lost',
  workerId: 'lost',
  status: 'ready',
  costUsd: 0,
});

it('a chat goes on after the last message in its log', () => {
  expect(chats.get('c')?.seq).toBe(9);
});

it('a Router is handed the message it had not taken yet, and not the one it had', () => {
  messages.put({ id: 'rt', chatId: routerLogId('c'), seq: 1, ts: Date.now(), role: 'bot', text: 'ok', status: 'done', batch: ['m_taken'] } as ChatMessage);
  const push = vi.spyOn(BatchQueue.prototype, 'push').mockImplementation(() => {});
  resumeRouters({ interrupted: [], undelivered: [] });
  expect(push.mock.calls.map(([e]) => (e as { id: string }).id)).toEqual(['m_waiting']);
  push.mockRestore();
});

it('the user is told at every such start that clean-up waits, and for what', () => {
  expect(damagedNotice(home, entriesMayBeMissing())).toMatchObject({ level: 'warn', body: expect.stringContaining(path.dirname(aside)) });
  expect(damagedNotice(home, false)).toBeNull();
});

it.each(['chats', 'projects', 'workers'])('damaged %s may miss what something else belongs to', (name) => {
  const file = path.join(path.dirname(aside), `2026-12-23T00-00-00-000Z-${name}.json`);
  fs.rmSync(aside);
  fs.writeFileSync(file, '[');
  expect(entriesMayBeMissing()).toBe(true);
  fs.rmSync(file);
  expect(entriesMayBeMissing()).toBe(false);
  fs.writeFileSync(aside, '[');
});

it('a ready fix, a thread and a Worker’s workspace whose chat may only be missing are kept, however old, until the damaged file is deleted', async () => {
  const now = Date.now();
  speculationLog.append(ready('new', now));
  speculationLog.append(ready('old', now - 3 * 86_400_000));
  const worktree = path.join(home, 'nowhere');
  const workspace = { chatId: 'lost', workerId: 'lost', repo: home, worktree, branch: 'crew/x', baseBranch: 'main' };
  threads.set({ id: 'th', key: 'workspace:ws', kind: 'workspace', title: '', projectId: null, chatId: null, createdAt: 1, lastAt: 1, count: 1 } satisfies Thread);
  projects.set({ id: 'ws', name: 'ws', path: worktree, workspace } as unknown as Project);
  await sweepSpeculations(now);
  await reconcileWorkspaces();
  startTriggers();
  expect(threads.has('th')).toBe(true);
  expect(projects.has('ws')).toBe(true);
  expect(speculationLog.all().map((s) => s.status)).toEqual(['ready', 'ready']);
  fs.rmSync(aside);
  await sweepSpeculations(now);
  await reconcileWorkspaces();
  startTriggers();
  expect(threads.has('th')).toBe(false);
  expect(projects.has('ws')).toBe(false);
  expect(speculationLog.all().map((s) => s.status)).toEqual(['discarded', 'discarded']);
});
