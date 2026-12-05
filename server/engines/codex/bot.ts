// A bot on Codex (ADR 111 phase 4): what it needs from this computer, and its session. It signs in
// as the user's own Codex does (Codex's auth.json, read by Crew and handed to the app-server over its
// stdin, never its command line, environment or files), runs a Codex found where only root puts
// programs, in the engine jail with Crew's egress proxy as its only network, gets Crew's tools as
// dynamic tools and Crew's gate for every command and patch. Its state (threads, caches) lives in a
// folder of its own per chat and bot, under Crew's data.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Bot } from '../../../shared/types';
import type { SessionConfig } from '../../agents/session';
import { HOME_DIR } from '../../config';
import { jailRuntime } from '../../jail';
import { BWRAP_DIRS, findTrustedBin } from '../../sandbox';
import { codexAuthFile } from './home';
import { codexLaunch } from './launch';
import { type CodexCredentials, CodexSession, type CodexTool } from './session';
import { codexToolsFrom } from './tools';

type Env = Record<string, string | undefined>;

/** When a JWT expires (seconds since the epoch), if it says. Its signature is Codex's business. */
function expiry(token: string): number | null {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).exp;
    return typeof exp === 'number' ? exp : null;
  } catch {
    return null;
  }
}

const expired = (token: string) => {
  const exp = expiry(token);
  return exp !== null && exp * 1000 <= Date.now();
};

type Tokens = { accessToken: string; chatgptAccountId: string };

function readAuth(env: Env): { tokens: Tokens | null; apiKey: string | null; mode: unknown } | null {
  let auth: any;
  try {
    auth = JSON.parse(fs.readFileSync(codexAuthFile(env), 'utf8'));
  } catch {
    return null;
  }
  if (!auth || typeof auth !== 'object') return null;
  const t = auth.tokens;
  const tokens = t && typeof t.access_token === 'string' && t.access_token && typeof t.account_id === 'string' && t.account_id ? { accessToken: t.access_token, chatgptAccountId: t.account_id } : null;
  const apiKey = typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY ? auth.OPENAI_API_KEY : null;
  return { tokens, apiKey, mode: auth.auth_mode };
}

const SIGN_IN_AGAIN = "Codex's sign-in on this computer has expired: run `codex` once (or `codex login`) to sign in again";

/**
 * The user's Codex sign-in: their ChatGPT one (refreshed by reading the file again, which the Codex
 * on this computer keeps fresh) or their API key; null when Codex isn't signed in (or its ChatGPT
 * sign-in has expired). Never logged.
 */
export function codexCredentials(env: Env = process.env): CodexCredentials | null {
  const auth = readAuth(env);
  if (!auth) return null;
  const tokens = auth.tokens && !expired(auth.tokens.accessToken) ? auth.tokens : null;
  if (auth.apiKey && (auth.mode === 'apikey' || !tokens)) return { type: 'apiKey', apiKey: auth.apiKey };
  if (!tokens) return null;
  return {
    type: 'chatgptAuthTokens',
    ...tokens,
    refresh: async () => {
      const again = readAuth(env)?.tokens;
      if (!again || expired(again.accessToken)) throw new Error(SIGN_IN_AGAIN);
      return again;
    },
  };
}

function executableFile(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Whether Crew's user can write `p` or any folder above it (as written, and where its folders' links lead). */
function writableUp(p: string): boolean {
  const seen = new Set<string>();
  const check = (start: string) => {
    for (let at = start; ; at = path.dirname(at)) {
      if (seen.has(at)) return false;
      seen.add(at);
      try {
        fs.accessSync(at, fs.constants.W_OK);
        return true;
      } catch {
        /* not writable: go up */
      }
      if (path.dirname(at) === at) return false;
    }
  };
  try {
    return check(p) || check(fs.realpathSync(path.dirname(p)));
  } catch {
    return true;
  }
}

/**
 * What runs when `p` is started, if Crew's user can change none of it: each link on the way (npm's
 * /usr/local/bin/codex → …/codex.js), the folders holding them, and the file itself. Null: it could be
 * swapped (a link repointed, a file replaced) by Crew's user, and so by a bot outside the jail.
 */
function unswappable(p: string): string | null {
  let at = p;
  for (let hops = 0; hops < 40; hops++) {
    if (writableUp(at)) return null;
    let link: string;
    try {
      if (!fs.lstatSync(at).isSymbolicLink()) return fs.realpathSync(at);
      link = fs.readlinkSync(at);
    } catch {
      return null;
    }
    at = path.resolve(path.dirname(at), link);
  }
  return null;
}

/**
 * The Codex a bot runs. It is handed the user's sign-in, so like bwrap and socat it is looked up only
 * in the system's own folders, never on PATH, where a folder an agent can write to could hold one;
 * and what it is (npm's link followed) must be root's too, not a file Crew's user (and so a bot
 * outside the jail) could replace. CREW_CODEX (an absolute path) names it elsewhere, set only by
 * whoever starts Crew.
 */
export function findCodex(env: Env = process.env, dirs: string[] = BWRAP_DIRS): string | null {
  const named = env.CREW_CODEX?.trim();
  if (named) return path.isAbsolute(named) && executableFile(named) ? named : null;
  // What runs, resolved: started by that path, not through a link.
  for (const d of dirs) {
    const p = path.join(d, 'codex');
    const real = executableFile(p) ? unswappable(p) : null;
    if (real) return real;
  }
  return null;
}

/** The bot's model for Codex: its own when it names one of Codex's; a Claude model leaves Codex its default. */
export function codexModel(model: string | undefined): string | undefined {
  const m = model?.trim();
  return m && !/claude|opus|sonnet|haiku|fable/i.test(m) ? m : undefined;
}

