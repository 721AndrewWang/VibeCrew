// Speculative execution (ADR 008): fixes Crew made and verified in the background, before anyone
// asked. Only verified ones are shown: the problem was reproduced, and the project's checks fail
// without the fix and pass with it. Merge applies exactly the diff shown; Discard throws it away.

import { FileDiff, GitMerge, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { Speculation, SpeculativeSignal } from '../../../shared/types';
import { api } from '../api';
import { fromServer, tr, trn, trx } from '../i18n';
import { toast, useStore } from '../store';
import { fmtCost, SPECULATION_STATUS } from '../superagent';
import { cx, fmtRelative } from '../utils';
import { UnifiedDiff } from './computer/DiffView';
import { ErrorState, LoadingState, StatusBadge, TriggerLink } from './SuperAgentUi';
import { Modal } from './ui';

export const SIGNAL_LABEL: Record<SpeculativeSignal, string> = {
  'failing-check': tr('Failing check'),
  'console-error': tr('Console error'),
  'bug-report': tr('Bug report'),
};

function DiffDialog({ sp, onClose }: { sp: Speculation; onClose: () => void }) {
  const [diff, setDiff] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api.speculationDiff(sp.id).then(
      (r) => setDiff(r.diff),
      (e) => setError((e as Error).message),
    );
  }, [sp.id]);
  return (
    <Modal title={tr('Speculative fix')} icon={<FileDiff size={16} />} onClose={onClose} wide>
      <div className="muted spec-diff-head">
        {sp.summary}
        <br />
        {trx('{command}: exactly what Merge applies.', {
          command: (
            <code>
              git diff {sp.base?.slice(0, 8)} {sp.head?.slice(0, 8)}
            </code>
          ),
        })}
      </div>
      {error ? (
        <ErrorState message={tr("Couldn't load the diff: {error}", { error: fromServer(error) })} />
      ) : diff === null ? (
        <LoadingState label={tr('Loading the diff…')} />
      ) : (
        <UnifiedDiff text={diff} />
      )}
    </Modal>
  );
}

