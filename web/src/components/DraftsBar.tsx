// Draft-only external actions (ADR 007): what a bot wants to send out in the user's name (a push,
// a pull request, a comment, a message), with the exact command and target. Nothing runs until the
// user clicks Approve; there is no setting that runs drafts by themselves.

import { Check, Copy, Send, Trash2, Undo2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { Chat, DraftKind, ExternalDraft } from '../../../shared/types';
import { api } from '../api';
import { fromServer, tr, trn, trx } from '../i18n';
import { toast, useStore } from '../store';
import { DRAFT_STATUS } from '../superagent';
import { chatTitle, copyText, cx, fmtRelative } from '../utils';
import { StatusBadge } from './SuperAgentUi';

export const DRAFT_KIND: Record<DraftKind, string> = {
  'git-push': tr('Push'),
  'pr-open': tr('Open pull request'),
  'pr-comment': tr('Comment on pull request'),
  'issue-open': tr('Open issue'),
  'issue-comment': tr('Comment on issue'),
  'review-reply': tr('Reply to review comment'),
  message: tr('Message'),
};

/** Where it goes, in the interface's language: Crew words it, except the place a bot names for a message. */
const targetOf = (d: ExternalDraft) => (d.kind === 'message' ? d.target : fromServer(d.target));

/** What approving a draft does, in words, before the exact command: the card says it before the user clicks. */
export function draftEffect(d: ExternalDraft): string[] {
  const target = targetOf(d);
  switch (d.kind) {
    case 'git-push': {
      const pushes = d.remoteUrl ? tr("Pushes the branch's commits to {target} ({url}).", { target, url: d.remoteUrl }) : tr("Pushes the branch's commits to {target}.", { target });
      const moves = d.before === '' ? tr('The remote branch does not exist yet and is created.') : d.before ? tr('The remote branch moves on from {commit}.', { commit: d.before.slice(0, 8) }) : '';
      return [[pushes, moves].filter(Boolean).join(' '), tr("The repository's git hooks do not run, and Crew refuses to run it if the remote changed or the repository's config would run a program.")];
    }
    case 'pr-open':
      return [
        d.title
          ? tr('Opens a pull request on GitHub: {target}, titled “{title}”, with the text below, with your own gh login.', { target, title: d.title })
          : tr('Opens a pull request on GitHub: {target}, with the text below, with your own gh login.', { target }),
      ];
    case 'issue-open':
      return [
        d.title
          ? tr('Opens an issue on GitHub: {target}, titled “{title}”, with the text below, with your own gh login.', { target, title: d.title })
          : tr('Opens an issue on GitHub: {target}, with the text below, with your own gh login.', { target }),
      ];
    case 'pr-comment':
    case 'issue-comment':
    case 'review-reply':
      return [tr('Posts the text below on GitHub ({target}), with your own gh login. Everyone who can see it will read it as yours.', { target })];
    case 'message':
      return [tr('Crew sends nothing: you copy the text below, post it to {target} yourself, then mark it posted.', { target })];
  }
}

/** The command as a shell would read it: what the user sees is what runs. */
function shellLine(argv: string[] | null): string {
  if (!argv) return '';
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

async function copy(text: string) {
  try {
    await copyText(text);
    toast(tr('Copied'), undefined, 'success');
  } catch {
    toast(tr("Couldn't copy"), tr('Select the text and copy it by hand.'), 'error');
  }
}

export function DraftCard({ draft: d, compact }: { draft: ExternalDraft; compact?: boolean }) {
  const bot = useStore((s) => (d.botId ? s.bots[d.botId] : undefined));
  const chat = useStore((s) => (d.chatId ? s.chats[d.chatId] : undefined));
  const [busy, setBusy] = useState(false);
  const pending = d.status === 'pending';
  const run = async (fn: () => Promise<unknown>, what: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(what, (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const command = shellLine(d.command);
  const by = bot?.name || (d.botId ? tr('a deleted bot') : tr('you'));
  return (
    <div className={cx('draft-card', d.status)} data-draft={d.id}>
      <div className="draft-head">
        <Send size={14} />
        <b>{DRAFT_KIND[d.kind]}</b>
        <span className="draft-target">{targetOf(d)}</span>
        <span className="spacer" />
        <StatusBadge status={DRAFT_STATUS[d.status]} />
      </div>
      <div className="muted draft-by">
        {!compact && chat ? tr('Drafted by {name} in "{chat}"', { name: by, chat: chatTitle(chat) }) : tr('Drafted by {name}', { name: by })} · {fmtRelative(d.at)}
        {d.why ? ` · ${d.why}` : ''}
      </div>
      {d.title && <div className="draft-title">{d.title}</div>}
      {pending && (
        <div className="sa-effect" data-testid="draft-effect">
          <div className="sa-effect-title">{d.command ? tr('When you approve') : tr('What to do')}</div>
          <ul>
            {draftEffect(d).map((line) => (
              <li key={line}>{line}</li>
            ))}
            <li>{tr('Discard instead: nothing leaves this machine, and {name} is told you discarded it.', { name: bot ? bot.name : tr('the bot') })}</li>
          </ul>
        </div>
      )}
      {d.body && (
        <details open={pending ? d.kind !== 'git-push' : !compact && d.kind !== 'git-push'}>
          <summary>{d.kind === 'message' ? tr('Message') : tr('Text')}</summary>
          <pre className="draft-body">{d.body}</pre>
        </details>
      )}
      {command ? (
        <div className="draft-cmd">
          <span className="muted">{trx(pending ? 'Runs exactly, in {folder}:' : 'Ran, in {folder}:', { folder: <code>{d.cwd}</code> })}</span>
          <pre>{command}</pre>
          {d.kind === 'git-push' && !pending && <span className="muted draft-push-url">{trx('Pushed to {url}.', { url: <code>{d.remoteUrl || tr('(the remote has no URL)')}</code> })}</span>}
        </div>
      ) : (
        <div className="muted">{tr('Nothing runs: copy it and post it yourself, then mark it posted.')}</div>
      )}
      {d.result && !pending && (
        <details open={d.status === 'failed'}>
          <summary>
            {tr('Output')}
            {d.result.url ? ' · ' : ''}
            {d.result.url && (
              <a href={d.result.url} target="_blank" rel="noreferrer">
                {d.result.url}
              </a>
            )}
          </summary>
          <pre className="draft-body">{d.result.output || tr('(no output)')}</pre>
        </details>
      )}
      {d.reverse && (
        <div className="draft-reverse">
          <Undo2 size={13} aria-hidden /> {trx('To undo: {how}', { how: <code>{fromServer(d.reverse)}</code> })}
          <button className="icon-btn sm" title={tr('Copy')} aria-label={tr('Copy the undo command')} onClick={() => void copy(d.reverse || '')}>
            <Copy size={12} aria-hidden />
          </button>
        </div>
      )}
      {pending && (
        <div className="approval-actions">
          {d.command ? (
            <button
              className="btn primary sm"
              disabled={busy}
              aria-label={tr('Approve and run: {what}, {target}', { what: DRAFT_KIND[d.kind], target: targetOf(d) })}
              onClick={() => void run(() => api.approveDraft(d.id), tr("Couldn't run it"))}
            >
              <Check size={13} aria-hidden /> {tr('Approve and run')}
            </button>
          ) : (
            <>
              <button className="btn sm" onClick={() => void copy(d.body || '')}>
                <Copy size={13} /> {tr('Copy')}
              </button>
              <button className="btn primary sm" disabled={busy} onClick={() => void run(() => api.approveDraft(d.id), tr("Couldn't mark it"))}>
                <Check size={13} /> {tr('I posted it')}
              </button>
            </>
          )}
          <button
            className="btn sm danger"
            disabled={busy}
            aria-label={tr('Discard: {what}, {target}', { what: DRAFT_KIND[d.kind], target: targetOf(d) })}
            onClick={() => void run(() => api.discardDraft(d.id), tr("Couldn't discard it"))}
          >
            <Trash2 size={13} aria-hidden /> {tr('Discard')}
          </button>
        </div>
      )}
    </div>
  );
}

/** Above the composer: the chat's drafts waiting for the user. */
export function DraftsBar({ chat }: { chat: Chat }) {
  const all = useStore((s) => s.actionDrafts);
  const pending = useMemo(
    () =>
      Object.values(all)
        .filter((d) => d.chatId === chat.id && (d.status === 'pending' || d.status === 'running'))
        .sort((a, b) => a.at - b.at),
    [all, chat.id],
  );
  if (!pending.length) return null;
  return (
    <div className="drafts-bar">
      <div className="wb-head">
        <Send size={14} aria-hidden />
        <span aria-live="polite">
          {trn(pending.length, '1 drafted action waiting for you', '{n} drafted actions waiting for you')} <span className="muted">· {tr('nothing leaves this machine until you approve')}</span>
        </span>
      </div>
      {pending.map((d) => (
        <DraftCard key={d.id} draft={d} compact />
      ))}
    </div>
  );
}
