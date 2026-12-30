import {
  ChevronLeft,
  CircleX,
  FileCode2,
  Files,
  FlaskConical,
  FolderPlus,
  GitBranch,
  GitCompareArrows,
  Globe,
  Maximize2,
  Minimize2,
  Play,
  RotateCw,
  Search,
  Send,
  Square,
  SquareTerminal,
  TriangleAlert,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Chat } from '../../../../shared/types';
import { api } from '../../api';
import { fromServer, tr, trn } from '../../i18n';
import { applyCheckRun, applyDevErrors, type ComputerTab, chatProjectId, closeDiff, type EditorTab, openModal, type PanelTab, type SideView, setComputer, toast, useStore } from '../../store';
import { cx } from '../../utils';
import { Glyph } from '../ui';
import { ApiTab } from './ApiTab';
import { BrowserTab } from './BrowserTab';
import { ChangesTab, DiffEditor } from './ChangesTab';
import { CloseableTab, DocTabs } from './DocTabs';
import { FilesTab } from './FilesTab';
import { ProblemsTab } from './ProblemsTab';
import { QuickOpen } from './QuickOpen';
import { SearchView } from './SearchView';
import { TerminalTab } from './TerminalTab';
import { TestsTab } from './TestsTab';

const TABS: { id: ComputerTab; label: string; icon: typeof Globe }[] = [
  { id: 'browser', label: tr('Browser'), icon: Globe },
  { id: 'files', label: tr('Files'), icon: FileCode2 },
  { id: 'terminal', label: tr('Terminal'), icon: SquareTerminal },
  { id: 'tests', label: tr('Tests'), icon: FlaskConical },
  { id: 'problems', label: tr('Problems'), icon: TriangleAlert },
  { id: 'api', label: 'API', icon: Send },
  { id: 'changes', label: tr('Changes'), icon: GitCompareArrows },
];

function DevControls({ projectId }: { projectId: string }) {
  const ds = useStore((s) => s.devServers[projectId]);
  const project = useStore((s) => s.projects[projectId]);
  if (!project?.devDetected)
    return (
      <span className="dev-pill static" title={tr('Static pages are served by Crew directly and refresh on save')}>
        {tr('Static site')}
      </span>
    );
  const status = ds?.status || 'stopped';
  const run = (action: 'start' | 'stop' | 'restart') => api.dev(projectId, action).catch((e) => toast(tr('Action failed'), e.message, 'error'));
  const label = { stopped: tr('Stopped'), installing: tr('Installing deps'), starting: tr('Starting'), running: tr('Running'), error: tr('Error') }[status];
  return (
    <div className="dev-controls">
      <span className={cx('dev-pill', status)} title={fromServer(ds?.error) || ds?.url || project.devDetected}>
        <span className={cx('dot', status === 'running' ? 'green' : status === 'error' ? 'red' : status === 'stopped' ? '' : 'orange pulse')} />
        {label}
      </span>
      {status === 'stopped' || status === 'error' ? (
        <button className="icon-btn sm" title={tr('Start: {command}', { command: project.devDetected })} onClick={() => run('start')}>
          <Play size={14} />
        </button>
      ) : (
        <>
          <button className="icon-btn sm" title={tr('Restart')} onClick={() => run('restart')}>
            <RotateCw size={13} />
          </button>
          <button className="icon-btn sm" title={tr('Stop')} onClick={() => run('stop')}>
            <Square size={12} />
          </button>
        </>
      )}
    </div>
  );
}

/** Wide enough for the workbench (entered at WIDE, left below NARROW, so a pane at the edge doesn't flicker). */
const WIDE = 560;
const NARROW = 530;
const STATUS_H = 26;
const MIN_EDITOR_H = 120;

