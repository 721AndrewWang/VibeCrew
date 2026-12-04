import { ChevronRight, CircleCheck, CircleSlash, CircleX, FileCode2, FlaskConical, Paperclip, Play, RotateCw, Square, SquareTerminal } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { notAFile } from '../../../../shared/defaults';
import type { Chat, Project, TestCaseResult, TestFileResult, TestFrame, TestRunState, TestStatus } from '../../../../shared/types';
import { api } from '../../api';
import { addAttachment, applyTestRun, attachmentId, openFileInEditor, toast, useStore } from '../../store';
import { cx } from '../../utils';
import { Glyph } from '../ui';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const RUNNER_LABEL = { vitest: 'Vitest', playwright: 'Playwright', pytest: 'pytest', bun: 'bun test', custom: 'The test command' } as const;
/** "Vitest", or "bun test in frontend" for a part's runner. */
const runnerNames = (run: TestRunState) => (run.targets ?? run.runners.map((runner) => ({ runner, dir: '' }))).map((t) => `${RUNNER_LABEL[t.runner]}${t.dir ? ` in ${t.dir}` : ''}`);
// A group named after a class or suite (a report that named no file Crew found) is not a file to run;
// nor is anything the project's own command ran, which runs every test.
const runnable = (f: TestFileResult) => f.runner !== 'custom' && !notAFile(f.file);
/** A key per group: two parts can each have a group with no file of the same name (class: x). */
const groupKeys = (keys: string[]) => {
  const seen = new Map<string, number>();
  return keys.map((k) => {
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n ? `${k}#${n}` : k;
  });
};

const ORDER: Record<TestStatus, number> = { failed: 0, passed: 1, skipped: 2 };

function StatusIcon({ status }: { status: TestStatus }) {
  if (status === 'failed') return <CircleX size={14} className="t-icon failed" aria-label="Failed" />;
  if (status === 'skipped') return <CircleSlash size={14} className="t-icon skipped" aria-label="Skipped" />;
  return <CircleCheck size={14} className="t-icon passed" aria-label="Passed" />;
}

const seconds = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

function Frames({ projectId, frames }: { projectId: string; frames?: TestFrame[] }) {
  if (!frames?.length) return null;
  return (
    <div className="t-frames">
      {frames.map((f, i) => (
        <button key={`${f.file}:${f.line}:${i}`} className="t-frame" title={`Open ${f.file} at line ${f.line}`} onClick={() => openFileInEditor(projectId, f.file, f.line)}>
          {f.file}:{f.line}
        </button>
      ))}
    </div>
  );
}

/** A failure's message and stack, its frames to click, and a button that hands it to the chat. */
function Failure({ projectId, message, stack, frames, onAttach }: { projectId: string; message?: string; stack?: string; frames?: TestFrame[]; onAttach: () => void }) {
  const [full, setFull] = useState(false);
  return (
    <div className="t-failure">
      <pre className="t-message">{message || 'No message.'}</pre>
      <Frames projectId={projectId} frames={frames} />
      {stack && full && <pre className="t-stack">{stack}</pre>}
      <div className="row">
        <button className="btn sm" onClick={onAttach}>
          <Paperclip size={13} /> Attach to message
        </button>
        {stack && (
          <button className="btn sm ghost" onClick={() => setFull(!full)}>
            {full ? 'Hide stack' : 'Show stack'}
          </button>
        )}
      </div>
    </div>
  );
}

function TestRow({ chat, projectId, file, test }: { chat: Chat; projectId: string; file: TestFileResult; test: TestCaseResult }) {
  const [open, setOpen] = useState(false);
  const failed = test.status === 'failed';
  const attach = () => {
    addAttachment(chat.id, {
      kind: 'test',
      id: attachmentId(),
      runner: file.runner,
      file: file.file,
      titles: test.name,
      ...(test.line && { line: test.line }),
      message: test.message || '',
      ...(test.stack && { stack: test.stack }),
    });
    toast('Test attached', `${file.file} · ${test.name.join(' › ')}`, 'success');
  };
  return (
    <div className={cx('t-test', test.status)}>
      <button
        className="t-test-head"
        disabled={!failed && !test.line}
        title={failed ? undefined : test.line ? `Open ${file.file} at line ${test.line}` : undefined}
        onClick={() => (failed ? setOpen(!open) : test.line && openFileInEditor(projectId, file.file, test.line))}
        aria-expanded={failed ? open : undefined}
      >
        {failed ? <ChevronRight size={12} className={cx('chev', open && 'open')} /> : <span className="chev-space" />}
        <StatusIcon status={test.status} />
        <span className="t-name">{test.name.join(' › ')}</span>
        {test.durationMs !== undefined && <span className="muted t-time">{seconds(test.durationMs)}</span>}
      </button>
      {failed && open && <Failure projectId={projectId} message={test.message} stack={test.stack} frames={test.frames} onAttach={attach} />}
    </div>
  );
}

