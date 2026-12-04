import { create } from 'zustand';
import { DEFAULT_SAFETY, DEFAULT_SUPER_AGENT } from '../../shared/defaults';
import { DEFAULT_LOGO, isLogoId, type LogoId } from '../../shared/logos';
import { WORKER_ACTIVE } from '../../shared/status';
import type {
  Attachment,
  AuditEntry,
  AuthStatus,
  BackgroundJob,
  Bootstrap,
  Bot,
  BotStatus,
  BotTemplate,
  Chat,
  ChatMessage,
  CheckRunState,
  ConsoleEntry,
  DevServerState,
  ExternalDraft,
  PluginDef,
  PreviewInfo,
  Project,
  ProviderPreset,
  PublicSettings,
  RecordedStep,
  RouterInfo,
  Routine,
  SandboxStatus,
  ServerError,
  ServerEvent,
  Skill,
  Speculation,
  TestRunState,
  Thread,
  Trigger,
  TurnSummary,
  UsageSummary,
  WatchdogInfo,
  Worker,
} from '../../shared/types';
import { api } from './api';
import { desktop } from './desktop';
import { firstNotice } from './utils';

export type View = 'chat' | 'bots' | 'skills' | 'routines' | 'projects' | 'triggers' | 'activity' | 'watchdog' | 'settings';
export type ComputerTab = 'browser' | 'files' | 'terminal' | 'tests' | 'problems' | 'api' | 'changes';
/** The wide pane's workbench (ComputerPane): a view in the side bar, an editor, and the bottom panel. */
export type SideView = 'explorer' | 'scm' | 'testing';
export type EditorTab = 'browser' | 'files' | 'api';
export type PanelTab = 'terminal' | 'problems';
export interface ComputerLayout {
  open: boolean;
  /** The one tab the narrow pane shows; the last one asked for. */
  tab: ComputerTab;
  width: number;
  maximized: boolean;
  /** The workbench's side bar view (null: closed), editor, and bottom panel, with their sizes in pixels. */
  side?: SideView | null;
  sideWidth?: number;
  editor?: EditorTab;
  panel?: PanelTab;
  panelOpen?: boolean;
  panelHeight?: number;
}

/** Where a tab is in the workbench: asking for a tab shows it in either layout. */
export function withTab(c: ComputerLayout, tab: ComputerTab): ComputerLayout {
  const slot: Partial<ComputerLayout> =
    tab === 'browser' || tab === 'files' || tab === 'api' ? { editor: tab } : tab === 'changes' ? { side: 'scm' } : tab === 'tests' ? { side: 'testing' } : { panel: tab, panelOpen: true };
  return { ...c, ...slot, tab };
}
export type Device = 'fill' | 'desktop' | 'tablet' | 'mobile';

export interface PreviewUi {
  path: string;
  title: string;
  console: ConsoleEntry[];
  picking: boolean;
  recording: boolean;
  steps: RecordedStep[];
  reloadKey: number;
  device: Device;
  /** Set when the iframe should navigate somewhere (bumped nonce). */
  navigate?: { path: string; nonce: number };
}

export interface Draft {
  text: string;
  attachments: Attachment[];
}

export interface MsgState {
  list: ChatMessage[];
  loaded: boolean;
  hasMore: boolean;
  loading: boolean;
}

export interface Toast {
  id: number;
  title: string;
  body?: string;
  level: 'info' | 'success' | 'warn' | 'error';
  chatId?: string;
}

