import { Paperclip, Play, Send } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { type ApiExchange, HTTP_PART, METHODS, parseHeaders, requestText, responseText } from '../../../../shared/http';
import type { Chat, Project } from '../../../../shared/types';
import { api } from '../../api';
import { fromServer, tr } from '../../i18n';
import { addAttachment, attachmentId, toast, useStore } from '../../store';
import { cx } from '../../utils';
import { Glyph } from '../ui';
import { ServerErrorItem } from './TerminalTab';

interface Draft {
  method: string;
  path: string;
  headers: string;
  body: string;
}

const HISTORY = 20;
const historyKey = (projectId: string) => `vc-api-${projectId}`;

function loadHistory(projectId: string): Draft[] {
  try {
    const list = JSON.parse(localStorage.getItem(historyKey(projectId)) || '[]');
    return Array.isArray(list) ? list.filter((d) => d && typeof d.path === 'string').slice(0, HISTORY) : [];
  } catch {
    return [];
  }
}

/** JSON indented for reading; anything else as it came. */
function pretty(body: string): string {
  const t = body.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return body;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return body;
  }
}

const statusClass = (s: number) => (s < 300 ? 'ok' : s < 400 ? 'redirect' : 'bad');

export function ApiTab({ chat, project }: { chat: Chat; project: Project }) {
  const ds = useStore((s) => s.devServers[project.id]);
  const [draft, setDraft] = useState<Draft>({ method: 'GET', path: '/', headers: '', body: '' });
  const [history, setHistory] = useState<Draft[]>(() => loadHistory(project.id));
  const [result, setResult] = useState<ApiExchange | null>(null);
  const [sending, setSending] = useState(false);
  const [view, setView] = useState<'body' | 'headers'>('body');
  const status = ds?.status || 'stopped';
  const running = status === 'running' && !!ds?.url;
  // A path goes to the server's origin, whatever path its own address has (Vite's base, say).
  const base = useMemo(() => {
    try {
      return ds?.url ? new URL(ds.url).origin : '';
    } catch {
      return '';
    }
  }, [ds?.url]);
  const hasBody = draft.method !== 'GET' && draft.method !== 'HEAD';

  useEffect(() => {
    try {
      localStorage.setItem(historyKey(project.id), JSON.stringify(history));
    } catch {
      /* private window */
    }
  }, [history, project.id]);

  const send = async () => {
    if (sending) return;
    setSending(true);
    try {
      const r = await api.sendRequest(project.id, { method: draft.method, path: draft.path.trim(), headers: parseHeaders(draft.headers), ...(hasBody && draft.body && { body: draft.body }) });
      setResult(r);
      setView('body');
      // As sent: a GET keeps no body left over from a POST.
      const sent: Draft = { ...draft, path: draft.path.trim(), body: hasBody ? draft.body : '' };
      setHistory((h) => [sent, ...h.filter((d) => !(d.method === sent.method && d.path === sent.path && d.body === sent.body && d.headers === sent.headers))].slice(0, HISTORY));
    } catch (e) {
      toast(tr("Couldn't send the request"), (e as Error).message, 'error');
    } finally {
      setSending(false);
    }
  };

  const attach = () => {
    if (!result) return;
    // Cut here as the server would: a draft is kept in the browser's storage, which a megabyte would fill.
    const request = requestText(result.request);
    const response = result.response ? responseText(result.response) : `(no response: ${result.error ?? 'unknown'})`;
    const serverErrors = result.errors.map((e) => e.text).join('\n\n');
    const cut = [request, response, serverErrors].some((t) => t.length > HTTP_PART);
    addAttachment(chat.id, {
      kind: 'http',
      id: attachmentId(),
      method: result.request.method,
      path: result.request.path,
      ...(result.response && { status: result.response.status }),
      request: request.slice(0, HTTP_PART),
      response: response.slice(0, HTTP_PART),
      ...(serverErrors && { serverErrors: serverErrors.slice(0, HTTP_PART) }),
      ...(cut && { cut }),
    });
    toast(tr('Request attached'), `${result.request.method} ${result.request.path}`, 'success');
  };

  const body = useMemo(() => (result?.response ? pretty(result.response.body) : ''), [result]);

  if (!project.devDetected)
    return (
      <div className="empty api-tab">
        <div className="big">
          <Glyph emoji="🔌" size={26} />
        </div>
        <h3>{tr('No dev server to send requests to')}</h3>
        <p>{tr('This project has no dev command, so there is no API to call. Projects with a server (a dev script in package.json) can be tried here.')}</p>
      </div>
    );

  return (
    <div className="api-tab">
      <form
        className="api-bar"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <select aria-label={tr('Method')} value={draft.method} onChange={(e) => setDraft({ ...draft, method: e.target.value })}>
          {METHODS.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <span className="api-base" title={tr('The dev server')}>
          {running ? base : ''}
        </span>
        <input aria-label={tr('Path')} value={draft.path} spellCheck={false} placeholder="/api/…" onChange={(e) => setDraft({ ...draft, path: e.target.value })} />
        <button className="btn sm primary" type="submit" aria-label={tr('Send request')} disabled={!running || sending || !draft.path.startsWith('/')}>
          {sending ? <span className="spinner tiny" /> : <Send size={13} />} {tr('Send')}
        </button>
      </form>
      {(status === 'installing' || status === 'starting') && (
        <div className="muted pad">
          <span className="spinner tiny" /> {status === 'installing' ? tr('The dev server is installing its dependencies…') : tr('The dev server is starting…')}
        </div>
      )}
      {(status === 'stopped' || status === 'error' || (status === 'running' && !ds?.url)) && (
        <div className="ws-alert">
          {status === 'error'
            ? ds?.error
              ? tr('The dev server stopped with an error: {error}.', { error: fromServer(ds.error) })
              : tr('The dev server stopped with an error.')
            : status === 'running'
              ? tr("The dev server is running, but Crew didn't see its address; type it in the Browser tab's address bar.")
              : tr('The dev server is not running, so there is nothing to send requests to.')}
          {status !== 'running' && (
            <div className="row">
              <button className="btn sm" onClick={() => api.dev(project.id, 'start').catch((e) => toast(tr("Couldn't start the dev server"), e.message, 'error'))}>
                <Play size={13} /> {tr('Start it')}
              </button>
            </div>
          )}
        </div>
      )}
      <div className="api-request">
        <label>
          <span>{tr('Headers')}</span>
          <textarea
            aria-label={tr('Headers')}
            rows={2}
            spellCheck={false}
            placeholder="Content-Type: application/json"
            value={draft.headers}
            onChange={(e) => setDraft({ ...draft, headers: e.target.value })}
          />
        </label>
        {hasBody && (
          <label>
            <span>{tr('Body')}</span>
            <textarea aria-label={tr('Body')} rows={4} spellCheck={false} placeholder='{"name": "…"}' value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
          </label>
        )}
      </div>
      <div className="api-result">
        {result ? (
          <>
            <div className="api-result-head">
              {result.response ? (
                <span className={cx('api-status', statusClass(result.response.status))}>
                  {result.response.status}
                  {result.response.statusText ? ` ${result.response.statusText}` : ''}
                </span>
              ) : (
                <span className="api-status bad">{tr('No response')}</span>
              )}
              {result.response && <span className="muted">{tr('{ms} ms · {size} bytes', { ms: result.response.ms, size: result.response.size })}</span>}
              <span className="spacer" />
              {result.response && (
                <div className="segmented" role="group" aria-label={tr('Show')}>
                  <button className={cx(view === 'body' && 'on')} aria-pressed={view === 'body'} onClick={() => setView('body')}>
                    {tr('Body')}
                  </button>
                  <button className={cx(view === 'headers' && 'on')} aria-pressed={view === 'headers'} onClick={() => setView('headers')}>
                    {tr('Headers')}
                  </button>
                </div>
              )}
              <button className="btn sm" onClick={attach}>
                <Paperclip size={13} /> {tr('Attach to message')}
              </button>
            </div>
            {result.error && <div className="dev-error">{fromServer(result.error)}</div>}
            {result.response && (
              <pre className="api-body">
                {view === 'body' ? body || tr('(empty body)') : result.response.headers.map(([k, v]) => `${k}: ${v}`).join('\n')}
                {view === 'body' && result.response.truncated ? `\n${tr('(cut after {size} bytes)', { size: result.response.size })}` : ''}
              </pre>
            )}
            {result.errors.length > 0 && (
              <div className="api-errors">
                <div className="section-title">{tr('Server errors while it ran')}</div>
                {result.errors.map((e) => (
                  <ServerErrorItem key={e.id} chat={chat} project={project} error={e} />
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="muted pad">{tr('Send a request to see what the dev server answers, and any errors it prints while it does.')}</div>
        )}
      </div>
      {history.length > 0 && (
        <div className="api-history">
          <div className="section-title">{tr('Recent')}</div>
          {history.map((d, i) => (
            <button key={`${d.method} ${d.path} ${i}`} className="api-history-item" onClick={() => setDraft(d)} title={d.body || undefined}>
              <span className="api-method">{d.method}</span> {d.path}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
