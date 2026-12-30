// Two-layer mode in a chat: the Router's state and the Workers it dispatched (title, member,
// status, last report), with their transcripts, Stop and Dismiss. Workers never post in the chat;
// this is where their work can be seen.

import { ChevronDown, ChevronRight, GitBranch, Network, ScrollText, Square, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { WORKER_ACTIVE } from '../../../shared/status';
import type { Chat, Thread, Worker } from '../../../shared/types';
import { api } from '../api';
import { fromServer, tr, trn, trx } from '../i18n';
import { loadLog, openModal, routerModeOf, toast, useStore } from '../store';
import { fmtCost, threadTitle, WORKER_STATUS } from '../superagent';
import { chatTitle, cx, fmtRelative } from '../utils';
import { BotMessage } from './Message';
import { Cost, EmptyState, LoadingState, StatusBadge, TriggerLink } from './SuperAgentUi';
import { Avatar, Modal } from './ui';

/** The Trigger a Worker was dispatched for: the first Trigger id in its Router's batch. */
export const triggerOf = (w: Worker) => w.related.find((id) => id.startsWith('tg_'));

/** One line about a Worker: what it is doing, or how its last turn ended and where its changes went. */
function workerNote(w: Worker): string {
  if (WORKER_ACTIVE.has(w.status)) return fromServer(w.detail) || (w.status === 'running' ? tr('Working…') : '');
  const l = w.landing;
  const landing = l?.conflicts?.length
    ? tr('Conflicts in {files}; not merged', { files: l.conflicts.join(', ') })
    : l?.error
      ? fromServer(l.error)
      : l?.files.length
        ? trn(l.files.length, "Merged 1 file into the chat's branch", "Merged {n} files into the chat's branch")
        : '';
  // The bot's own words, or Crew's when the Worker was cut off ("Stopped: Crew restarted").
  const said = w.report?.text;
  const byCrew = !said || (!!w.detail && (said === `Failed: ${w.detail}` || said === `Stopped: ${w.detail}`));
  const report = (byCrew ? fromServer(said || w.detail || '') : said).replace(/\s+/g, ' ').trim().slice(0, 140);
  return [report, landing].filter(Boolean).join(' · ');
}

async function act(fn: () => Promise<unknown>, what: string) {
  try {
    await fn();
  } catch (e) {
    toast(what, (e as Error).message, 'error');
  }
}

function WorkerRow({ w, chat }: { w: Worker; chat: Chat }) {
  const bot = useStore((s) => s.bots[w.botId]);
  const active = WORKER_ACTIVE.has(w.status);
  return (
    <div className={cx('worker-row', w.status)} data-worker={w.id}>
      <Avatar bot={bot} size={22} />
      <button
        className="wr-main"
        onClick={() => openModal({ kind: 'agentLog', chatId: chat.id, workerId: w.id })}
        title={tr('Open its transcript')}
        aria-label={tr('Worker {title}: open its transcript', { title: w.title })}
      >
        <span className="wr-title">
          <b>{w.title}</b> <span className="muted">· {bot?.name || tr('deleted bot')}</span>
          {w.threads?.length ? (
            <span className="muted wr-subs" title={tr('Threads it subscribes to: their later events come to it directly, without the Router')}>
              {' '}
              ·{' '}
              {[
                trn(w.threads.length, '1 thread', '{n} threads'),
                w.received ? trn(w.received, '1 event direct', '{n} events direct') : '',
                w.inbox?.length ? tr('{n} unread', { n: w.inbox.length }) : '',
              ]
                .filter(Boolean)
                .join(tr(', '))}
            </span>
          ) : null}
        </span>
        <span className="wr-note muted">{workerNote(w)}</span>
      </button>
      {w.costUsd > 0 && <Cost usd={w.costUsd} />}
      <StatusBadge status={WORKER_STATUS[w.status]} />
      {active ? (
        <button
          className="icon-btn sm"
          title={tr('Stop this Worker')}
          aria-label={tr('Stop Worker {title}', { title: w.title })}
          onClick={() => void act(() => api.stopWorker(w.id), tr("Couldn't stop it"))}
        >
          <Square size={13} aria-hidden />
        </button>
      ) : (
        <button
          className="icon-btn sm"
          title={tr('Dismiss (removes its workspace; unmerged work stays on its branch)')}
          aria-label={tr('Dismiss Worker {title}', { title: w.title })}
          onClick={() => void act(() => api.dismissWorker(w.id), tr("Couldn't dismiss it"))}
        >
          <X size={14} aria-hidden />
        </button>
      )}
    </div>
  );
}

export function WorkersBar({ chat }: { chat: Chat }) {
  const on = useStore((s) => routerModeOf(chat, s.settings));
  const router = useStore((s) => s.routers[chat.id]);
  const all = useStore((s) => s.workers);
  const workers = useMemo(
    () =>
      Object.values(all)
        .filter((w) => w.chatId === chat.id)
        .sort((a, b) => a.createdAt - b.createdAt),
    [all, chat.id],
  );
  const subs = useStore((s) => s.settings.superAgent.router.subscriptions);
  const [open, setOpen] = useState(true);
  if (!on && !workers.length) return null;
  const direct = chat.router?.direct ?? 0;
  const decided = chat.router?.decided ?? 0;
  const share = direct + decided ? Math.round((direct / (direct + decided)) * 100) : 0;
  const active = workers.filter((w) => WORKER_ACTIVE.has(w.status)).length;
  const queued = router?.queued ? tr('{n} waiting', { n: router.queued }) : '';
  const routerText =
    router?.state === 'thinking'
      ? [router.detail ? `${tr('thinking')} · ${fromServer(router.detail.replace(/_/g, ' '))}` : tr('thinking…'), queued].filter(Boolean).join(' · ')
      : router?.state === 'error'
        ? tr('hit an error')
        : queued || tr('idle');
  return (
    <div className="workers-bar">
      <div className="wb-head">
        <button className="wb-toggle" onClick={() => setOpen(!open)} disabled={!workers.length} aria-expanded={workers.length ? open : undefined}>
          {workers.length ? open ? <ChevronDown size={14} /> : <ChevronRight size={14} /> : <Network size={14} />}
          <span aria-live="polite">
            {tr('Router')} <span className={cx('muted', router?.state === 'thinking' && 'busy')}>{routerText}</span>
          </span>
          {workers.length > 0 && (
            <span className="muted">· {active ? trn(workers.length, '{active} working, 1 Worker', '{active} working, {n} Workers', { active }) : trn(workers.length, '1 Worker', '{n} Workers')}</span>
          )}
        </button>
        <span className="spacer" />
        {(subs || direct > 0) && (
          <span
            className="muted wb-direct"
            data-testid="router-avoided"
            title={`${tr('Events that went straight to the Workers subscribed to their thread, so the Router did not have to decide on them.')} ${
              direct + decided
                ? trn(decided, "The Router decided on 1 event; {share}% of this chat's events skipped it.", "The Router decided on {n} events; {share}% of this chat's events skipped it.", { share })
                : trn(decided, 'The Router decided on 1 event.', 'The Router decided on {n} events.')
            }`}
          >
            {trn(direct, '1 Router decision avoided', '{n} Router decisions avoided')}
          </span>
        )}
        <button className="link-btn" onClick={() => openModal({ kind: 'agentLog', chatId: chat.id })} title={tr('Every Router turn, with the events it handled')}>
          <ScrollText size={12} aria-hidden /> {tr('Router log')}
        </button>
      </div>
      {open && workers.map((w) => <WorkerRow key={w.id} w={w} chat={chat} />)}
    </div>
  );
}

/** The threads a Worker subscribes to (ADR 003), each with Unsubscribe, and what came to it directly. */
function WorkerThreads({ w, known }: { w: Worker; known: Thread[] }) {
  const list = w.threads || [];
  return (
    <div className="agent-threads" data-testid="worker-threads">
      <div className="muted">
        {[
          trn(
            list.length,
            'Subscribed to 1 thread: their later events come straight to it, without the Router.',
            'Subscribed to {n} threads: their later events come straight to it, without the Router.',
          ),
          w.received ? trn(w.received, '1 event so far.', '{n} events so far.') : '',
          w.inbox?.length ? tr('{n} not read yet.', { n: w.inbox.length }) : '',
        ]
          .filter(Boolean)
          .join(' ')}
      </div>
      {list.map((id) => {
        const thread = known.find((t) => t.id === id);
        const title = thread && threadTitle(thread);
        return (
          <div key={id} className="agent-thread" data-thread={id}>
            <span>{title || tr('Thread')}</span> <span className="mono muted">{id}</span>
            <span className="spacer" />
            <button
              className="btn ghost sm"
              title={tr('Its later events go to the Router again')}
              aria-label={tr('Unsubscribe from {thread}', { thread: title || id })}
              onClick={() => void act(() => api.unsubscribeWorker(w.id, id), tr("Couldn't unsubscribe it"))}
            >
              {tr('Unsubscribe')}
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** A Worker's transcript (its turns, tools, approval cards), or the chat's Router log. */
export function AgentLogDialog({ chatId, workerId, onClose }: { chatId: string; workerId?: string; onClose: () => void }) {
  const logId = workerId ?? `rt_${chatId}`;
  const chat = useStore((s) => s.chats[chatId]);
  const bots = useStore((s) => s.bots);
  const live = useStore((s) => (workerId ? s.workers[workerId] : undefined));
  const [fetched, setFetched] = useState<Worker | undefined>();
  const [threads, setThreads] = useState<Thread[]>([]);
  const st = useStore((s) => s.msgs[logId]);
  const projects = useStore((s) => s.projects);
  const names = useMemo(() => Object.values(bots).map((b) => b.name), [bots]);
  useEffect(() => {
    if (workerId)
      void loadLog(
        logId,
        api.workerLog(workerId).then((r) => {
          setFetched(r.worker);
          setThreads(r.threads || []);
          return r;
        }),
      );
    else void loadLog(logId, api.routerLog(chatId));
  }, [logId, workerId, chatId]);
  const w = live ?? fetched;
  if (!chat) return null;
  const ws = w ? projects[w.projectId || '']?.workspace : undefined;
  const root = w ? projects[w.projectId || '']?.path : undefined;
  const bot = w ? bots[w.botId] : undefined;
  const list = st?.list || [];
  return (
    <Modal
      wide
      icon={workerId ? <GitBranch size={18} /> : <Network size={18} />}
      title={w ? tr('Worker: {title}', { title: w.title }) : workerId ? tr('Worker') : tr('Router of "{title}"', { title: chatTitle(chat) })}
      onClose={onClose}
      footer={
        w && WORKER_ACTIVE.has(w.status) ? (
          <button className="btn danger sm" onClick={() => void act(() => api.stopWorker(w.id), tr("Couldn't stop it"))}>
            <Square size={13} aria-hidden /> {tr('Stop')}
          </button>
        ) : undefined
      }
    >
      {w ? (
        <div className="agent-meta">
          <div>
            <b>{bot?.name || tr('deleted bot')}</b> · <StatusBadge status={WORKER_STATUS[w.status]} />
            {w.detail ? ` · ${fromServer(w.detail)}` : ''} · {tr('started {when}', { when: fmtRelative(w.createdAt) })} · {trn(w.turns, '1 turn', '{n} turns')} ·{' '}
            {tr('{cost} so far', { cost: fmtCost(w.costUsd) })}
            {triggerOf(w) && <> · {trx('dispatched for {trigger}', { trigger: <TriggerLink id={triggerOf(w) as string} /> })}</>}
          </div>
          <div className="muted">
            {ws
              ? trx('Own workspace on {branch}, merged into {base} after each turn.', { branch: <code>{ws.branch}</code>, base: <code>{ws.baseBranch}</code> })
              : tr("Works in the chat's folder ({why}).", { why: fromServer(w.shared) || tr('no workspace of its own') })}{' '}
            {workerNote(w)}
          </div>
          {w.threads && <WorkerThreads w={w} known={threads} />}
          <details>
            <summary>{tr('The task from the Router')}</summary>
            <pre className="agent-task">{w.task}</pre>
          </details>
        </div>
      ) : (
        <p className="hint">{tr('Each turn is one batch of events (messages, Worker reports, things Crew noticed). Only what the Router sends with reply reaches the chat.')}</p>
      )}
      <div className="agent-log msg-list">
        {!st?.loaded && <LoadingState label={tr('Loading the transcript…')} />}
        {st?.loaded && !list.length && <EmptyState compact title={workerId ? tr('No turn yet: the Worker is starting.') : tr('No Router turn yet.')} />}
        {list.map((m) => (
          <div key={m.id}>
            {!workerId && m.batch?.length ? <div className="agent-batch muted">{trn(m.batch.length, 'Handled 1 event: {ids}', 'Handled {n} events: {ids}', { ids: m.batch.join(', ') })}</div> : null}
            <BotMessage msg={m} chat={chat} bot={bots[m.botId || '']} showHead names={names} root={root} projectId={(root && w?.projectId) || undefined} />
          </div>
        ))}
      </div>
    </Modal>
  );
}
