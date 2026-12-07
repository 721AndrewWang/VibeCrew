#!/usr/bin/env node
// A stand-in for `codex app-server` (ADR 111 phase 4 contract tests): it speaks the part of the
// JSON-RPC protocol Crew uses, the way codex-cli 0.154.0 did in the phase 0 spike, and plays one
// scripted turn. Every request it gets and every answer to its own requests is appended to
// FAKE_CODEX_LOG as one JSON line, with the names of its environment variables, so a test can
// check what Crew sent (never the values: a key must not reach the environment). Jailed by Crew as
// Codex is, with only the environment Crew gives Codex, it logs to fake-codex.log next to its
// CODEX_HOME (its state folder) and reads its scenario from .fake-codex-scenario in its folder.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const LOG = process.env.FAKE_CODEX_LOG || (process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, '..', 'fake-codex.log') : undefined);
const log = (entry) => LOG && fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
log({ started: true, argv: process.argv.slice(2), env: Object.keys(process.env).sort() });

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
let nextId = 1000;
const waiting = new Map();
/** Asks the client something (an approval, a tool call) and waits for its answer: its result, or { error }. */
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });
const scenarioFile = () => {
  try {
    return fs.readFileSync('.fake-codex-scenario', 'utf8').trim();
  } catch {
    return '';
  }
};
const SCENARIO = process.env.FAKE_CODEX_SCENARIO || scenarioFile() || 'main';
const notify = (method, params) => send({ method, params });

const THREAD = 'th-fake';
/** The folder the thread was started in (thread/start's cwd). */
let threadCwd = '';
let turn = 0;
/** The dynamic tools thread/start offered. */
let tools = [];

/** Crew's own turn: a command, a patch it really applies when allowed, a call to one of Crew's tools, a reply. */
async function playCrew(turnId) {
  notify('turn/started', { threadId: THREAD, turn: { id: turnId } });
  notify('item/started', { threadId: THREAD, turnId, item: { type: 'commandExecution', id: 'c1', command: 'ls', status: 'inProgress' } });
  const cmd = await ask('item/commandExecution/requestApproval', { kind: 'command', threadId: THREAD, turnId, itemId: 'c1', command: 'ls' });
  log({ decision: { id: 'c1', decision: cmd.decision } });
  notify('item/completed', { threadId: THREAD, turnId, item: { type: 'commandExecution', id: 'c1', command: 'ls', status: 'completed', exitCode: 0, aggregatedOutput: 'notes' } });
  notify('item/started', { threadId: THREAD, turnId, item: { type: 'fileChange', id: 'f1', status: 'inProgress', changes: [{ path: 'notes.md', kind: { type: 'add' }, diff: 'from codex\n' }] } });
  const patch = await ask('item/fileChange/requestApproval', { threadId: THREAD, turnId, itemId: 'f1' });
  log({ decision: { id: 'f1', decision: patch.decision } });
  let wrote = false;
  if (patch.decision === 'accept') {
    try {
      fs.writeFileSync(path.join(threadCwd, 'notes.md'), 'from codex\n');
      wrote = true;
    } catch (e) {
      log({ writeFailed: String(e) });
    }
  }
  notify('item/completed', { threadId: THREAD, turnId, item: { type: 'fileChange', id: 'f1', status: wrote ? 'completed' : 'declined', changes: [] } });
  const name = tools.find((t) => /__chat_history$/.test(t)) ?? 'crew__chat_history';
  notify('item/started', { threadId: THREAD, turnId, item: { type: 'dynamicToolCall', id: 'd1', namespace: null, tool: name, arguments: {} } });
  const tool = await ask('item/tool/call', { threadId: THREAD, turnId, callId: 'd1', namespace: null, tool: name, arguments: {} });
  log({ toolAnswer: tool });
  notify('item/completed', { threadId: THREAD, turnId, item: { type: 'dynamicToolCall', id: 'd1', tool: name, success: tool.success, contentItems: tool.contentItems } });
  notify('item/started', { threadId: THREAD, turnId, item: { type: 'agentMessage', id: 'a1', text: '' } });
  notify('item/agentMessage/delta', { threadId: THREAD, turnId, itemId: 'a1', delta: 'Codex here.' });
  notify('item/completed', { threadId: THREAD, turnId, item: { type: 'agentMessage', id: 'a1', text: 'Codex here.' } });
  notify('turn/completed', { threadId: THREAD, turn: { id: turnId, status: 'completed', error: null, items: [] } });
}

async function playEdge(turnId) {
  notify('turn/started', { threadId: THREAD, turn: { id: turnId } });
  // Another thread's turn ending (a sub-agent's) is not this turn's end.
  notify('turn/completed', { threadId: 'th-other', turn: { id: 'tu-other', status: 'completed', error: null, items: [] } });
  const asks = [
    ['outside', 'item/commandExecution/requestApproval', { kind: 'command', threadId: THREAD, turnId, itemId: 'e1', command: 'rm -rf build', cwd: '/elsewhere' }],
    ['subfolder', 'item/commandExecution/requestApproval', { kind: 'command', threadId: THREAD, turnId, itemId: 'e0', command: 'npm test', cwd: `${threadCwd}/frontend` }],
    ['stdin', 'item/commandExecution/requestApproval', { kind: 'writeStdin', threadId: THREAD, turnId, itemId: 'e2', command: 'os.system("id")' }],
    ['permissions', 'item/permissions/requestApproval', { threadId: THREAD, turnId, itemId: 'e3', permissions: {} }],
    ['elicitation', 'mcpServer/elicitation/request', { threadId: THREAD, serverName: 'x', message: 'ok?' }],
  ];
  for (const [name, method, params] of asks) log({ answer: { name, reply: await ask(method, params) } });
  notify('turn/completed', { threadId: THREAD, turn: { id: turnId, status: 'completed', error: null, items: [] } });
}