export interface AppState {
  booted: boolean;
  connected: boolean;
  bootError?: string;
  version: string;
  settings: PublicSettings;
  auth: AuthStatus;
  features: { pty: boolean; browser: boolean; sandbox: SandboxStatus };
  /** botId → spend today and this month. */
  usage: Record<string, UsageSummary>;
  models: { id: string; label: string }[];
  providers: ProviderPreset[];
  templates: BotTemplate[];
  plugins: PluginDef[];
  lanUrl?: string;
  bots: Record<string, Bot>;
  chats: Record<string, Chat>;
  projects: Record<string, Project>;
  skills: Skill[];
  routines: Record<string, Routine>;
  statuses: Record<string, BotStatus>;
  /** Two-layer mode: Workers not yet dismissed, and each chat's Router. */
  workers: Record<string, Worker>;
  routers: Record<string, RouterInfo>;
  /** The Watchdog's live state, once the server has sent it (or the Watchdog page loaded it). */
  watchdog: WatchdogInfo | null;
  /** Full duplex: background jobs of full-duplex bots. */
  jobs: Record<string, BackgroundJob>;
  /** External-action drafts (ADR 007), by id: pending ones and the latest decided. */
  actionDrafts: Record<string, ExternalDraft>;
  /** Speculative runs (ADR 008), by id: ready fixes and the latest others, kept live. */
  speculations: Record<string, Speculation>;
  /** The audit log's newest entries, newest first: loaded by Settings → Safety, then kept live. */
  audit: { entries: AuditEntry[]; loaded: boolean };
  devServers: Record<string, DevServerState>;
  previews: Record<string, PreviewInfo>;
  devLogs: Record<string, string>;
  /** The errors in each project's dev server output (server/logErrors), oldest first. */
  devErrors: Record<string, ServerError[]>;
  /** Per project, the version of the newest error list taken (from the server's counter): an older reply never replaces it. */
  devErrorsVersion: Record<string, number>;
  /** Each project's last test run (the Tests tab loads it, then events keep it live), and its output. */
  tests: Record<string, TestRunState>;
  testLogs: Record<string, string>;
  checks: Record<string, CheckRunState>;
  checkLogs: Record<string, string>;
  msgs: Record<string, MsgState>;
  turns: Record<string, TurnSummary[]>;
  /** The Trigger bus's recent events, newest first; loaded by the Triggers view, then kept live. */
  triggers: { list: Trigger[]; threads: Record<string, Thread>; loaded: boolean };
  /** Bumped when files change on disk, per project. */
  filesVersion: Record<string, number>;
  lastChanged: Record<string, string[]>;

  view: View;
  activeChatId: string | null;
  computer: ComputerLayout;
  focusTurn?: { chatId: string; turnId: string; path?: string; nonce: number };
  openFile?: { projectId: string; path: string; line?: number; nonce: number };
  /** Asks the terminal tab to open a new terminal running this command. */
  terminalRequest?: { command: string; nonce: number };
  drafts: Record<string, Draft>;
  preview: Record<string, PreviewUi>;
  toasts: Toast[];
  mobilePane: 'list' | 'chat' | 'computer';
  modal:
    | null
    | { kind: 'newGroup' }
    | { kind: 'newBot' }
    | { kind: 'botEditor'; botId: string }
    | { kind: 'newProject' }
    | { kind: 'chatSettings'; chatId: string }
    | { kind: 'saveRecording'; projectId: string }
    | { kind: 'trace'; chatId: string; msgId: string }
    /** A Worker's transcript, or (no workerId) the chat's Router log. */
    | { kind: 'agentLog'; chatId: string; workerId?: string }
    /** A background job's full log (a command) or transcript (a sub-task). */
    | { kind: 'jobLog'; jobId: string }
    /** A Trigger with its Thread and neighbours, opened from wherever its id is shown. */
    | { kind: 'trigger'; triggerId: string };
}

const LS_UI = 'vc-ui';

/** The logo last seen (App.tsx keeps it), so the boot screen shows it before the settings arrive. */
function cachedLogo(): LogoId {
  try {
    const v = localStorage.getItem('vc-logo');
    return isLogoId(v) ? v : DEFAULT_LOGO;
  } catch {
    return DEFAULT_LOGO;
  }
}

function loadUi(): Partial<AppState> {
  try {
    const s = JSON.parse(localStorage.getItem(LS_UI) || '{}');
    return { computer: { open: true, tab: 'browser', width: 46, maximized: false, ...s.computer }, activeChatId: s.activeChatId ?? null, drafts: s.drafts || {} };
  } catch {
    return {};
  }
}

