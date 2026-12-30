import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SAFETY, DEFAULT_SUPER_AGENT } from '../shared/defaults';
import { DEFAULT_LOGO, isLogoId, type LogoId } from '../shared/logos';
import type {
  AuditEntry,
  AuthMode,
  BackgroundJob,
  Bot,
  Chat,
  ChatMessage,
  ExternalDraft,
  GatewaySettings,
  Improvement,
  PermissionLevel,
  Project,
  ProviderSettings,
  PublicSettings,
  Routine,
  RoutingRecord,
  SafetySettings,
  SandboxSettings,
  Speculation,
  SuperAgentSettings,
  Thread,
  Trigger,
  WatchdogAction,
  WatchdogProposal,
  WatchdogTick,
  WatchdogWatch,
  Worker,
} from '../shared/types';
import { normalizeWebhooks, type WebhookConfig } from './channels/webhookConfig';
import { DATA, DEFAULT_PROJECTS_ROOT, HOME_DIR } from './config';
import { loadJson, mayMissEntries, writeList, writeSettings } from './dataFiles';
import { DEFAULT_GATEWAY, normalizeGateway } from './gateway/config';
import { redact } from './hardening/redactor';
import { SCHEMA_VERSION } from './migrations';
import { normalizeSafety } from './safetyConfig';
import { DEFAULT_ALLOWED } from './sandbox';
import { normalizeSuperAgent } from './triggers/fastPath';

export function uid(prefix = ''): string {
  return prefix + crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, 'x');
}

const pendingFlushes = new Set<() => void>();

/** Writes every store that has unsaved changes. Called on shutdown. */
export function flushAll() {
  for (const f of [...pendingFlushes]) f();
}

/** A keyed collection persisted as one JSON file, saved with a short debounce. */
export class Collection<T extends { id: string }> {
  private items = new Map<string, T>();
  private timer: NodeJS.Timeout | null = null;
  private readonly flushFn = () => this.flush();

  /**
   * mkdir: create the file's folder on the first write instead of expecting it. vital: Crew doesn't
   * start when the file can't be read, instead of moving it aside.
   */
  constructor(
    private file: string,
    private opts: { mkdir?: boolean; vital?: boolean } = {},
  ) {
    for (const item of loadJson(HOME_DIR, file, 'list', { vital: !!opts.vital }).data as T[]) this.items.set(item.id, item);
  }

  all(): T[] {
    return [...this.items.values()];
  }

  get(id: string | null | undefined): T | undefined {
    return id ? this.items.get(id) : undefined;
  }

  has(id: string) {
    return this.items.has(id);
  }

  set(item: T): T {
    this.items.set(item.id, item);
    this.save();
    return item;
  }

  delete(id: string) {
    const ok = this.items.delete(id);
    if (ok) this.save();
    return ok;
  }

  /** Marks the collection dirty after an in-place mutation. */
  save() {
    if (this.timer) return;
    pendingFlushes.add(this.flushFn);
    this.timer = setTimeout(this.flushFn, 300);
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    pendingFlushes.delete(this.flushFn);
    if (this.opts.mkdir) fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeList(HOME_DIR, this.file, this.all());
  }
}

/**
 * An append-only log, one JSON snapshot per line: the last snapshot of an id wins, so an update is
 * another line. Bounded by count and age; what falls out is dropped from memory at once and from
 * the file when it is compacted (once stale lines outnumber live ones). Kept in time order.
 */
export class JsonlLog<T extends { id: string; at: number }> {
  private items = new Map<string, T>();
  private lines = 0;

  constructor(
    private file: string,
    private limits: { max: number; maxAgeMs: number },
    /** Called for each record pruned, e.g. to delete what it points at. */
    private onDrop?: (item: T) => void,
  ) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    const loaded = new Map<string, T>();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      this.lines++;
      try {
        const rec = JSON.parse(line) as T;
        if (rec?.id) loaded.set(rec.id, rec);
      } catch {
        /* a torn last line */
      }
    }
    for (const rec of [...loaded.values()].sort((a, b) => a.at - b.at)) this.items.set(rec.id, rec);
  }

  get size() {
    return this.items.size;
  }

  get(id: string | null | undefined): T | undefined {
    return id ? this.items.get(id) : undefined;
  }

  /** Oldest first. */
  all(): T[] {
    return [...this.items.values()];
  }

  /** The newest `limit` records that pass `filter`, newest first. */
  recent(limit: number, filter?: (item: T) => boolean): T[] {
    const out: T[] = [];
    const list = this.all();
    for (let i = list.length - 1; i >= 0 && out.length < limit; i--) if (!filter || filter(list[i])) out.push(list[i]);
    return out;
  }

  /** Adds a record, or a new snapshot of one already there (it keeps its place in time). */
  append(item: T) {
    this.items.set(item.id, item);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(item) + '\n');
    this.lines++;
    if (this.items.size > this.limits.max * 1.1) this.prune();
  }

  /** Drops records over the count or past the age limit; returns them. */
  prune(now = Date.now()): T[] {
    const dropped: T[] = [];
    const cutoff = now - this.limits.maxAgeMs;
    const excess = this.items.size - this.limits.max;
    for (const item of this.items.values()) {
      if (dropped.length < excess || item.at < cutoff) dropped.push(item);
      else break;
    }
    for (const item of dropped) {
      this.items.delete(item.id);
      this.onDrop?.(item);
    }
    if (this.lines > this.items.size * 2) this.compact();
    return dropped;
  }

  compact() {
    if (!fs.existsSync(path.dirname(this.file))) return;
    const body = this.all()
      .map((x) => JSON.stringify(x) + '\n')
      .join('');
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, this.file);
    this.lines = this.items.size;
  }
}

