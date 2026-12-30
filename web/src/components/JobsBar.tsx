// Full duplex (ADR 004): the background jobs a chat's bots started with `start`, above the
// composer (title, bot, status, time, Stop, Log), and the dialog with a job's full log or a
// sub-task's transcript.

import { ChevronDown, ChevronRight, ListTree, ScrollText, Square, TerminalSquare, Timer } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { isJobRunning } from '../../../shared/status';
import type { BackgroundJob } from '../../../shared/types';
import { api } from '../api';
import { fromServer, tr, trn } from '../i18n';
import { loadLog, openModal, requestTerminal, toast, useStore } from '../store';
import { fmtCost, JOB_STATUS } from '../superagent';
import { cx, fmtRelative } from '../utils';
import { BotMessage } from './Message';
import { EmptyState, LoadingState, StatusBadge } from './SuperAgentUi';
import { Avatar, Modal, useNow } from './ui';

/** Finished jobs the bar keeps showing. */
const RECENT = 4;

/** How long something has run: "42s", "3m 5s", "1h 12m" (also the Activity page's). */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return tr('{s}s', { s });
  if (s < 3600) return tr('{m}m {s}s', { m: Math.floor(s / 60), s: s % 60 });
  return tr('{h}h {m}m', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) });
}

function jobNote(j: BackgroundJob, now: number): string {
  const bits = [fmtElapsed((j.endedAt ?? now) - j.startedAt)];
  if (j.kind === 'command') {
    if (j.exitCode !== undefined && j.exitCode !== null) bits.push(tr('exit {code}', { code: j.exitCode }));
    bits.push(trn(j.lines, '1 line', '{n} lines', { n: j.lines.toLocaleString('en-US') }));
  } else bits.push(tr('sub-task'));
  if (j.sandboxed) bits.push(tr('sandboxed'));
  if (j.detail) bits.push(fromServer(j.detail));
  return bits.join(' · ');
}

async function stop(j: BackgroundJob) {
  try {
    await api.stopJob(j.id);
  } catch (e) {
    toast(tr("Couldn't stop it"), (e as Error).message, 'error');
  }
}

function JobRow({ j, now }: { j: BackgroundJob; now: number }) {
  const bot = useStore((s) => s.bots[j.botId]);
  return (
    <div className={cx('worker-row', j.status)} data-job={j.id}>
      <Avatar bot={bot} size={22} />
      <button
        className="wr-main"
        onClick={() => openModal({ kind: 'jobLog', jobId: j.id })}
        title={j.kind === 'command' ? tr('Open its log') : tr('Open its transcript')}
        aria-label={j.kind === 'command' ? tr('Job {title}: open its log', { title: j.title }) : tr('Job {title}: open its transcript', { title: j.title })}
      >
        <span className="wr-title">
          <b>{j.title}</b> <span className="muted">· {bot?.name || tr('deleted bot')}</span>
        </span>
        <span className="wr-note muted">
          {j.kind === 'command' ? <code>{j.command}</code> : null} {jobNote(j, now)}
        </span>
      </button>
      <StatusBadge status={JOB_STATUS[j.status]} />
      {isJobRunning(j) && (
        <button className="icon-btn sm" title={tr('Stop this job')} aria-label={tr('Stop job {title}', { title: j.title })} onClick={() => void stop(j)}>
          <Square size={13} aria-hidden />
        </button>
      )}
    </div>
  );
}

export function JobsBar({ chatId }: { chatId: string }) {
  const all = useStore((s) => s.jobs);
  const list = useMemo(
    () =>
      Object.values(all)
        .filter((j) => j.chatId === chatId)
        .sort((a, b) => a.startedAt - b.startedAt),
    [all, chatId],
  );
  const [open, setOpen] = useState(true);
  const now = useNow(1000);
  const active = list.filter(isJobRunning);
  // Running jobs, and the last few that ended within the hour.
  const recent = list.filter((j) => !isJobRunning(j) && now - (j.endedAt ?? 0) < 3600_000).slice(-RECENT);
  const shown = [...recent, ...active].sort((a, b) => a.startedAt - b.startedAt);
  if (!shown.length) return null;
  return (
    <div className="workers-bar jobs-bar">
      <div className="wb-head">
        <button className="wb-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          <Timer size={13} aria-hidden />
          <span aria-live="polite">
            {tr('Background jobs')} <span className={cx('muted', active.length > 0 && 'busy')}>{active.length ? tr('{n} running', { n: active.length }) : tr('none running')}</span>
          </span>
        </button>
      </div>
      {open && shown.map((j) => <JobRow key={j.id} j={j} now={now} />)}
    </div>
  );
}

