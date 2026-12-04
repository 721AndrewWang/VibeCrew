// The types Crew uses to run a bot's engine (ADR 111). The turn's events and result, the canonical
// tool vocabulary and the engine's capabilities are Crew's own. The session configuration's types
// below are still Claude Code's, passed through its adapter so that only server/engines/claude-code/
// imports the Claude Agent SDK; they become Crew's own when a second engine needs them (phase 4).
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

/**
 * Crew's canonical tool vocabulary (ADR 111): the tool names and input fields its gates understand
 * (`guard.ts`, `agents/permissions.ts`, `orchestrator/permissionGate.ts`, `hardening/commands.ts`,
 * `untrusted.ts`, `safety.ts`) and that bots' saved allow/ask/deny rules are written in. They are
 * Claude Code's. Every engine's adapter translates its own tool calls into these before a gate sees
 * them (a command → `Bash`, a file change → `Edit`/`Write` per file, Crew's own tools →
 * `mcp__crew__…`), so the gates, the rules and the UI hold for every engine unchanged. A tool an
 * engine has that none of these can express gets a new entry here, and the gates learn it.
 */
export const CANONICAL_TOOLS = [
  // Commands
  'Bash',
  'BashOutput',
  'KillShell',
  // Changing files
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  // Reading files
  'Read',
  'NotebookRead',
  'Grep',
  'Glob',
  'LS',
  // The web
  'WebFetch',
  'WebSearch',
  // The agent's own workings
  'Task',
  'Agent',
  'TaskOutput',
  'TodoWrite',
  'ToolSearch',
  'ExitPlanMode',
  'AskUserQuestion',
  'Skill',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
] as const;

export type CanonicalToolName = (typeof CANONICAL_TOOLS)[number];

/** The input fields the gates read, per tool: what an adapter must fill in when it translates a call. */
export interface CanonicalInputs {
  Bash: { command: string; description?: string; run_in_background?: boolean; timeout?: number };
  Edit: { file_path: string; old_string?: string; new_string?: string };
  MultiEdit: { file_path: string; edits?: unknown[] };
  Write: { file_path: string; content?: string };
  NotebookEdit: { notebook_path: string };
  Read: { file_path: string };
  Grep: { pattern: string; path?: string; glob?: string };
  Glob: { pattern: string; path?: string };
  LS: { path: string };
  WebFetch: { url: string; prompt?: string };
  WebSearch: { query: string };
}

/** A tool call as the gates see it: a canonical tool, or one of Crew's own tools (`mcp__crew__…`) or an MCP server's. */
export type CanonicalCall =
  | { [K in keyof CanonicalInputs]: { name: K; input: CanonicalInputs[K] } }[keyof CanonicalInputs]
  | { name: Exclude<CanonicalToolName, keyof CanonicalInputs>; input: Record<string, unknown> }
  | { name: `mcp__${string}`; input: Record<string, unknown> };

/** What Crew may rely on an engine for; features without one degrade (ADR 111, section 5). */
export interface EngineCapabilities {
  /** Input reaches the model between tool calls (mid-turn messages, Worker deliveries). */
  midTurnInput: boolean;
  /** Usage after each model call (wrap-up at a context size). */
  perCallUsage: boolean;
  /** How full the context window is, on request. */
  contextUsage: boolean;
  /** The approval mode can change during a turn. */
  approvalModeSwitch: boolean;
  /** A session can replace the system prompt and have no built-in tools (Router, Watchdog). */
  customSystemPrompt: boolean;
  /** Crew sees an edit's target before the file is written (before-states for undo). */
  editPreview: boolean;
  /** Calls the engine may allow without asking Crew; empty when every call asks. */
  selfApproves: string[];
  /** The turn's record can be read back (Trace). */
  transcript: boolean;
}

/** One engine, as Crew sees it (ADR 111). Sessions are still started by each adapter's own class until a second engine needs choosing. */
export interface Engine {
  id: 'claude-code' | 'codex' | 'acp' | 'fake';
  capabilities: EngineCapabilities;
  oneShot(prompt: string, opts?: { model?: string; timeoutMs?: number; system?: string }): Promise<{ text: string; costUsd: number }>;
}