async function playDie(turnId) {
  notify('turn/started', { threadId: THREAD, turn: { id: turnId } });
  notify('item/started', { threadId: THREAD, turnId, item: { type: 'commandExecution', id: 'x1', command: 'sleep 1', status: 'inProgress' } });
  // Asks, then dies before the answer arrives.
  send({ id: nextId++, method: 'item/commandExecution/requestApproval', params: { kind: 'command', threadId: THREAD, turnId, itemId: 'x1', command: 'sleep 1' } });
  setTimeout(() => process.exit(3), 20);
}

async function playTurn(turnId) {
  if (SCENARIO === 'edge') return playEdge(turnId);
  if (SCENARIO === 'die') return playDie(turnId);
  if (SCENARIO === 'crew') return playCrew(turnId);
  notify('turn/started', { threadId: THREAD, turn: { id: turnId } });
  for (const [id, command] of [
    ['c1', 'touch made.txt'],
    ['c2', 'rm -rf ~'],
  ]) {
    notify('item/started', { threadId: THREAD, turnId, item: { type: 'commandExecution', id, command, status: 'inProgress' } });
    const { decision } = await ask('item/commandExecution/requestApproval', { kind: 'command', threadId: THREAD, turnId, itemId: id, command });
    log({ decision: { id, command, decision } });
    const ran = decision === 'accept' || decision === 'acceptForSession';
    notify('item/completed', {
      threadId: THREAD,
      turnId,
      item: { type: 'commandExecution', id, command, status: ran ? 'completed' : 'declined', exitCode: ran ? 0 : null, aggregatedOutput: ran ? 'ran' : '' },
    });
  }
  notify('item/started', { threadId: THREAD, turnId, item: { type: 'fileChange', id: 'f1', status: 'inProgress', changes: [{ path: 'notes.md', kind: { type: 'add' }, diff: 'hi\n' }] } });
  const patch = await ask('item/fileChange/requestApproval', { threadId: THREAD, turnId, itemId: 'f1' });
  log({ decision: { id: 'f1', decision: patch.decision } });
  notify('item/completed', { threadId: THREAD, turnId, item: { type: 'fileChange', id: 'f1', status: patch.decision === 'accept' ? 'completed' : 'declined', changes: [] } });
  notify('item/started', { threadId: THREAD, turnId, item: { type: 'dynamicToolCall', id: 'd1', namespace: null, tool: 'crew__echo', arguments: { text: 'hi' } } });
  const tool = await ask('item/tool/call', { threadId: THREAD, turnId, callId: 'd1', namespace: null, tool: 'crew__echo', arguments: { text: 'hi' } });
  log({ toolAnswer: tool });
  notify('item/completed', { threadId: THREAD, turnId, item: { type: 'dynamicToolCall', id: 'd1', tool: 'crew__echo', success: tool.success, contentItems: tool.contentItems } });
  notify('item/started', { threadId: THREAD, turnId, item: { type: 'agentMessage', id: 'a1', text: '' } });
  notify('item/agentMessage/delta', { threadId: THREAD, turnId, itemId: 'a1', delta: 'All ' });
  notify('item/agentMessage/delta', { threadId: THREAD, turnId, itemId: 'a1', delta: 'done.' });
  notify('item/completed', { threadId: THREAD, turnId, item: { type: 'agentMessage', id: 'a1', text: 'All done.' } });
  notify('thread/tokenUsage/updated', {
    threadId: THREAD,
    turnId,
    tokenUsage: { total: { totalTokens: 900, inputTokens: 700, cachedInputTokens: 500, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 0 }, last: {}, modelContextWindow: 272000 },
  });
  notify('turn/completed', { threadId: THREAD, turn: { id: turnId, status: 'completed', error: null, items: [] } });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.id !== undefined && !m.method) {
    // An answer to one of our requests.
    const resolve = waiting.get(m.id);
    waiting.delete(m.id);
    resolve?.(m.error ? { error: m.error } : (m.result ?? {}));
    return;
  }
  log({ request: m.method, params: m.params ?? null });
  if (m.id === undefined) return; // a notification (initialized)
  const reply = (result) => send({ id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return reply({ userAgent: 'fake-codex/0.154.0' });
    case 'account/login/start':
      return reply({ type: m.params?.type });
    case 'thread/start':
    case 'thread/resume':
      if (m.method === 'thread/resume' && m.params?.threadId !== THREAD) return send({ id: m.id, error: { code: -32600, message: `no rollout found for thread id ${m.params?.threadId}` } });
      threadCwd = m.params?.cwd ?? threadCwd;
      if (Array.isArray(m.params?.dynamicTools)) tools = m.params.dynamicTools.map((t) => t.name);
      return reply({ thread: { id: THREAD } });
    case 'turn/start': {
      const turnId = `tu-${++turn}`;
      reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
      void playTurn(turnId);
      return;
    }
    case 'turn/interrupt':
      return reply({});
    default:
      return send({ id: m.id, error: { code: -32601, message: `fake: no ${m.method}` } });
  }
});
