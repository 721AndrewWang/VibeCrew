import {
  AlertTriangle,
  ChartLine,
  Check,
  ChevronRight,
  CircleSlash,
  Clock,
  Eye,
  FileCode2,
  FileText,
  Film,
  FlaskConical,
  MousePointerClick,
  Network,
  Radio,
  Route,
  Send,
  ServerCrash,
  ShieldCheck,
  Table2,
  Timer,
  TriangleAlert,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import { type CSSProperties, Fragment, memo, type ReactNode, useMemo, useState } from 'react';
import { notAFile } from '../../../shared/defaults';
import type { ApprovalPart, Attachment, Bot, Chat, ChatMessage, MessagePart, ToolPart } from '../../../shared/types';
import { api } from '../api';
import { fromServer, tr, trn, trx } from '../i18n';
import { locateTool, toolFile } from '../peek';
import { chatProjectId, focusTurn, openFileInEditor, openModal, setView, toast, useStore } from '../store';
import { aroundUntrusted, cx, fmtClock, fmtDuration, modelLabel, plural, skillText, toolDuration, toolInfo, withoutUntrustedTags } from '../utils';
import { CodePeek } from './CodePeek';
import { Markdown } from './Markdown';
import { ReplyKindLabel, ReportDetails } from './ReportDetails';
import { SpeculationNotice } from './SpeculativeBar';
import { Avatar, confirmDialog, Glyph } from './ui';

// ---------------------------------------------------------------- attachments

export function AttachmentChips({ items, onRemove, projectId }: { items: Attachment[]; onRemove?: (id: string) => void; projectId?: string | null }) {
  if (!items.length) return null;
  return (
    <div className="att-chips">
      {items.map((a) => {
        let icon: ReactNode;
        let label: ReactNode;
        let title = '';
        let onClick: (() => void) | undefined;
        switch (a.kind) {
          case 'image':
            return (
              <span key={a.id} className="att-image">
                <a href={a.url} target="_blank" rel="noreferrer">
                  <img src={a.url} alt={a.name} />
                </a>
                {onRemove && (
                  <button className="att-x" onClick={() => onRemove(a.id)} aria-label={tr('Remove')}>
                    <X size={11} />
                  </button>
                )}
              </span>
            );
          case 'element':
            icon = <MousePointerClick size={13} />;
            label = (
              <>
                <b>{a.tag}</b>
                {a.text ? `"${a.text.slice(0, 18)}${a.text.length > 18 ? '…' : ''}"` : ` ${a.selector.split(' > ').pop()}`}
              </>
            );
            title = `${a.selector}${a.source ? `\n${a.source}` : ''}${a.component ? `\n${a.component}` : ''}`;
            break;
          case 'console':
            icon = <AlertTriangle size={13} />;
            label = tr('Console · {entries}', { entries: plural(a.entries.length, 'entry', 'entries') });
            title = a.entries
              .map((e) => `[${e.level}] ${e.text}`)
              .join('\n')
              .slice(0, 1500);
            break;
          case 'file':
            icon = <FileCode2 size={13} />;
            label = a.path.split('/').pop();
            title = a.path;
            if (projectId) onClick = () => openFileInEditor(projectId, a.path);
            break;
          case 'docpage':
            icon = <FileText size={13} />;
            label = tr('{file} · p.{page}', { file: a.path.split('/').pop() ?? '', page: a.page });
            title = tr('{path}, page {page} of {pages}', { path: a.path, page: a.page, pages: a.pages });
            if (projectId) onClick = () => openFileInEditor(projectId, a.path);
            break;
          case 'cells':
            icon = <Table2 size={13} />;
            label = `${a.path.split('/').pop()} · ${a.sheet}!${a.range}`;
            title = a.cut ? tr('{path}, {range} (first part only)', { path: a.path, range: `${a.sheet}!${a.range}` }) : `${a.path}, ${a.sheet}!${a.range}`;
            if (projectId) onClick = () => openFileInEditor(projectId, a.path);
            break;
          case 'test':
            icon = <FlaskConical size={13} />;
            label = `${a.file.split('/').pop()} · ${a.titles[a.titles.length - 1]}`;
            title = `${a.file}${a.line ? `:${a.line}` : ''}\n${a.titles.join(' › ')}\n\n${a.message}`;
            if (projectId) onClick = () => openFileInEditor(projectId, a.file, a.line);
            break;
          case 'problem':
            icon = <TriangleAlert size={13} />;
            label = `${notAFile(a.file) ? a.tool : a.file.split('/').pop()}${a.line ? `:${a.line}` : ''} · ${a.rule || a.severity}`;
            title = `${notAFile(a.file) ? a.tool : a.file}${a.line ? `:${a.line}` : ''}\n${a.severity}${a.rule ? ` ${a.rule}` : ''}\n\n${a.message}`;
            if (projectId && !notAFile(a.file)) onClick = () => openFileInEditor(projectId, a.file, a.line);
            break;
          case 'server_error':
            icon = <ServerCrash size={13} />;
            label = a.title;
            title = a.text;
            break;
          case 'http':
            icon = <Send size={13} />;
            label = `${a.method} ${a.path}${a.status ? ` · ${a.status}` : ''}`;
            title = `${a.request.slice(0, 600)}\n\n${a.response.slice(0, 1400)}`;
            break;
          case 'chart':
            icon = <ChartLine size={13} />;
            label = tr('{file} · {ys} by {x}', { file: a.path.split('/').pop() ?? '', ys: a.ys.join(', '), x: a.x });
            title = a.summary;
            if (projectId) onClick = () => openFileInEditor(projectId, a.path);
            break;
          case 'recording':
            icon = <Film size={13} />;
            label = trn(a.steps.length, 'Recorded 1 step', 'Recorded {n} steps');
            title = a.steps.map((s, i) => `${i + 1}. ${s.type} ${s.text || s.selector || s.url || ''}`).join('\n');
            break;
        }
        return (
          <span key={a.id} className={cx('att-chip', `att-${a.kind}`, onClick && 'clickable')} title={title} onClick={onClick}>
            {icon}
            <span className="att-label">{label}</span>
            {onRemove && (
              <button
                className="att-x"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemove(a.id);
                }}
                aria-label={tr('Remove')}
              >
                <X size={11} />
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- tools

/** Where the bot worked: the project (or workspace) its files are read from, and that project's folder. */
interface Where {
  root?: string;
  projectId?: string | null;
}

function ToolDetail({ part, root, projectId }: { part: ToolPart } & Where) {
  const input = part.input || {};
  let body: ReactNode = null;
  if (part.name === 'Bash') body = <pre className="tool-code">$ {input.command}</pre>;
  else if (part.name === 'Edit' || (part.name === 'MultiEdit' && Array.isArray(input.edits))) {
    // What was there and what replaced it; several edits of one call one after the other.
    const edits: { old_string?: unknown; new_string?: unknown }[] = part.name === 'Edit' ? [input] : input.edits;
    body = (
      <pre className="tool-code diff">
        {edits.map((e, n) => (
          <Fragment key={n}>
            {n > 0 && <div className="gap">⋯</div>}
            {String(e?.old_string || '')
              .split('\n')
              .map((l, i) => (
                <div key={`o${i}`} className="del">
                  - {l}
                </div>
              ))}
            {String(e?.new_string || '')
              .split('\n')
              .map((l, i) => (
                <div key={`n${i}`} className="add">
                  + {l}
                </div>
              ))}
          </Fragment>
        ))}
      </pre>
    );
  } else if (part.name === 'Write') {
    const lines = String(input.content || '').split('\n');
    body = (
      <pre className="tool-code">
        {lines.slice(0, 40).join('\n')}
        {lines.length > 40 ? `\n${tr('… ({n} lines total)', { n: lines.length })}` : ''}
      </pre>
    );
  } else if (part.name === 'TodoWrite') {
    body = null;
  } else if (Object.keys(input).length) {
    body = <pre className="tool-code">{JSON.stringify(input, null, 2).slice(0, 3000)}</pre>;
  }
  // The file this call read or changed, when it is one of the project's.
  const file = toolFile(input.file_path, root);
  const [peeking, setPeeking] = useState(false);
  // What the call did is checked against the file only once it has been done.
  const locate = useMemo(() => (part.status === 'done' ? (content: string) => locateTool(part.name, part.input, content) : undefined), [part.status, part.name, part.input]);
  return (
    <div className="tool-detail">
      {file && projectId && (
        <div className="tool-file">
          <button className={cx('btn sm ghost', peeking && 'on')} aria-expanded={peeking} onClick={() => setPeeking(!peeking)} title={tr('Show the file as it is on disk now, here')}>
            <Eye size={13} /> {tr('Peek')}
          </button>
          <button className="btn sm ghost" onClick={() => openFileInEditor(projectId, file)}>
            <FileCode2 size={13} /> {tr('Open in editor')}
          </button>
        </div>
      )}
      {file && projectId && peeking && <CodePeek key={`${projectId}:${file}`} projectId={projectId} path={file} locate={locate} onClose={() => setPeeking(false)} />}
      {body}
      {part.result !== undefined && part.result !== '' && (
        <>
          <div className="tool-sub">{part.status === 'error' ? tr('Error') : tr('Result')}</div>
          <pre className={cx('tool-code', part.status === 'error' && 'err')}>{part.result}</pre>
        </>
      )}
      {!!part.images?.length && (
        <div className="tool-images">
          {part.images.map((u) => (
            <a key={u} href={u} target="_blank" rel="noreferrer">
              <img src={u} alt={tr('Screenshot')} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function TodoList({ todos }: { todos: { content: string; status: string; activeForm?: string }[] }) {
  return (
    <ul className="todo-list">
      {todos.map((t, i) => (
        <li key={i} className={t.status}>
          <span className="todo-box">
            {t.status === 'completed' ? <Check size={11} /> : t.status === 'in_progress' ? <span className="spinner" style={{ width: 9, height: 9, borderWidth: 1.5 }} /> : null}
          </span>
          <span>{t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}</span>
        </li>
      ))}
    </ul>
  );
}

function ToolRow({ part, root, projectId }: { part: ToolPart } & Where) {
  const [open, setOpen] = useState(false);
  const info = toolInfo(part.name, part.input, root);
  if (part.name === 'TodoWrite' && Array.isArray(part.input?.todos)) {
    return (
      <div className="tool-todo">
        <div className="tool-row static">
          <span className="tool-icon">
            <Glyph emoji="✅" size={13} />
          </span>
          <span className="tool-verb">{tr('Todo list')}</span>
        </div>
        <TodoList todos={part.input.todos} />
      </div>
    );
  }
  return (
    <div className={cx('tool', open && 'open', part.parent && 'nested')}>
      <button className="tool-row" onClick={() => setOpen(!open)}>
        <ChevronRight size={13} className="chev" />
        <span className="tool-icon">
          <Glyph emoji={info.icon} size={13} />
        </span>
        <span className="tool-verb">{info.verb}</span>
        <span className="tool-target">{info.target}</span>
        <span className="tool-state">
          {part.status === 'running' ? <span className="spinner" /> : part.status === 'error' ? <X size={13} className="err-ic" /> : <Check size={13} className="ok-ic" />}
          {part.status !== 'running' && <span className="tool-dur">{toolDuration(part)}</span>}
        </span>
      </button>
      {open && <ToolDetail part={part} root={root} projectId={projectId} />}
    </div>
  );
}

function ToolGroup({ parts, live, root, projectId }: { parts: ToolPart[]; live: boolean } & Where) {
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? live;
  const edits = new Set(parts.filter((p) => p.name === 'Edit' || p.name === 'Write' || p.name === 'MultiEdit').map((p) => p.input?.file_path)).size;
  const commands = parts.filter((p) => p.name === 'Bash').length;
  const running = parts.filter((p) => p.status === 'running').length;
  const errors = parts.filter((p) => p.status === 'error').length;
  const shots = parts.flatMap((p) => p.images || []).slice(-3);
  const summary = [
    plural(parts.length, 'action'),
    edits ? trn(edits, 'edited 1 file', 'edited {n} files') : '',
    commands ? trn(commands, 'ran 1 command', 'ran {n} commands') : '',
    errors ? tr('{n} failed', { n: errors }) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const visible = expanded ? parts : [];
  return (
    <div className={cx('tool-group', expanded && 'expanded')}>
      <button className="tool-group-head" onClick={() => setOpen(!expanded)}>
        <ChevronRight size={14} className="chev" />
        {running ? <span className="spinner" /> : <Zap size={13} />}
        <span>{running ? `${toolInfo(parts.find((p) => p.status === 'running')!.name, {}).doing}… · ${summary}` : summary}</span>
      </button>
      {expanded && (
        <div className="tool-list">
          {visible.map((p) => (
            <ToolRow key={p.id} part={p} root={root} projectId={projectId} />
          ))}
        </div>
      )}
      {!expanded && shots.length > 0 && (
        <div className="tool-images compact">
          {shots.map((u) => (
            <a key={u} href={u} target="_blank" rel="noreferrer" title={tr('Page screenshot the bot saw')}>
              <img src={u} alt={tr('Screenshot')} />
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- approvals

/** "Bash(git log*)" → "git log"; several joined for the "always allow" button. */
function ruleNames(rules: string[]): string {
  const names = rules.map((r) => r.replace(/^Bash\((.*?)(:?\*)?\)$/, '$1'));
  return names.length > 4 ? tr('{names} and {n} more', { names: names.slice(0, 4).join(', '), n: names.length - 4 }) : names.join(', ');
}

function ApprovalCard({ part }: { part: ApprovalPart }) {
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [denying, setDenying] = useState(false);
  const decide = async (d: 'allow' | 'always' | 'deny') => {
    setBusy(true);
    try {
      await api.approve(part.id, d, d === 'deny' ? reason.trim() || undefined : undefined);
    } catch (e) {
      toast(tr('Action failed'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const pending = part.status === 'pending';
  return (
    <div className={cx('approval', part.status)}>
      <div className="approval-head">
        <ShieldCheck size={16} />
        <span className="approval-title">{fromServer(part.title)}</span>
        {!pending && (
          <span className={cx('badge', part.status === 'allowed' ? 'green' : part.status === 'denied' ? 'red' : '')}>
            {part.status === 'allowed' ? tr('Allowed') : part.status === 'denied' ? tr('Denied') : tr('Expired')}
          </span>
        )}
      </div>
      {part.effects?.length ? (
        <ul className="approval-effects" title={tr("What this changes, as Crew's command guard reads it")}>
          {part.effects.map((e) => (
            <li key={e}>{fromServer(e)}</li>
          ))}
        </ul>
      ) : null}
      {part.detail && <pre className="approval-detail">{part.detail}</pre>}
      {part.because && <div className="approval-reason">{tr('Why approval is needed: {because}', { because: fromServer(part.because) })}</div>}
      {part.reason && pending && <div className="approval-reason">{fromServer(part.reason)}</div>}
      {pending && !denying && (
        <div className="approval-actions">
          <button className="btn primary sm" disabled={busy} onClick={() => decide('allow')}>
            {tr('Allow')}
          </button>
          {(part.rules?.length || part.rule) && (
            <button className="btn sm" disabled={busy} onClick={() => decide('always')} title={tr('Auto-allow from now on: {rules}', { rules: (part.rules || [part.rule]).join(', ') })}>
              {trx('Always allow {rules}', { rules: <code>{ruleNames(part.rules || [part.rule!])}</code> })}
            </button>
          )}
          <button className="btn sm danger" disabled={busy} onClick={() => setDenying(true)}>
            {tr('Deny')}
          </button>
        </div>
      )}
      {pending && denying && (
        <div className="approval-actions">
          <input
            className="input"
            autoFocus
            placeholder={tr('Tell it why, or what to do instead (optional)')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && decide('deny')}
          />
          <button className="btn sm danger solid" disabled={busy} onClick={() => decide('deny')}>
            {tr('Deny')}
          </button>
          <button className="btn sm" onClick={() => setDenying(false)}>
            {tr('Back')}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- messages

type Block = { kind: 'part'; part: MessagePart; index: number } | { kind: 'tools'; parts: ToolPart[]; key: string };

function groupParts(parts: MessagePart[]): Block[] {
  const out: Block[] = [];
  parts.forEach((part, index) => {
    if (part.type === 'tool' && part.name !== 'TodoWrite') {
      const last = out[out.length - 1];
      if (last && last.kind === 'tools') last.parts.push(part);
      else out.push({ kind: 'tools', parts: [part], key: part.id });
    } else out.push({ kind: 'part', part, index });
  });
  return out;
}

function ChangesBar({ msg, chat }: { msg: ChatMessage; chat: Chat }) {
  const [busy, setBusy] = useState(false);
  const files = msg.changes?.files || [];
  if (!files.length || !msg.turnId) return null;
  const revert = async () => {
    if (
      !(await confirmDialog({
        title: tr('Undo the changes from this turn?'),
        body: trn(files.length, 'Restores 1 file to how they were before {bot} changed them.', 'Restores {n} files to how they were before {bot} changed them.', {
          bot: useStore.getState().bots[msg.botId || '']?.name || tr('the bot'),
        }),
        ok: tr('Undo'),
        danger: true,
      }))
    )
      return;
    setBusy(true);
    try {
      let r = await api.revertTurn(chat.id, msg.turnId!);
      if (r.conflicts.length) {
        const force = await confirmDialog({
          title: tr('Some files were changed again later'),
          body: trx('These files were modified again after this turn: {files}. Forcing the undo will overwrite those later changes.', { files: <code>{r.conflicts.join(', ')}</code> }),
          ok: tr('Force undo'),
          danger: true,
        });
        if (!force) return;
        r = await api.revertTurn(chat.id, msg.turnId!, true);
      }
      const restored = trn(r.reverted.length, 'Restored 1 file', 'Restored {n} files');
      const skipped = trn(
        r.skipped.length,
        "1 file couldn't be restored automatically (changed by a command, or no copy from before was kept)",
        "{n} files couldn't be restored automatically (changed by a command, or no copy from before was kept)",
      );
      toast(tr('Undone'), r.skipped.length ? tr('{restored}; {skipped}', { restored, skipped }) : restored, 'success');
    } catch (e) {
      toast(tr('Undo failed'), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="changes-bar">
      <FileCode2 size={13} />
      <button className="link" onClick={() => focusTurn(chat.id, msg.turnId!)}>
        {trn(files.length, 'Changed 1 file', 'Changed {n} files')}
      </button>
      <span className="files">
        {files
          .slice(0, 3)
          .map((f) => f.split('/').pop())
          .join(', ')}
        {files.length > 3 ? ', …' : ''}
      </span>
      <span className="spacer" />
      {msg.changes?.reverted ? (
        <span className="badge">{tr('Undone')}</span>
      ) : (
        <button className="btn sm ghost" disabled={busy || msg.status === 'streaming'} onClick={revert} title={tr('Undo this turn')}>
          <Undo2 size={13} /> {tr('Undo')}
        </button>
      )}
    </div>
  );
}

export const BotMessage = memo(function BotMessage({
  msg,
  chat,
  bot,
  showHead,
  names,
  root,
  projectId,
  label,
}: {
  msg: ChatMessage;
  chat: Chat;
  bot?: Bot;
  showHead: boolean;
  names: string[];
  /** The folder of the project the bot worked in. */
  root?: string;
  /** That project, when it is not the chat's own (a Worker's workspace). */
  projectId?: string;
  /** Who speaks when it is not a bot (the Watchdog). */
  label?: string;
}) {
  const live = msg.status === 'streaming';
  const chatProject = useStore((s) => chatProjectId(chat, s.projects));
  const workProjectId = projectId ?? chatProject;
  const blocks = groupParts(msg.parts || []);
  const hasText = (msg.parts || []).some((p) => p.type === 'text' && p.text.trim());
  const by = msg.trigger?.type === 'mention' && msg.trigger.by ? useStore.getState().bots[msg.trigger.by]?.name : null;
  return (
    <div className={cx('msg bot', !showHead && 'cont')}>
      <div className="msg-avatar">{showHead && <Avatar bot={bot} size={32} />}</div>
      <div className="msg-body">
        {showHead && (
          <div className="msg-head">
            <span className="msg-name" style={{ '--bot-color': bot?.color } as CSSProperties}>
              {bot?.name || label || tr('Deleted bot')}
            </span>
            {by && <span className="msg-meta">{tr('replying to @{name}', { name: by })}</span>}
            {msg.router && (
              <span className="msg-meta" title={tr("Posted by the chat's Router, which dispatches Workers and reports what they did")}>
                <Network size={11} /> {tr('Router')}
              </span>
            )}
            <ReplyKindLabel channel={msg.channel} />
            {msg.trigger?.type === 'routine' && (
              <span className="msg-meta">
                <Clock size={11} /> {tr('Routine')}
              </span>
            )}
            <span className="msg-time">{fmtClock(msg.ts)}</span>
          </div>
        )}
        {blocks.map((b) =>
          b.kind === 'tools' ? (
            <ToolGroup key={b.key} parts={b.parts} live={live} root={root} projectId={workProjectId} />
          ) : b.part.type === 'text' ? (
            b.part.text.trim() ? (
              <div key={b.index} className="bubble bot-bubble">
                <Markdown text={b.part.text} names={names} projectId={workProjectId} root={root} />
              </div>
            ) : null
          ) : b.part.type === 'thinking' ? (
            b.part.text.trim() ? (
              <details key={b.index} className="thinking">
                <summary>
                  <Glyph emoji="💭" size={13} /> {tr('Thinking')}
                </summary>
                <div className="thinking-text">{b.part.text}</div>
              </details>
            ) : null
          ) : b.part.type === 'approval' ? (
            <ApprovalCard key={b.part.id} part={b.part} />
          ) : b.part.type === 'tool' ? (
            <ToolRow key={b.part.id} part={b.part} root={root} projectId={workProjectId} />
          ) : null,
        )}
        {live && !hasText && !(msg.parts || []).length && (
          <div className="bubble bot-bubble typing">
            <span className="typing-mini big">
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
        {live && (msg.parts || []).length > 0 && (
          <div className="msg-live">
            <span className="typing-mini">
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
        <ReportDetails channel={msg.channel} chat={chat} />
        {msg.status === 'error' && (
          <div className="msg-error">
            <AlertTriangle size={14} />
            <Markdown text={fromServer(msg.error) || tr('Something went wrong')} />
          </div>
        )}
        {msg.status === 'stopped' && (
          <div className="msg-stopped">
            <CircleSlash size={12} /> {msg.interrupted ? tr('Crew restarted mid-turn; the partial reply was kept') : tr('Stopped')}
          </div>
        )}
        <ChangesBar msg={msg} chat={chat} />
        {!live && msg.meta?.durationMs !== undefined && msg.status === 'done' && (
          <div className="msg-foot">
            {tr('Took {duration}', { duration: fmtDuration(msg.meta.durationMs) })}
            {msg.meta.model ? ` · ${modelLabel(msg.meta.model)}` : ''}
            {msg.meta.costUsd ? ` · $${msg.meta.costUsd.toFixed(3)}` : ''}
            {msg.meta.trace && (
              <button className="link-btn" onClick={() => openModal({ kind: 'trace', chatId: msg.chatId, msgId: msg.id })} title={tr('Tokens and content of each model call')}>
                <Route size={11} /> {tr('Trace')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

function renderUserText(text: string, names: string[]) {
  if (!names.length) return text;
  const re = new RegExp(`(@(?:${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}|all|everyone)(?![A-Za-z0-9_-]))`, 'gi');
  return text.split(re).map((seg, i) =>
    i % 2 === 1 ? (
      <span key={i} className="mention">
        {seg}
      </span>
    ) : (
      seg
    ),
  );
}

export const UserMessage = memo(function UserMessage({ msg, chat, names, showTime }: { msg: ChatMessage; chat: Chat; names: string[]; showTime: boolean }) {
  const skill = msg.skill ? useStore.getState().skills.find((s) => s.name === msg.skill) : null;
  const workProjectId = useStore((s) => chatProjectId(chat, s.projects));
  return (
    <div className="msg me">
      <div className="msg-body">
        {(msg.trigger?.type === 'routine' || skill) && (
          <div className="msg-tags">
            {msg.trigger?.type === 'routine' && (
              <span className="badge accent">
                <Clock size={11} /> {tr('Routine')}
              </span>
            )}
            {skill && (
              <span className="badge accent" title={skillText(skill, 'description')}>
                <Glyph emoji={skill.icon} size={11} /> {skillText(skill, 'title')}
              </span>
            )}
          </div>
        )}
        {msg.text && <div className="bubble me-bubble">{renderUserText(msg.text, names)}</div>}
        {!!msg.attachments?.length && <AttachmentChips items={msg.attachments} projectId={workProjectId} />}
        {showTime && <div className="msg-time right">{fmtClock(msg.ts)}</div>}
      </div>
    </div>
  );
});

export function SystemMessage({ msg }: { msg: ChatMessage }) {
  // A note from the Super-agent's event filter: only the user sees it; the event is in Triggers.
  if (msg.notice === 'watchdog') {
    return (
      <div className="msg-system trigger-notice">
        <span>
          <ShieldCheck size={12} /> {fromServer(msg.text)}{' '}
          <button className="link-btn" onClick={() => setView('watchdog')}>
            {tr('Watchdog')}
          </button>
        </span>
      </div>
    );
  }
  if (msg.notice === 'trigger') {
    return (
      <div className="msg-system trigger-notice">
        <span>
          <Radio size={12} /> {fromServer(msg.text)}{' '}
          <button className="link-btn" onClick={() => setView('triggers')}>
            {tr('Triggers')}
          </button>
        </span>
      </div>
    );
  }
  if (msg.notice === 'job') return <JobResult msg={msg} />;
  // A verified speculative fix (ADR 008): its card, kept live; the text stands in once the run is gone.
  if (msg.notice === 'speculative' && msg.speculationId) return <SpeculationNotice id={msg.speculationId} fallback={fromServer(msg.text)} />;
  return (
    <div className="msg-system">
      {/* Outside-edit and revert notes carry the agents' <untrusted> label (ADR 104); people read them without. */}
      <span>{msg.notice === 'outside-edit' ? aroundUntrusted(msg.text) : msg.notice === 'revert' ? fromServer(withoutUntrustedTags(msg.text)) : fromServer(msg.text)}</span>
    </div>
  );
}

/** The words of a job's line (jobLine in server/jobs/spill.ts: "job_x · command · finished · exit 0 · 3s · 12 lines: title") in the interface's language. */
function jobHead(line: string): string {
  const words: Record<string, string> = {
    command: tr('command'),
    'sub-task': tr('sub-task'),
    finished: tr('finished'),
    failed: tr('failed'),
    stopped: tr('stopped'),
    sandboxed: tr('sandboxed'),
  };
  const end = line.indexOf(': ');
  if (end < 0) return line;
  const bits = line
    .slice(0, end)
    .split(' · ')
    .map((bit) => {
      const exit = bit.match(/^exit (-?\d+)$/);
      if (exit) return tr('exit {code}', { code: exit[1] });
      const size = bit.match(/^([\d,]+) lines?( \(log capped\))?$/);
      if (!size) return words[bit] ?? bit;
      const n = Number(size[1].replace(/,/g, ''));
      return size[2] ? trn(n, '1 line (log capped)', '{n} lines (log capped)', { n: size[1] }) : trn(n, '1 line', '{n} lines', { n: size[1] });
    });
  return bits.join(' · ') + line.slice(end);
}

/** A background job's result as the bot got it (ADR 004): one line, the output on demand, the full log a click away. */
function JobResult({ msg }: { msg: ChatMessage }) {
  const [first, ...rest] = msg.text.split('\n');
  const failed = / · (failed|stopped)/.test(first);
  return (
    <div className={cx('msg-system job-result', failed && 'failed')} data-job={msg.jobId}>
      <details>
        <summary>
          <Timer size={12} /> {jobHead(first.replace(/^Background job /, ''))}
        </summary>
        <pre>{rest.join('\n')}</pre>
      </details>
      {msg.jobId && (
        <button className="link-btn" onClick={() => openModal({ kind: 'jobLog', jobId: msg.jobId! })}>
          {tr('Full log')}
        </button>
      )}
    </div>
  );
}
