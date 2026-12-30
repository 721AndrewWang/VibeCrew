import { ChevronRight, Paperclip, Play, Plus, Rocket, RotateCw, Square, SquareTerminal, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Chat, Project, ServerError } from '../../../../shared/types';
import { api } from '../../api';
import { fromServer, tr } from '../../i18n';
import { send } from '../../socket';
import { addAttachment, attachmentId, openFileInEditor, toast, useStore } from '../../store';
import { cx, fmtWhen } from '../../utils';
import { LiveTerminal, LogTerminal } from './XTerm';

interface TermTab {
  id: string;
  title: string;
  command?: string;
}

const lsKey = (projectId: string) => `vc-terms-${projectId}`;

function loadTabs(projectId: string): TermTab[] {
  try {
    return JSON.parse(localStorage.getItem(lsKey(projectId)) || '[]');
  } catch {
    return [];
  }
}

/** A shell without a command is kept as "Terminal 2" (add), and shown so in the interface's language. */
const shownTitle = (t: TermTab) => (t.command ? t.title : t.title.replace(/^Terminal (\d+)$/, (_, n: string) => tr('Terminal {n}', { n })));

function newId() {
  return `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** One error from the dev server's output: its first line and count; open, the lines it took, the project's places in it, and attach. */
export function ServerErrorItem({ chat, project, error }: { chat: Chat; project: Project; error: ServerError }) {
  const [open, setOpen] = useState(false);
  const attach = () => {
    addAttachment(chat.id, { kind: 'server_error', id: attachmentId(), title: error.title, text: error.text, count: error.count });
    toast(tr('Error attached'), error.title, 'success');
  };
  return (
    <div className="srv-error">
      <button className="srv-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronRight size={12} className={cx('chev', open && 'open')} />
        <span className="srv-title">{error.title}</span>
        {error.count > 1 && <span className="srv-count">×{error.count}</span>}
        <span className="muted srv-when">{fmtWhen(error.lastAt)}</span>
      </button>
      {open && (
        <div className="t-failure">
          <pre className="t-message srv-text">{error.text}</pre>
          {!!error.frames?.length && (
            <div className="t-frames">
              {error.frames.map((f, i) => (
                <button
                  key={`${f.file}:${f.line}:${i}`}
                  className="t-frame"
                  title={tr('Open {file} at line {line}', { file: f.file, line: f.line })}
                  onClick={() => openFileInEditor(project.id, f.file, f.line)}
                >
                  {f.file}:{f.line}
                </button>
              ))}
            </div>
          )}
          <div className="row">
            <button className="btn sm" onClick={attach}>
              <Paperclip size={13} /> {tr('Attach to message')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ServerErrors({ chat, project }: { chat: Chat; project: Project }) {
  const errors = useStore((s) => s.devErrors[project.id]) || [];
  if (!errors.length) return <div className="muted pad">{tr("No errors in the dev server's output since it started. Errors and stack traces it prints show up here.")}</div>;
  return (
    <div className="srv-errors">
      {[...errors].reverse().map((e) => (
        <ServerErrorItem key={e.id} chat={chat} project={project} error={e} />
      ))}
    </div>
  );
}

function DevServerPanel({ chat, project, active }: { chat: Chat; project: Project; active: boolean }) {
  const ds = useStore((s) => s.devServers[project.id]);
  const logs = useStore((s) => s.devLogs[project.id]) || '';
  const errorCount = useStore((s) => s.devErrors[project.id]?.length ?? 0);
  const [view, setView] = useState<'output' | 'errors'>('output');
  // biome-ignore lint/correctness/useExhaustiveDependencies: load the logs once per project
  useEffect(() => {
    if (logs) return;
    api
      .devLogs(project.id)
      .then((r) => {
        if (r.logs) useStore.setState((s) => ({ devLogs: { ...s.devLogs, [project.id]: r.logs + (s.devLogs[project.id] || '') } }));
      })
      .catch(() => {});
  }, [project.id]);
  const status = ds?.status || 'stopped';
  const run = (a: 'start' | 'stop' | 'restart') => api.dev(project.id, a).catch((e) => toast(tr('Action failed'), e.message, 'error'));
  return (
    <div className="dev-panel">
      <div className="dev-panel-head">
        <span className={cx('dot', status === 'running' ? 'green' : status === 'error' ? 'red' : status === 'stopped' ? '' : 'orange pulse')} />
        <code>{ds?.command || project.devDetected || tr('(No start command detected)')}</code>
        {ds?.url && (
          <a href={ds.url} target="_blank" rel="noreferrer" className="muted">
            {ds.url}
          </a>
        )}
        <span className="spacer" />
        <div className="segmented" role="group" aria-label={tr('Dev server view')}>
          <button className={cx(view === 'output' && 'on')} aria-pressed={view === 'output'} onClick={() => setView('output')}>
            {tr('Output')}
          </button>
          <button className={cx(view === 'errors' && 'on', errorCount > 0 && 'has-errors')} aria-pressed={view === 'errors'} onClick={() => setView('errors')}>
            {tr('Errors')}
            {errorCount ? ` ${errorCount}` : ''}
          </button>
        </div>
        {view === 'errors' && errorCount > 0 && (
          <button
            className="btn sm ghost"
            aria-label={tr('Clear errors')}
            title={tr('Clear the list (the dev server keeps running)')}
            onClick={() => api.clearDevErrors(project.id).catch((e) => toast(tr("Couldn't clear the errors"), e.message, 'error'))}
          >
            {tr('Clear')}
          </button>
        )}
        {status === 'stopped' || status === 'error' ? (
          <button className="btn sm" onClick={() => run('start')} disabled={!project.devDetected}>
            <Play size={13} /> {tr('Start')}
          </button>
        ) : (
          <>
            <button className="btn sm" onClick={() => run('restart')}>
              <RotateCw size={13} /> {tr('Restart')}
            </button>
            <button className="btn sm" onClick={() => run('stop')}>
              <Square size={11} /> {tr('Stop')}
            </button>
          </>
        )}
      </div>
      {ds?.error && <div className="dev-error">{fromServer(ds.error)}</div>}
      <div className={cx('dev-view', view !== 'output' && 'hidden')}>
        <LogTerminal content={logs || `\x1b[90m${tr('Dev server output will appear here.')}\x1b[0m\r\n`} active={active && view === 'output'} />
      </div>
      {view === 'errors' && <ServerErrors chat={chat} project={project} />}
    </div>
  );
}

export function TerminalTab({ chat, project, active }: { chat: Chat; project: Project; active: boolean }) {
  const [tabs, setTabs] = useState<TermTab[]>(() => loadTabs(project.id));
  const hasDev = !!project.devDetected;
  const [current, setCurrent] = useState<string>(() => (hasDev ? 'dev' : loadTabs(project.id)[0]?.id || 'dev'));
  const request = useStore((s) => s.terminalRequest);

  useEffect(() => {
    try {
      localStorage.setItem(lsKey(project.id), JSON.stringify(tabs));
    } catch {
      /* ignore */
    }
  }, [tabs, project.id]);

  // Drop tabs whose shells no longer exist on the server (e.g. after a restart).
  useEffect(() => {
    api
      .terminals(project.id)
      .then((list) => {
        const alive = new Set(list.map((t) => t.id));
        setTabs((cur) => cur.filter((t) => alive.has(t.id) || t.command === undefined));
      })
      .catch(() => {});
  }, [project.id]);

  const add = (command?: string) => {
    const t: TermTab = { id: newId(), title: command ? command.split(' ').slice(0, 3).join(' ') : `Terminal ${tabs.length + 1}`, command };
    setTabs((cur) => [...cur, t]);
    setCurrent(t.id);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: each request carries a new nonce
  useEffect(() => {
    if (request && Date.now() - request.nonce < 5000) add(request.command);
  }, [request?.nonce]);

  // Start with one shell if there is nothing else to show.
  // biome-ignore lint/correctness/useExhaustiveDependencies: open a first terminal when the tab is shown
  useEffect(() => {
    if (active && !hasDev && !tabs.length) add();
  }, [active]);

  const close = (id: string) => {
    send({ t: 'term_close', id });
    const rest = tabs.filter((t) => t.id !== id);
    setTabs(rest);
    if (current === id) setCurrent(rest[rest.length - 1]?.id || 'dev');
  };

  const shown = current === 'dev' && !hasDev ? tabs[0]?.id || '' : current;

  return (
    <div className="terminals">
      <div className="term-tabs">
        {hasDev && (
          <button className={cx('term-tab', shown === 'dev' && 'on')} onClick={() => setCurrent('dev')}>
            <Rocket size={13} /> {tr('Dev server')}
          </button>
        )}
        {tabs.map((t) => (
          <div key={t.id} className={cx('term-tab', shown === t.id && 'on')} onClick={() => setCurrent(t.id)}>
            <SquareTerminal size={13} />
            <span>{shownTitle(t)}</span>
            <button
              className="term-close"
              onClick={(e) => {
                e.stopPropagation();
                close(t.id);
              }}
              title={tr('Close')}
            >
              <X size={11} />
            </button>
          </div>
        ))}
        <button className="icon-btn sm" title={tr('New terminal')} onClick={() => add()}>
          <Plus size={14} />
        </button>
      </div>
      <div className="term-body">
        {hasDev && (
          <div className={cx('term-pane', shown !== 'dev' && 'hidden')}>
            <DevServerPanel chat={chat} project={project} active={active && shown === 'dev'} />
          </div>
        )}
        {tabs.map((t) => (
          <div key={t.id} className={cx('term-pane', shown !== t.id && 'hidden')}>
            <LiveTerminal id={t.id} projectId={project.id} command={t.command} active={active && shown === t.id} />
          </div>
        ))}
        {!hasDev && !tabs.length && (
          <div className="empty">
            <button className="btn" onClick={() => add()}>
              <SquareTerminal size={14} /> {tr('Open terminal')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
