// Codex's app-server notifications as Crew's turn events (ADR 111 phase 4), in the canonical tool
// vocabulary: a command is Bash, a file change one Edit (or Write, for a new file or a move's target)
// per file (shown in the chat with what its diff says it did, where that can be read: ./patch.ts,
// then as Edit, MultiEdit or Write with their text), and a tool (Crew's own, Codex's dynamic tool <server>__<tool>, or an MCP server's) is
// mcp__<server>__<tool>, as on Claude Code. Its approval requests become the canonical calls Crew's
// gate decides on, and anything it can't express as one is refused (fail closed). One mapper
// per session: it remembers file changes for their approvals.

import type { TurnTokens } from '../../../shared/types';
import { shellWords } from '../../guard';
import { scanShell } from '../../hardening/commands';
import type { CanonicalCall, TurnEvent, TurnResult } from '../types';
import { shownInput } from './patch';

/**
 * The shells codex-cli wraps a command in, where the system keeps them. Not zsh: it reads a script
 * otherwise (=(…) and glob qualifiers run commands), so a zsh line is judged whole.
 */
const SHELL = /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh)$/;

/**
 * What a command Codex runs actually runs. codex-cli execs every command as [/bin/bash, -lc, script]
 * and reports it joined into one line: the gate judges the script (a rule for `bash` would allow
 * anything, and rules for what the script runs would never match); the chat still shows the line as
 * Codex gave it. Only exactly a shell given one script is looked through; any other line is judged whole.
 */
export function shellScript(command: string): string {
  const { segments, substitutions } = scanShell(command);
  if (segments.length !== 1 || substitutions.length) return command;
  const words = shellWords(command);
  if (words.length !== 3 || !SHELL.test(words[0]) || !/^-(?:l?c|cl)$/.test(words[1]) || !words[2].trim()) return command;
  return words[2];
}

interface Note {
  method: string;
  params: Record<string, any>;
}

interface Change {
  path: string;
  kind?: { type?: string; move_path?: string | null };
  diff?: unknown;
}

/** Codex's tool output (text items) as the content blocks Crew's chat stream reads. */
function contentOf(items: unknown): unknown {
  if (!Array.isArray(items)) return '';
  return items.map((c: any) =>
    c?.type === 'inputText' || c?.type === 'text'
      ? { type: 'text', text: String(c.text ?? '') }
      : c?.type === 'inputImage'
        ? { type: 'text', text: '[image]' }
        : { type: 'text', text: JSON.stringify(c) },
  );
}

/** The canonical calls one file change makes: Write for a new file, Edit otherwise, and Write for where a move puts it. */
function changeCalls(c: Change): CanonicalCall[] {
  const calls: CanonicalCall[] = [{ name: c.kind?.type === 'add' ? 'Write' : 'Edit', input: { file_path: c.path } }];
  if (c.kind?.type === 'update' && c.kind.move_path) calls.push({ name: 'Write', input: { file_path: c.kind.move_path } });
  return calls;
}

export class CodexEvents {
  private blocks = new Map<string, number>();
  private nextBlock = 0;
  /** A file change's files, by item id: its approval request names only the item. */
  private changes = new Map<string, Change[]>();
  private usage: { total?: Record<string, number>; window?: number | null } = {};

