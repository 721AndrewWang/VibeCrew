import { ChevronRight, CircleAlert, CircleX, FileCode2, Info, Paperclip, Play, Square, SquareTerminal, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { notAFile } from '../../../../shared/defaults';
import type { Chat, CheckTool, Problem, ProblemFile, ProblemSeverity, Project } from '../../../../shared/types';
import { api } from '../../api';
import { fromServer, tr, trn } from '../../i18n';
import { addAttachment, applyCheckRun, attachmentId, openFileInEditor, toast, useStore } from '../../store';
import { cx } from '../../utils';
import { Glyph } from '../ui';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const TOOL_LABEL: Record<CheckTool, string> = { tsc: 'TypeScript', eslint: 'ESLint', ruff: 'Ruff', custom: tr('The check command') };
/** A key per group: two parts can each have a group with no file of the same name (class: x). */
const groupKeys = (keys: string[]) => {
  const seen = new Map<string, number>();
  return keys.map((k) => {
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n ? `${k}#${n}` : k;
  });
};

const RANK: Record<ProblemSeverity, number> = { error: 0, warning: 1, note: 2 };
const SEVERITY_LABEL: Record<ProblemSeverity, string> = { error: tr('error'), warning: tr('warning'), note: tr('note') };

function SeverityIcon({ severity }: { severity: ProblemSeverity }) {
  if (severity === 'error') return <CircleX size={14} className="p-icon error" aria-label={tr('Error')} />;
  if (severity === 'warning') return <TriangleAlert size={14} className="p-icon warning" aria-label={tr('Warning')} />;
  return <Info size={14} className="p-icon note" aria-label={tr('Note')} />;
}

/** The group's name as the user reads it: a file, or the checker that named none. */
const groupName = (f: ProblemFile) => (notAFile(f.file) ? tr('{tool} (no file)', { tool: TOOL_LABEL[f.tool] }) : f.file);

function ProblemRow({ chat, projectId, file, problem }: { chat: Chat; projectId: string; file: ProblemFile; problem: Problem }) {
  const [open, setOpen] = useState(false);
  const isFile = !notAFile(file.file);
  const first = problem.message.split('\n')[0];
  const attach = () => {
    addAttachment(chat.id, {
      kind: 'problem',
      id: attachmentId(),
      tool: file.tool,
      file: file.file,
      ...(isFile && problem.line && { line: problem.line }),
      ...(isFile && problem.line && problem.column && { column: problem.column }),
      severity: problem.severity,
      ...(problem.rule && { rule: problem.rule }),
      message: problem.message,
    });
    toast(tr('Problem attached'), `${groupName(file)}${problem.line ? `:${problem.line}` : ''} · ${problem.rule || SEVERITY_LABEL[problem.severity]}`, 'success');
  };
  return (
    <div className={cx('p-problem', problem.severity)}>
      <div className="p-problem-head">
        <button className="p-problem-main" onClick={() => setOpen(!open)} aria-expanded={open}>
          <ChevronRight size={12} className={cx('chev', open && 'open')} />
          <SeverityIcon severity={problem.severity} />
          <span className="p-message">{first}</span>
          {problem.rule && <span className="muted p-rule">{problem.rule}</span>}
          {problem.line !== undefined && (
            <span className="muted p-place">
              {problem.line}
              {problem.column ? `:${problem.column}` : ''}
            </span>
          )}
        </button>
      </div>
      {open && (
        <div className="t-failure">
          <pre className="t-message">{problem.message}</pre>
          {problem.source && <div className="muted">{tr('Found by {source}', { source: problem.source })}</div>}
          <div className="row">
            {isFile && problem.line && (
              <button className="btn sm" onClick={() => openFileInEditor(projectId, file.file, problem.line)}>
                <FileCode2 size={13} /> {tr('Go to line {line}', { line: problem.line })}
              </button>
            )}
            <button className="btn sm" onClick={attach}>
              <Paperclip size={13} /> {tr('Attach to message')}
            </button>
            {problem.ruleUrl && (
              <a className="btn sm ghost" href={problem.ruleUrl} target="_blank" rel="noreferrer">
                {problem.rule ? tr('About {rule}', { rule: problem.rule }) : tr('About this rule')}
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function FileGroup({ chat, projectId, file }: { chat: Chat; projectId: string; file: ProblemFile }) {
  const worst = file.problems.reduce<ProblemSeverity>((w, p) => (RANK[p.severity] < RANK[w] ? p.severity : w), 'note');
  const [open, setOpen] = useState(worst === 'error');
  const problems = useMemo(() => [...file.problems].sort((a, b) => RANK[a.severity] - RANK[b.severity] || (a.line ?? 0) - (b.line ?? 0)), [file.problems]);
  const isFile = !notAFile(file.file);
  return (
    <div className="t-file">
      <div className="t-file-head">
        <button className="t-file-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
          <ChevronRight size={12} className={cx('chev', open && 'open')} />
          <SeverityIcon severity={worst} />
          <span className="fpath" title={groupName(file)}>
            {groupName(file)}
          </span>
          <span className="muted t-count">{file.problems.length}</span>
        </button>
        {isFile && (
          <button className="icon-btn sm" title={tr('Open {file}', { file: file.file })} onClick={() => openFileInEditor(projectId, file.file)}>
            <FileCode2 size={13} />
          </button>
        )}
      </div>
      {open && (
        <div className="t-tests">
          {problems.map((p) => (
            <ProblemRow key={p.id} chat={chat} projectId={projectId} file={file} problem={p} />
          ))}
        </div>
      )}
    </div>
  );
}

export function ProblemsTab({ chat, project, active }: { chat: Chat; project: Project; active: boolean }) {
  const run = useStore((s) => s.checks[project.id]);
  const log = useStore((s) => s.checkLogs[project.id] || '');
  const [showLog, setShowLog] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const running = run?.status === 'running';

  const logLoaded = useRef(false);
  // As the Tests tab: the last run when shown (and the checkers again), events after that, the output once.
  useEffect(() => {
    if (!active) return;
    api
      .checks(project.id)
      .then(({ run: r }) => {
        setLoadError('');
        applyCheckRun(r, 'fetch');
      })
      .catch((e) => setLoadError((e as Error).message));
    if (logLoaded.current) return;
    logLoaded.current = true;
    api
      .checkLog(project.id)
      .then(({ logs }) => useStore.setState((s) => (logs.length > (s.checkLogs[project.id]?.length ?? 0) ? { checkLogs: { ...s.checkLogs, [project.id]: logs } } : {})))
      .catch(() => {});
  }, [active, project.id]);

  const start = async () => {
    setBusy(true);
    try {
      const { run: r } = await api.runChecks(project.id);
      applyCheckRun(r, 'start');
    } catch (e) {
      toast(tr("Couldn't run the checks"), (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const stop = () => api.stopChecks(project.id).catch((e) => toast(tr("Couldn't stop the checks"), e.message, 'error'));

  // Files with errors first, then by name; a group with no file last.
  const files = useMemo(() => {
    const worst = (f: ProblemFile) => Math.min(...f.problems.map((p) => RANK[p.severity]));
    return [...(run?.results || [])].sort((a, b) => Number(notAFile(a.file)) - Number(notAFile(b.file)) || worst(a) - worst(b) || a.file.localeCompare(b.file));
  }, [run?.results]);
  const plainLog = useMemo(() => log.replace(ANSI, '').replace(/\r\n?/g, '\n'), [log]);
  const keys = useMemo(() => groupKeys(files.map((f) => `${f.tool}:${f.file}`)), [files]);

  if (!run) return <div className="empty">{loadError ? <p>{tr("Couldn't load the problems: {error}", { error: fromServer(loadError) })}</p> : active && <span className="spinner" />}</div>;
  if (!run.tools.length && run.status === 'idle')
    return (
      <div className="empty">
        <div className="big">
          <Glyph emoji="🔎" size={26} />
        </div>
        <h3>{tr('No checkers to run yet')}</h3>
        <p>
          {tr(
            "Crew runs the TypeScript compiler, ESLint and Ruff when the project, or one of its folders with its own package.json or pyproject.toml, uses them. For other checkers, set the project's check command and the SARIF file it writes, in the project's settings.",
          )}
        </p>
      </div>
    );

  const c = run.counts;
  const tools = (run.targets ?? run.tools.map((tool) => ({ tool, dir: '' }))).map((t) => (t.dir ? tr('{tool} in {dir}', { tool: TOOL_LABEL[t.tool], dir: t.dir }) : TOOL_LABEL[t.tool])).join(', ');
  const found = [c.errors && trn(c.errors, '1 error', '{n} errors'), c.warnings && trn(c.warnings, '1 warning', '{n} warnings'), c.notes && trn(c.notes, '1 note', '{n} notes')]
    .filter(Boolean)
    .join(' · ');
  const summary =
    run.status === 'idle'
      ? tr('{tools} · not run yet', { tools })
      : [
          !running && run.by && tr('Run by {by}', { by: run.by }),
          found || (!running && tr('No problems')),
          run.finishedAt && run.startedAt && `${((run.finishedAt - run.startedAt) / 1000).toFixed(1)} s`,
        ]
          .filter(Boolean)
          .join(' · ');
  return (
    <div className="tests problems">
      <div className="tests-bar">
        {running ? (
          <button className="btn sm" onClick={stop}>
            <Square size={12} /> {tr('Stop')}
          </button>
        ) : (
          <button className="btn sm primary" disabled={busy} onClick={start}>
            <Play size={13} /> {tr('Run checks')}
          </button>
        )}
        <span className={cx('tests-status', run.status === 'problems' ? (c.errors ? 'failed' : 'warned') : run.status === 'clean' ? 'passed' : run.status)}>
          {running && <span className="spinner tiny" />}
          {running ? `${run.by ? tr('{by} is checking…', { by: run.by }) : tr('Checking…')} ${found}` : run.status === 'stopped' ? `${tr('Stopped')} · ${summary}` : summary}
        </span>
        <span className="spacer" />
        <button className={cx('icon-btn sm', showLog && 'on')} title={showLog ? tr('Show problems') : tr('Show output')} aria-pressed={showLog} onClick={() => setShowLog(!showLog)}>
          <SquareTerminal size={14} />
        </button>
      </div>
      {run.error && (
        <div className="ws-alert" role="alert">
          {fromServer(run.error)}
          {!showLog && (
            <div className="row">
              <button className="btn sm" onClick={() => setShowLog(true)}>
                {tr('Show output')}
              </button>
            </div>
          )}
        </div>
      )}
      {showLog ? (
        <pre className="tests-log">{plainLog || tr('No output yet.')}</pre>
      ) : (
        <div className="tests-list">
          {!files.length && run.status === 'clean' && <div className="muted pad">{tr('{tools} found no problems.', { tools })}</div>}
          {!files.length && run.status === 'idle' && (
            <div className="muted pad">
              <CircleAlert size={13} /> {tr('Run the checks to list type errors and lint problems by file. Click one to see it, go to its line, or attach it to a message for a bot to fix.')}
            </div>
          )}
          {files.map((f, i) => (
            <FileGroup key={keys[i]} chat={chat} projectId={project.id} file={f} />
          ))}
        </div>
      )}
    </div>
  );
}
