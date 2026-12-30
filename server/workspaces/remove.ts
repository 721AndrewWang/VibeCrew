import fs from 'node:fs';
import type { Chat, WorkspaceInfo } from '../../shared/types';
import { forgetDocBackups, sweepDocBackups } from '../agents/recorder';
import { bus, notify } from '../bus';
import { disposeCheckRun } from '../checkRunner';
import { DATA } from '../config';
import { disposeDevServer } from '../devserver';
import { autoCommit, gitError, statusLines } from '../gitops';
import { logger } from '../log';
import { systemMessage } from '../orchestrator';
import { closePreview } from '../preview';
import { gitIn, HttpError } from '../projects';
import { chats, entriesMayBeMissing, projects } from '../store';
import { closeProjectTerminals } from '../terminal';
import { disposeTestRun } from '../testRunner';
import { stopWatch } from '../watcher';
import { count, emitChat, requireChat, restartBots, type Workspace, workspaceOf } from './common';

const log = logger('workspace');

/** The branch holds work the base branch does not have (or the worktree has uncommitted edits). */
async function hasUnmergedWork(info: WorkspaceInfo): Promise<boolean> {
  try {
    if (fs.existsSync(info.worktree) && (await statusLines(info.worktree)).length) return true;
    return (await count(info.repo, `refs/heads/${info.baseBranch}..refs/heads/${info.branch}`)) > 0;
  } catch {
    return true;
  }
}

/** Stops what runs in a workspace: dev server, test run, preview, terminals, file watching. */
async function stopServices(ws: Workspace) {
  await disposeDevServer(ws.id).catch(() => {});
  await disposeTestRun(ws.id).catch(() => {});
  await disposeCheckRun(ws.id).catch(() => {});
  closePreview(ws.id);
  closeProjectTerminals(ws.id);
  await stopWatch(ws.id).catch(() => {});
}

function unregister(ws: Workspace) {
  projects.delete(ws.id);
  forgetDocBackups(ws.id);
  bus.emit({ t: 'project_deleted', id: ws.id });
}

/**
 * Removes a workspace's worktree (and its branch when asked). When the branch is kept, the work is
 * committed to it first; if that is not possible nothing is touched and the error is thrown.
 */
export async function disposeWorkspace(ws: Workspace, deleteBranch: boolean) {
  const info = ws.workspace;
  const exists = fs.existsSync(info.worktree);
  if (exists && !deleteBranch) {
    let r: Awaited<ReturnType<typeof autoCommit>>;
    try {
      r = await autoCommit(info.worktree, 'Crew: save changes before closing the workspace');
    } catch (e) {
      throw new HttpError(500, `Couldn't commit the workspace changes to the branch (${gitError(e)}), so the workspace was not closed to keep your changes safe.`);
    }
    if (r.unresolved?.length)
      throw new HttpError(
        409,
        `The workspace still has unresolved conflicts (${r.unresolved.join(', ')}), and closing it would lose those changes. Resolve the conflicts first, or choose to discard the branch.`,
      );
  }
  await stopServices(ws);
  if (exists) {
    // Everything that matters is committed (or being discarded); what is left are ignored files.
    await gitIn(info.repo, ['worktree', 'remove', '--force', info.worktree]).catch(() => fs.rmSync(info.worktree, { recursive: true, force: true }));
  }
  await gitIn(info.repo, ['worktree', 'prune']).catch(() => {});
  if (deleteBranch) await gitIn(info.repo, ['branch', '-D', info.branch]).catch((e) => log.warn('delete branch:', gitError(e)));
  unregister(ws);
}

/** The user closes the workspace: the chat goes back to the project folder. */
export async function doRemove(chatId: string, deleteBranch: boolean) {
  const chat = requireChat(chatId);
  const ws = workspaceOf(chat);
  if (!ws) throw new HttpError(404, 'This chat has no separate workspace');
  const { branch } = ws.workspace;
  const keep = !deleteBranch && (await hasUnmergedWork(ws.workspace));
  await disposeWorkspace(ws, !keep);
  chat.workspaceId = null;
  restartBots(chat);
  emitChat(chat);
  systemMessage(
    chat,
    keep
      ? `Closed the separate workspace. Branch ${branch} stays in the repo with its unmerged changes. Bots are back to working in the project folder.`
      : `Closed the separate workspace and deleted branch ${branch}. Bots are back to working in the project folder.`,
  );
}

