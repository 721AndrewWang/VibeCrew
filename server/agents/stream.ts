import type { ChatMessage, MessagePart, ToolPart } from '../../shared/types';
import { bus } from '../bus';
import type { TurnEvent, TurnResult } from '../engines/types';
import { saveUpload } from '../uploads';

const MAX_RESULT = 6000;

const ERROR_TEXT: Record<string, string> = {
  authentication_failed: 'Claude Code is not logged in, or the login has expired. Run `claude auth login` in a terminal, or switch to an API key in Settings.',
  oauth_org_not_allowed: "Your account's organization doesn't allow this login method. Switch to an API key in Settings.",
  billing_error: 'There is a problem with your balance or subscription. Please check your Claude account.',
  rate_limit: 'Hit a usage limit. Please try again later.',
  overloaded: 'The model service is busy. Please try again later.',
  model_not_found: 'The configured model was not found. Pick a different model in the bot settings.',
  invalid_request: 'Invalid request (the model name or a parameter may not be supported).',
  max_output_tokens: 'The reply was too long and got cut off.',
};

function toolResultText(content: unknown): { text: string; images: { data: string; mime: string }[] } {
  const images: { data: string; mime: string }[] = [];
  if (typeof content === 'string') return { text: content, images };
  if (!Array.isArray(content)) return { text: content == null ? '' : JSON.stringify(content), images };
  const texts: string[] = [];
  for (const c of content) {
    if (c?.type === 'text') texts.push(c.text);
    else if (c?.type === 'image' && c.source?.type === 'base64') images.push({ data: c.source.data, mime: c.source.media_type || 'image/png' });
  }
  return { text: texts.join('\n'), images };
}

/**
 * Turns the SDK's message stream for one bot turn into chat message parts and pushes
 * incremental updates to the browsers.
 */
export class TurnStream {
  private blockToPart = new Map<number, number>();
  private jsonBuf = new Map<number, string>();
  errorCode: string | null = null;
  stopped = false;

  constructor(
    readonly msg: ChatMessage,
    private onActivity: (state: 'thinking' | 'tool', detail?: string) => void,
    /** Called after every change to the message, so progress can be saved while the turn runs. */
    private onProgress: () => void = () => {},
  ) {
    msg.parts = msg.parts || [];
  }

  get parts(): MessagePart[] {
    return this.msg.parts!;
  }

  addPart(part: MessagePart): number {
    this.parts.push(part);
    const index = this.parts.length - 1;
    bus.emit({ t: 'msg_part', chatId: this.msg.chatId, id: this.msg.id, index, part });
    this.onProgress();
    return index;
  }

  updatePart(part: MessagePart) {
    const index = this.parts.indexOf(part);
    if (index >= 0) bus.emit({ t: 'msg_part', chatId: this.msg.chatId, id: this.msg.id, index, part });
    this.onProgress();
  }

  private appendText(index: number, delta: string) {
    const p = this.parts[index];
    if (!p || (p.type !== 'text' && p.type !== 'thinking')) return;
    p.text += delta;
    bus.emit({ t: 'msg_text', chatId: this.msg.chatId, id: this.msg.id, index, delta });
    this.onProgress();
  }

  private toolPart(id: string): ToolPart | undefined {
    return this.parts.find((p): p is ToolPart => p.type === 'tool' && p.id === id);
  }