/** One run: a verified fix with its evidence and actions, or how a run ended. */
function SpeculationCard({ sp, compact }: { sp: Speculation; compact?: boolean }) {
  const bot = useStore((s) => (sp.botId ? s.bots[sp.botId] : undefined));
  const [busy, setBusy] = useState(false);
  const [diff, setDiff] = useState(false);
  const target = useStore((s) => (sp.target ? s.projects[sp.target] : undefined));
  const ready = sp.status === 'ready';
  const run = async (fn: () => Promise<unknown>, what: string, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) toast(done, undefined, 'success');
    } catch (e) {
      toast(what, (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const fix = (sp.files || []).filter((f) => !f.test);
  const tests = (sp.files || []).filter((f) => f.test);
  const lines = (sp.files || []).reduce((n, f) => n + f.added + f.removed, 0);
  const where = target?.workspace
    ? tr("the chat's branch {branch}", { branch: target.workspace.branch })
    : target
      ? tr('the project folder {path}', { path: target.path })
      : tr('the folder it was found in');
  return (
    <div className={cx('draft-card spec-card', sp.status)} data-speculation={sp.id}>
      <div className="draft-head">
        <Sparkles size={14} aria-hidden />
        <b>{SIGNAL_LABEL[sp.signal]}</b>
        <span className="draft-target">{sp.summary}</span>
        <span className="spacer" />
        <StatusBadge status={SPECULATION_STATUS[sp.status]} />
      </div>
      <div className="muted draft-by">
        {bot ? tr('Found in the background as {name}', { name: bot.name }) : tr('Found in the background')} · {fmtRelative(sp.at)} · {fmtCost(sp.costUsd)} ·{' '}
        {trx('started by {trigger}', { trigger: <TriggerLink id={sp.triggerId} /> })}
      </div>
      {sp.claim?.summary && <div>{sp.claim.summary}</div>}
      {!!fix.length && (
        <div className="spec-files">
          <span className="muted">{tr('Fix:')}</span>{' '}
          {fix.map((f) => (
            <code key={f.path}>
              {f.path} <span className="add">+{f.added}</span> <span className="del">−{f.removed}</span>
            </code>
          ))}
          {!!tests.length && (
            <>
              {' '}
              <span className="muted">{tr('Reproduction:')}</span>{' '}
              {tests.map((f) => (
                <code key={f.path}>{f.path}</code>
              ))}
            </>
          )}
        </div>
      )}
      {sp.checks?.after && sp.checks.before && (!compact || ready) && (
        <div className="muted">
          {trx('Proof: {command} fails without the fix (exit code {code}) and passes with it.', {
            command: <code>{sp.checkCommand}</code>,
            code: sp.checks.before.exitCode ?? '?',
          })}
        </div>
      )}
      {sp.why && sp.status !== 'ready' && <div className="muted">{fromServer(sp.why)}</div>}
      {ready && (
        <div className="sa-effect" data-testid="speculation-effect">
          <div className="sa-effect-title">{tr('When you merge')}</div>
          <ul>
            <li>
              {tr('Applies exactly the diff ({lines} in {files}, the reproduction included) to {where}. Nothing is pushed.', {
                lines: trn(lines, '1 changed line', '{n} changed lines'),
                files: trn((sp.files || []).length, '1 file', '{n} files'),
                where,
              })}
            </li>
            {sp.github && (
              <li>
                {tr('A comment for pull request #{number} in {repo} is drafted too; it is posted only if you approve that draft.', {
                  number: sp.github.number,
                  repo: sp.github.repo,
                })}
              </li>
            )}
            {sp.github?.push &&
              ('draftId' in sp.github.push ? (
                <li data-testid="speculation-push">
                  {trx("Or push it to the pull request: a draft runs {command} from the fix's worktree, moving branch {branch} on {remote}. Nothing is pushed unless you approve that draft.", {
                    command: <code>{`git push ${sp.github.push.remote} HEAD:refs/heads/${sp.github.push.branch}`}</code>,
                    branch: sp.github.push.branch,
                    remote: sp.github.push.remote,
                  })}
                </li>
              ) : (
                <li data-testid="speculation-push">{tr('Pushing it to the pull request is not offered: {why}.', { why: fromServer(sp.github.push.refused) })}</li>
              ))}
            <li>
              {sp.draftId || (sp.github?.push && 'draftId' in sp.github.push)
                ? tr('Discard instead: the fix and its throwaway worktree are deleted, with its drafts, and nothing else changes.')
                : tr('Discard instead: the fix and its throwaway worktree are deleted, and nothing else changes.')}
            </li>
          </ul>
        </div>
      )}
      {ready && (
        <div className="approval-actions">
          <button className="btn sm" onClick={() => setDiff(true)}>
            <FileDiff size={13} aria-hidden /> {tr('View diff')}
          </button>
          <button
            className="btn primary sm"
            disabled={busy}
            aria-label={tr('Merge the fix for {summary}', { summary: sp.summary })}
            onClick={() => void run(() => api.mergeSpeculation(sp.id), tr("Couldn't merge it"), tr('Fix merged'))}
          >
            <GitMerge size={13} aria-hidden /> {tr('Merge')}
          </button>
          <button
            className="btn sm danger"
            disabled={busy}
            aria-label={tr('Discard the fix for {summary}', { summary: sp.summary })}
            onClick={() => void run(() => api.discardSpeculation(sp.id), tr("Couldn't discard it"))}
          >
            <Trash2 size={13} aria-hidden /> {tr('Discard')}
          </button>
        </div>
      )}
      {diff && <DiffDialog sp={sp} onClose={() => setDiff(false)} />}
    </div>
  );
}

/** The note a ready fix posted in the chat: one line, its status kept live; the actions are in the bar above the composer. */
export function SpeculationNotice({ id, fallback }: { id: string; fallback: string }) {
  const sp = useStore((s) => s.speculations[id]);
  const [diff, setDiff] = useState(false);
  const st = sp ? SPECULATION_STATUS[sp.status] : undefined;
  return (
    <div className="msg-system trigger-notice spec-notice" data-speculation={id}>
      <span>
        <Sparkles size={12} aria-hidden /> {fromServer(fallback)} {st && <StatusBadge status={sp?.status === 'ready' ? { ...st, label: tr('Fix ready: merge it above the composer') } : st} />}{' '}
        {sp?.status === 'ready' && (
          <button className="link-btn" onClick={() => setDiff(true)}>
            {tr('View diff')}
          </button>
        )}
      </span>
      {diff && sp && <DiffDialog sp={sp} onClose={() => setDiff(false)} />}
    </div>
  );
}

/** Above the composer: the chat's verified fixes waiting for the user. */
export function SpeculativeBar({ chatId }: { chatId: string }) {
  const all = useStore((s) => s.speculations);
  const ready = useMemo(
    () =>
      Object.values(all)
        .filter((sp) => sp.chatId === chatId && sp.status === 'ready')
        .sort((a, b) => a.at - b.at),
    [all, chatId],
  );
  if (!ready.length) return null;
  return (
    <div className="drafts-bar spec-bar">
      <div className="wb-head">
        <Sparkles size={14} aria-hidden />
        <span aria-live="polite">
          {trn(ready.length, '1 speculative fix ready', '{n} speculative fixes ready')}{' '}
          <span className="muted">· {tr('reproduced and checked in the background; nothing changes until you merge')}</span>
        </span>
      </div>
      {ready.map((sp) => (
        <SpeculationCard key={sp.id} sp={sp} />
      ))}
    </div>
  );
}