export type CodexReady = { ok: true; codex: string; bwrap: string; socat: string; credentials: CodexCredentials } | { ok: false; why: string };

/** Whether a bot can run on Codex here, and if not, what to do about it. */
export function codexReady(env: Env = process.env): CodexReady {
  if (process.platform !== 'linux') return { ok: false, why: "Codex runs only in Crew's engine jail, which needs Linux" };
  const codex = findCodex(env);
  if (!codex) return { ok: false, why: `Codex isn't installed where Crew looks for it (${BWRAP_DIRS.join(', ')}, or CREW_CODEX): install it with \`npm install -g @openai/codex\`` };
  const jail = jailRuntime();
  const socat = findTrustedBin('socat');
  if (!jail?.pid || !socat) return { ok: false, why: "Codex runs only in Crew's engine jail, which needs bubblewrap (with its own process namespace) and socat" };
  const credentials = codexCredentials(env);
  if (!credentials) return { ok: false, why: 'Sign in to Codex on this computer first: run `codex login` (or `codex` once, if its sign-in has expired)' };
  return { ok: true, codex, bwrap: jail.bin, socat, credentials };
}

/** Where bots' Codex sessions keep their state: a folder per chat and bot. */
export const codexStatesDir = () => path.join(HOME_DIR, 'codex');

/** The folder a bot's Codex keeps its state in, for one chat. */
export const codexStateDir = (chatId: string, botId: string) => path.join(codexStatesDir(), `${chatId}-${botId}`.replace(/[^\w-]/g, '_'));

/** Removes the Codex state (its threads) of a chat, of a bot, or of a bot in one chat: it goes with what it belonged to. */
export function forgetCodexState(o: { chatId?: string; botId?: string }, dir = codexStatesDir()) {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const [chat, bot] = n.split('-');
    if ((o.chatId && chat !== o.chatId) || (o.botId && bot !== o.botId) || (!o.chatId && !o.botId)) continue;
    fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  }
}

/** The kept session to resume on this engine: a Codex thread (`codex:…`) only on Codex, a Claude Code session only there. */
export function resumeFor(id: string | undefined, engine: Bot['engine']): string | undefined {
  if (!id) return undefined;
  return id.startsWith('codex:') === (engine === 'codex') ? id : undefined;
}

/** What a thread's tools were: Codex keeps a thread's dynamic tools, and a resume can't change them. */
export function toolSignature(tools: CodexTool[]): string {
  const h = createHash('sha256');
  for (const t of [...tools].sort((a, b) => a.name.localeCompare(b.name))) h.update(JSON.stringify([t.name, t.description, t.inputSchema]));
  return h.digest('hex').slice(0, 12);
}

/** The thread in a kept Codex session id (`codex:<thread>@<tools>`) to resume with these tools: none when they changed (a new thread gets them). */
export function threadToResume(stored: string | undefined, tools: CodexTool[]): string | undefined {
  const m = /^codex:([^@]+)@([0-9a-f]+)$/.exec(stored ?? '');
  return m && m[2] === toolSignature(tools) ? m[1] : undefined;
}

/** On Codex, Crew's tools are dynamic tools: the instructions written for Claude Code say how they're called there. */
const TOOL_NAMES_NOTE = "\n\nYou run on Codex here: Crew's tools named mcp__crew__<name> above are your tools crew__<name> (and mcp__<server>__<tool> is <server>__<tool>).";

/**
 * A bot's session on Codex for a chat: Crew's session config (its instructions, tools, gate) on the
 * jailed app-server. What keeps it from running here (no Codex, no jail, no sign-in, no project) fails
 * its turn, saying so. A thread is resumed only from a Codex session id kept with the same tools
 * (`codex:<thread>@<tools>`).
 */
export function codexBotSession(o: {
  chatId: string;
  botId: string;
  project: string | null;
  /** The bot's own model setting (the chat's switch applied), not the one routed for Claude Code. */
  model: string;
  cfg: SessionConfig;
  onSessionId(id: string): void;
  env?: Env;
}): CodexSession {
  const ready: CodexReady = o.project ? codexReady(o.env) : { ok: false, why: 'A bot on Codex needs a project to work in: pick one for this chat' };
  const project = o.project ?? o.cfg.cwd;
  let closeProxy: (() => Promise<void>) | undefined;
  const tools = codexToolsFrom(o.cfg.mcpServers, (name, input) => o.cfg.deniedReason?.(name, input) ?? null);
  const sig = toolSignature(tools);
  const session: CodexSession = new CodexSession({
    cwd: project,
    model: codexModel(o.model),
    effort: o.cfg.effort,
    systemAppend: o.cfg.systemAppend + TOOL_NAMES_NOTE,
    // Not ready: launch fails the turn before anything is sent, so there is nothing to sign in with.
    credentials: ready.ok ? ready.credentials : { type: 'apiKey', apiKey: '' },
    tools,
    resume: threadToResume(o.cfg.resume, tools),
    launch: async () => {
      if (!ready.ok) throw new Error(ready.why);
      const l = await codexLaunch({ project, stateDir: codexStateDir(o.chatId, o.botId), statesDir: codexStatesDir(), bwrap: ready.bwrap, socat: ready.socat, codex: ready.codex });
      if (session.closed) {
        await l.close();
        throw new Error('The Codex session is closed');
      }
      closeProxy = l.close;
      return l.launch();
    },
    onThreadId: (id) => o.onSessionId(`codex:${id}@${sig}`),
    onClose: () => void closeProxy?.(),
  });
  return session;
}
