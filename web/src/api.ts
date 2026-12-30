import type { ApiExchange } from '../../shared/http';
import type {
  Attachment,
  AuditEntry,
  AuthStatus,
  BackgroundJob,
  Bootstrap,
  Bot,
  Chat,
  ChatMessage,
  CheckRunState,
  ConsoleEntry,
  DevServerState,
  DocPreviewInfo,
  Effort,
  ExternalDraft,
  FrictionReport,
  GatewayProvider,
  GatewayReport,
  GatewayTest,
  GithubStatus,
  GuardVerdict,
  Improvement,
  ImprovementEffect,
  JobLog,
  PermissionLevel,
  PreviewInfo,
  Project,
  PublicSettings,
  RecordedStep,
  Routine,
  RoutingReport,
  ServerError,
  Skill,
  SkillCandidate,
  SkillFamily,
  Speculation,
  TestRunState,
  Thread,
  Trigger,
  TriggerDetail,
  TriggerList,
  TurnSummary,
  TurnTrace,
  UpdateStatus,
  WatchdogOverview,
  WatchdogProposal,
  WatchdogTick,
  WatchdogWatch,
  WebhookDelivery,
  WebhookInfo,
  WebhookPatch,
  Workbook,
  Worker,
  WorkspaceMergeResult,
  WorkspaceStatus,
} from '../../shared/types';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method,
    signal,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string } | null)?.error || `Request failed (${res.status})`);
  return data as T;
}

const get = <T>(url: string) => request<T>('GET', url);
const post = <T>(url: string, body: unknown = {}) => request<T>('POST', url, body);
const patch = <T>(url: string, body: unknown) => request<T>('PATCH', url, body);
const put = <T>(url: string, body: unknown) => request<T>('PUT', url, body);
const del = <T>(url: string) => request<T>('DELETE', url);
const q = encodeURIComponent;

export interface TreeEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size?: number;
  heavy?: boolean;
}

export interface FileContent {
  path: string;
  content?: string;
  binary?: boolean;
  tooLarge?: boolean;
  size: number;
  stamp?: string;
}

export interface GitStatus {
  repo: boolean;
  /** Crew won't run git in this repository: why, and how to fix it (server/safeGit.ts). */
  refused?: string;
  branch?: string;
  files?: { code: string; path: string }[];
  commits?: { hash: string; subject: string; when: string }[];
}

export interface TurnDiff {
  path: string;
  before?: string | null;
  after?: string | null;
  current?: string | null;
  binary?: boolean;
  tooLarge?: boolean;
  source: 'tool' | 'watch';
  /** Word and PowerPoint files: their text before and after the turn, and now. */
  textBefore?: string | null;
  textAfter?: string | null;
  currentText?: string | null;
}

/** A file's changes: a unified diff, or for Word and PowerPoint files their text before and after. */
export interface SearchQuery {
  query: string;
  regex?: boolean;
  matchCase?: boolean;
  wholeWord?: boolean;
}

export interface SearchMatch {
  line: number;
  col: number;
  len: number;
  text: string;
  at: number;
}

export interface SearchResult {
  files: { path: string; matches: SearchMatch[] }[];
  truncated: boolean;
}

export interface FileDiff {
  diff: string;
  /** null: the file isn't there; missing (undefined): it couldn't be read. */
  doc?: { before?: string | null; after?: string | null };
}

export interface UploadResult {
  id: string;
  name: string;
  mime: string;
  url: string;
}

