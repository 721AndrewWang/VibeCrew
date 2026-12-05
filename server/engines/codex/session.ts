// A bot's session on Codex (ADR 111 phase 4): one `codex app-server`, spoken to over stdio JSON-RPC.
// The thread asks before every command and patch (approvalPolicy "untrusted", no reviewer but the
// user), and every approval request goes to Crew's gate (canUseTool) as canonical calls: all must be
// allowed, or it is declined. Crew's tools run in Crew as Codex's dynamic tools. The credential
// reaches Codex only in the login request, never its command line or environment. In production the
// app-server runs in the engine jail with Crew's egress proxy as its only network (`codexLaunch`).

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import type { Effort } from '../../../shared/types';
import type { TurnHooks } from '../../agents/session';
import { logger } from '../../log';
import type { TurnResult } from '../types';
import { CodexEvents } from './events';

const log = logger('codex');

export type CodexCredentials =
  | { type: 'apiKey'; apiKey: string }
  | { type: 'chatgptAuthTokens'; accessToken: string; chatgptAccountId: string; refresh?: () => Promise<{ accessToken: string; chatgptAccountId: string }> };

export interface CodexTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Runs in Crew; its text and images (data URLs) go back to Codex. */
  run(args: unknown): Promise<{ text: string; images?: string[]; isError?: boolean }>;
}

export interface CodexSessionConfig {
  cwd: string;
  model?: string;
  effort?: Effort;
  /** Crew's instructions for the bot (Codex's developer instructions). */
  systemAppend: string;
  credentials: CodexCredentials;
  tools: CodexTool[];
  /** The thread to resume. */
  resume?: string;
  /** Starts the app-server: the jailed `codex app-server` (codexLaunch), or a stand-in in tests. A launch that fails fails the turn and ends the session. */
  launch: () => ChildProcessWithoutNullStreams | Promise<ChildProcessWithoutNullStreams>;
  onThreadId?(id: string): void;
  /** When the session ends, however it ends (its egress proxy closes). */
  onClose?(): void;
}

/** Codex's reasoning efforts: it has no "max". */
const EFFORT: Record<Exclude<Effort, ''>, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' };

/** Asks before every command and patch, with nobody but Crew to review: sent with every thread and every turn, so none falls back to Codex's own. */
const ASK = { approvalPolicy: 'untrusted', approvalsReviewer: 'user' } as const;

type Block = { type: string };
type Source = { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };

/** A Crew message as Codex's input: text and images (others, as a note of what was left out). */
function inputOf(content: string | readonly Block[]): unknown[] {
  if (typeof content === 'string') return [{ type: 'text', text: content, text_elements: [] }];
  return content.map((block) => {
    const c = block as Block & { text?: unknown; source?: unknown };
    const src = (c.type === 'image' && c.source && typeof c.source === 'object' ? c.source : {}) as Source;
    if (src.type === 'base64' && typeof src.data === 'string') return { type: 'image', url: `data:${typeof src.media_type === 'string' ? src.media_type : 'image/png'};base64,${src.data}` };
    if (src.type === 'url' && typeof src.url === 'string') return { type: 'image', url: src.url };
    return { type: 'text', text: c.type === 'text' ? String(c.text ?? '') : `[${c.type} left out]`, text_elements: [] };
  });
}

const RESUME_FAILED = Symbol.for('crew.codex.resumeFailed');

/** Whether a turn failed because its thread couldn't be resumed (gone, or unreadable): Crew starts a new one. */
export function isResumeFailure(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as Record<symbol, unknown>)[RESUME_FAILED] === true;
}

type Pending = { resolve: (r: any) => void; reject: (e: Error) => void };

export class CodexSession {
  closed = false;
  busy = false;
  lastUsed = Date.now();
  resumeId?: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private ready: Promise<void> | null = null;
  private map = new CodexEvents();
  private turn: { id?: string; hooks: TurnHooks; abort: AbortController; interrupt?: boolean; resolve: (r: TurnResult) => void; reject: (e: Error) => void } | null = null;
  private stderrTail = '';
  /** Stop was asked for before the turn was sent (Codex still starting). */
  private stopEarly = false;

  constructor(private cfg: CodexSessionConfig) {}

  /** The thread, as Crew keeps it for the chat (marked, so a Claude Code session id is never resumed here, nor this one there). */
  get sessionId(): string | undefined {
    return this.resumeId ? `codex:${this.resumeId}` : undefined;
  }