export const useStore = create<AppState>(() => ({
  booted: false,
  connected: false,
  version: '',
  settings: {
    defaultModel: '',
    authMode: 'claude-code',
    hasApiKey: false,
    baseUrl: '',
    provider: { preset: '', baseUrl: '', model: '', fastModel: '' },
    hasProviderToken: false,
    lanEnabled: false,
    port: 4321,
    projectsRoot: '',
    defaultPermission: 'edits',
    maxHops: 8,
    logo: cachedLogo(),
    denyRules: [],
    sandbox: { enabled: false, allowedDomains: [] },
    routing: { mode: 'off' },
    rotateAtTokens: 60_000,
    wrapUpAtTokens: 120_000,
    push: { configured: false, afterMinutes: 10 },
    gateway: { enabled: false, port: 0, providers: [], groups: [], defaultTarget: '', fastTarget: '', roles: {}, windows: [], masking: false },
    safety: DEFAULT_SAFETY,
    // The policy box stays empty until the server sends the real settings.
    superAgent: { ...DEFAULT_SUPER_AGENT, policies: '' },
  },
  auth: { cliFound: false, loggedIn: false, method: 'unknown', ready: false, checkedAt: 0 },
  features: { pty: false, browser: false, sandbox: { available: false, missing: [] } },
  usage: {},
  models: [],
  providers: [],
  templates: [],
  plugins: [],
  bots: {},
  chats: {},
  projects: {},
  skills: [],
  routines: {},
  statuses: {},
  workers: {},
  jobs: {},
  routers: {},
  watchdog: null,
  actionDrafts: {},
  speculations: {},
  audit: { entries: [], loaded: false },
  devServers: {},
  previews: {},
  devLogs: {},
  devErrors: {},
  devErrorsVersion: {},
  tests: {},
  testLogs: {},
  checks: {},
  checkLogs: {},
  msgs: {},
  turns: {},
  triggers: { list: [], threads: {}, loaded: false },
  filesVersion: {},
  lastChanged: {},
  view: 'chat',
  activeChatId: null,
  computer: { open: true, tab: 'browser', width: 46, maximized: false },
  drafts: {},
  preview: {},
  toasts: [],
  mobilePane: 'list',
  modal: null,
  ...loadUi(),
}));

const set = useStore.setState;
const get = useStore.getState;

let saveTimer: number | undefined;
useStore.subscribe((s) => {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(LS_UI, JSON.stringify({ computer: s.computer, activeChatId: s.activeChatId, drafts: s.drafts }));
    } catch {
      /* storage full or blocked */
    }
  }, 400);
});

const byId = <T extends { id: string }>(list: T[]) => Object.fromEntries(list.map((x) => [x.id, x]));

// ---------------------------------------------------------------- boot

