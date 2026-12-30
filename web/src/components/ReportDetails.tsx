// A Router reply under the chat profile (ADR 103): what kind of message it is, and the Worker
// reports behind it, collapsed. The chat shows the Router's few words and each report's gist; the
// full report is one click away, and the Worker's transcript one more while the Worker exists.

import { ChevronRight, ScrollText } from 'lucide-react';
import type { ChannelMeta, Chat, ReplyKind, ReportDetail } from '../../../shared/types';
import { fromServer, tr } from '../i18n';
import { chatProjectId, openModal, useStore } from '../store';
import { cx } from '../utils';
import { Markdown } from './Markdown';

const KIND: Partial<Record<ReplyKind, string>> = { question: tr('Question'), acceptance: tr('Needs your OK') };

/** A label for replies that need the user; decisions need none. */
export function ReplyKindLabel({ channel }: { channel?: ChannelMeta }) {
  const label = channel && KIND[channel.kind];
  return label ? <span className={cx('msg-meta reply-kind', channel.kind)}>{label}</span> : null;
}

const STATUS: Record<ReportDetail['status'], string> = { done: tr('done'), error: tr('failed'), stopped: tr('stopped') };

function DetailRow({ d, chat }: { d: ReportDetail; chat: Chat }) {
  const exists = useStore((s) => !!s.workers[d.workerId]);
  // Files the report names are read where the Worker worked, while that workspace exists; then from the chat's project.
  const projectId = useStore((s) => {
    const own = s.workers[d.workerId]?.projectId;
    return own && s.projects[own] ? own : chatProjectId(chat, s.projects);
  });
  const root = useStore((s) => (projectId ? s.projects[projectId]?.path : undefined));
  return (
    <details className="report-detail" data-worker={d.workerId}>
      <summary>
        <ChevronRight size={13} className="rd-chevron" />
        <span className="rd-title">
          <b>{d.title}</b>{' '}
          <span className="muted">
            · {d.bot} · {STATUS[d.status]}
          </span>
        </span>
        {d.gist && <span className="rd-gist muted">{d.gist}</span>}
      </summary>
      <div className="rd-body">
        {d.report.trim() ? <Markdown text={d.report} projectId={projectId} root={root} /> : <div className="muted">{tr('No written report.')}</div>}
        {d.landing && <div className="hint">{fromServer(d.landing)}</div>}
        {exists && (
          <button className="link-btn" onClick={() => openModal({ kind: 'agentLog', chatId: chat.id, workerId: d.workerId })}>
            <ScrollText size={12} /> {tr('Open transcript')}
          </button>
        )}
      </div>
    </details>
  );
}

export function ReportDetails({ channel, chat }: { channel?: ChannelMeta; chat: Chat }) {
  if (!channel?.details?.length) return null;
  return (
    <section className="report-details" aria-label={tr('Details')}>
      <div className="rd-head muted">{tr('Details')}</div>
      {channel.details.map((d) => (
        <DetailRow key={d.workerId} d={d} chat={chat} />
      ))}
    </section>
  );
}