  private send(msg: unknown) {
    const stdin = this.proc?.stdin;
    // A late answer to a process that has gone is dropped, not an EPIPE that takes Crew down.
    if (!stdin || stdin.destroyed || !stdin.writable) return;
    stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private request<T = any>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The Codex session is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const proc = await this.cfg.launch();
      if (this.closed) {
        proc.kill('SIGTERM');
        throw new Error('The Codex session is closed');
      }
      this.proc = proc;
      proc.stdin.on('error', (e) => log.warn('Codex stdin:', e.message));
      proc.stderr.on('data', (d) => {
        this.stderrTail = (this.stderrTail + d).slice(-2000);
      });
      proc.on('exit', (code) => this.fail(new Error(`Codex stopped (exit code ${code}).${this.stderrTail ? `\n${this.stderrTail.trim().split('\n').slice(-4).join('\n')}` : ''}`)));
      proc.on('error', (e) => this.fail(e));
      readline.createInterface({ input: proc.stdout }).on('line', (line) => this.receive(line));
      await this.request('initialize', { clientInfo: { name: 'crew', title: 'Crew', version: '1' }, capabilities: { experimentalApi: true } });
      this.send({ method: 'initialized' });
      const c = this.cfg.credentials;
      await this.request(
        'account/login/start',
        c.type === 'apiKey' ? { type: 'apiKey', apiKey: c.apiKey } : { type: 'chatgptAuthTokens', accessToken: c.accessToken, chatgptAccountId: c.chatgptAccountId, chatgptPlanType: null },
      );
      const policy = {
        cwd: this.cfg.cwd,
        ...(this.cfg.model ? { model: this.cfg.model } : {}),
        ...ASK,
        sandbox: 'workspace-write',
        developerInstructions: this.cfg.systemAppend,
      };
      const thread = this.cfg.resume
        ? await this.request('thread/resume', { threadId: this.cfg.resume, ...policy }).catch((e: Error) => {
            const err = new Error(`Codex couldn't resume this conversation: ${e.message}`);
            Object.defineProperty(err, RESUME_FAILED, { value: true });
            throw err;
          })
        : await this.request('thread/start', {
            ...policy,
            dynamicTools: this.cfg.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.inputSchema })),
          });
      this.resumeId = thread?.thread?.id;
      if (this.resumeId) this.cfg.onThreadId?.(this.resumeId);
    })().catch((e) => {
      this.fail(e);
      throw e;
    });
    return this.ready;
  }

  private receive(line: string) {
    if (!line.trim()) return;
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      log.warn(`not JSON from Codex: ${line.slice(0, 200)}`);
      return;
    }
    this.lastUsed = Date.now();
    if (m.id !== undefined && !m.method) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p?.reject(new Error(`Codex: ${m.error.message ?? JSON.stringify(m.error)}`));
      else p?.resolve(m.result);
      return;
    }
    if (m.id !== undefined && m.method) {
      void this.answer(m.id, m.method, m.params ?? {});
      return;
    }
    if (m.method) this.notice(m.method, m.params ?? {});
  }

  /** A request from Codex: an approval for Crew's gate, a call to one of Crew's tools, a token refresh. */
  private async answer(id: number, method: string, params: Record<string, any>) {
    const reply = (result: unknown) => this.send({ id, result });
    try {
      if (method === 'item/tool/call') {
        const tool = this.cfg.tools.find((t) => t.name === params.tool);
        if (!tool) return reply({ success: false, contentItems: [{ type: 'inputText', text: `No such tool: ${params.tool}` }] });
        const r = await tool.run(params.arguments ?? {});
        return reply({ success: !r.isError, contentItems: [{ type: 'inputText', text: r.text }, ...(r.images ?? []).map((imageUrl) => ({ type: 'inputImage', imageUrl }))] });
      }
      if (method === 'account/chatgptAuthTokens/refresh') {
        const c = this.cfg.credentials;
        if (c.type !== 'chatgptAuthTokens' || !c.refresh) return this.send({ id, error: { code: -32000, message: 'Crew cannot refresh this sign-in' } });
        const t = await c.refresh();
        return reply({ accessToken: t.accessToken, chatgptAccountId: t.chatgptAccountId, chatgptPlanType: null });
      }
      if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') {
        // Anything else (a permission escalation, an elicitation, a legacy approval, a request for input)
        // Crew doesn't grant: refused as an error, not answered in a shape it doesn't take.
        return this.send({ id, error: { code: -32601, message: `Crew does not allow ${method}` } });
      }
      // An approval: Crew's gate decides on its canonical calls, all of them.
      const turn = this.turn;
      const calls = this.map.approval(method, params);
      if (!calls || !turn) return reply({ decision: 'decline' });
      // A command run in another folder: inside the project it is judged where it runs (the gate follows
      // the cd); outside the project it is refused.
      let where: string | null = null;
      if (typeof params.cwd === 'string') {
        const top = path.resolve(this.cfg.cwd);
        const at = path.resolve(top, params.cwd);
        if (at !== top && !at.startsWith(top + path.sep)) return reply({ decision: 'decline' });
        if (at !== top) where = at;
      }
      for (const raw0 of calls) {
        const cmd = (raw0.input as { command?: unknown }).command;
        const raw = where && raw0.name === 'Bash' && typeof cmd === 'string' ? { ...raw0, input: { ...raw0.input, command: `cd '${where.replace(/'/g, `'\\''`)}' && ${cmd}` } } : raw0;
        const fp = (raw.input as { file_path?: unknown }).file_path;
        // The gate decides on the path that is written: Codex's relative paths are from the thread's folder.
        const call = typeof fp === 'string' ? { ...raw, input: { ...raw.input, file_path: path.resolve(this.cfg.cwd, fp) } } : raw;
        const verdict = await turn.hooks.canUseTool(
          call.name,
          call.input as Record<string, unknown>,
          { signal: turn.abort.signal, toolUseID: String(params.itemId ?? '') } as Parameters<TurnHooks['canUseTool']>[2],
        );
        if (verdict?.behavior !== 'allow') return reply({ decision: 'decline' });
      }
      return reply({ decision: 'accept' });
    } catch (e) {
      log.warn(`answering ${method}:`, e);
      // A failure while deciding is a refusal.
      if (method === 'item/tool/call') return reply({ success: false, contentItems: [{ type: 'inputText', text: `The tool failed: ${(e as Error).message}` }] });
      return reply({ decision: 'decline' });
    }
  }

  private notice(method: string, params: Record<string, any>) {
    // Another thread's news (a sub-agent's) is not this session's.
    if (typeof params.threadId === 'string' && this.resumeId && params.threadId !== this.resumeId) return;
    const t = this.turn;
    if (method === 'turn/started' && t) this.turnKnown(params.turn?.id);
    if (method === 'turn/completed' && t?.id && params.turn?.id && params.turn.id !== t.id) return;
    // Before a patch is applied (its approval comes after this): Crew keeps what the files were.
    if (method === 'item/started' && t && params.item?.type === 'fileChange') {
      for (const c of Array.isArray(params.item.changes) ? params.item.changes : []) {
        try {
          if (typeof c?.path === 'string') t.hooks.beforeEdit(path.resolve(this.cfg.cwd, c.path));
        } catch (e) {
          log.error('beforeEdit', e);
        }
      }
    }
    try {
      for (const e of this.map.events({ method, params })) t?.hooks.onEvent(e);
    } catch (e) {
      log.error('onEvent', e);
    }
    if (method === 'turn/completed' && t) {
      this.turn = null;
      this.busy = false;
      t.resolve(this.map.result(params, this.cfg.model));
    }
  }

  async run(content: string | readonly Block[], hooks: TurnHooks): Promise<TurnResult> {
    if (this.closed) throw new Error('The Codex session is closed');
    if (this.busy) throw new Error('The session is busy');
    this.busy = true;
    this.stopEarly = false;
    try {
      await this.start();
    } catch (e) {
      this.busy = false;
      throw e;
    }
    if (this.stopEarly) {
      this.stopEarly = false;
      this.busy = false;
      return { ok: false, kind: 'error', text: 'Stopped before the turn started', sessionTokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
    }
    return new Promise<TurnResult>((resolve, reject) => {
      this.turn = { hooks, abort: new AbortController(), resolve, reject };
      const effort = this.cfg.effort ? EFFORT[this.cfg.effort] : undefined;
      this.request('turn/start', { threadId: this.resumeId, input: inputOf(content), ...ASK, ...(effort ? { effort } : {}) }).then(
        (r) => this.turnKnown(r?.turn?.id),
        (e) => {
          this.turn = null;
          this.busy = false;
          reject(e);
        },
      );
    });
  }

  /** The turn's id is known: an interrupt asked for before it is sent now. */
  private turnKnown(id: string | undefined) {
    const t = this.turn;
    if (!t || !id || t.id) return;
    t.id = id;
    if (t.interrupt) void this.interrupt();
  }

  async interrupt() {
    const t = this.turn;
    if (!t) {
      // Still starting: the turn isn't sent.
      if (this.busy) this.stopEarly = true;
      return;
    }
    // A question the gate is asking the user about this turn goes away.
    t.abort.abort();
    if (!t.id || !this.resumeId) {
      t.interrupt = true;
      return;
    }
    await this.request('turn/interrupt', { threadId: this.resumeId, turnId: t.id }).catch(() => {});
  }

  private fail(e: Error) {
    if (this.closed) return;
    this.closed = true;
    this.busy = false;
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
    const t = this.turn;
    this.turn = null;
    t?.abort.abort();
    t?.reject(e);
    this.cfg.onClose?.();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error('The Codex session is closed'));
    this.pending.clear();
    this.turn?.abort.abort();
    this.turn?.reject(new Error('The Codex session is closed'));
    this.turn = null;
    this.proc?.kill('SIGTERM');
    this.cfg.onClose?.();
  }
}
