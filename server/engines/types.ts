// The types Crew uses to run a bot's engine (ADR 111). For now they are Claude Code's, passed through
// its adapter so that only server/engines/claude-code/ imports the Claude Agent SDK; phase 1's later
// steps replace them with Crew's own.
export type { CanUseTool, McpServerConfig, Options, SDKUserMessage } from './claude-code/sdk';

import type { TurnTokens } from '../../shared/types';

/**
 * What happens in a turn, in Crew's own terms (ADR 111): every engine's adapter turns its stream
 * into these, and the chat stream, the job runner and everything else read only them.
 * `index` numbers a model call's content blocks while they stream.
 */
export type TurnEvent =
  /** A model call begins: blocks numbered from here on belong to it. */
  | { t: 'step'; id?: string }
  /** A text or thinking block starts streaming. */
  | { t: 'block'; index: number; kind: 'text' | 'thinking'; text: string }
  /** A tool call starts streaming (its input follows as `input` pieces). */
  | { t: 'block_tool'; index: number; id: string; name: string }
  /** More text for a streaming text or thinking block. */
  | { t: 'delta'; index: number; text: string }
  /** A piece of a streaming tool call's input, as JSON text. */
  | { t: 'input'; index: number; json: string }
  | { t: 'block_end'; index: number }
  /** A tool call, complete: `parent` when a subagent made it. */
  | { t: 'tool_call'; id: string; name: string; input: unknown; parent?: string | null }
  /** Text the model said that did not stream. */
  | { t: 'text'; text: string }
  | { t: 'tool_result'; id: string; isError: boolean; content: unknown }
  /** The results of a model call's tools are all in: the model goes on. */
  | { t: 'results_end' }
  | { t: 'tool_progress'; name: string; seconds: number }
  | { t: 'status'; status: 'compacting' }
  /** The engine reports an error code for the turn (a usage limit, an overloaded service). */
  | { t: 'error'; code: string };

/** How a turn ended. Cost and tokens are the engine's running totals for its session. */
export interface TurnResult {
  ok: boolean;
  kind: 'success' | 'max_turns' | 'error';
  /** The engine's final text or error text, when it gives one. */
  text?: string;
  sessionCostUsd?: number;
  sessionTokens: TurnTokens;
  durationMs?: number;
  numTurns?: number;
  /** The model that produced most of the output. */
  model?: string;
}