export async function boot() {
  try {
    const b: Bootstrap = await api.bootstrap();
    const cur = get();
    const chats = byId(b.chats);
    let active = cur.activeChatId && chats[cur.activeChatId] ? cur.activeChatId : null;
    const fromHash = location.hash.match(/^#\/chat\/(.+)$/)?.[1];
    if (fromHash && chats[fromHash]) active = fromHash;
    if (!active) active = b.chats.find((c) => c.kind === 'group')?.id || b.chats[0]?.id || null;
    set({
      booted: true,
      bootError: undefined,
      version: b.version,
      settings: b.settings,
      auth: b.auth,
      features: b.features,
      usage: b.usage || {},
      models: b.models,
      providers: b.providers || [],
      templates: b.templates,
      plugins: b.plugins,
      lanUrl: b.lanUrl,
      bots: byId(b.bots),
      chats,
      projects: byId(b.projects),
      skills: b.skills,
      routines: byId(b.routines),
      statuses: b.statuses,
      workers: byId(b.workers || []),
      jobs: byId(b.jobs || []),
      routers: Object.fromEntries((b.routers || []).map((r) => [r.chatId, r])),
      actionDrafts: byId(b.drafts || []),
      speculations: byId(b.speculations || []),
      devServers: Object.fromEntries(b.devServers.map((d) => [d.projectId, d])),
      previews: Object.fromEntries(b.previews.map((p) => [p.projectId, p])),
      activeChatId: active,
      // Messages (and triggers) may have moved on while disconnected.
      msgs: {},
      triggers: { list: [], threads: {}, loaded: false },
      mobilePane: cur.booted ? cur.mobilePane : active && window.innerWidth > 760 ? 'chat' : 'list',
    });
    if (active) {
      if (location.hash !== `#/chat/${active}`) history.replaceState(null, '', `#/chat/${active}`);
      void loadMessages(active);
    }
  } catch (e) {
    set({ bootError: (e as Error).message });
  }
}

// ---------------------------------------------------------------- events

function upsertMsg(list: ChatMessage[], msg: ChatMessage): ChatMessage[] {
  const i = list.findIndex((m) => m.id === msg.id);
  if (i >= 0) {
    const next = list.slice();
    next[i] = msg;
    return next;
  }
  const next = [...list, msg];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

function patchMsg(chatId: string, id: string, fn: (m: ChatMessage) => ChatMessage) {
  const st = get().msgs[chatId];
  if (!st) return;
  const i = st.list.findIndex((m) => m.id === id);
  if (i < 0) return;
  const list = st.list.slice();
  list[i] = fn(list[i]);
  set({ msgs: { ...get().msgs, [chatId]: { ...st, list } } });
}

let notifyPermissionAsked = false;

function systemNotify(title: string, body: string, chatId?: string) {
  if (!('Notification' in window) || !document.hidden) return;
  if (Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, { body, icon: '/icon.svg', tag: chatId });
    n.onclick = () => {
      // The desktop app may have hidden its window to the tray.
      desktop?.show();
      window.focus();
      if (chatId) openChat(chatId);
      n.close();
    };
  } catch {
    /* some platforms only allow notifications from a service worker */
  }
}

export function askNotificationPermission() {
  if (notifyPermissionAsked || !('Notification' in window) || Notification.permission !== 'default') return;
  notifyPermissionAsked = true;
  void Notification.requestPermission();
}

export function applyEvent(ev: ServerEvent) {
  const s = get();
  switch (ev.t) {
    case 'chat':
      set({ chats: { ...s.chats, [ev.chat.id]: ev.chat } });
      break;
    case 'chat_deleted': {
      const chats = { ...s.chats };
      delete chats[ev.id];
      set({ chats, activeChatId: s.activeChatId === ev.id ? null : s.activeChatId });
      break;
    }
    case 'bot':
      set({ bots: { ...s.bots, [ev.bot.id]: ev.bot } });
      break;
    case 'bot_deleted': {
      const bots = { ...s.bots };
      delete bots[ev.id];
      set({ bots });
      break;
    }
    case 'bot_status':
      set({ statuses: { ...s.statuses, [ev.botId]: ev.status } });
      break;
    case 'msg': {
      const st = s.msgs[ev.msg.chatId];
      if (st?.loaded) set({ msgs: { ...s.msgs, [ev.msg.chatId]: { ...st, list: upsertMsg(st.list, ev.msg) } } });
      if (ev.msg.chatId === s.activeChatId && ev.msg.role === 'bot' && ev.msg.status !== 'streaming' && !document.hidden) void api.read(ev.msg.chatId).catch(() => {});
      break;
    }
    case 'usage':
      set({ usage: ev.usage });
      break;
    case 'msg_deleted': {
      const st = s.msgs[ev.chatId];
      if (st) set({ msgs: { ...s.msgs, [ev.chatId]: { ...st, list: st.list.filter((m) => m.id !== ev.id) } } });
      break;
    }
    case 'msg_part':
      patchMsg(ev.chatId, ev.id, (m) => {
        const parts = (m.parts || []).slice();
        parts[ev.index] = ev.part;
        return { ...m, parts };
      });
      break;
    case 'msg_text':
      patchMsg(ev.chatId, ev.id, (m) => {
        const parts = (m.parts || []).slice();
        const p = parts[ev.index];
        if (p && (p.type === 'text' || p.type === 'thinking')) parts[ev.index] = { ...p, text: p.text + ev.delta };
        return { ...m, parts };
      });
      break;
    case 'project':
      set({ projects: { ...s.projects, [ev.project.id]: ev.project } });
      break;
    case 'project_deleted': {
      const projects = { ...s.projects };
      delete projects[ev.id];
      set({ projects });
      break;
    }
    case 'devserver':
      set({ devServers: { ...s.devServers, [ev.state.projectId]: ev.state } });
      break;
    case 'devserver_log': {
      const cur = (s.devLogs[ev.projectId] || '') + ev.data;
      set({ devLogs: { ...s.devLogs, [ev.projectId]: cur.length > 300_000 ? cur.slice(-200_000) : cur } });
      break;
    }
    case 'tests':
      applyTestRun(ev.state, 'live');
      break;
    case 'checks':
      applyCheckRun(ev.state, 'live');
      break;
    case 'checks_log': {
      const cur = (s.checkLogs[ev.projectId] || '') + ev.data;
      set({ checkLogs: { ...s.checkLogs, [ev.projectId]: cur.length > 300_000 ? cur.slice(-200_000) : cur } });
      break;
    }
    case 'devserver_errors':
      applyDevErrors(ev.projectId, ev.errors, ev.version);
      break;
    case 'tests_log': {
      const cur = (s.testLogs[ev.projectId] || '') + ev.data;
      set({ testLogs: { ...s.testLogs, [ev.projectId]: cur.length > 300_000 ? cur.slice(-200_000) : cur } });
      break;
    }
    case 'preview':
      set({ previews: { ...s.previews, [ev.info.projectId]: ev.info } });
      break;
    case 'files_changed':
      set({
        filesVersion: { ...s.filesVersion, [ev.projectId]: (s.filesVersion[ev.projectId] || 0) + 1 },
        lastChanged: { ...s.lastChanged, [ev.projectId]: ev.paths },
      });
      break;
    case 'routine':
      set({ routines: { ...s.routines, [ev.routine.id]: ev.routine } });
      break;
    case 'routine_deleted': {
      const routines = { ...s.routines };
      delete routines[ev.id];
      set({ routines });
      break;
    }
    case 'skill':
      set({ skills: [...s.skills.filter((k) => k.name !== ev.skill.name), ev.skill] });
      break;
    case 'skill_deleted':
      set({ skills: s.skills.filter((k) => k.name !== ev.name) });
      break;
    case 'turn': {
      const list = s.turns[ev.turn.chatId];
      if (list) set({ turns: { ...s.turns, [ev.turn.chatId]: [ev.turn, ...list.filter((t) => t.id !== ev.turn.id)] } });
      break;
    }
    case 'settings':
      set({ settings: ev.settings });
      break;
    case 'trigger': {
      const cur = s.triggers;
      if (!cur.loaded) break;
      // A decision arrives as a new snapshot of a trigger already listed: it keeps its place.
      const i = cur.list.findIndex((t) => t.id === ev.trigger.id);
      const list = i >= 0 ? cur.list.map((t, j) => (j === i ? ev.trigger : t)) : [ev.trigger, ...cur.list].slice(0, TRIGGERS_KEPT);
      set({ triggers: { list, threads: { ...cur.threads, [ev.thread.id]: ev.thread }, loaded: true } });
      break;
    }
    case 'worker': {
      const workers = { ...s.workers };
      if (ev.worker.dismissedAt) delete workers[ev.worker.id];
      else workers[ev.worker.id] = ev.worker;
      set({ workers });
      break;
    }
    case 'worker_deleted': {
      const workers = { ...s.workers };
      delete workers[ev.id];
      set({ workers });
      break;
    }
    case 'router':
      set({ routers: { ...s.routers, [ev.router.chatId]: ev.router } });
      break;
    case 'watchdog':
      set({ watchdog: ev.watchdog });
      break;
    case 'job':
      set({ jobs: { ...s.jobs, [ev.job.id]: ev.job } });
      break;
    case 'job_deleted': {
      const jobs = { ...s.jobs };
      delete jobs[ev.id];
      set({ jobs });
      break;
    }
    case 'draft':
      set({ actionDrafts: { ...s.actionDrafts, [ev.draft.id]: ev.draft } });
      break;
    case 'speculation':
      set({ speculations: { ...s.speculations, [ev.speculation.id]: ev.speculation } });
      break;
    case 'audit':
      if (s.audit.loaded) set({ audit: { loaded: true, entries: [ev.entry, ...s.audit.entries].slice(0, 500) } });
      break;
    case 'auth':
      set({ auth: ev.auth });
      break;
    case 'notify': {
      const viewing = ev.chatId && ev.chatId === s.activeChatId && s.view === 'chat' && !document.hidden;
      if (ev.level === 'success' && viewing) break;
      if (!firstNotice(ev.key)) break;
      toast(ev.title, ev.body, ev.level || 'info', ev.chatId);
      systemNotify(ev.title, ev.body, ev.chatId);
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------- actions

let toastSeq = 0;
export function toast(title: string, body?: string, level: Toast['level'] = 'info', chatId?: string) {
  const t: Toast = { id: ++toastSeq, title, body, level, chatId };
  set({ toasts: [...get().toasts.slice(-4), t] });
  window.setTimeout(() => dismissToast(t.id), level === 'error' ? 9000 : 5000);
}

export function dismissToast(id: number) {
  set({ toasts: get().toasts.filter((t) => t.id !== id) });
}

export function setView(view: View) {
  set({ view, mobilePane: view === 'chat' ? get().mobilePane : 'chat' });
}

export function openChat(chatId: string, fromAddress = false) {
  const c = get().chats[chatId];
  set({ view: 'chat', activeChatId: chatId, mobilePane: 'chat' });
  // Each chat gets its own history entry, so back and forward move between chats.
  const hash = `#/chat/${chatId}`;
  if (!fromAddress && location.hash !== hash) history.pushState(null, '', hash);
  void loadMessages(chatId);
  if (c?.unread) void api.read(chatId).catch(() => {});
}

/** Follows the address: back/forward, links to `#/chat/<id>`, or an edited URL. */
function followAddress() {
  const id = location.hash.match(/^#\/chat\/(.+)$/)?.[1];
  if (!id || !get().booted || !get().chats[id]) return;
  if (id !== get().activeChatId || get().view !== 'chat') openChat(id, true);
}
window.addEventListener('hashchange', followAddress);
window.addEventListener('popstate', followAddress);

export async function loadMessages(chatId: string, older = false) {
  const st = get().msgs[chatId];
  if (st?.loading) return;
  if (st?.loaded && !older) return;
  const before = older && st?.list.length ? st.list[0].seq : undefined;
  set({ msgs: { ...get().msgs, [chatId]: { list: st?.list || [], loaded: st?.loaded || false, hasMore: st?.hasMore || false, loading: true } } });
  try {
    const r = await api.messages(chatId, before);
    const cur = get().msgs[chatId];
    const merged = older ? [...r.messages, ...(cur?.list || [])] : r.messages;
    // Keep any live messages that arrived while loading.
    const ids = new Set(merged.map((m) => m.id));
    for (const m of cur?.list || []) if (!ids.has(m.id)) merged.push(m);
    merged.sort((a, b) => a.seq - b.seq);
    set({ msgs: { ...get().msgs, [chatId]: { list: merged, loaded: true, hasMore: r.hasMore, loading: false } } });
  } catch (e) {
    set({ msgs: { ...get().msgs, [chatId]: { list: st?.list || [], loaded: false, hasMore: false, loading: false } } });
    toast("Couldn't load messages", (e as Error).message, 'error');
  }
}

const TRIGGERS_KEPT = 300;

/** Loads the recent triggers; after that the view stays current from the server's events. */
export async function loadTriggers() {
  try {
    const r = await api.triggers(TRIGGERS_KEPT);
    set({ triggers: { list: r.triggers, threads: r.threads, loaded: true } });
    return r;
  } catch (e) {
    toast("Couldn't load triggers", (e as Error).message, 'error');
    return null;
  }
}

/** Loads a Router's or a Worker's log into `msgs` under its id; live events keep it current after that. */
export async function loadLog(logId: string, request: Promise<{ messages: ChatMessage[] }>) {
  try {
    const r = await request;
    set({ msgs: { ...get().msgs, [logId]: { list: r.messages, loaded: true, hasMore: false, loading: false } } });
  } catch (e) {
    toast("Couldn't load the transcript", (e as Error).message, 'error');
  }
}

/** The chat runs in two layers: its Router talks to the user and dispatches Workers. */
export function routerModeOf(chat: Chat | null | undefined, settings: PublicSettings = get().settings): boolean {
  return !!chat && chat.kind === 'group' && settings.superAgent.enabled && settings.superAgent.router.enabled;
}

/** The chat's Router is thinking or has events waiting, or one of its Workers is active. */
export function useLayersBusy(chatId: string): boolean {
  return useStore((s) => {
    const r = s.routers[chatId];
    return (!!r && (r.state === 'thinking' || r.queued > 0)) || Object.values(s.workers).some((w) => w.chatId === chatId && WORKER_ACTIVE.has(w.status));
  });
}

export async function loadTurns(chatId: string) {
  try {
    const list = await api.turns(chatId);
    set({ turns: { ...get().turns, [chatId]: list } });
  } catch {
    /* shown as empty */
  }
}

export function draftOf(chatId: string): Draft {
  return get().drafts[chatId] || { text: '', attachments: [] };
}

export function setDraft(chatId: string, patch: Partial<Draft>) {
  const cur = draftOf(chatId);
  set({ drafts: { ...get().drafts, [chatId]: { ...cur, ...patch } } });
}

export function addAttachment(chatId: string, a: Attachment) {
  const cur = draftOf(chatId);
  set({ drafts: { ...get().drafts, [chatId]: { ...cur, attachments: [...cur.attachments, a] } } });
}

export function removeAttachment(chatId: string, id: string) {
  const cur = draftOf(chatId);
  set({ drafts: { ...get().drafts, [chatId]: { ...cur, attachments: cur.attachments.filter((a) => a.id !== id) } } });
}

export async function sendMessage(chatId: string, textOverride?: string) {
  const d = draftOf(chatId);
  const text = (textOverride ?? d.text).trim();
  if (!text && !d.attachments.length) return;
  set({ drafts: { ...get().drafts, [chatId]: { text: '', attachments: [] } } });
  askNotificationPermission();
  try {
    const msg = await api.send(chatId, text, d.attachments);
    const st = get().msgs[chatId];
    if (st?.loaded) set({ msgs: { ...get().msgs, [chatId]: { ...st, list: upsertMsg(st.list, msg) } } });
  } catch (e) {
    set({ drafts: { ...get().drafts, [chatId]: d } });
    toast('Send failed', (e as Error).message, 'error');
  }
}

export function setComputer(patch: Partial<ComputerLayout>) {
  const next = { ...get().computer, ...patch };
  set({ computer: patch.tab ? withTab(next, patch.tab) : next });
}

export function previewOf(projectId: string): PreviewUi {
  return get().preview[projectId] || { path: '/', title: '', console: [], picking: false, recording: false, steps: [], reloadKey: 0, device: 'fill' };
}

export function updatePreview(projectId: string, patch: Partial<PreviewUi> | ((p: PreviewUi) => Partial<PreviewUi>)) {
  const cur = previewOf(projectId);
  const p = typeof patch === 'function' ? patch(cur) : patch;
  set({ preview: { ...get().preview, [projectId]: { ...cur, ...p } } });
}

export function focusTurn(chatId: string, turnId: string, path?: string) {
  set({ focusTurn: { chatId, turnId, path, nonce: Date.now() }, computer: withTab({ ...get().computer, open: true }, 'changes'), mobilePane: 'computer' });
}

/**
 * Takes a test run's state from an event ('live'), the response to starting it ('start') or a
 * fetch. A new run (another startedAt) clears the output. A response or a fetch can be older than
 * the events of the same run, so it never replaces them (a fetch never replaces a later run either);
 * a fetch only updates the runners the project has.
 */
export function applyTestRun(run: TestRunState, from: 'live' | 'start' | 'fetch') {
  const s = get();
  const cur = s.tests[run.projectId];
  const sameRun = !!cur && cur.startedAt === run.startedAt;
  if (from !== 'live' && cur && (sameRun || (cur.startedAt ?? 0) > (run.startedAt ?? 0))) {
    if (cur.runners.join() !== run.runners.join()) set({ tests: { ...s.tests, [run.projectId]: { ...cur, runners: run.runners } } });
    return;
  }
  set({ tests: { ...s.tests, [run.projectId]: run }, ...(!sameRun && from !== 'fetch' && { testLogs: { ...s.testLogs, [run.projectId]: '' } }) });
}

/** Takes a check run's state as applyTestRun takes a test run's. */
export function applyCheckRun(run: CheckRunState, from: 'live' | 'start' | 'fetch') {
  const s = get();
  const cur = s.checks[run.projectId];
  const sameRun = !!cur && cur.startedAt === run.startedAt;
  if (from !== 'live' && cur && (sameRun || (cur.startedAt ?? 0) > (run.startedAt ?? 0))) {
    if (cur.tools.join() !== run.tools.join()) set({ checks: { ...s.checks, [run.projectId]: { ...cur, tools: run.tools } } });
    return;
  }
  set({ checks: { ...s.checks, [run.projectId]: run }, ...(!sameRun && from !== 'fetch' && { checkLogs: { ...s.checkLogs, [run.projectId]: '' } }) });
}

/** Takes a project's error list from an event or a fetch, unless a newer one has been taken already. */
export function applyDevErrors(projectId: string, errors: ServerError[], version: number) {
  const s = get();
  if (version < (s.devErrorsVersion[projectId] ?? 0)) return;
  set({ devErrors: { ...s.devErrors, [projectId]: errors }, devErrorsVersion: { ...s.devErrorsVersion, [projectId]: version } });
}

export function openFileInEditor(projectId: string, path: string, line?: number) {
  set({ openFile: { projectId, path, ...(line && { line }), nonce: Date.now() }, computer: withTab({ ...get().computer, open: true }, 'files'), mobilePane: 'computer' });
}

/** Opens a terminal (in the active chat's project) running a command, e.g. `claude auth login`. */
export function requestTerminal(command: string) {
  set({ terminalRequest: { command, nonce: Date.now() }, view: 'chat', computer: withTab({ ...get().computer, open: true }, 'terminal'), mobilePane: 'computer' });
}

export function openModal(modal: AppState['modal']) {
  set({ modal });
}

export function closeModal() {
  set({ modal: null });
}

/** The project a chat's bots work in: its isolated workspace when it has one, otherwise its project. */
export function chatProjectId(chat: Chat | null | undefined, projects: Record<string, Project> = get().projects): string | null {
  if (!chat) return null;
  if (chat.workspaceId && projects[chat.workspaceId]) return chat.workspaceId;
  return chat.projectId;
}

export function useChatProject(chat: Chat | null | undefined): Project | null {
  return useStore((s) => {
    const id = chatProjectId(chat, s.projects);
    return id ? (s.projects[id] ?? null) : null;
  });
}

/** The user's projects, without the chats' isolated workspaces. */
export function listProjects(projects: Record<string, Project>): Project[] {
  return Object.values(projects)
    .filter((p) => !p.workspace)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The project (or workspace) the computer pane of the open chat shows. */
export function activeProjectId(): string | null {
  const s = get();
  return chatProjectId(s.activeChatId ? s.chats[s.activeChatId] : null, s.projects);
}

export function dmOf(botId: string): Chat | undefined {
  return Object.values(get().chats).find((c) => c.kind === 'dm' && c.botIds[0] === botId);
}

let attachSeq = 0;
export function attachmentId() {
  return `att_${Date.now().toString(36)}_${++attachSeq}`;
}
