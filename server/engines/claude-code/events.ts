// Claude Code's SDK messages as Crew's turn events (ADR 111). One mapper per turn: it remembers which
// model calls streamed, so their complete messages don't add the same text twice.
import type { TurnTokens } from '../../../shared/types';
import type { TurnEvent, TurnResult } from '../types';
import type { SDKMessage, SDKResultMessage } from './sdk';

const TOOL_BLOCKS = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use']);

export class ClaudeEvents {
  private streamedIds = new Set<string>();

  events(message: unknown): TurnEvent[] {
    const m = message as SDKMessage;
    const out: TurnEvent[] = [];
    switch (m.type) {
      case 'stream_event': {
        // A subagent's stream is not shown as it streams; its complete messages are.
        if (m.parent_tool_use_id) return out;
        const ev = m.event as any;
        if (ev.type === 'message_start') {
          if (ev.message?.id) this.streamedIds.add(ev.message.id);
          out.push({ t: 'step', ...(ev.message?.id ? { id: ev.message.id } : {}) });
        } else if (ev.type === 'content_block_start') {
          const b = ev.content_block;
          if (b.type === 'text') out.push({ t: 'block', index: ev.index, kind: 'text', text: b.text || '' });
          else if (b.type === 'thinking') out.push({ t: 'block', index: ev.index, kind: 'thinking', text: b.thinking || '' });
          else if (TOOL_BLOCKS.has(b.type)) out.push({ t: 'block_tool', index: ev.index, id: b.id, name: b.name });
        } else if (ev.type === 'content_block_delta') {
          const d = ev.delta;
          if (d.type === 'text_delta') out.push({ t: 'delta', index: ev.index, text: d.text });
          else if (d.type === 'thinking_delta') out.push({ t: 'delta', index: ev.index, text: d.thinking });
          else if (d.type === 'input_json_delta') out.push({ t: 'input', index: ev.index, json: d.partial_json });
        } else if (ev.type === 'content_block_stop') out.push({ t: 'block_end', index: ev.index });
        return out;
      }
      case 'assistant': {
        const nested = m.parent_tool_use_id;
        const content = (m.message?.content || []) as any[];
        const streamed = !!m.message?.id && this.streamedIds.has(m.message.id);
        for (const b of content) {
          if (TOOL_BLOCKS.has(b.type)) out.push({ t: 'tool_call', id: b.id, name: b.name, input: b.input, parent: nested });
          else if (!streamed && !nested && b.type === 'text' && b.text?.trim()) out.push({ t: 'text', text: b.text });
        }
        if (m.error) out.push({ t: 'error', code: m.error });
        return out;
      }
      case 'user': {
        const content = m.message?.content;
        if (!Array.isArray(content)) return out;
        for (const b of content as any[]) {
          if (b?.type === 'tool_result') out.push({ t: 'tool_result', id: b.tool_use_id, isError: !!b.is_error, content: b.content });
        }
        out.push({ t: 'results_end' });
        return out;
      }
      case 'system': {
        const sub = (m as any).subtype;
        if (sub === 'status' && (m as any).status === 'compacting') out.push({ t: 'status', status: 'compacting' });
        return out;
      }
      case 'tool_progress':
        out.push({ t: 'tool_progress', name: m.tool_name, seconds: m.elapsed_time_seconds });
        return out;
      default:
        return out;
    }
  }

  result(message: unknown): TurnResult {
    const r = message as SDKResultMessage;
    const text = r.subtype === 'success' ? (r as { result?: unknown }).result : undefined;
    return {
      ok: !r.is_error && r.subtype === 'success',
      kind: r.subtype === 'success' ? 'success' : r.subtype === 'error_max_turns' ? 'max_turns' : 'error',
      ...(typeof text === 'string' && text ? { text } : {}),
      sessionCostUsd: r.total_cost_usd,
      sessionTokens: sumTokens(r.modelUsage),
      durationMs: r.duration_ms,
      numTurns: r.num_turns,
      model: mainModel(r.modelUsage),
    };
  }
}

function sumTokens(usage: SDKResultMessage['modelUsage'] | undefined): TurnTokens {
  const t: TurnTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const u of Object.values(usage || {})) {
    t.input += u.inputTokens || 0;
    t.cacheRead += u.cacheReadInputTokens || 0;
    t.cacheWrite += u.cacheCreationInputTokens || 0;
    t.output += u.outputTokens || 0;
  }
  return t;
}

/** The model that produced most of a turn's output. */
function mainModel(usage: Record<string, { outputTokens?: number }> | undefined): string | undefined {
  const entries = Object.entries(usage || {});
  if (!entries.length) return undefined;
  return entries.reduce((a, b) => ((b[1].outputTokens || 0) > (a[1].outputTokens || 0) ? b : a))[0];
}