function FileGroup({ chat, projectId, file, running, onRun }: { chat: Chat; projectId: string; file: TestFileResult; running: boolean; onRun?: () => void }) {
  const [open, setOpen] = useState(file.status === 'failed');
  const failed = file.tests.filter((t) => t.status === 'failed').length + (file.message !== undefined ? 1 : 0);
  const tests = useMemo(() => [...file.tests].sort((a, b) => ORDER[a.status] - ORDER[b.status]), [file.tests]);
  const attachFile = () => {
    addAttachment(chat.id, { kind: 'test', id: attachmentId(), runner: file.runner, file: file.file, titles: ['(the file did not load)'], message: file.message || '' });
    toast('Test attached', `${file.file} did not load`, 'success');
  };
  return (
    <div className={cx('t-file', file.status)}>
      <div className="t-file-head">
        <button className="t-file-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
          <ChevronRight size={12} className={cx('chev', open && 'open')} />
          <StatusIcon status={file.status} />
          <span className="fpath" title={file.file}>
            {file.file}
          </span>
          <span className="muted t-count">{failed ? `${failed} failed` : `${file.tests.length} test${file.tests.length === 1 ? '' : 's'}`}</span>
        </button>
        {!notAFile(file.file) && (
          <button className="icon-btn sm" title={`Open ${file.file}`} onClick={() => openFileInEditor(projectId, file.file)}>
            <FileCode2 size={13} />
          </button>
        )}
        {onRun && (
          <button className="icon-btn sm" title={`Run ${file.file} again`} disabled={running} onClick={onRun}>
            <Play size={13} />
          </button>
        )}
      </div>
      {open && (
        <div className="t-tests">
          {file.message !== undefined && <Failure projectId={projectId} message={file.message} frames={file.frames} onAttach={attachFile} />}
          {tests.map((t) => (
            <TestRow key={t.id} chat={chat} projectId={projectId} file={file} test={t} />
          ))}
        </div>
      )}
    </div>
  );
}

