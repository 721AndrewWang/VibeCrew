import { describe, expect, it } from 'vitest';
import { CodexEvents } from '../../server/engines/codex/events';

// ADR 111 phase 4: Codex's app-server notifications as Crew's turn events, in the canonical tool
// vocabulary (a command → Bash, a file change → Edit/Write per file, Crew's tools (crew__x) → mcp__crew__x), its
// approval requests as canonical calls for Crew's gate, and its turn's end as a TurnResult. The
// shapes are the ones codex-cli 0.154.0's app-server sent in the phase 0 spike.

const note = (method: string, params: Record<string, unknown>) => ({ method, params });

describe("Codex's notifications as Crew's turn events", () => {
  it('streams its messages and reasoning as text and thinking blocks', () => {
    const m = new CodexEvents();
    const got = [
      note('turn/started', { threadId: 't', turn: { id: 'turn1' } }),
      note('item/started', { item: { type: 'reasoning', id: 'r1', summary: [], content: [] } }),
      note('item/reasoning/textDelta', { itemId: 'r1', delta: 'Thinking it over', contentIndex: 0 }),
      note('item/completed', { item: { type: 'reasoning', id: 'r1' } }),
      note('item/started', { item: { type: 'agentMessage', id: 'a1', text: '' } }),
      note('item/agentMessage/delta', { itemId: 'a1', delta: 'Done' }),
      note('item/agentMessage/delta', { itemId: 'a1', delta: '.' }),
      note('item/completed', { item: { type: 'agentMessage', id: 'a1', text: 'Done.' } }),
    ].flatMap((n) => m.events(n));
    expect(got).toEqual([
      { t: 'step' },
      { t: 'block', index: 0, kind: 'thinking', text: '' },
      { t: 'delta', index: 0, text: 'Thinking it over' },
      { t: 'block_end', index: 0 },
      { t: 'block', index: 1, kind: 'text', text: '' },
      { t: 'delta', index: 1, text: 'Done' },
      { t: 'delta', index: 1, text: '.' },
      { t: 'block_end', index: 1 },
    ]);
  });

  it('turns a command into Bash, a file change into Edit or Write per file, and a Crew tool into mcp__crew__…', () => {
    const m = new CodexEvents();
    const got = [
      note('item/started', { item: { type: 'commandExecution', id: 'c1', command: "/bin/bash -lc 'ls -la'", status: 'inProgress' } }),
      note('item/completed', { item: { type: 'commandExecution', id: 'c1', command: "/bin/bash -lc 'ls -la'", status: 'completed', exitCode: 0, aggregatedOutput: 'README.md\n' } }),
      note('item/started', {
        item: {
          type: 'fileChange',
          id: 'f1',
          status: 'inProgress',
          changes: [
            { path: '/w/notes.md', kind: { type: 'add' }, diff: 'hello\n' },
            { path: '/w/src/a.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-x\n+y' },
            // A change whose diff can't be read as text to check keeps its name and carries its path alone.
            { path: '/w/src/b.ts', kind: { type: 'update', move_path: null }, diff: '-x\n+y' },
            { path: '/w/old.ts', kind: { type: 'delete' }, diff: 'gone\n' },
          ],
        },
      }),
      note('item/completed', { item: { type: 'fileChange', id: 'f1', status: 'completed', changes: [] } }),
      note('item/started', { item: { type: 'dynamicToolCall', id: 'd1', namespace: null, tool: 'crew__chart', arguments: { file: 'a.csv' } } }),
      note('item/completed', { item: { type: 'dynamicToolCall', id: 'd1', tool: 'crew__chart', success: true, contentItems: [{ type: 'inputText', text: 'a chart' }] } }),
      note('item/started', { item: { type: 'commandExecution', id: 'c2', command: 'false', status: 'inProgress' } }),
      note('item/completed', { item: { type: 'commandExecution', id: 'c2', command: 'false', status: 'failed', exitCode: 1, aggregatedOutput: '' } }),
    ].flatMap((n) => m.events(n));
    expect(got).toEqual([
      { t: 'tool_call', id: 'c1', name: 'Bash', input: { command: "/bin/bash -lc 'ls -la'" } },
      { t: 'tool_result', id: 'c1', isError: false, content: 'README.md\n' },
      { t: 'results_end' },
      // What the change says it did goes along, so the chat can show it and check it against the file.
      { t: 'tool_call', id: 'f1#0', name: 'Write', input: { file_path: '/w/notes.md', content: 'hello\n' } },
      { t: 'tool_call', id: 'f1#1', name: 'Edit', input: { file_path: '/w/src/a.ts', old_string: 'x', new_string: 'y' } },
      { t: 'tool_call', id: 'f1#2', name: 'Edit', input: { file_path: '/w/src/b.ts' } },
      { t: 'tool_call', id: 'f1#3', name: 'Edit', input: { file_path: '/w/old.ts' } },
      { t: 'tool_result', id: 'f1#0', isError: false, content: '' },
      { t: 'tool_result', id: 'f1#1', isError: false, content: '' },
      { t: 'tool_result', id: 'f1#2', isError: false, content: '' },
      { t: 'tool_result', id: 'f1#3', isError: false, content: '' },
      { t: 'results_end' },
      { t: 'tool_call', id: 'd1', name: 'mcp__crew__chart', input: { file: 'a.csv' } },
      { t: 'tool_result', id: 'd1', isError: false, content: [{ type: 'text', text: 'a chart' }] },
      { t: 'results_end' },
      { t: 'tool_call', id: 'c2', name: 'Bash', input: { command: 'false' } },
      { t: 'tool_result', id: 'c2', isError: true, content: '' },
      { t: 'results_end' },
    ]);
  });

  it("ends the turn with Codex's status and its running token totals for the thread", () => {
    const m = new CodexEvents();
    m.events(
      note('thread/tokenUsage/updated', {
        tokenUsage: {
          total: { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 50 },
          last: {},
          modelContextWindow: 272000,
        },
      }),
    );
    expect(m.result({ turn: { id: 'turn1', status: 'completed', error: null } }, 'gpt-5.5')).toEqual({
      ok: true,
      kind: 'success',
      sessionTokens: { input: 400, cacheRead: 800, cacheWrite: 0, output: 300 },
      model: 'gpt-5.5',
    });
    expect(m.result({ turn: { id: 't2', status: 'failed', error: { message: 'You hit a usage limit.' } } })).toMatchObject({ ok: false, kind: 'error', text: 'You hit a usage limit.' });
    expect(m.contextWindow()).toBe(272000);
  });
});