/** The pane's size, from its first layout on (before paint), and as it changes. */
function usePaneSize(): [(el: HTMLElement | null) => void, { width: number; height: number }] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!el) return;
    const r = el.getBoundingClientRect();
    setSize({ width: r.width, height: r.height });
    const ro = new ResizeObserver(([e]) => setSize({ width: e.contentRect.width, height: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, size];
}

/**
 * A splitter: dragging it changes a size in pixels within [min, max]. While dragging only `onLive`
 * hears of it (the pane alone redraws); the size is kept when let go, or dropped if the drag is lost.
 */
function Splitter({
  axis,
  label,
  size,
  min,
  max,
  invert,
  onLive,
  onSize,
}: {
  axis: 'x' | 'y';
  label: string;
  size: number;
  min: number;
  max: number;
  invert?: boolean;
  onLive: (n: number | null) => void;
  onSize: (n: number) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n)));
  return (
    <div
      className={cx('wb-splitter', axis === 'x' ? 'wb-splitter-v' : 'wb-splitter-h', dragging && 'dragging')}
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-valuenow={size}
      aria-valuemin={min}
      aria-valuemax={max}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        const more = axis === 'x' ? 'ArrowRight' : 'ArrowUp';
        const less = axis === 'x' ? 'ArrowLeft' : 'ArrowDown';
        if (e.key !== more && e.key !== less) return;
        e.preventDefault();
        // Right or up makes it bigger: the side bar grows rightward, the panel upward.
        onSize(clamp(size + (e.key === more ? step : -step)));
      }}
      onPointerDown={(e) => {
        const start = axis === 'x' ? e.clientX : e.clientY;
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        setDragging(true);
        const at = (ev: PointerEvent) => {
          const d = (axis === 'x' ? ev.clientX : ev.clientY) - start;
          return clamp(size + (invert ? -d : d));
        };
        const move = (ev: PointerEvent) => onLive(at(ev));
        const end = (ev: PointerEvent) => {
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', end);
          el.removeEventListener('pointercancel', end);
          el.removeEventListener('lostpointercapture', end);
          setDragging(false);
          onLive(null);
          if (ev.type === 'pointerup') onSize(at(ev));
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', end);
        el.addEventListener('pointercancel', end);
        el.addEventListener('lostpointercapture', end);
      }}
    />
  );
}

/** The workbench's views; `tab`: the one-tab layout's tab showing the same thing, if any. */
const ACTIVITY: { id: SideView; label: string; title: string; icon: typeof Globe; tab?: ComputerTab }[] = [
  { id: 'explorer', label: tr('Explorer'), title: tr('Explorer'), icon: Files, tab: 'files' },
  { id: 'search', label: tr('Search'), title: tr('Search'), icon: Search },
  { id: 'scm', label: tr('Source Control'), title: tr('Source control'), icon: GitCompareArrows, tab: 'changes' },
  { id: 'testing', label: tr('Testing'), title: tr('Testing'), icon: FlaskConical, tab: 'tests' },
];
const EDITORS: { id: Exclude<EditorTab, 'diff'>; label: string; icon: typeof Globe }[] = [
  { id: 'browser', label: tr('Preview'), icon: Globe },
  { id: 'api', label: 'API', icon: Send },
];
const PANELS: { id: PanelTab; label: string }[] = [
  { id: 'terminal', label: tr('Terminal') },
  { id: 'problems', label: tr('Problems') },
];

/**
 * The right pane. Narrow, it shows one tab at a time; wide enough, it is laid out as an editor's
 * workbench (views in a side bar, editors, a bottom panel, a status bar). Both are one tree: every
 * tab is mounted once in the same place, and the layout is only CSS around it, so switching between
 * them (a maximize, a resize) loses no state: an unsaved edit, the preview, the terminals.
 */
