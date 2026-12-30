import { ChevronRight, FileCode2, GitBranch, GitCommitHorizontal, GitMerge, RefreshCw, Scale, Sparkles, Trash2, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Chat, Project, TurnSummary, WorkspaceStatus } from '../../../../shared/types';
import { api, type FileDiff, type GitStatus, type TurnDiff } from '../../api';
import { fromServer, gitDate, tr, trn } from '../../i18n';
import { loadTurns, openDiff, openFileInEditor, sendMessage, toast, useStore } from '../../store';
import { cx, fmtWhen } from '../../utils';
import { closeWorkspace } from '../../workspace';
import { Avatar, confirmDialog, Glyph } from '../ui';
import { DiffView, UnifiedDiff } from './DiffView';

const STATUS_LABEL = { added: tr('Added'), modified: tr('Modified'), deleted: tr('Deleted'), unknown: tr('Changed by command'), renamed: tr('Renamed') } as const;

/**
 * A Word or PowerPoint file compared by its body text (null: not there; undefined: couldn't be
 * read). Formatting, images, layout, headers and notes aren't part of it, so the note says so.
 */
function DocTextDiff({ before, after, changedSince }: { before?: string | null; after?: string | null; changedSince?: boolean }) {
  if (before == null && after == null)
    return (
      <div className="muted pad">
        {before === null && after === null ? tr("Crew couldn't find this document, before or after the change.") : tr("Crew couldn't read this document, so its text can't be compared.")}
      </div>
    );
  if (before === undefined) return <div className="muted pad">{tr("Crew couldn't read the earlier version of this document, so there is nothing to compare it with.")}</div>;
  if (after === undefined)
    return <div className="muted pad">{tr("Crew couldn't read this version of the document (it may be damaged, password-protected or very large), so its text can't be compared.")}</div>;
  return (
    <>
      <div className="diff-note">
        <Glyph emoji="📄" size={12} /> {tr("Comparing the document's body text. Changes to formatting, images, layout, headers and speaker notes don't show here.")}
      </div>
      {changedSince && (
        <div className="diff-note">
          <Glyph emoji="⚠️" size={12} /> {tr('This document was changed again after this turn. Below are only the changes from this turn.')}
        </div>
      )}
      {before === after ? (
        <div className="muted pad">{tr("The body text didn't change; only formatting, images, layout, headers or notes did.")}</div>
      ) : (
        <DiffView before={before ?? ''} after={after ?? ''} />
      )}
    </>
  );
}

/** A unified diff, or the text comparison of a Word or PowerPoint file. */
function FileDiffView({ d }: { d: FileDiff }) {
  return d.doc ? <DocTextDiff before={d.doc.before} after={d.doc.after} /> : <UnifiedDiff text={d.diff} />;
}

function TurnFileDiff({ chatId, turnId, path }: { chatId: string; turnId: string; path: string }) {
  const [d, setD] = useState<TurnDiff | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api
      .turnDiff(chatId, turnId, path)
      .then(setD)
      .catch((e) => setErr(e.message));
  }, [chatId, turnId, path]);
  if (err) return <div className="muted pad">{fromServer(err)}</div>;
  if (!d)
    return (
      <div className="pad">
        <span className="spinner" />
      </div>
    );
  if (d.textBefore !== undefined || d.textAfter !== undefined)
    return <DocTextDiff before={d.textBefore} after={d.textAfter} changedSince={d.currentText !== undefined && d.textAfter !== undefined && d.currentText !== d.textAfter} />;
  if (d.binary || d.tooLarge) return <div className="muted pad">{d.binary ? tr('Binary file, no diff available') : tr('File too large, no snapshot saved')}</div>;
  if (d.before === undefined)
    return <div className="muted pad">{tr('This file was changed by a command (like npm install or a script). There is no snapshot from before, so no diff or automatic revert is available.')}</div>;
  return (
    <>
      {d.current !== undefined && d.after !== undefined && d.current !== d.after && (
        <div className="diff-note">
          <Glyph emoji="⚠️" size={12} /> {tr('This file was changed again after this turn. Below are only the changes from this turn.')}
        </div>
      )}
      <DiffView before={d.before ?? ''} after={d.after ?? ''} />
    </>
  );
}

/** The last "show this turn" request that opened the diff editor. */
let focusOpened = 0;

