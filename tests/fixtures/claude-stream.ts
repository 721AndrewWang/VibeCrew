// SDK message sequences from Claude Code, in the shapes the Claude Agent SDK streams them, for the
// Claude Code engine's mapping to Crew's turn events (ADR 111). Each case also says how the turn
// ended. tests/fixtures/claude-stream.golden.json holds what Crew made of each case before the
// mapping existed (TurnStream reading SDK messages directly): the mapping must reproduce it exactly.

export interface StreamCase {
  name: string;
  messages: unknown[];
  result: unknown;
}

const usage = (model: string, input: number, output: number) => ({
  [model]: { inputTokens: input, outputTokens: output, cacheReadInputTokens: 10, cacheCreationInputTokens: 5, webSearchRequests: 0, costUSD: 0.01, contextWindow: 200000 },
});

const success = (extra: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'final text',
  total_cost_usd: 0.0123,
  duration_ms: 4567,
  duration_api_ms: 4000,
  num_turns: 3,
  session_id: 's1',
  uuid: 'u-result',
  usage: {},
  permission_denials: [],
  modelUsage: { ...usage('claude-sonnet', 100, 40), ...usage('claude-haiku', 20, 90) },
  ...extra,
});

const ev = (event: Record<string, unknown>, parent: string | null = null) => ({ type: 'stream_event', event, parent_tool_use_id: parent, uuid: 'u', session_id: 's1' });

const assistant = (id: string, content: unknown[], extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet', content, stop_reason: null, usage: {} },
  parent_tool_use_id: null,
  uuid: 'u',
  session_id: 's1',
  ...extra,
});

const toolResult = (id: string, content: unknown, isError = false) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  parent_tool_use_id: null,
  uuid: 'u',
  session_id: 's1',
});