  events(n: Note): TurnEvent[] {
    const p = n.params ?? {};
    switch (n.method) {
      case 'turn/started':
        return [{ t: 'step' }];
      case 'item/started':
        return this.started(p.item ?? {});
      case 'item/completed':
        return this.completed(p.item ?? {});
      case 'item/agentMessage/delta':
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        const index = this.blocks.get(p.itemId);
        return index === undefined || typeof p.delta !== 'string' ? [] : [{ t: 'delta', index, text: p.delta }];
      }
      case 'thread/tokenUsage/updated':
        this.usage = { total: p.tokenUsage?.total, window: p.tokenUsage?.modelContextWindow ?? null };
        return [];
      default:
        return [];
    }
  }

  private started(item: Record<string, any>): TurnEvent[] {
    switch (item.type) {
      case 'agentMessage':
      case 'reasoning': {
        const index = this.nextBlock++;
        this.blocks.set(item.id, index);
        return [{ t: 'block', index, kind: item.type === 'agentMessage' ? 'text' : 'thinking', text: typeof item.text === 'string' ? item.text : '' }];
      }
      case 'commandExecution':
        return [{ t: 'tool_call', id: item.id, name: 'Bash', input: { command: String(item.command ?? '') } }];
      case 'fileChange': {
        const changes: Change[] = Array.isArray(item.changes) ? item.changes.filter((c: any) => typeof c?.path === 'string') : [];
        this.changes.set(item.id, changes);
        return changes.map((c, i) => {
          const [call] = changeCalls(c);
          // For the chat: what the change says it did, where its diff can be read (the gate judges the path alone).
          const shown = shownInput(c.kind?.type, c.diff);
          return { t: 'tool_call', id: `${item.id}#${i}`, name: shown?.name ?? call.name, input: { ...call.input, ...shown?.input } };
        });
      }
      case 'dynamicToolCall':
        return [{ t: 'tool_call', id: item.id, name: `mcp__${item.tool}`, input: item.arguments ?? {} }];
      case 'mcpToolCall':
        return [{ t: 'tool_call', id: item.id, name: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {} }];
      default:
        return [];
    }
  }

  private completed(item: Record<string, any>): TurnEvent[] {
    switch (item.type) {
      case 'agentMessage':
      case 'reasoning': {
        const index = this.blocks.get(item.id);
        this.blocks.delete(item.id);
        return index === undefined ? [] : [{ t: 'block_end', index }];
      }
      case 'commandExecution':
        return [{ t: 'tool_result', id: item.id, isError: item.status !== 'completed' || (item.exitCode ?? 0) !== 0, content: String(item.aggregatedOutput ?? '') }, { t: 'results_end' }];
      case 'fileChange': {
        const failed = item.status !== 'completed';
        const files = this.changes.get(item.id) ?? [];
        // Its approval came before it finished: what it changed (and its diffs) need not stay.
        this.changes.delete(item.id);
        return [...files.map((_c, i): TurnEvent => ({ t: 'tool_result', id: `${item.id}#${i}`, isError: failed, content: '' })), { t: 'results_end' }];
      }
      case 'dynamicToolCall':
        return [{ t: 'tool_result', id: item.id, isError: item.success === false, content: contentOf(item.contentItems) }, { t: 'results_end' }];
      case 'mcpToolCall':
        return [{ t: 'tool_result', id: item.id, isError: item.status === 'failed', content: contentOf(item.result?.content) }, { t: 'results_end' }];
      default:
        return [];
    }
  }

  /**
   * The canonical calls Crew's gate must allow for an approval request, all of them; null when the
   * request can't be expressed as calls Crew understands, which is a refusal.
   */
  approval(method: string, params: Record<string, any>): CanonicalCall[] | null {
    if (method === 'item/commandExecution/requestApproval') {
      // Only a command to run is one the gate can judge: typing into a running program (writeStdin) is not shell.
      if (params.kind !== undefined && params.kind !== 'command') return null;
      const command = params.command;
      return typeof command === 'string' && command ? [{ name: 'Bash', input: { command: shellScript(command) } }] : null;
    }
    if (method === 'item/fileChange/requestApproval') {
      const files = this.changes.get(params.itemId);
      return files?.length ? files.flatMap(changeCalls) : null;
    }
    return null;
  }

  /** How the turn ended (`turn/completed`), with the thread's running token totals. */
  result(done: { turn?: { id?: string; status?: string; error?: { message?: string } | null } }, model?: string): TurnResult {
    const status = done.turn?.status;
    const t = this.usage.total ?? {};
    const input = Number(t.inputTokens) || 0;
    const cached = Number(t.cachedInputTokens) || 0;
    const tokens: TurnTokens = { input: Math.max(0, input - cached), cacheRead: cached, cacheWrite: Number(t.cacheWriteInputTokens) || 0, output: Number(t.outputTokens) || 0 };
    const text = done.turn?.error?.message;
    return {
      ok: status === 'completed',
      kind: status === 'completed' ? 'success' : 'error',
      ...(text ? { text } : {}),
      sessionTokens: tokens,
      ...(model ? { model } : {}),
    };
  }

  /** The model's context window, as Codex last reported it. */
  contextWindow(): number | null {
    return this.usage.window ?? null;
  }
}