/** `asEditors`: a file's change opens in the workbench's diff editor instead of unfolding here. */
function TurnCard({ turn, chat, project, focus, asEditors }: { turn: TurnSummary; chat: Chat; project: Project; focus?: { path?: string; nonce: number }; asEditors?: boolean }) {
  const shown = useStore((s) => s.diffDoc);
  const bot = useStore((s) => s.bots[turn.botId]);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: each request carries a new nonce
  useEffect(() => {
    if (!focus) return;
    const path = focus.path || turn.files[0]?.path || null;
    // A request opens the diff editor once, not again each time this list is shown anew.
    if (asEditors && path) {
      if (focus.nonce === focusOpened) return;
      focusOpened = focus.nonce;
      openDiff({ projectId: project.id, kind: 'turn', chatId: chat.id, turnId: turn.id, path });
    } else setOpen(path);
    setTimeout(() => ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
  }, [focus?.nonce]);

  const revert = async () => {
    if (
      !(await confirmDialog({
        title: tr("Revert this turn's changes?"),
        body: trn(turn.files.length, 'Restore 1 file to how they were before {name} changed them.', 'Restore {n} files to how they were before {name} changed them.', {
          name: bot?.name || tr('the bot'),
        }),
        ok: tr('Revert'),
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      let r = await api.revertTurn(chat.id, turn.id);
      if (r.conflicts.length) {
        if (
          !(await confirmDialog({
            title: tr('Some files changed since'),
            body: tr('{files} changed again after this turn. Force revert will overwrite those later changes.', { files: r.conflicts.join(', ') }),
            ok: tr('Force revert'),
            danger: true,
          }))
        )
          return;
        r = await api.revertTurn(chat.id, turn.id, true);
      }
      toast(tr('Reverted'), trn(r.reverted.length, 'Restored 1 file', 'Restored {n} files'), 'success');
      void loadTurns(chat.id);
    } catch (e) {
      toast(tr('Revert failed'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={cx('turn-card', turn.reverted && 'reverted')} ref={ref}>
      <div className="turn-head">
        <Avatar bot={bot} size={22} />
        <b>{bot?.name || tr('Bot')}</b>
        <span className="muted">
          {fmtWhen(turn.startedAt)} · {trn(turn.files.length, '1 file', '{n} files')}
        </span>
        <span className="spacer" />
        {turn.reverted ? (
          <span className="badge">{tr('Reverted')}</span>
        ) : (
          <button className="btn sm ghost" disabled={busy} onClick={revert}>
            <Undo2 size={13} /> {tr('Revert')}
          </button>
        )}
      </div>
      <div className="turn-files">
        {turn.files.map((f) => (
          <div key={f.path}>
            <button
              className={cx('turn-file', (asEditors ? shown?.turnId === turn.id && shown.path === f.path : open === f.path) && 'on')}
              onClick={() => (asEditors ? openDiff({ projectId: project.id, kind: 'turn', chatId: chat.id, turnId: turn.id, path: f.path }) : setOpen(open === f.path ? null : f.path))}
            >
              {!asEditors && <ChevronRight size={12} className={cx('chev', open === f.path && 'open')} />}
              <span className={cx('fstat', f.status)}>{STATUS_LABEL[f.status]}</span>
              <span className="fpath">{f.path}</span>
              <span
                className="icon-btn sm"
                role="button"
                title={tr('Open in editor')}
                onClick={(e) => {
                  e.stopPropagation();
                  openFileInEditor(project.id, f.path);
                }}
              >
                <FileCode2 size={13} />
              </span>
            </button>
            {!asEditors && open === f.path && <TurnFileDiff chatId={chat.id} turnId={turn.id} path={f.path} />}
          </div>
        ))}
      </div>
    </div>
  );
}

function GitSection({ project, active, asEditors }: { project: Project; active: boolean; asEditors?: boolean }) {
  const shown = useStore((s) => s.diffDoc);
  const filesVersion = useStore((s) => s.filesVersion[project.id] || 0);
  const [st, setSt] = useState<GitStatus | null>(null);
  const [msg, setMsg] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [diff, setDiff] = useState<FileDiff>({ diff: '' });
  const [busy, setBusy] = useState(false);

  const refresh = () =>
    api
      .git(project.id)
      .then(setSt)
      .catch(() => setSt({ repo: false }));

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh when files change on disk
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(refresh, 400);
    return () => clearTimeout(t);
  }, [active, filesVersion, project.id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload the diff when files change on disk
  useEffect(() => {
    if (!open || asEditors) return;
    api
      .gitDiff(project.id, open)
      .then(setDiff)
      .catch(() => setDiff({ diff: '' }));
  }, [open, filesVersion, project.id]);

  const commit = async () => {
    setBusy(true);
    try {
      setSt(await api.commit(project.id, msg.trim()));
      setMsg('');
      toast(tr('Committed'), undefined, 'success');
    } catch (e) {
      toast(tr('Commit failed'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  if (!st) return null;
  return (
    <div className="git-section">
      <div className="section-title">
        <GitBranch size={14} /> Git {st.repo && st.branch ? <span className="badge">{st.branch}</span> : null}
        <span className="spacer" />
        <button className="icon-btn sm" title={tr('Refresh')} onClick={refresh}>
          <RefreshCw size={13} />
        </button>
      </div>
      {st.refused ? (
        <div className="git-refused pad">{fromServer(st.refused)}</div>
      ) : !st.repo ? (
        <div className="muted pad">{tr('This project is not a Git repo yet. Your first commit sets it up, and you can roll back any time after that.')}</div>
      ) : !st.files?.length ? (
        <div className="muted pad">{tr('Working tree is clean. No uncommitted changes.')}</div>
      ) : (
        <div className="turn-files">
          {st.files.map((f) => (
            <div key={f.path}>
              <button
                className={cx('turn-file', (asEditors ? shown?.kind === 'git' && shown.projectId === project.id && shown.path === f.path : open === f.path) && 'on')}
                onClick={() => (asEditors ? openDiff({ projectId: project.id, kind: 'git', path: f.path }) : setOpen(open === f.path ? null : f.path))}
              >
                {!asEditors && <ChevronRight size={12} className={cx('chev', open === f.path && 'open')} />}
                <span className={cx('fstat', f.code.includes('?') || f.code.includes('A') ? 'added' : f.code.includes('D') ? 'deleted' : 'modified')}>{f.code.trim() || 'M'}</span>
                <span className="fpath">{f.path}</span>
              </button>
              {!asEditors && open === f.path && <FileDiffView d={diff} />}
            </div>
          ))}
        </div>
      )}
      {!st.refused && (!st.repo || !!st.files?.length) && (
        <div className="commit-box">
          <input
            className="input"
            placeholder={tr('Commit message, e.g. Finish home page layout')}
            value={msg}
            onChange={(e) => setMsg(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && msg.trim() && commit()}
          />
          <button className="btn primary" disabled={!msg.trim() || busy} onClick={commit}>
            <GitCommitHorizontal size={14} /> {tr('Commit all')}
          </button>
        </div>
      )}
      {!!st.commits?.length && (
        <div className="commits">
          {st.commits.map((c) => (
            <div key={c.hash} className="commit">
              <code>{c.hash}</code>
              <span className="c-subject">{c.subject}</span>
              <span className="muted">{gitDate(c.when)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The chat's own branch: what differs from the base branch, and merging it back. */
function WorkspaceSection({ chat, project, active }: { chat: Chat; project: Project; active: boolean }) {
  const info = project.workspace!;
  const base = info.baseBranch;
  const filesVersion = useStore((s) => s.filesVersion[project.id] || 0);
  // Every finished turn is committed on the branch; the turn list changes with it.
  const turns = useStore((s) => s.turns[chat.id]);
  const working = useStore((s) => Object.values(s.statuses).some((st) => st.chatId === chat.id && st.state !== 'idle' && st.state !== 'error'));
  const [st, setSt] = useState<WorkspaceStatus | null>(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [diff, setDiff] = useState<FileDiff>({ diff: '' });
  const [msg, setMsg] = useState('');
  const [conflicts, setConflicts] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<'' | 'merge' | 'sync' | 'resolve' | 'abort' | 'suggest'>('');
  // The project's commit rules (Settings of the project): merges then need a message that follows them.
  const guide = useStore((s) => s.projects[info.parentId]?.commitGuide);

  /** The model writes the merge message; with `review`, the user reads it before merging. */
  const suggest = async (review: boolean) => {
    setBusy('suggest');
    try {
      const r = await api.suggestCommitMessage(chat.id);
      setMsg(r.message);
      if (review) toast(tr('Commit message written to project rules'), tr('Check it, then click Merge again'), 'info');
    } catch (e) {
      toast(tr('Could not generate commit message'), (e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  };

  const refresh = () =>
    api
      .workspace(chat.id)
      .then((r) => {
        setSt(r);
        setErr('');
      })
      .catch((e) => setErr((e as Error).message));

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh when files, turns or the workspace change
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(refresh, 300);
    return () => clearTimeout(t);
  }, [active, filesVersion, turns, working, chat.id, project.id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload the diff when files or the workspace change
  useEffect(() => {
    if (!open) return;
    api
      .workspaceDiff(chat.id, open)
      .then(setDiff)
      .catch(() => setDiff({ diff: '' }));
  }, [open, filesVersion, st, chat.id]);

  const act = async (kind: 'merge' | 'sync' | 'resolve' | 'abort') => {
    setBusy(kind);
    try {
      if (kind === 'merge') {
        const r = await api.mergeWorkspace(chat.id, msg.trim() || undefined);
        if (r.ok) {
          toast(tr('Merged into {base}', { base }), trn(r.files, '1 file · commit {commit}', '{n} files · commit {commit}', { commit: r.commit }), 'success');
          setMsg('');
          setConflicts(null);
        } else setConflicts(r.conflicts);
      } else if (kind === 'sync') {
        const r = await api.syncWorkspace(chat.id);
        if (r.ok) toast(tr('Synced latest changes from {base}', { base }), trn(r.files, '1 file', '{n} files'), 'success');
        else setConflicts(r.conflicts);
      } else if (kind === 'resolve') {
        const r = await api.resolveConflicts(chat.id);
        setConflicts(null);
        if (r.started) toast(tr('A bot is resolving the conflicts'), r.conflicts.join(', '), 'info');
        else toast(tr('No conflicts left'), tr('Synced latest changes from {base}', { base }), 'success');
      } else {
        await api.abortSync(chat.id);
        setConflicts(null);
      }
    } catch (e) {
      toast({ merge: tr('Merge failed'), sync: tr('Sync failed'), resolve: tr('Action failed'), abort: tr('Action failed') }[kind], (e as Error).message, 'error');
    } finally {
      setBusy('');
      void refresh();
    }
  };

  const blocked = !!busy || working;
  // Work the base branch does not have yet (files may net out, or sit outside a monorepo package).
  const pending = !!st && (st.ahead > 0 || st.dirty);
  // Paths are from the repository's top; only files inside the project folder open in the editor.
  const inProject = (p: string) => !!st && (!st.prefix || p.startsWith(st.prefix + '/'));
  const projectPath = (p: string) => (st?.prefix ? p.slice(st.prefix.length + 1) : p);
  return (
    <div className="ws-section">
      <div className="section-title">
        <GitBranch size={14} /> {tr('Isolated workspace')} <span className="badge accent">{info.branch}</span>
        <span className="muted ws-base">{tr('from {base}', { base })}</span>
        <span className="spacer" />
        <button className="icon-btn sm" title={tr('Refresh')} onClick={refresh}>
          <RefreshCw size={13} />
        </button>
      </div>
      {err ? (
        <div className="muted pad">{fromServer(err)}</div>
      ) : !st ? (
        <div className="pad">
          <span className="spinner" />
        </div>
      ) : (
        <>
          <div className="ws-meta muted">
            {st.files.length
              ? trn(st.files.length, '1 file differ from {base}', '{n} files differ from {base}', { base })
              : pending
                ? tr('Commits not yet merged into {base}', { base })
                : tr('No differences from {base}', { base })}
            {st.behind > 0 && ` · ${trn(st.behind, '{base} has 1 new commit', '{base} has {n} new commits', { base })}`}
            {st.mergedAt ? ` · ${tr('last merged {when}', { when: fmtWhen(st.mergedAt) })}` : ''}
          </div>
          {(st.requireChallenge || st.challenge) && <ChallengeLine st={st} chatId={chat.id} blocked={blocked} />}
          {(st.merging || (conflicts && conflicts.length > 0)) && (
            <div className="ws-alert">
              {st.merging
                ? conflicts?.length
                  ? tr('Syncing {base}. There are still conflicts to resolve in {files}.', { base, files: conflicts.join(', ') })
                  : tr('Syncing {base}. There are still conflicts to resolve.', { base })
                : tr('{files} also changed on {base}. Both sides need to be combined first.', { base, files: conflicts!.join(', ') })}
              <div className="row">
                <button className="btn sm primary" disabled={blocked} onClick={() => act('resolve')}>
                  {busy === 'resolve' ? <span className="spinner tiny" /> : <Sparkles size={13} />} {tr('Let a bot resolve conflicts')}
                </button>
                {st.merging ? (
                  <button className="btn sm" disabled={blocked} onClick={() => act('abort')}>
                    {tr('Abort this sync')}
                  </button>
                ) : (
                  <button className="btn sm ghost" onClick={() => setConflicts(null)}>
                    {tr('Later')}
                  </button>
                )}
              </div>
            </div>
          )}
          {!!st.files.length && (
            <div className="turn-files">
              {st.files.map((f) => (
                <div key={f.path}>
                  <button className={cx('turn-file', open === f.path && 'on')} onClick={() => setOpen(open === f.path ? null : f.path)}>
                    <ChevronRight size={12} className={cx('chev', open === f.path && 'open')} />
                    <span className={cx('fstat', f.status === 'renamed' ? 'modified' : f.status)}>{STATUS_LABEL[f.status]}</span>
                    <span className="fpath">{f.path}</span>
                    {f.status !== 'deleted' && inProject(f.path) && (
                      <span
                        className="icon-btn sm"
                        role="button"
                        title={tr('Open in editor')}
                        onClick={(e) => {
                          e.stopPropagation();
                          openFileInEditor(project.id, projectPath(f.path));
                        }}
                      >
                        <FileCode2 size={13} />
                      </span>
                    )}
                  </button>
                  {open === f.path && <FileDiffView d={diff} />}
                </div>
              ))}
            </div>
          )}
          <div className={cx('commit-box', guide && 'stacked')}>
            {guide ? (
              <textarea
                className="input mono"
                rows={msg ? Math.min(8, msg.split('\n').length + 1) : 2}
                placeholder={tr('Commit message, following project rules: {guide}', { guide })}
                value={msg}
                onChange={(e) => setMsg(e.target.value)}
              />
            ) : (
              <input
                className="input"
                placeholder={tr('Merge message (defaults to chat name "{title}")', { title: chat.title })}
                value={msg}
                onChange={(e) => setMsg(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && pending && !blocked && !st.merging && act('merge')}
              />
            )}
            <div className="commit-actions">
              <button className="btn" disabled={!pending || blocked || st.merging} onClick={() => suggest(false)} title={tr("Have the model write a commit message from this branch's changes")}>
                {busy === 'suggest' ? <span className="spinner tiny" /> : <Sparkles size={14} />} {tr('Generate')}
              </button>
              <button
                className="btn primary"
                disabled={!pending || blocked || st.merging}
                onClick={() => (guide && !msg.trim() ? suggest(true) : act('merge'))}
                title={tr("Squash this branch's changes into one commit on {base}", { base })}
              >
                {busy === 'merge' ? <span className="spinner tiny" /> : <GitMerge size={14} />} {tr('Merge into {base}', { base })}
              </button>
            </div>
          </div>
          <div className="ws-actions">
            {st.behind > 0 && !st.merging && (
              <button className="btn sm" disabled={blocked} onClick={() => act('sync')} title={tr('Bring new commits from {base} into this branch', { base })}>
                {busy === 'sync' ? <span className="spinner tiny" /> : <RefreshCw size={13} />} {tr('Sync from {base}', { base })}
              </button>
            )}
            <span className="spacer" />
            <button className="btn sm ghost danger-text" disabled={blocked} onClick={() => void closeWorkspace(chat, { discard: true })}>
              <Trash2 size={13} /> {tr('Discard branch')}
            </button>
          </div>
          {working && <div className="hint">{tr('A bot is working. You can merge or sync after this turn ends.')}</div>}
        </>
      )}
    </div>
  );
}

/** `asEditors`: in the workbench, a change opens as a diff editor (DiffEditor) rather than here. */
export function ChangesTab({ chat, project, active, asEditors }: { chat: Chat; project: Project; active: boolean; asEditors?: boolean }) {
  const turns = useStore((s) => s.turns[chat.id]);
  const focus = useStore((s) => s.focusTurn);
  useEffect(() => {
    if (active) void loadTurns(chat.id);
  }, [active, chat.id]);
  return (
    <div className="changes">
      {project.workspace && <WorkspaceSection chat={chat} project={project} active={active} />}
      <div className="section-title">{tr('Bot changes in this chat')}</div>
      {!turns ? (
        <div className="pad">
          <span className="spinner" />
        </div>
      ) : !turns.length ? (
        <div className="muted pad">{tr('No changes yet. Files bots change in each turn are logged here, where you can view diffs and revert in one click.')}</div>
      ) : (
        turns.map((t) => <TurnCard key={t.id} turn={t} chat={chat} project={project} asEditors={asEditors} focus={focus && focus.turnId === t.id && focus.chatId === chat.id ? focus : undefined} />)
      )}
      <GitSection project={project} active={active} asEditors={asEditors} />
    </div>
  );
}

/** Where the branch stands with adversarial review: needed, passed at this commit, or refuted. */
function ChallengeLine({ st, chatId, blocked }: { st: WorkspaceStatus; chatId: string; blocked: boolean }) {
  const c = st.challenge;
  // The status lists files, not the head; the verdict is current when nothing changed after it.
  const stale = !!c && !!st.dirty;
  const text = !c
    ? tr('No adversarial review yet')
    : c.refuted > 0
      ? trn(c.refuted, 'Adversarial review refuted 1 claim ({when})', 'Adversarial review refuted {n} claims ({when})', { when: fmtWhen(c.at) })
      : stale
        ? tr('Adversarial review found nothing to refute ({when}), changed since', { when: fmtWhen(c.at) })
        : tr('Adversarial review found nothing to refute ({when})', { when: fmtWhen(c.at) });
  return (
    <div className={cx('ws-challenge', c && c.refuted > 0 && 'refuted')}>
      <Scale size={13} />
      <span>
        {text}
        {st.requireChallenge && (!c || c.refuted > 0) ? ` · ${tr('this project requires passing before merge')}` : ''}
      </span>
      <span className="spacer" />
      <button
        className="btn sm"
        disabled={blocked}
        onClick={() => void sendMessage(chatId, '/challenge')}
        title={tr('Have the Skeptic look only at the requirements and changes, and try to disprove them')}
      >
        {c ? tr('Review again') : tr('Adversarial review')}
      </button>
    </div>
  );
}

/** A change not yet committed, for the diff editor: read again as files change. */
function GitFileDiff({ project, path }: { project: Project; path: string }) {
  const filesVersion = useStore((s) => s.filesVersion[project.id] || 0);
  const [d, setD] = useState<FileDiff | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload the diff when files change on disk
  useEffect(() => {
    let live = true;
    api
      .gitDiff(project.id, path)
      .then((r) => live && setD(r))
      .catch(() => live && setD({ diff: '' }));
    return () => {
      live = false;
    };
  }, [project.id, path, filesVersion]);
  if (!d)
    return (
      <div className="pad">
        <span className="spinner" />
      </div>
    );
  return d.diff || d.doc ? <FileDiffView d={d} /> : <div className="muted pad">{tr('No changes in this file now.')}</div>;
}

/** The workbench's diff editor: the change picked in Source Control, a turn's or one not yet committed. */
export function DiffEditor({ project }: { project: Project }) {
  const d = useStore((s) => s.diffDoc);
  if (!d || d.projectId !== project.id) return <div className="muted pad">{tr('Pick a change in Source Control to see it here.')}</div>;
  return (
    <div className="diff-editor">
      <div className="editor-head">
        <span className="editor-path">
          {d.path} <span className="muted">· {d.kind === 'turn' ? tr("a bot's turn") : tr('not committed')}</span>
        </span>
        <span className="spacer" />
        <button className="btn sm ghost" title={tr('Open the file')} onClick={() => openFileInEditor(project.id, d.path)}>
          <FileCode2 size={13} /> {tr('Open file')}
        </button>
      </div>
      <div className="diff-editor-body">
        {d.kind === 'turn' && d.chatId && d.turnId ? <TurnFileDiff key={d.nonce} chatId={d.chatId} turnId={d.turnId} path={d.path} /> : <GitFileDiff key={d.path} project={project} path={d.path} />}
      </div>
    </div>
  );
}