export interface Settings {
  /** Shape of the data folder; see migrations.ts. */
  schemaVersion: number;
  defaultModel: string;
  authMode: AuthMode;
  apiKey: string;
  baseUrl: string;
  /** Another provider's Anthropic-compatible endpoint (authMode 'provider'). */
  provider: ProviderSettings;
  /** Sent as ANTHROPIC_AUTH_TOKEN; never leaves the server. */
  providerToken: string;
  lanEnabled: boolean;
  port: number;
  projectsRoot: string;
  defaultPermission: PermissionLevel;
  maxHops: number;
  /** Also read by the desktop app (desktop/main.cjs) for its window, tray and Dock icons. */
  logo: LogoId;
  /** Refused for every bot, whatever its permission mode (PublicSettings.denyRules). */
  denyRules: string[];
  sandbox: SandboxSettings;
  /** `chosen`: the user set it. Up to 0.3.0 shadow routing was on, and saved, for everyone; that alone is no choice. */
  routing: { mode: 'off' | 'shadow'; chosen?: boolean };
  rotateAtTokens: number;
  wrapUpAtTokens: number;
  /** Secret for LAN access and API calls. */
  token: string;
  /** Values for ${VAR} placeholders in plugin configs (e.g. GITHUB_TOKEN). */
  pluginSecrets: Record<string, string>;
  /** Phone push (Bark) when an approval stays open this many minutes; the URL holds the device key. */
  push: { barkUrl: string; afterMinutes: number };
  /** Ask GitHub once a day whether a newer Crew is out (server/update). */
  updateCheck: boolean;
  /** The interface's language; '' follows each browser's. */
  language: PublicSettings['language'];
  /** The first-use guide was finished or skipped. */
  guideDone: boolean;
  superAgent: SuperAgentSettings;
  /** The local model gateway (ADR 009). */
  gateway: GatewaySettings;
  /** Gateway providers' keys by provider id; never leave the server except to their own provider. */
  gatewayTokens: Record<string, string>;
  /** The command guard, the credential-stripped environment and the audit log (ADR 007). */
  safety: SafetySettings;
  /** Outgoing webhooks for Router notifications, by project id (ADR 103); the URLs never leave the server except to themselves. */
  webhooks: Record<string, WebhookConfig>;
  initialized: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  schemaVersion: SCHEMA_VERSION,
  defaultModel: '',
  authMode: 'claude-code',
  apiKey: '',
  baseUrl: '',
  provider: { preset: '', baseUrl: '', model: '', fastModel: '' },
  providerToken: '',
  lanEnabled: false,
  port: 4321,
  projectsRoot: DEFAULT_PROJECTS_ROOT,
  defaultPermission: 'edits',
  maxHops: 8,
  logo: DEFAULT_LOGO,
  denyRules: [],
  sandbox: { enabled: true, allowedDomains: [...DEFAULT_ALLOWED] },
  routing: { mode: 'off' },
  rotateAtTokens: 60_000,
  wrapUpAtTokens: 120_000,
  token: '',
  pluginSecrets: {},
  push: { barkUrl: '', afterMinutes: 10 },
  updateCheck: true,
  language: '',
  guideDone: false,
  superAgent: DEFAULT_SUPER_AGENT,
  gateway: DEFAULT_GATEWAY,
  gatewayTokens: {},
  safety: DEFAULT_SAFETY,
  webhooks: {},
  initialized: false,
};

class SettingsStore {
  private data: Settings;