/**
 * A workspace whose chat is gone or moved to another project. A branch with unmerged work is kept;
 * if that work cannot be committed, the worktree stays on disk and the user is told where.
 */
async function retire(ws: Workspace) {
  // A speculative run's branch was never anyone's work (ADR 008).
  const keep = !ws.workspace.speculative && (await hasUnmergedWork(ws.workspace));
  try {
    await disposeWorkspace(ws, !keep);
  } catch (e) {
    await stopServices(ws);
    unregister(ws);
    const body = `${(e as Error).message}\nThe folder was kept at ${ws.workspace.worktree} (branch ${ws.workspace.branch}).`;
    log.warn(body);
    notify('Separate workspace not deleted', body, { level: 'warn' });
  }
}

/** The chat is deleted or moved to another project: its workspace, and its Workers', go away in the background. */
export function detachWorkspace(chat: Chat) {
  const ws = workspaceOf(chat);
  chat.workspaceId = null;
  if (ws) void retire(ws).catch((e) => log.warn('retire:', gitError(e)));
  for (const p of projects.all()) if (p.workspace?.workerId && p.workspace.chatId === chat.id) void retire(p as Workspace).catch((e) => log.warn('retire:', gitError(e)));
}

/** A Worker's workspace is gone: the branch stays if its work never reached the chat's branch. */
export async function retireWorkerWorkspace(ws: Workspace) {
  await retire(ws);
}

/**
 * Startup: drop workspaces whose chat (or Worker) is gone, and chats whose worktree was deleted by
 * hand. `liveWorkers` are the Workers whose workspaces stay.
 */
export async function reconcileWorkspaces(liveWorkers: Set<string> = new Set()) {
  // A chat, project or Worker missing because its file was damaged or gone is not one the user deleted:
  // nothing is removed on its account while what was set aside is still there to recover it from.
  const uncertain = entriesMayBeMissing();
  if (uncertain) log.warn(`a data file was damaged or missing: workspaces without a chat are kept until ${DATA.backups}/damaged is deleted`);
  for (const p of projects.all()) {
    if (!p.workspace) continue;
    const ws = p as Workspace;
    if (ws.workspace.workerId) {
      if (!liveWorkers.has(ws.workspace.workerId) || !chats.get(ws.workspace.chatId)) {
        if (!uncertain) await retire(ws).catch((e) => log.warn('cleanup:', gitError(e)));
      } else if (!fs.existsSync(ws.workspace.worktree)) {
        projects.delete(ws.id);
        forgetDocBackups(ws.id);
      }
      // A Worker cut short by a restart: its work so far is kept on its branch.
      else await autoCommit(ws.workspace.worktree, 'Recovered: uncommitted changes from before the last interruption').catch(() => {});
      continue;
    }
    const chat = chats.get(ws.workspace.chatId);
    if (!chat || chat.workspaceId !== ws.id) {
      if (!uncertain) await retire(ws).catch((e) => log.warn('cleanup:', gitError(e)));
      continue;
    }
    if (!fs.existsSync(ws.workspace.worktree)) {
      await gitIn(ws.workspace.repo, ['worktree', 'prune']).catch(() => {});
      projects.delete(ws.id);
      forgetDocBackups(ws.id);
      chat.workspaceId = null;
      restartBots(chat);
      chats.set(chat);
      systemMessage(chat, `Couldn't find the separate workspace folder (${ws.workspace.worktree}), so this chat is back in the project folder. Branch ${ws.workspace.branch} is still in the repo.`);
    } else {
      // A turn cut short by a restart left its changes uncommitted: keep them on the branch.
      const { commit } = await autoCommit(ws.workspace.worktree, 'Recovered: uncommitted changes from before the last interruption').catch(() => ({ commit: null }));
      if (commit) systemMessage(chat, 'There were uncommitted changes here when Crew last quit. They have been committed to the branch.');
    }
  }
  if (uncertain) return;
  for (const c of chats.all()) {
    if (c.workspaceId && !projects.get(c.workspaceId)?.workspace) {
      c.workspaceId = null;
      chats.set(c);
    }
  }
  // Backups of projects that are gone, e.g. deleted while a bot was working in them.
  sweepDocBackups(projects.all().map((p) => p.id));
}