// A 1x1 PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export const CASES: StreamCase[] = [
  {
    name: 'streamed thinking, text and a tool call whose input arrives in pieces',
    messages: [
      ev({ type: 'message_start', message: { id: 'm1' } }),
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } }),
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'look.' } }),
      ev({ type: 'content_block_stop', index: 0 }),
      ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'Checking' } }),
      ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' the files.' } }),
      ev({ type: 'content_block_stop', index: 1 }),
      ev({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 't1', name: 'Bash', input: {} } }),
      ev({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":' } }),
      ev({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"ls -la"}' } }),
      ev({ type: 'content_block_stop', index: 2 }),
      ev({ type: 'message_stop' }),
      // The complete message repeats what streamed: no second text part, the tool's input is set again.
      assistant('m1', [
        { type: 'thinking', thinking: 'Let me look.' },
        { type: 'text', text: 'Checking the files.' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la' } },
      ]),
      { type: 'tool_progress', tool_use_id: 't1', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 2.4, uuid: 'u', session_id: 's1' },
      toolResult('t1', 'README.md\nsrc'),
      ev({ type: 'message_start', message: { id: 'm2' } }),
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }),
      ev({ type: 'content_block_stop', index: 0 }),
      assistant('m2', [{ type: 'text', text: 'Done.' }]),
    ],
    result: success(),
  },
  {
    name: 'a complete message that did not stream, with MCP and server tools',
    messages: [
      assistant('m3', [
        { type: 'text', text: 'Not streamed.' },
        { type: 'text', text: '   ' },
        { type: 'mcp_tool_use', id: 't2', name: 'mcp__crew__run_tests', server_name: 'crew', input: { file: 'a.test.ts' } },
        { type: 'server_tool_use', id: 't3', name: 'web_search', input: { query: 'x' } },
      ]),
      toolResult('t2', [{ type: 'text', text: 'all passed' }]),
      toolResult('t3', [{ type: 'text', text: 'results' }]),
    ],
    result: success({ num_turns: 1 }),
  },
  {
    name: "a subagent's tool calls nest under its parent, and its stream events are ignored",
    messages: [
      assistant('m4', [{ type: 'tool_use', id: 'task1', name: 'Task', input: { prompt: 'look around' } }]),
      ev({ type: 'message_start', message: { id: 'sub1' } }, 'task1'),
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'sub text' } }, 'task1'),
      {
        ...assistant('sub1', [
          { type: 'text', text: 'Sub agent text, not shown.' },
          { type: 'tool_use', id: 't4', name: 'Read', input: { file_path: '/x' } },
        ]),
        parent_tool_use_id: 'task1',
      },
      toolResult('t4', 'contents'),
      toolResult('task1', 'the subagent found it'),
    ],
    result: success(),
  },
  {
    name: 'a failed tool call, an image in a result, and a result longer than the cap',
    messages: [
      assistant('m5', [
        { type: 'tool_use', id: 't5', name: 'Bash', input: { command: 'false' } },
        { type: 'tool_use', id: 't6', name: 'mcp__crew__screenshot', input: {} },
        { type: 'tool_use', id: 't7', name: 'Read', input: { file_path: '/big' } },
      ]),
      toolResult('t5', 'exit 1', true),
      toolResult('t6', [
        { type: 'text', text: 'Screenshot taken' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
      ]),
      toolResult('t7', 'x'.repeat(30000)),
      // A tool result for a call Crew never saw is ignored.
      toolResult('unknown', 'stray'),
    ],
    result: success(),
  },
  {
    name: 'compacting, then the turn ends at the maximum number of turns with a tool still running',
    messages: [
      { type: 'system', subtype: 'status', status: 'compacting', uuid: 'u', session_id: 's1' },
      { type: 'system', subtype: 'init', session_id: 's1', uuid: 'u' },
      assistant('m6', [{ type: 'tool_use', id: 't8', name: 'Bash', input: { command: 'sleep 100' } }]),
    ],
    result: { ...success(), subtype: 'error_max_turns', is_error: true, result: undefined },
  },
  {
    name: 'an error code on the message and an error result',
    messages: [assistant('m7', [{ type: 'text', text: 'Partial answer' }], { error: 'rate_limit' })],
    result: { ...success(), subtype: 'error_during_execution', is_error: true, result: undefined },
  },
  {
    name: 'a result that is an error with text',
    messages: [assistant('m8', [{ type: 'text', text: 'Hm.' }])],
    result: { ...success({ result: 'The API key is invalid.' }), is_error: true },
  },
  {
    name: 'edge cases: no message id, unknown blocks, deltas for no part, string and text-only user content',
    messages: [
      ev({ type: 'message_start', message: {} }),
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'x' } }),
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lost' } }),
      ev({ type: 'content_block_delta', index: 7, delta: { type: 'input_json_delta', partial_json: '{}' } }),
      ev({ type: 'content_block_stop', index: 0 }),
      ev({ type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'w', content: [] } }),
      ev({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: 'Shown' } }),
      ev({ type: 'content_block_stop', index: 2 }),
      { type: 'user', message: { role: 'user', content: 'a plain string' }, parent_tool_use_id: null, uuid: 'u', session_id: 's1' },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'text only' }] }, parent_tool_use_id: null, uuid: 'u', session_id: 's1' },
      // Its id never streamed (the stream above had none): its text is added.
      assistant('m9', [{ type: 'text', text: 'Complete.' }]),
    ],
    result: success({ result: '' }),
  },
  {
    name: "a subagent's error, and a result with no usage or cost",
    messages: [
      assistant('m10', [{ type: 'tool_use', id: 'task2', name: 'Task', input: {} }]),
      { ...assistant('sub2', [{ type: 'text', text: 'sub' }], { error: 'overloaded' }), parent_tool_use_id: 'task2' },
    ],
    result: { type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 10, num_turns: 1, session_id: 's1', uuid: 'u' },
  },
  {
    name: 'an empty success result that is still an error',
    messages: [],
    result: { ...success({ result: '' }), is_error: true },
  },
];