export function ComputerPane({ chat, visible }: { chat: Chat; visible: boolean }) {
  const computer = useStore((s) => s.computer);
  const { tab, maximized } = computer;
  // The chat's isolated workspace when it has one: preview, files and terminal all follow it.
  const projectId = useStore((s) => chatProjectId(chat, s.projects));
  const project = useStore((s) => (projectId ? s.projects[projectId] : null));
  const errors = useStore((s) => (projectId ? (s.preview[projectId]?.console || []).filter((c) => c.level === 'error').length : 0));
  const testRun = useStore((s) => (projectId ? s.tests[projectId] : undefined));
  const failedTests = testRun && testRun.status !== 'running' ? testRun.counts.failed : 0;
  const checkRun = useStore((s) => (projectId ? s.checks[projectId] : undefined));
  const checkErrors = checkRun && checkRun.status !== 'running' ? checkRun.counts.errors : 0;
  const checkWarnings = checkRun && checkRun.status !== 'running' ? checkRun.counts.warnings : 0;
  const serverErrors = useStore((s) => (projectId ? (s.devErrors[projectId]?.length ?? 0) : 0));
  const connected = useStore((s) => s.connected);
  const hasDocs = useStore((s) => !!projectId && (s.openDocs[projectId]?.paths.length ?? 0) > 0);
  const diffDoc = useStore((s) => (s.diffDoc && s.diffDoc.projectId === projectId ? s.diffDoc : undefined));
  const activeDoc = useStore((s) => (projectId ? s.openDocs[projectId]?.active : null));
  const editorTabs = useRef<HTMLDivElement>(null);
  const [measure, { width, height }] = usePaneSize();
  const [wideNow, setWideNow] = useState(false);
  const phone = typeof window !== 'undefined' && !!window.matchMedia?.('(max-width: 760px)').matches;
  useLayoutEffect(() => {
    if (!width) return;
    setWideNow((w) => (w ? width >= NARROW : width >= WIDE));
  }, [width]);
  const wide = wideNow && !phone && !!project;
  const [treeSlot, setTreeSlot] = useState<HTMLElement | null>(null);
  const [liveSide, setLiveSide] = useState<number | null>(null);
  const [livePanel, setLivePanel] = useState<number | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  /** Bumped by Ctrl+Shift+F: the search box takes the focus once it is on screen. */
  const [searchFocus, setSearchFocus] = useState(0);
  // An editor's shortcuts: Ctrl+P to open a file by name, Ctrl+Shift+F to search the project (in the
  // workbench: a narrow pane is maximized first).
  useEffect(() => {
    // Also with the pane closed: the shortcut opens it.
    if (!project || phone) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.defaultPrevented) return;
      // By the key's place too: on a layout without Latin letters e.key is another letter.
      const k = /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : e.code === 'KeyP' ? 'p' : e.code === 'KeyF' ? 'f' : '';
      if (k === 'p' && !e.shiftKey) {
        // In the terminal Ctrl+P is the shell's (the previous command).
        if (e.target instanceof Element && e.target.closest('.xterm')) return;
        // Never the browser's Print dialog; with a dialog open (that one answers keys), nothing else.
        e.preventDefault();
        if (document.querySelector('.modal-backdrop, .qo-backdrop')) return;
        if (!visible) setComputer({ open: true });
        setQuickOpen(true);
      } else if (k === 'f' && e.shiftKey) {
        if (document.querySelector('.modal-backdrop, .qo-backdrop')) return;
        e.preventDefault();
        // The search is in the workbench: a pane too narrow for it is maximized. A closed pane has no
        // width yet; it opens at its share of the window.
        const narrow = visible ? !wide : (window.innerWidth * computer.width) / 100 < WIDE;
        setComputer({ open: true, side: 'search', ...(narrow ? { maximized: true } : {}) });
        setSearchFocus(Date.now());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, project, phone, wide, computer.width]);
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

  const badge = (id: ComputerTab) => (
    <>
      {id === 'browser' && errors > 0 && <span className="tab-badge">{errors}</span>}
      {id === 'tests' && failedTests > 0 && <span className="tab-badge">{failedTests}</span>}
      {id === 'terminal' && serverErrors > 0 && <span className="tab-badge">{serverErrors}</span>}
      {id === 'problems' && checkErrors > 0 && <span className="tab-badge">{checkErrors}</span>}
      {id === 'problems' && checkRun?.status === 'running' && <span className="spinner tiny" />}
      {id === 'tests' && testRun?.status === 'running' && <span className="spinner tiny" />}
    </>
  );
  const labelOf = (id: ComputerTab, label: string) =>
    id === 'tests' && failedTests > 0
      ? tr('{label}, {n} failed', { label, n: failedTests })
      : id === 'problems' && checkErrors > 0
        ? trn(checkErrors, '{label}, 1 error', '{label}, {n} errors', { label })
        : id === 'terminal' && serverErrors > 0
          ? trn(serverErrors, '{label}, 1 server error', '{label}, {n} server errors', { label })
          : label;
  const windowButtons = (
    <>
      <button className="icon-btn hide-mobile" title={maximized ? tr('Restore') : tr('Maximize')} onClick={() => setComputer({ maximized: !maximized })}>
        {maximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </button>
      <button className="icon-btn hide-mobile" title={tr('Collapse')} onClick={() => setComputer({ open: false, maximized: false })}>
        <X size={16} />
      </button>
    </>
  );

  // The workbench's layout; a saved one from before it existed opens the panel its last tab was in.
  const side = computer.side === undefined ? (width >= 860 ? 'explorer' : null) : computer.side;
  const maxSide = Math.max(200, width - 44 - 320);
  const sideWidth = Math.min(liveSide ?? computer.sideWidth ?? 240, maxSide);
  const picked = computer.editor ?? (tab === 'files' || tab === 'api' ? tab : 'browser');
  // The diff editor shows only while it holds a change of this project (it isn't kept across reloads).
  const editor = picked === 'diff' && !diffDoc ? (hasDocs ? 'files' : 'browser') : picked;
  const panel = computer.panel ?? (tab === 'problems' ? 'problems' : 'terminal');
  const panelOpen = computer.panelOpen ?? (tab === 'terminal' || tab === 'problems');
  const maxPanel = Math.max(100, height - STATUS_H - 36 - MIN_EDITOR_H);
  const panelHeight = Math.min(livePanel ?? computer.panelHeight ?? 220, maxPanel);
  /** Where each tab is now: its slot shown in this layout, and whether it is on screen. */
  const where: Record<ComputerTab, boolean> = wide
    ? {
        files: editor === 'files',
        changes: side === 'scm',
        tests: side === 'testing',
        browser: editor === 'browser',
        api: editor === 'api',
        terminal: panel === 'terminal',
        problems: panel === 'problems',
      }
    : { files: tab === 'files', changes: tab === 'changes', tests: tab === 'tests', browser: tab === 'browser', api: tab === 'api', terminal: tab === 'terminal', problems: tab === 'problems' };
  const onScreen = (id: ComputerTab) => visible && where[id] && (!wide || (((id !== 'changes' && id !== 'tests') || !!side) && ((id !== 'terminal' && id !== 'problems') || panelOpen)));
  const slot = (id: ComputerTab) => cx('comp-panel', !where[id] && 'hidden');
  // The editor row scrolls when its tabs don't fit: the one shown is kept in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: run when the tab shown changes
  useEffect(() => {
    const strip = editorTabs.current;
    const tab = strip?.querySelector<HTMLElement>('[role="tab"].on');
    if (!strip || !tab) return;
    // Only the row scrolls (scrollIntoView would move the page and the pane with it).
    const left = tab.offsetLeft - strip.offsetLeft;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (left + tab.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left + tab.offsetWidth - strip.clientWidth;
  }, [editor, activeDoc, diffDoc?.nonce, wide]);
  const c = checkRun?.counts;
  const diffName = tr('{name} diff', { name: diffDoc?.path.split('/').pop() ?? '' });

  return (
    <section ref={measure} className={cx('computer', wide ? 'workbench' : 'one-tab', !visible && 'hidden')}>
      {!wide && (
        <div className="comp-head">
          <button className="icon-btn only-mobile" onClick={() => useStore.setState({ mobilePane: 'chat' })} aria-label={tr('Back to chat')}>
            <ChevronLeft size={20} />
          </button>
          <div className="comp-tabs" role="tablist">
            {TABS.map((t) => (
              <button key={t.id} role="tab" title={t.label} aria-label={labelOf(t.id, t.label)} className={cx('comp-tab', tab === t.id && 'on')} onClick={() => setComputer({ tab: t.id })}>
                <t.icon size={15} />
                <span className="comp-tab-label">{t.label}</span>
                {badge(t.id)}
              </button>
            ))}
          </div>
          <span className="spacer" />
          {project?.workspace && (
            <button className="branch-pill" title={tr('Isolated workspace: {path}', { path: project.path })} onClick={() => setComputer({ tab: 'changes' })}>
              <GitBranch size={12} />
              <span>{project.workspace.branch}</span>
            </button>
          )}
          {project && <DevControls projectId={project.id} />}
          {windowButtons}
        </div>
      )}
      {!project ? (
        <div className="empty" style={{ flex: 1 }}>
          <div className="big">
            <Glyph emoji="🗂️" size={26} />
          </div>
          <h3>{tr('This chat has no project yet')}</h3>
          <p>{tr('Link a project folder and bots can write code in it. The live preview, files and terminal will show up here.')}</p>
          <div className="row">
            <button className="btn primary" onClick={() => openModal({ kind: 'newProject' })}>
              <FolderPlus size={15} /> {tr('New or open project')}
            </button>
          </div>
        </div>
      ) : (
        <div className="wb-main">
          {wide && (
            <div className="wb-activity" role="toolbar" aria-label={tr('Views')} aria-orientation="vertical">
              {ACTIVITY.map((a) => (
                <button
                  key={a.id}
                  aria-pressed={side === a.id}
                  title={a.title}
                  aria-label={a.tab ? labelOf(a.tab, a.label) : a.label}
                  className={cx('comp-tab', 'wb-act', side === a.id && 'on')}
                  onClick={() => setComputer({ side: side === a.id ? null : a.id })}
                >
                  <a.icon size={20} />
                  <span className="comp-tab-label">{a.label}</span>
                  {a.tab && badge(a.tab)}
                </button>
              ))}
            </div>
          )}
          <aside className={cx('wb-side', wide && !side && 'closed')} style={wide ? { width: sideWidth } : undefined} aria-label={wide ? tr('Side bar') : undefined}>
            {wide && <div className="wb-side-title">{ACTIVITY.find((a) => a.id === side)?.title.toUpperCase()}</div>}
            <div className="wb-side-body">
              <div ref={setTreeSlot} className={cx('comp-panel', 'wb-explorer', !(wide && side === 'explorer') && 'hidden')} />
              <div className={cx('comp-panel', !(wide && side === 'search') && 'hidden')}>
                <SearchView key={project.id} project={project} active={visible && wide && side === 'search'} focus={searchFocus} />
              </div>
              <div className={slot('changes')}>
                <ChangesTab key={project.id} chat={chat} project={project} active={onScreen('changes')} asEditors={wide} />
              </div>
              <div className={slot('tests')}>
                <TestsTab key={project.id} chat={chat} project={project} active={onScreen('tests')} />
              </div>
            </div>
          </aside>
          {wide && side && <Splitter axis="x" label={tr('Side bar size')} size={sideWidth} min={160} max={maxSide} onLive={setLiveSide} onSize={(n) => setComputer({ sideWidth: n })} />}
          <div className="wb-center">
            <div className="wb-editors">
              {wide && (
                <div className="wb-editor-head">
                  <div ref={editorTabs} className="wb-editor-tabs" role="tablist" aria-label={tr('Editors')}>
                    {EDITORS.map((e) => (
                      <button
                        key={e.id}
                        role="tab"
                        aria-selected={editor === e.id}
                        aria-label={labelOf(e.id, e.label)}
                        className={cx('comp-tab', 'wb-etab', editor === e.id && 'on')}
                        onClick={() => setComputer({ tab: e.id })}
                      >
                        <e.icon size={14} />
                        <span className="comp-tab-label">{e.label}</span>
                        {badge(e.id)}
                      </button>
                    ))}
                    {/* The open files, one tab each; with none open, the Files editor under its own name. */}
                    {hasDocs ? (
                      <DocTabs projectId={project.id} current={editor === 'files'} strip />
                    ) : (
                      <button role="tab" aria-selected={editor === 'files'} className={cx('comp-tab', 'wb-etab', editor === 'files' && 'on')} onClick={() => setComputer({ tab: 'files' })}>
                        <FileCode2 size={14} />
                        <span className="comp-tab-label">{tr('Files')}</span>
                      </button>
                    )}
                    {diffDoc && (
                      <CloseableTab
                        on={editor === 'diff'}
                        title={tr('{path} (changes)', { path: diffDoc.path })}
                        name={diffName}
                        className="comp-tab wb-etab diff-tab"
                        labelClass="comp-tab-label"
                        onSelect={() => setComputer({ editor: 'diff' })}
                        onClose={closeDiff}
                      >
                        <GitCompareArrows size={14} /> {diffDoc.path.split('/').pop()} <span className="muted">{tr('diff')}</span>
                      </CloseableTab>
                    )}
                  </div>
                  <span className="spacer" />
                  {windowButtons}
                </div>
              )}
              <div className="wb-editor-body">
                <div className={slot('browser')}>
                  <BrowserTab key={project.id} chat={chat} project={project} active={onScreen('browser')} />
                </div>
                <div className={slot('files')}>
                  <FilesTab key={project.id} chat={chat} project={project} active={onScreen('files') || (wide && side === 'explorer' && visible)} treeSlot={wide ? treeSlot : null} />
                </div>
                <div className={slot('api')}>
                  <ApiTab key={project.id} chat={chat} project={project} />
                </div>
                {wide && diffDoc && (
                  <div className={cx('comp-panel', editor !== 'diff' && 'hidden')}>
                    <DiffEditor project={project} />
                  </div>
                )}
              </div>
            </div>
            {wide && panelOpen && (
              <Splitter axis="y" label={tr('Panel size')} size={panelHeight} min={100} max={maxPanel} invert onLive={setLivePanel} onSize={(n) => setComputer({ panelHeight: n })} />
            )}
            <div className={cx('wb-panel', wide && !panelOpen && 'closed')} style={wide ? { height: panelHeight } : undefined}>
              {wide && (
                <div className="wb-panel-head">
                  <div className="wb-panel-tabs" role="tablist" aria-label={tr('Panel')}>
                    {PANELS.map((t) => (
                      <button
                        key={t.id}
                        role="tab"
                        aria-selected={panel === t.id}
                        aria-label={labelOf(t.id, t.label)}
                        className={cx('comp-tab', 'wb-ptab', panel === t.id && 'on')}
                        onClick={() => setComputer({ tab: t.id })}
                      >
                        <span className="comp-tab-label">{t.label}</span>
                        {badge(t.id)}
                      </button>
                    ))}
                  </div>
                  <span className="spacer" />
                  <button className="icon-btn sm" title={tr('Close panel')} aria-label={tr('Close panel')} onClick={() => setComputer({ panelOpen: false })}>
                    <X size={14} />
                  </button>
                </div>
              )}
              <div className="wb-panel-body">
                <div className={slot('terminal')}>
                  <TerminalTab key={project.id} chat={chat} project={project} active={onScreen('terminal')} />
                </div>
                <div className={slot('problems')}>
                  <ProblemsTab key={project.id} chat={chat} project={project} active={onScreen('problems')} />
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      {wide && project && (
        <footer className="wb-status">
          {project.workspace && (
            <button className="wb-stat" title={tr('Isolated workspace: {path}', { path: project.path })} onClick={() => setComputer({ side: 'scm' })}>
              <GitBranch size={12} /> {project.workspace.branch}
            </button>
          )}
          <button
            className="wb-stat"
            aria-label={tr('Problems: {errors} errors, {warnings} warnings', { errors: c?.errors ?? 0, warnings: c?.warnings ?? 0 })}
            title={tr('Problems')}
            onClick={() => setComputer(panelOpen && panel === 'problems' ? { panelOpen: false } : { tab: 'problems' })}
          >
            <CircleX size={12} /> {checkErrors} <TriangleAlert size={12} /> {checkWarnings}
          </button>
          {testRun && testRun.status !== 'idle' && (
            <button
              className="wb-stat"
              aria-label={tr('Tests: {failed} failed, {passed} passed', { failed: testRun.counts.failed, passed: testRun.counts.passed })}
              title={tr('Testing')}
              onClick={() => setComputer({ side: 'testing' })}
            >
              <FlaskConical size={12} /> {testRun.status === 'running' ? '…' : `${testRun.counts.passed} ✓ ${testRun.counts.failed ? `${testRun.counts.failed} ✗` : ''}`}
            </button>
          )}
          {errors > 0 && (
            <button className="wb-stat" title={tr("Errors in the preview's console")} onClick={() => setComputer({ tab: 'browser' })}>
              <Globe size={12} /> {errors}
            </button>
          )}
          <button
            className="wb-stat"
            title={panelOpen && panel === 'terminal' ? tr('Hide the terminal') : tr('Show the terminal')}
            onClick={() => setComputer(panelOpen && panel === 'terminal' ? { panelOpen: false } : { tab: 'terminal' })}
          >
            <SquareTerminal size={12} />
          </button>
          <span className="spacer" />
          <DevControls projectId={project.id} />
        </footer>
      )}
      {quickOpen && project && <QuickOpen projectId={project.id} onClose={() => setQuickOpen(false)} />}
    </section>
  );
}