  /** One of the turn's events (ADR 111: every engine's stream arrives as these). */
  handle(e: TurnEvent) {
    switch (e.t) {
      case 'step':
        this.blockToPart.clear();
        this.jsonBuf.clear();
        this.onActivity('thinking');
        return;
      case 'block':
        this.blockToPart.set(e.index, this.addPart({ type: e.kind, text: e.text }));
        return;
      case 'block_tool':
        this.blockToPart.set(e.index, this.addPart({ type: 'tool', id: e.id, name: e.name, input: {}, status: 'running', startedAt: Date.now() }));
        this.jsonBuf.set(e.index, '');
        this.onActivity('tool', e.name);
        return;
      case 'delta': {
        const idx = this.blockToPart.get(e.index);
        if (idx !== undefined) this.appendText(idx, e.text);
        return;
      }
      case 'input':
        if (this.blockToPart.has(e.index)) this.jsonBuf.set(e.index, (this.jsonBuf.get(e.index) || '') + e.json);
        return;
      case 'block_end': {
        const idx = this.blockToPart.get(e.index);
        const p = idx !== undefined ? this.parts[idx] : undefined;
        if (p?.type === 'tool') {
          try {
            p.input = JSON.parse(this.jsonBuf.get(e.index) || '{}');
          } catch {
            /* the complete call carries the input */
          }
          this.updatePart(p);
        }
        return;
      }
      case 'tool_call': {
        const existing = this.toolPart(e.id);
        if (existing) {
          existing.input = e.input;
          this.updatePart(existing);
        } else {
          this.addPart({ type: 'tool', id: e.id, name: e.name, input: e.input, status: 'running', parent: e.parent, startedAt: Date.now() });
          if (!e.parent) this.onActivity('tool', e.name);
        }
        return;
      }
      case 'text':
        this.addPart({ type: 'text', text: e.text });
        return;
      case 'error':
        this.errorCode = e.code;
        return;
      case 'tool_result': {
        const part = this.toolPart(e.id);
        if (!part) return;
        const { text, images } = toolResultText(e.content);
        part.status = e.isError ? 'error' : 'done';
        part.result = text.length > MAX_RESULT ? text.slice(0, MAX_RESULT) + `\n…(${text.length} characters in total)` : text;
        part.endedAt = Date.now();
        if (images.length) part.images = images.slice(0, 4).map((img) => saveUpload(Buffer.from(img.data, 'base64'), img.mime, 'screenshot').url);
        this.updatePart(part);
        return;
      }
      case 'results_end':
        this.onActivity('thinking');
        return;
      case 'status':
        if (e.status === 'compacting') this.onActivity('thinking', 'Compacting context…');
        return;
      case 'tool_progress':
        this.onActivity('tool', `${e.name} · ${Math.round(e.seconds)}s`);
        return;
      default:
        return;
    }
  }

  /** Tools still marked running when the turn ends did not finish. */
  private closeOpenTools(status: 'done' | 'error') {
    for (const p of this.parts) {
      if (p.type === 'tool' && p.status === 'running') {
        p.status = status;
        p.endedAt = Date.now();
      }
      if (p.type === 'approval' && p.status === 'pending') p.status = 'expired';
    }
  }

  finish(result: TurnResult) {
    // The engine reports running totals for its whole session; the orchestrator turns them into this turn's share.
    this.msg.meta = {
      // Measured when the prompt was built (the chain of recall), before the result came in.
      ...(this.msg.meta?.injected ? { injected: this.msg.meta.injected } : {}),
      sessionCostUsd: result.sessionCostUsd,
      sessionTokens: result.sessionTokens,
      durationMs: result.durationMs,
      numTurns: result.numTurns,
      model: result.model,
    };
    const isError = !result.ok;
    if (this.stopped) {
      this.msg.status = 'stopped';
      this.closeOpenTools('error');
    } else if (this.errorCode || isError) {
      this.msg.status = 'error';
      this.msg.error = (this.errorCode && ERROR_TEXT[this.errorCode]) || (result.kind === 'max_turns' ? 'Reached the maximum number of turns.' : '') || result.text || 'Something went wrong.';
      this.closeOpenTools('error');
    } else {
      this.msg.status = 'done';
      this.closeOpenTools('done');
    }
  }

  fail(e: unknown) {
    const text = e instanceof Error ? e.message : String(e);
    if (this.stopped) this.msg.status = 'stopped';
    else {
      this.msg.status = 'error';
      this.msg.error = /ENOENT|spawn/.test(text) ? `Could not start Claude Code: ${text}. Make sure Claude Code is installed (npm i -g @anthropic-ai/claude-code), or set CREW_CLAUDE_PATH.` : text;
    }
    this.closeOpenTools('error');
  }

  /** Text the bot said, for chat previews and @mention detection. */
  finalText(): string {
    return this.parts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text.trim())
      .filter(Boolean)
      .join('\n\n');
  }
}