export function TestsTab({ chat, project, active }: { chat: Chat; project: Project; active: boolean }) {
  const run = useStore((s) => s.tests[project.id]);
  const log = useStore((s) => s.testLogs[project.id] || '');
  const [showLog, setShowLog] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const running = run?.status === 'running';

  const logLoaded = useRef(false);
  // Load the last run when the tab is shown (and the runners again: package.json may have changed).
  // Events keep it live after that. The output is fetched once: events may have brought only its tail
  // (they come while the tab is closed, or the page was reloaded mid-run), so the longer one wins.
  useEffect(() => {
    if (!active) return;
    api
      .tests(project.id)
      .then(({ run: r }) => {
        setLoadError('');
        applyTestRun(r, 'fetch');
      })
      .catch((e) => setLoadError((e as Error).message));
    if (logLoaded.current) return;
    logLoaded.current = true;
    api
      .testLog(project.id)
      .then(({ logs }) => useStore.setState((s) => (logs.length > (s.testLogs[project.id]?.length ?? 0) ? { testLogs: { ...s.testLogs, [project.id]: logs } } : {})))
      .catch(() => {});
  }, [active, project.id]);

  const start = async (files?: string[]) => {
    setBusy(true);
    try {
      const { run: r } = await api.runTests(project.id, files);
      applyTestRun(r, 'start');
    } catch (e) {
      toast("Couldn't run the tests", (e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const stop = () => api.stopTests(project.id).catch((e) => toast("Couldn't stop the tests", e.message, 'error'));

  const files = useMemo(() => [...(run?.results || [])].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.file.localeCompare(b.file)), [run?.results]);
  // The project's own test command runs every test: its files can't be run by themselves.
  const failedFiles = files.filter((f) => f.status === 'failed' && runnable(f)).map((f) => f.file);
  const plainLog = useMemo(() => log.replace(ANSI, '').replace(/\r\n?/g, '\n'), [log]);
  const keys = useMemo(() => groupKeys(files.map((f) => `${f.runner}:${f.file}`)), [files]);

  if (!run) return <div className="empty">{loadError ? <p>Couldn't load the test results: {loadError}</p> : active && <span className="spinner" />}</div>;
  if (!run.runners.length && run.status === 'idle')
    return (
      <div className="empty">
        <div className="big">
          <Glyph emoji="🧪" size={26} />
        </div>
        <h3>No tests to run yet</h3>
        <p>
          Crew runs the Vitest, Playwright, bun test and pytest tests it finds in the project and in its folders that have their own package.json or pyproject.toml. For other languages, set the
          project's test command and the JUnit XML or CTRF file it writes, in the project's settings.
        </p>
      </div>
    );

  const c = run.counts;
  // A run of some files only says so, so it isn't read as the whole suite passing.
  const part = run.scope && `Ran ${run.scope.length} file${run.scope.length === 1 ? '' : 's'}`;
  const summary =
    run.status === 'idle'
      ? `${runnerNames(run).join(', ')} · not run yet`
      : [
          !running && run.by && `Run by ${run.by}`,
          !running && part,
          c.failed && `${c.failed} failed`,
          `${c.passed} passed`,
          c.skipped && `${c.skipped} skipped`,
          run.finishedAt && run.startedAt && seconds(run.finishedAt - run.startedAt),
        ]
          .filter(Boolean)
          .join(' · ');
  return (
    <div className="tests">
      <div className="tests-bar">
        {running ? (
          <button className="btn sm" onClick={stop}>
            <Square size={12} /> Stop
          </button>
        ) : (
          <button className="btn sm primary" disabled={busy} onClick={() => start()}>
            <Play size={13} /> Run all
          </button>
        )}
        {!running && failedFiles.length > 0 && (
          <button className="btn sm" disabled={busy} onClick={() => start(failedFiles)} title={failedFiles.join('\n')}>
            <RotateCw size={13} /> Run failed files
          </button>
        )}
        <span className={cx('tests-status', run.status)}>
          {running && <span className="spinner tiny" />}
          {running
            ? `${run.by ? `${run.by} is running` : 'Running'}${run.scope ? ` ${run.scope.length} file${run.scope.length === 1 ? '' : 's'}` : ''}… ${c.failed + c.passed ? summary : ''}`
            : run.status === 'stopped'
              ? `Stopped · ${summary}`
              : summary}
        </span>
        <span className="spacer" />
        <button className={cx('icon-btn sm', showLog && 'on')} title={showLog ? 'Show results' : 'Show output'} aria-pressed={showLog} onClick={() => setShowLog(!showLog)}>
          <SquareTerminal size={14} />
        </button>
      </div>
      {run.error && (
        <div className="ws-alert" role="alert">
          {run.error}
          {!showLog && (
            <div className="row">
              <button className="btn sm" onClick={() => setShowLog(true)}>
                Show output
              </button>
            </div>
          )}
        </div>
      )}
      {showLog ? (
        <pre className="tests-log">{plainLog || 'No output yet.'}</pre>
      ) : (
        <div className="tests-list">
          {!files.length && !running && run.status !== 'idle' && !run.error && <div className="muted pad">The run found no tests.</div>}
          {!files.length && run.status === 'idle' && (
            <div className="muted pad">
              <FlaskConical size={13} /> Run the tests to see which pass and which fail. Click a failure to see why, and attach it to a message for a bot to fix.
            </div>
          )}
          {files.map((f, i) => (
            <FileGroup key={keys[i]} chat={chat} projectId={project.id} file={f} running={running || busy} onRun={runnable(f) ? () => start([f.file]) : undefined} />
          ))}
        </div>
      )}
    </div>
  );
}