  constructor() {
    const saved = loadJson(HOME_DIR, DATA.settings, 'object').data as Partial<Settings>;
    // Someone who used Crew before it had a first-use guide needs none.
    this.data = { ...DEFAULT_SETTINGS, guideDone: saved.initialized === true, ...saved };
    if (!['', 'en', 'zh'].includes(this.data.language)) this.data.language = '';
    if (!isLogoId(this.data.logo)) this.data.logo = DEFAULT_LOGO;
    if (!this.data.routing?.chosen) this.data.routing = { mode: 'off' };
    if (!this.data.sandbox) this.data.sandbox = { ...DEFAULT_SETTINGS.sandbox, allowedDomains: [...DEFAULT_ALLOWED] };
    this.data.superAgent = normalizeSuperAgent(this.data.superAgent);
    this.data.gateway = normalizeGateway(this.data.gateway);
    if (!this.data.gatewayTokens || typeof this.data.gatewayTokens !== 'object') this.data.gatewayTokens = {};
    this.data.safety = normalizeSafety(this.data.safety);
    this.data.webhooks = normalizeWebhooks(this.data.webhooks);
    if (!this.data.token) {
      this.data.token = crypto.randomBytes(18).toString('base64url');
      this.persist();
    }
  }

  get(): Settings {
    return this.data;
  }

  update(patch: Partial<Settings>): Settings {
    this.data = { ...this.data, ...patch };
    this.persist();
    return this.data;
  }

  public(): PublicSettings {
    const s = this.data;
    return {
      defaultModel: s.defaultModel,
      authMode: s.authMode,
      hasApiKey: !!s.apiKey,
      baseUrl: s.baseUrl,
      provider: s.provider,
      hasProviderToken: !!s.providerToken,
      lanEnabled: s.lanEnabled,
      port: s.port,
      projectsRoot: s.projectsRoot,
      defaultPermission: s.defaultPermission,
      maxHops: s.maxHops,
      logo: s.logo,
      denyRules: s.denyRules,
      sandbox: s.sandbox || { enabled: false, allowedDomains: [] },
      routing: { mode: s.routing.mode },
      rotateAtTokens: s.rotateAtTokens ?? 60_000,
      wrapUpAtTokens: s.wrapUpAtTokens ?? 120_000,
      push: { configured: !!s.push?.barkUrl, afterMinutes: s.push?.afterMinutes ?? 10 },
      updateCheck: s.updateCheck !== false,
      language: s.language,
      guideDone: s.guideDone === true,
      superAgent: s.superAgent,
      gateway: { ...s.gateway, providers: s.gateway.providers.map((p) => ({ ...p, hasToken: !!s.gatewayTokens[p.id] })) },
      safety: s.safety,
    };
  }

  private persist() {
    writeSettings(HOME_DIR, DATA.settings, this.data);
  }
}

/**
 * Chat messages, one append-only JSONL file per chat. Each line is a full snapshot of a
 * message; the last snapshot wins. Files are compacted when they carry many stale lines.
 */
class MessageStore {
  private cache = new Map<string, Map<string, ChatMessage>>();

  private file(chatId: string) {
    return path.join(DATA.messages, `${chatId}.jsonl`);
  }