const PAGE = 400;

/** A command's full log, page by page, or a sub-task's transcript. */
export function JobLogDialog({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const live = useStore((s) => s.jobs[jobId]);
  const chat = useStore((s) => (live ? s.chats[live.chatId] : undefined));
  const bots = useStore((s) => s.bots);
  const [lines, setLines] = useState<string[] | null>(null);
  const [total, setTotal] = useState(0);
  // A sub-task's transcript is a log of its own in the store, kept live like a Worker's.
  const transcript = useStore((s) => s.msgs[jobId]);
  const [fetched, setFetched] = useState<BackgroundJob | undefined>();
  const j = live ?? fetched;
  const now = useNow(1000);
  const names = useMemo(() => Object.values(bots).map((b) => b.name), [bots]);
  const version = live ? `${live.status}:${live.lines}` : '';

  // Reloaded as the job writes more (the first page, and as many pages as were already open).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the trigger; `lines` would loop.
  useEffect(() => {
    let off = false;
    api
      .jobLog(jobId, 1, Math.max(PAGE, lines?.length ?? 0))
      .then((r) => {
        if (off) return;
        setFetched(r.job);
        setLines(r.lines);
        setTotal(r.total);
        if (r.messages) void loadLog(jobId, Promise.resolve({ messages: r.messages }));
      })
      .catch((e) => !off && toast(tr("Couldn't load the log"), (e as Error).message, 'error'));
    return () => {
      off = true;
    };
  }, [jobId, version]);

  const more = async () => {
    const r = await api.jobLog(jobId, (lines?.length ?? 0) + 1, PAGE);
    setLines([...(lines || []), ...r.lines]);
    setTotal(r.total);
  };
  const bot = j ? bots[j.botId] : undefined;
  const follow = j?.kind === 'command' && j.logFile && isJobRunning(j) && !j.sandboxed;
  return (
    <Modal
      wide
      icon={j?.kind === 'task' ? <ListTree size={18} /> : <ScrollText size={18} />}
      title={j ? tr('Job: {title}', { title: j.title }) : tr('Job')}
      onClose={onClose}
      footer={
        j && (
          <>
            {follow && (
              <button className="btn sm" title={tr('Open a terminal that follows this log as it grows')} onClick={() => requestTerminal(`tail -n +1 -f '${j.logFile!.replace(/'/g, `'\\''`)}'`)}>
                <TerminalSquare size={13} aria-hidden /> {tr('Follow in terminal')}
              </button>
            )}
            {isJobRunning(j) && (
              <button className="btn danger sm" onClick={() => void stop(j)}>
                <Square size={13} aria-hidden /> {tr('Stop')}
              </button>
            )}
          </>
        )
      }
    >
      {j && (
        <div className="agent-meta">
          <div>
            <b>{bot?.name || tr('deleted bot')}</b> · <StatusBadge status={JOB_STATUS[j.status]} /> · {j.id} · {tr('started {when}', { when: fmtRelative(j.startedAt) })} · {jobNote(j, now)}
            {j.kind === 'task' ? ` · ${tr('{cost} so far', { cost: fmtCost(j.costUsd) })}` : ''}
          </div>
          <pre className="agent-task">{j.kind === 'command' ? `$ ${j.command}` : j.task}</pre>
          {j.sandboxed && <div className="muted">{tr('Ran as a Bash call inside the sandbox: its output arrives when it ends.')}</div>}
        </div>
      )}
      {j?.kind === 'task' ? (
        <div className="agent-log msg-list">
          {!transcript?.loaded && <LoadingState label={tr('Loading the transcript…')} />}
          {transcript?.loaded && !transcript.list.length && <EmptyState compact title={tr('No turn yet: the sub-task is starting.')} />}
          {chat && transcript?.list.map((m) => <BotMessage key={m.id} msg={m} chat={chat} bot={bots[m.botId || '']} showHead names={names} />)}
        </div>
      ) : (
        <div className="job-log">
          {!lines && <LoadingState label={tr('Loading the log…')} />}
          {lines && !lines.length && <EmptyState compact title={tr('No output yet.')} />}
          {lines && lines.length > 0 && <pre>{lines.join('\n')}</pre>}
          {lines && lines.length < total && (
            <button className="link-btn" onClick={() => void more()}>
              {tr('Show more ({shown} of {total} lines)', { shown: lines.length.toLocaleString('en-US'), total: total.toLocaleString('en-US') })}
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}