export const api = {
  bootstrap: () => get<Bootstrap>('/api/bootstrap'),
  trace: (chatId: string, msgId: string) => get<TurnTrace>(`/api/chats/${chatId}/messages/${msgId}/trace`),
  traceRawUrl: (chatId: string, msgId: string) => `/api/chats/${chatId}/messages/${msgId}/trace?raw=1`,
  /** `refresh`: asks now; 'signed-in' only whether the Claude Code already found is signed in, which costs the server little. */
  auth: (refresh: boolean | 'signed-in' = false) => get<AuthStatus>(`/api/auth${refresh ? `?refresh=${refresh === true ? 1 : refresh}` : ''}`),
  updateSettings: (p: Record<string, unknown>) => patch<{ settings: PublicSettings; lanUrl?: string }>('/api/settings', p),
  /** One tiny prompt through Claude Code with these (unsaved) connection settings. */
  testConnection: (p: Record<string, unknown>) => post<{ ok: boolean; text: string; models?: string[]; ms: number }>('/api/settings/test-connection', p),
  /** The model gateway: running state, recent calls, totals and windows. */
  gateway: (limit = 100) => get<GatewayReport>(`/api/gateway?limit=${limit}`),
  testGateway: (target: string) => post<GatewayTest>('/api/gateway/test', { target }),
  /** Adds the current model connection (key included, server side) as a gateway provider. */
  importConnection: () => post<{ provider: GatewayProvider; settings: PublicSettings }>('/api/gateway/import-connection'),
  friction: (days = 7) => get<FrictionReport>(`/api/friction?days=${days}`),
  /** Has the server ask GitHub for the release list now. */
  checkUpdate: () => post<{ update: UpdateStatus }>('/api/update/check'),
  /** Sends a test push to the saved Bark address. */
  testPush: () => post<{ ok: boolean }>('/api/settings/push-test'),
  lan: () => get<{ url?: string; qr: string | null; tailscaleUrl?: string; tailscaleQr: string | null; pluginSecretKeys: string[] }>('/api/lan'),

  createBot: (b: Partial<Bot> & { template?: string }) => post<Bot>('/api/bots', b),
  updateBot: (id: string, b: Partial<Bot>) => patch<Bot>(`/api/bots/${id}`, b),
  deleteBot: (id: string) => del(`/api/bots/${id}`),
  memory: (id: string) => get<{ text: string }>(`/api/bots/${id}/memory`),
  saveMemory: (id: string, text: string) => put(`/api/bots/${id}/memory`, { text }),

  createGroup: (g: { title?: string; botIds: string[]; leadBotId?: string | null; projectId?: string | null }) => post<Chat>('/api/chats', g),
  updateChat: (id: string, p: Partial<Chat>) => patch<Chat>(`/api/chats/${id}`, p),
  /** The composer's switches for this chat; null goes back to each bot's own setting. */
  setChatSwitches: (id: string, p: { permission?: PermissionLevel | null; model?: string | null; effort?: Effort | null }) => patch<Chat>(`/api/chats/${id}`, p),
  deleteChat: (id: string) => del(`/api/chats/${id}`),
  messages: (id: string, before?: number) => get<{ messages: ChatMessage[]; hasMore: boolean }>(`/api/chats/${id}/messages${before !== undefined ? `?before=${before}` : ''}`),
  send: (id: string, text: string, attachments: Attachment[]) => post<ChatMessage>(`/api/chats/${id}/messages`, { text, attachments }),
  stop: (id: string) => post(`/api/chats/${id}/stop`),
  reset: (id: string) => post(`/api/chats/${id}/reset`),
  read: (id: string) => post(`/api/chats/${id}/read`),
  turns: (id: string) => get<TurnSummary[]>(`/api/chats/${id}/turns`),
  turnDiff: (chatId: string, turnId: string, path: string) => get<TurnDiff>(`/api/chats/${chatId}/turns/${turnId}/diff?path=${q(path)}`),
  revertTurn: (chatId: string, turnId: string, force = false) => post<{ reverted: string[]; conflicts: string[]; skipped: string[] }>(`/api/chats/${chatId}/turns/${turnId}/revert`, { force }),
  approve: (id: string, decision: 'allow' | 'always' | 'deny', message?: string) => post(`/api/approvals/${id}`, { decision, message }),

  workspace: (chatId: string) => get<WorkspaceStatus>(`/api/chats/${chatId}/workspace`),
  createWorkspace: (chatId: string) => post<Project>(`/api/chats/${chatId}/workspace`),
  removeWorkspace: (chatId: string, deleteBranch = false) => del(`/api/chats/${chatId}/workspace${deleteBranch ? '?deleteBranch=1' : ''}`),
  workspaceDiff: (chatId: string, path: string) => get<FileDiff>(`/api/chats/${chatId}/workspace/diff?path=${q(path)}`),
  mergeWorkspace: (chatId: string, message?: string) => post<WorkspaceMergeResult>(`/api/chats/${chatId}/workspace/merge`, { message }),
  suggestCommitMessage: (chatId: string) => post<{ message: string }>(`/api/chats/${chatId}/workspace/commit-message`, {}),
  syncWorkspace: (chatId: string) => post<WorkspaceMergeResult>(`/api/chats/${chatId}/workspace/sync`),
  resolveConflicts: (chatId: string) => post<{ started: boolean; conflicts: string[] }>(`/api/chats/${chatId}/workspace/resolve`),
  abortSync: (chatId: string) => post(`/api/chats/${chatId}/workspace/abort`),

  projectTemplates: () => get<{ id: string; name: string; description: string; needsInstall: boolean }[]>('/api/projects/templates'),
  createProject: (p: { name: string; template: string; parentDir?: string }) => post<Project>('/api/projects', { mode: 'create', ...p }),
  openProject: (path: string, name?: string) => post<Project>('/api/projects', { mode: 'open', path, name }),
  updateProject: (id: string, p: Partial<Project>) => patch<Project>(`/api/projects/${id}`, p),
  removeProject: (id: string) => del(`/api/projects/${id}`),
  tree: (id: string, path = '') => get<TreeEntry[]>(`/api/projects/${id}/tree?path=${q(path)}`),
  file: (id: string, path: string) => get<FileContent>(`/api/projects/${id}/file?path=${q(path)}`),
  /** A file read only to be looked at: larger files are still read (up to 20 MB). */
  peekFile: (id: string, path: string) => get<FileContent>(`/api/projects/${id}/file?path=${q(path)}&peek=1`),
  /** What tells one state of the file from the next; null when it is not there. */
  fileStamp: (id: string, path: string) => get<{ stamp: string | null }>(`/api/projects/${id}/file-stamp?path=${q(path)}`),
  saveFile: (id: string, path: string, content: string) => put(`/api/projects/${id}/file`, { path, content }),
  rawUrl: (id: string, path: string) => `/api/projects/${id}/raw?path=${q(path)}`,
  docPreview: (id: string, path: string) => get<DocPreviewInfo>(`/api/projects/${id}/doc-preview?path=${q(path)}`),
  sheetPreview: (id: string, path: string, sheet?: number) => get<Workbook>(`/api/projects/${id}/sheet-preview?path=${q(path)}${sheet === undefined ? '' : `&sheet=${sheet}`}`),
  docPageUrl: (key: string, page: number) => `/api/doc-preview/${key}/${page}`,
  preview: (id: string) => post<PreviewInfo>(`/api/projects/${id}/preview`),
  previewPage: (id: string, path: string) => post(`/api/projects/${id}/preview-page`, { path }),
  dev: (id: string, action: 'start' | 'stop' | 'restart') => post<DevServerState>(`/api/projects/${id}/dev/${action}`),
  devUrl: (id: string, url: string) => post<DevServerState>(`/api/projects/${id}/dev/url`, { url }),
  devLogs: (id: string) => get<{ logs: string; state: DevServerState }>(`/api/projects/${id}/dev/logs`),
  sendRequest: (id: string, req: { method: string; path: string; headers?: Record<string, string>; body?: string }) => post<ApiExchange>(`/api/projects/${id}/request`, req),
  devErrors: (id: string) => get<{ errors: ServerError[]; version: number }>(`/api/projects/${id}/dev/errors`),
  clearDevErrors: (id: string) => del(`/api/projects/${id}/dev/errors`),
  tests: (id: string) => get<{ run: TestRunState }>(`/api/projects/${id}/tests`),
  testLog: (id: string) => get<{ logs: string }>(`/api/projects/${id}/tests/log`),
  runTests: (id: string, files?: string[]) => post<{ run: TestRunState }>(`/api/projects/${id}/tests/run`, files ? { files } : {}),
  stopTests: (id: string) => post<{ run: TestRunState }>(`/api/projects/${id}/tests/stop`),
  checks: (id: string) => get<{ run: CheckRunState }>(`/api/projects/${id}/checks`),
  checkLog: (id: string) => get<{ logs: string }>(`/api/projects/${id}/checks/log`),
  runChecks: (id: string) => post<{ run: CheckRunState }>(`/api/projects/${id}/checks/run`, {}),
  stopChecks: (id: string) => post<{ run: CheckRunState }>(`/api/projects/${id}/checks/stop`),
  terminals: (id: string) => get<{ id: string; title: string; exited: boolean }[]>(`/api/projects/${id}/terminals`),
  git: (id: string) => get<GitStatus>(`/api/projects/${id}/git`),
  gitDiff: (id: string, path: string) => get<FileDiff>(`/api/projects/${id}/git/diff?path=${q(path)}`),
  projectFiles: (id: string) => get<{ files: string[]; truncated: boolean }>(`/api/projects/${id}/files`),
  search: (id: string, o: SearchQuery, signal?: AbortSignal) =>
    request<SearchResult>('GET', `/api/projects/${id}/search?q=${q(o.query)}${o.regex ? '&regex=1' : ''}${o.matchCase ? '&case=1' : ''}${o.wholeWord ? '&word=1' : ''}`, undefined, signal),
  commit: (id: string, message: string) => post<GitStatus>(`/api/projects/${id}/git/commit`, { message }),
  screenshot: (id: string, path: string, device: string, fullPage = false) => post<UploadResult>(`/api/projects/${id}/screenshot`, { path, device, fullPage }),
  fs: (path?: string) => get<{ path: string; parent: string | null; home: string; entries: { name: string; path: string; isProject: boolean }[] }>(`/api/fs${path ? `?path=${q(path)}` : ''}`),

  saveSkill: (s: Omit<Partial<Skill>, 'family'> & { name: string; previousName?: string; family?: SkillFamily | null }) => post<Skill>('/api/skills', s),
  deleteSkill: (name: string) => del(`/api/skills/${q(name)}`),
  skillFromRecording: (p: { name: string; title: string; goal: string; page: string; steps: RecordedStep[] }) => post<Skill>('/api/skills/from-recording', p),

  saveRoutine: (r: Partial<Routine>) => post<Routine>('/api/routines', r),
  updateRoutine: (id: string, r: Partial<Routine>) => patch<Routine>(`/api/routines/${id}`, r),
  deleteRoutine: (id: string) => del(`/api/routines/${id}`),
  runRoutine: (id: string) => post<Routine>(`/api/routines/${id}/run`),

  upload: (file: { name: string; mime: string; data: string }) => post<UploadResult>('/api/uploads', file),
  routing: () => get<RoutingReport>('/api/routing'),
  triggers: (limit = 200) => get<TriggerList>(`/api/triggers?limit=${limit}`),
  /** A trigger with its payload resolved and its related and neighbouring triggers. */
  trigger: (id: string) => get<TriggerDetail>(`/api/triggers/${q(id)}`),
  /** Console errors from the preview, while the Super-agent is on. */
  previewConsole: (p: { projectId: string; chatId?: string | null; page: string; entries: ConsoleEntry[] }) => post<{ trigger: Trigger | null }>('/api/triggers/preview-console', p),
  skillCandidates: () => get<SkillCandidate[]>('/api/skills/candidates'),
  draftSkill: (chatId: string, messageId: string) => post<{ improvement: Improvement; costUsd: number } | { skipped: string; costUsd: number }>('/api/skills/draft', { chatId, messageId }),
  improvements: () => get<{ items: Improvement[]; effects: Record<string, ImprovementEffect> }>('/api/improvements'),
  runImprovements: () => post<{ added: Improvement[]; dropped: string[]; costUsd: number }>('/api/improvements/run'),
  acceptImprovement: (id: string) => post<{ improvement: Improvement }>(`/api/improvements/${id}/accept`),
  editImprovement: (id: string, d: Record<string, unknown>) => patch<{ improvement: Improvement }>(`/api/improvements/${id}`, d),
  rejectImprovement: (id: string, note?: string) => post<{ improvement: Improvement }>(`/api/improvements/${id}/reject`, { note }),
  revertImprovement: (id: string) => post<{ improvement: Improvement }>(`/api/improvements/${id}/revert`),

  // Two-layer mode: a chat's Router and its Workers.
  workerLog: (id: string) => get<{ worker: Worker; messages: ChatMessage[]; threads: Thread[] }>(`/api/workers/${q(id)}/messages`),
  stopWorker: (id: string) => post<Worker>(`/api/workers/${q(id)}/stop`),
  /** Takes the Worker off a thread: its later events go to the Router again. */
  unsubscribeWorker: (id: string, threadId: string) => post<Worker>(`/api/workers/${q(id)}/unsubscribe`, { threadId }),
  dismissWorker: (id: string) => post<Worker>(`/api/workers/${q(id)}/dismiss`),
  routerLog: (chatId: string) => get<{ messages: ChatMessage[] }>(`/api/chats/${q(chatId)}/router/messages`),

  // The Watchdog.
  watchdog: () => get<WatchdogOverview>('/api/watchdog'),
  watchdogLog: () => get<{ messages: ChatMessage[] }>('/api/watchdog/messages'),
  askWatchdog: (text: string) => post<{ message: ChatMessage }>('/api/watchdog/messages', { text }),
  watchdogTick: () => post<{ tick: WatchdogTick }>('/api/watchdog/tick'),
  githubStatus: () => get<{ projects: GithubStatus[] }>('/api/github'),
  codexStatus: () => get<{ ok: boolean; why?: string }>('/api/engines/codex'),
  pollGithub: (projectId: string) => post<{ poll: GithubStatus }>('/api/github/poll', { projectId }),
  acceptWatchdogProposal: (id: string) => post<{ proposal: WatchdogProposal }>(`/api/watchdog/proposals/${q(id)}/accept`),
  rejectWatchdogProposal: (id: string) => post<{ proposal: WatchdogProposal }>(`/api/watchdog/proposals/${q(id)}/reject`),
  resolveWatchdogWatch: (id: string) => post<{ watch: WatchdogWatch }>(`/api/watchdog/watches/${q(id)}/resolve`),

  // Full duplex: background jobs.
  jobLog: (id: string, from?: number, lines?: number) => get<JobLog & { messages?: ChatMessage[] }>(`/api/jobs/${q(id)}/log${from !== undefined ? `?from=${from}&lines=${lines ?? 400}` : ''}`),
  stopJob: (id: string) => post<BackgroundJob>(`/api/jobs/${q(id)}/stop`),

  // Safety (ADR 007): drafts of external actions, the audit log, the guard's dry run.
  // Speculative execution (ADR 008): verified fixes to merge or discard, and recent runs.
  speculations: (q: { chatId?: string; projectId?: string } = {}) =>
    get<{ speculations: Speculation[]; spentTodayUsd: number }>(`/api/speculations?${new URLSearchParams(Object.entries(q).filter(([, v]) => !!v) as [string, string][])}`),
  speculationDiff: (id: string) => get<{ diff: string }>(`/api/speculations/${q(id)}/diff`),
  mergeSpeculation: (id: string) => post<{ speculation: Speculation }>(`/api/speculations/${q(id)}/merge`),
  discardSpeculation: (id: string) => post<{ speculation: Speculation }>(`/api/speculations/${q(id)}/discard`),
  approveDraft: (id: string) => post<{ draft: ExternalDraft }>(`/api/drafts/${q(id)}/approve`),
  discardDraft: (id: string) => post<{ draft: ExternalDraft }>(`/api/drafts/${q(id)}/discard`),
  audit: (limit = 200) => get<{ enabled: boolean; entries: AuditEntry[] }>(`/api/audit?limit=${limit}`),
  // ADR 103: a project's Router-notification webhook (the URL itself never comes back).
  projectWebhook: (projectId: string) => get<WebhookInfo>(`/api/projects/${q(projectId)}/webhook`),
  saveProjectWebhook: (projectId: string, body: WebhookPatch) => put<WebhookInfo>(`/api/projects/${q(projectId)}/webhook`, body),
  deleteProjectWebhook: (projectId: string) => del<WebhookInfo>(`/api/projects/${q(projectId)}/webhook`),
  testProjectWebhook: (projectId: string) => post<{ delivery: WebhookDelivery }>(`/api/projects/${q(projectId)}/webhook/test`),
  guardCheck: (command: string, projectId?: string | null) => post<{ enabled: boolean; verdict: GuardVerdict }>('/api/guard/check', { command, projectId: projectId || null }),
};

export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
