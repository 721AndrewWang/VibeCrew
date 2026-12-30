import { Bot, Download, FileText, Paperclip, Route, Terminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { TraceStep, TraceUsage, TurnTrace } from '../../../shared/types';
import { api } from '../api';
import { fromServer, tr, trx } from '../i18n';
import { cx, fmtDuration, modelLabel } from '../utils';
import { Modal } from './ui';

const fmtK = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const fmtAt = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);

/** Every token the model read this call, cached or not. */
const readTokens = (u: TraceUsage) => u.input + u.cacheRead + u.cacheWrite;

/** The trajectory of one bot turn: each model call with its tokens, each tool result, what was sent. */
export function TraceDialog({ chatId, msgId, onClose }: { chatId: string; msgId: string; onClose: () => void }) {
  const [trace, setTrace] = useState<TurnTrace | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api
      .trace(chatId, msgId)
      .then(setTrace)
      .catch((e) => setError((e as Error).message));
  }, [chatId, msgId]);

  const body =
    !trace && !error ? (
      <div className="empty">
        <div className="spinner" />
      </div>
    ) : error ? (
      <div className="muted">{fromServer(error)}</div>
    ) : !trace?.available ? (
      <div className="muted">{fromServer((trace as { reason: string }).reason)}</div>
    ) : (
      <TraceBody trace={trace} />
    );

  return (
    <Modal
      title={tr('Turn trace')}
      icon={<Route size={18} />}
      onClose={onClose}
      wide
      footer={
        trace?.available ? (
          <>
            <span className="hint">{tr("From Claude Code's session log. Crew doesn't keep its own copy.")}</span>
            <span className="spacer" />
            <a className="btn sm" href={api.traceRawUrl(chatId, msgId)} download>
              <Download size={14} /> {tr('Download raw log (JSONL)')}
            </a>
          </>
        ) : undefined
      }
    >
      {body}
    </Modal>
  );
}

function TraceBody({ trace }: { trace: Extract<TurnTrace, { available: true }> }) {
  const t = trace.totals;
  const read = t.input + t.cacheRead + t.cacheWrite;
  const hit = read ? Math.round((t.cacheRead / read) * 100) : 0;
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="trace">
      <div className="trace-totals">
        <span>{trx(t.calls === 1 ? '{n} model call' : '{n} model calls', { n: <b>{t.calls}</b> })}</span>
        <span>{trx(t.tools === 1 ? '{n} tool call' : '{n} tool calls', { n: <b>{t.tools}</b> })}</span>
        <span>{trx('Read {tokens} (cache hit {hit}%)', { tokens: <b>{fmtK(read)}</b>, hit })}</span>
        <span>
          {t.thinking ? trx('Wrote {tokens} (thinking {thinking})', { tokens: <b>{fmtK(t.output)}</b>, thinking: fmtK(t.thinking) }) : trx('Wrote {tokens}', { tokens: <b>{fmtK(t.output)}</b> })}
        </span>
        <span>{tr('Took {duration}', { duration: fmtDuration(t.durationMs) })}</span>
      </div>
      <div className="trace-steps">
        {trace.steps.map((s, i) => (
          <TraceRow
            key={i}
            step={s}
            open={open === i}
            onToggle={() => setOpen(open === i ? null : i)}
            maxRead={Math.max(1, ...trace.steps.map((x) => (x.kind === 'model' ? readTokens(x.usage) : 0)))}
          />
        ))}
      </div>
    </div>
  );
}

function TraceRow({ step, open, onToggle, maxRead }: { step: TraceStep; open: boolean; onToggle: () => void; maxRead: number }) {
  const icon = step.kind === 'model' ? <Bot size={14} /> : step.kind === 'tool_result' ? <Terminal size={14} /> : step.kind === 'prompt' ? <FileText size={14} /> : <Paperclip size={14} />;
  let title = '';
  let detail: string | null = null;
  let bar = 0;
  if (step.kind === 'model') {
    const tools = step.blocks.filter((b) => b.type === 'tool_use').map((b) => (b.type === 'tool_use' ? b.name : ''));
    const kinds = tools.length ? tr('Called {tools}', { tools: tools.join(', ') }) : step.blocks.some((b) => b.type === 'text') ? tr('Reply') : tr('Thinking');
    title = `${modelLabel(step.model) || step.model}${step.effort ? ` · ${step.effort}` : ''}${step.sidechain ? ` · ${tr('subagent')}` : ''} · ${kinds}`;
    detail = step.blocks
      .map((b) => (b.type === 'thinking' ? `[${tr('Thinking')}]\n${b.text}` : b.type === 'tool_use' ? `[${b.name}]\n${b.input}` : b.text))
      .filter(Boolean)
      .join('\n\n');
    bar = readTokens(step.usage) / maxRead;
  } else if (step.kind === 'tool_result') {
    title = step.isError ? tr('Tool error') : tr('Tool result');
    detail = step.text;
  } else if (step.kind === 'prompt') {
    title = step.sidechain ? tr('Task given to the subagent') : tr('What Crew sent it');
    detail = step.text;
  } else {
    title = tr('Added by Claude Code: {type}', { type: step.type });
  }
  return (
    <div className={cx('trace-row', step.kind, step.kind === 'tool_result' && step.isError && 'error', open && 'open')}>
      <button className="trace-head" onClick={detail ? onToggle : undefined} disabled={!detail}>
        <span className="trace-at mono">{fmtAt(step.at)}</span>
        <span className="trace-icon">{icon}</span>
        <span className="trace-title">{title}</span>
        {step.kind === 'model' && (
          <span className="trace-tokens mono" title={tr('Read (cache hits) / written')}>
            {fmtK(readTokens(step.usage))}
            {step.usage.cacheRead ? ` (${Math.round((step.usage.cacheRead / readTokens(step.usage)) * 100)}%)` : ''} / {fmtK(step.usage.output)}
          </span>
        )}
        {'waitMs' in step && step.waitMs > 0 && <span className="trace-wait mono">{fmtAt(step.waitMs)}</span>}
      </button>
      {step.kind === 'model' && <div className="trace-bar" style={{ width: `${Math.max(2, bar * 100)}%` }} />}
      {open && detail && <pre className="trace-detail">{detail}</pre>}
    </div>
  );
}
