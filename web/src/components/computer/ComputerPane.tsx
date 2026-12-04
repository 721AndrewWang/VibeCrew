import {
  ChevronLeft,
  FileCode2,
  FlaskConical,
  FolderPlus,
  GitBranch,
  GitCompareArrows,
  Globe,
  Maximize2,
  Minimize2,
  Play,
  RotateCw,
  Send,
  Square,
  SquareTerminal,
  TriangleAlert,
  X,
} from 'lucide-react';
import { useEffect } from 'react';
import type { Chat } from '../../../../shared/types';
import { api } from '../../api';
import { applyCheckRun, applyDevErrors, type ComputerTab, chatProjectId, openModal, setComputer, toast, useStore } from '../../store';
import { cx } from '../../utils';
import { Glyph } from '../ui';
import { ApiTab } from './ApiTab';
import { BrowserTab } from './BrowserTab';
import { ChangesTab } from './ChangesTab';
import { FilesTab } from './FilesTab';
import { ProblemsTab } from './ProblemsTab';
import { TerminalTab } from './TerminalTab';
import { TestsTab } from './TestsTab';

const TABS: { id: ComputerTab; label: string; icon: typeof Globe }[] = [
  { id: 'browser', label: 'Browser', icon: Globe },
  { id: 'files', label: 'Files', icon: FileCode2 },
  { id: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { id: 'tests', label: 'Tests', icon: FlaskConical },
  { id: 'problems', label: 'Problems', icon: TriangleAlert },
  { id: 'api', label: 'API', icon: Send },
  { id: 'changes', label: 'Changes', icon: GitCompareArrows },
];

function DevControls({ projectId }: { projectId: string }) {
  const ds = useStore((s) => s.devServers[projectId]);
  const project = useStore((s) => s.projects[projectId]);
  if (!project?.devDetected)
    return (
      <span className="dev-pill static" title="Static pages are served by Crew directly and refresh on save">
        Static site
      </span>
    );
  const status = ds?.status || 'stopped';
  const run = (action: 'start' | 'stop' | 'restart') => api.dev(projectId, action).catch((e) => toast('Action failed', e.message, 'error'));
  const label = { stopped: 'Stopped', installing: 'Installing deps', starting: 'Starting', running: 'Running', error: 'Error' }[status];
  return (
    <div className="dev-controls">
      <span className={cx('dev-pill', status)} title={ds?.error || ds?.url || project.devDetected}>
        <span className={cx('dot', status === 'running' ? 'green' : status === 'error' ? 'red' : status === 'stopped' ? '' : 'orange pulse')} />
        {label}
      </span>
      {status === 'stopped' || status === 'error' ? (
        <button className="icon-btn sm" title={`Start: ${project.devDetected}`} onClick={() => run('start')}>
          <Play size={14} />
        </button>
      ) : (
        <>
          <button className="icon-btn sm" title="Restart" onClick={() => run('restart')}>
            <RotateCw size={13} />
          </button>
          <button className="icon-btn sm" title="Stop" onClick={() => run('stop')}>
            <Square size={12} />
          </button>
        </>
      )}
    </div>
  );
}

export function ComputerPane({ chat, visible }: { chat: Chat; visible: boolean }) {
  const tab = useStore((s) => s.computer.tab);
  const maximized = useStore((s) => s.computer.maximized);
  // The chat's isolated workspace when it has one: preview, files and terminal all follow it.
  const projectId = useStore((s) => chatProjectId(chat, s.projects));
  const project = useStore((s) => (projectId ? s.projects[projectId] : null));
  const errors = useStore((s) => (projectId ? (s.preview[projectId]?.console || []).filter((c) => c.level === 'error').length : 0));
  const testRun = useStore((s) => (projectId ? s.tests[projectId] : undefined));
  const failedTests = testRun && testRun.status !== 'running' ? testRun.counts.failed : 0;
  const checkRun = useStore((s) => (projectId ? s.checks[projectId] : undefined));
  const checkErrors = checkRun && checkRun.status !== 'running' ? checkRun.counts.errors : 0;
  const serverErrors = useStore((s) => (projectId ? (s.devErrors[projectId]?.length ?? 0) : 0));
  const connected = useStore((s) => s.connected);
  // The badge counts errors from the first look: load what the dev server printed before this page
  // did, and again after a reconnect (the server may have restarted meanwhile).
  useEffect(() => {
    if (!projectId || !connected) return;
    api
      .devErrors(projectId)
      .then(({ errors, version }) => applyDevErrors(projectId, errors, version))
      .catch(() => {});
    // The Problems badge too: the last run's errors, before the tab is opened.
    api
      .checks(projectId)
      .then(({ run }) => applyCheckRun(run, 'fetch'))
      .catch(() => {});
  }, [projectId, connected]);

  return (
    <section className={cx('computer', !visible && 'hidden')}>
      <div className="comp-head">
        <button className="icon-btn only-mobile" onClick={() => useStore.setState({ mobilePane: 'chat' })} aria-label="Back to chat">
          <ChevronLeft size={20} />
        </button>
        <div className="comp-tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.id}
              role="tab"
              title={t.label}
              aria-label={
                t.id === 'tests' && failedTests > 0
                  ? `${t.label}, ${failedTests} failed`
                  : t.id === 'problems' && checkErrors > 0
                    ? `${t.label}, ${checkErrors} error${checkErrors === 1 ? '' : 's'}`
                    : t.id === 'terminal' && serverErrors > 0
                      ? `${t.label}, ${serverErrors} server error${serverErrors === 1 ? '' : 's'}`
                      : t.label
              }
              className={cx('comp-tab', tab === t.id && 'on')}
              onClick={() => setComputer({ tab: t.id })}
            >
              <t.icon size={15} />
              <span className="comp-tab-label">{t.label}</span>
              {t.id === 'browser' && errors > 0 && <span className="tab-badge">{errors}</span>}
              {t.id === 'tests' && failedTests > 0 && <span className="tab-badge">{failedTests}</span>}
              {t.id === 'terminal' && serverErrors > 0 && <span className="tab-badge">{serverErrors}</span>}
              {t.id === 'problems' && checkErrors > 0 && <span className="tab-badge">{checkErrors}</span>}
              {t.id === 'problems' && checkRun?.status === 'running' && <span className="spinner tiny" />}
              {t.id === 'tests' && testRun?.status === 'running' && <span className="spinner tiny" />}
            </button>
          ))}
        </div>
        <span className="spacer" />
        {project?.workspace && (
          <button className="branch-pill" title={`Isolated workspace: ${project.path}`} onClick={() => setComputer({ tab: 'changes' })}>
            <GitBranch size={12} />
            <span>{project.workspace.branch}</span>
          </button>
        )}
        {project && <DevControls projectId={project.id} />}
        <button className="icon-btn hide-mobile" title={maximized ? 'Restore' : 'Maximize'} onClick={() => setComputer({ maximized: !maximized })}>
          {maximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
        <button className="icon-btn hide-mobile" title="Collapse" onClick={() => setComputer({ open: false, maximized: false })}>
          <X size={16} />
        </button>
      </div>
      {!project ? (
        <div className="empty" style={{ flex: 1 }}>
          <div className="big">
            <Glyph emoji="🗂️" size={26} />
          </div>
          <h3>This chat has no project yet</h3>
          <p>Link a project folder and bots can write code in it. The live preview, files and terminal will show up here.</p>
          <div className="row">
            <button className="btn primary" onClick={() => openModal({ kind: 'newProject' })}>
              <FolderPlus size={15} /> New or open project
            </button>
          </div>
        </div>
      ) : (
        <div className="comp-body">
          {/* Tabs stay mounted so the preview, editor and terminals keep their state. */}
          <div className={cx('comp-panel', tab !== 'browser' && 'hidden')}>
            <BrowserTab key={project.id} chat={chat} project={project} active={visible && tab === 'browser'} />
          </div>
          <div className={cx('comp-panel', tab !== 'files' && 'hidden')}>
            <FilesTab key={project.id} chat={chat} project={project} active={visible && tab === 'files'} />
          </div>
          <div className={cx('comp-panel', tab !== 'terminal' && 'hidden')}>
            <TerminalTab key={project.id} chat={chat} project={project} active={visible && tab === 'terminal'} />
          </div>
          <div className={cx('comp-panel', tab !== 'tests' && 'hidden')}>
            <TestsTab key={project.id} chat={chat} project={project} active={visible && tab === 'tests'} />
          </div>
          <div className={cx('comp-panel', tab !== 'problems' && 'hidden')}>
            <ProblemsTab key={project.id} chat={chat} project={project} active={visible && tab === 'problems'} />
          </div>
          <div className={cx('comp-panel', tab !== 'api' && 'hidden')}>
            <ApiTab key={project.id} chat={chat} project={project} />
          </div>
          <div className={cx('comp-panel', tab !== 'changes' && 'hidden')}>
            <ChangesTab key={project.id} chat={chat} project={project} active={visible && tab === 'changes'} />
          </div>
        </div>
      )}
    </section>
  );
}