  private load(chatId: string): Map<string, ChatMessage> {
    let map = this.cache.get(chatId);
    if (map) return map;
    map = new Map();
    let lines = 0;
    try {
      for (const line of fs.readFileSync(this.file(chatId), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        lines++;
        try {
          const rec = JSON.parse(line);
          if (rec.__deleted) map.delete(rec.__deleted);
          else map.set(rec.id, rec);
        } catch {
          /* skip a torn line */
        }
      }
    } catch {
      /* new chat */
    }
    // Turns interrupted by a restart can no longer finish; what they had written stays.
    const interrupted: ChatMessage[] = [];
    for (const m of map.values()) {
      if (m.status === 'streaming' || m.status === 'queued') {
        m.status = 'stopped';
        m.interrupted = true;
        for (const p of m.parts || []) {
          if (p.type === 'tool' && p.status === 'running') p.status = 'error';
          if (p.type === 'approval' && p.status === 'pending') p.status = 'expired';
        }
        interrupted.push(m);
      }
    }
    this.cache.set(chatId, map);
    for (const m of interrupted) this.put(m);
    if (lines > 50 && lines > map.size * 2) this.compact(chatId);
    return map;
  }

  sorted(chatId: string): ChatMessage[] {
    return [...this.load(chatId).values()].sort((a, b) => a.seq - b.seq);
  }

  list(chatId: string, opts: { beforeSeq?: number; limit?: number } = {}): ChatMessage[] {
    let all = this.sorted(chatId);
    if (opts.beforeSeq !== undefined) all = all.filter((m) => m.seq < opts.beforeSeq!);
    const limit = opts.limit ?? 80;
    return all.slice(Math.max(0, all.length - limit));
  }

  get(chatId: string, id: string): ChatMessage | undefined {
    return this.load(chatId).get(id);
  }

  /** Stores the message; writes a snapshot line unless persist is false (streaming updates). */
  put(msg: ChatMessage, persist = true) {
    this.load(msg.chatId).set(msg.id, msg);
    // A tool's output may carry a secret; the file never does (ADR 104).
    if (persist) fs.appendFileSync(this.file(msg.chatId), redact(JSON.stringify(msg)) + '\n');
  }

  delete(chatId: string, id: string) {
    this.load(chatId).delete(id);
    fs.appendFileSync(this.file(chatId), JSON.stringify({ __deleted: id }) + '\n');
  }

  deleteChat(chatId: string) {
    this.cache.delete(chatId);
    fs.rmSync(this.file(chatId), { force: true });
  }

  compact(chatId: string) {
    const lines = this.sorted(chatId)
      .map((m) => redact(JSON.stringify(m)))
      .join('\n');
    const tmp = this.file(chatId) + '.tmp';
    fs.writeFileSync(tmp, lines ? lines + '\n' : '');
    fs.renameSync(tmp, this.file(chatId));
  }
}

export const settings = new SettingsStore();
export const bots = new Collection<Bot>(DATA.bots, { vital: true });
export const chats = new Collection<Chat>(DATA.chats, { vital: true });
export const projects = new Collection<Project>(DATA.projects, { vital: true });
export const routines = new Collection<Routine>(DATA.routines);
export const improvements = new Collection<Improvement>(DATA.improvements);
export const routingLog = new Collection<RoutingRecord>(DATA.routing);
export const messages = new MessageStore();

/** Payloads of triggers that have no other home, one file each, removed with the trigger. */
export const triggerPayloadFile = (id: string) => path.join(DATA.triggerPayloads, `${id}.json`);
export const TRIGGER_LIMITS = { max: 2000, maxAgeMs: 14 * 86_400_000 };
export const triggerLog = new JsonlLog<Trigger>(DATA.triggers, TRIGGER_LIMITS, (t) => {
  if (t.ref.kind === 'payload') fs.rmSync(triggerPayloadFile(t.id), { force: true });
});
export const threads = new Collection<Thread>(DATA.threads, { mkdir: true });
/** Two-layer mode's Workers; their turns are kept by `messages` under the Worker's id. */
export const workers = new Collection<Worker>(DATA.workers, { vital: true });

/**
 * A chat, project or Worker that isn't here may be missing only because its file was damaged or gone:
 * whatever removes work for want of one asks this first, and leaves it.
 */
export const entriesMayBeMissing = () =>
  mayMissEntries(
    HOME_DIR,
    [DATA.chats, DATA.projects, DATA.workers].map((f) => path.basename(f)),
  );

// Chats may be back from an earlier copy, their logs having gone on without them: a new message must
// come after those. Checked at every start while the damaged file is kept: the one that recovered it
// may have been cut off before this. The bots' own cursors stay: they read those messages once more.
if (mayMissEntries(HOME_DIR, [path.basename(DATA.chats)])) {
  for (const c of chats.all()) {
    const last = messages.sorted(c.id).at(-1)?.seq ?? 0;
    if (last <= c.seq) continue;
    c.seq = last;
    chats.save();
  }
}
/** Full duplex's background jobs; a sub-task's transcript is kept by `messages` under the job's id. */
export const jobs = new Collection<BackgroundJob>(DATA.jobs, { mkdir: true });
/** Drafts of actions that leave the machine in the user's name; they run only on the user's click. */
export const drafts = new Collection<ExternalDraft>(DATA.drafts);
export const AUDIT_LIMITS = { max: 5000, maxAgeMs: 180 * 86_400_000 };
/** Agent-authored external actions, their approvals and the guard's refusals (only while safety.audit is on). */
export const auditLog = new JsonlLog<AuditEntry>(DATA.audit, AUDIT_LIMITS);
/** Where `messages` keeps a chat's Router turns. */
export const routerLogId = (chatId: string) => `rt_${chatId}`;

/** The Watchdog's ledger: every tick (run or skipped) and maintainer turn, and every action it took or was refused. */
export const SPECULATION_LIMITS = { max: 500, maxAgeMs: 30 * 86_400_000 };
/** Speculative runs and the signals a gate refused (ADR 008). */
export const speculationLog = new JsonlLog<Speculation>(DATA.speculations, SPECULATION_LIMITS);
export const WATCHDOG_LIMITS = { max: 5000, maxAgeMs: 30 * 86_400_000 };
export const watchdogTicks = new JsonlLog<WatchdogTick>(DATA.watchdogTicks, WATCHDOG_LIMITS);
export const watchdogActions = new JsonlLog<WatchdogAction>(DATA.watchdogActions, WATCHDOG_LIMITS);
export const watchdogWatches = new Collection<WatchdogWatch>(DATA.watchdogWatches, { mkdir: true });
export const watchdogProposals = new Collection<WatchdogProposal>(DATA.watchdogProposals, { mkdir: true });
/** Where `messages` keeps the Watchdog's turns and the maintainers' messages to it. */
export const WATCHDOG_LOG = 'watchdog';