describe("Codex's shell wrapper", () => {
  // codex-cli runs every command as argv [/bin/bash, -lc, script] and shows it joined (seen 2026-12-05).
  const real = `/bin/bash -lc "sed -n '1,200p' src/price.ts && rg --files | rg 'budget\\\\.xlsx"'$|package.json'"'"`;

  it('is looked through: the gate judges the script bash runs', () => {
    const m = new CodexEvents();
    const script = `sed -n '1,200p' src/price.ts && rg --files | rg 'budget\\.xlsx$|package.json'`;
    expect(m.approval('item/commandExecution/requestApproval', { itemId: 'c1', command: real })).toEqual([{ name: 'Bash', input: { command: script } }]);
    expect(m.approval('item/commandExecution/requestApproval', { itemId: 'c3', command: "bash -c 'git status'" })).toEqual([{ name: 'Bash', input: { command: 'git status' } }]);
  });

  it('is kept when it is not exactly a shell given one script: then the whole line is judged', () => {
    const m = new CodexEvents();
    for (const command of [
      "/bin/bash -lc 'ls' && rm -rf ~",
      "/bin/bash -lc 'ls' extra",
      "/bin/bash -x -c 'ls'",
      '/bin/bash -lc $(echo ls)',
      "/opt/evil/bash -lc 'ls'",
      "python3 -c 'print(1)'",
      // zsh reads a script otherwise (=(…) and glob qualifiers run commands): judged whole, never as bash.
      '/bin/zsh -lc \'ls *(e:"touch x":)\'',
      'rm -rf build',
    ]) {
      expect(m.approval('item/commandExecution/requestApproval', { itemId: 'c', command }), command).toEqual([{ name: 'Bash', input: { command } }]);
    }
  });
});

describe("Codex's approval requests as calls for Crew's gate", () => {
  it('asks the gate about a command as Bash, and about a patch as one Edit or Write per file', () => {
    const m = new CodexEvents();
    expect(m.approval('item/commandExecution/requestApproval', { itemId: 'c1', command: 'rm -rf build' })).toEqual([{ name: 'Bash', input: { command: 'rm -rf build' } }]);
    m.events(
      note('item/started', {
        item: {
          type: 'fileChange',
          id: 'f1',
          changes: [
            { path: '/w/.codex/config.toml', kind: { type: 'add' }, diff: '' },
            { path: '/w/a.ts', kind: { type: 'update', move_path: '/w/b.ts' }, diff: '' },
          ],
        },
      }),
    );
    expect(m.approval('item/fileChange/requestApproval', { itemId: 'f1' })).toEqual([
      { name: 'Write', input: { file_path: '/w/.codex/config.toml' } },
      { name: 'Edit', input: { file_path: '/w/a.ts' } },
      { name: 'Write', input: { file_path: '/w/b.ts' } },
    ]);
  });

  it('fails closed: a patch it never saw, a permission escalation, or anything else unknown is refused', () => {
    const m = new CodexEvents();
    expect(m.approval('item/fileChange/requestApproval', { itemId: 'never-seen' })).toBeNull();
    expect(m.approval('item/permissions/requestApproval', { itemId: 'x' })).toBeNull();
    expect(m.approval('item/tool/requestUserInput', { itemId: 'x' })).toBeNull();
    expect(m.approval('item/commandExecution/requestApproval', { itemId: 'c', command: 42 })).toBeNull();
  });
});
