// Types shared by the server and the web client.

import type { LogoId } from './logos';

export type ID = string;

/**
 * How much a bot may do on its own.
 * - auto:   run everything except actions matching askRules (those still ask)
 * - edits:  edit files freely, ask before shell commands that are not allow-listed
 * - ask:    ask before every edit / command that is not allow-listed
 * - review: an AI reviewer (Claude Code "auto" mode) approves or blocks each action
 * - plan:   read-only; the bot explores and proposes a plan
 */
export type PermissionLevel = 'auto' | 'edits' | 'ask' | 'review' | 'plan';

export type BotEngine = 'claude-code' | 'codex';
export type Effort = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface McpServerEntry {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface Bot {
  id: ID;
  /** Handle used for @mentions. Unique, no spaces. */
  name: string;
  emoji: string;
  color: string;
  /** One-line role, e.g. "Frontend engineer". */
  title: string;
  /** Persona and workflow; becomes part of the system prompt. */
  description: string;
  model: string;
  effort: Effort;
  /** The engine its turns run on (ADR 111): Claude Code when unset, or Codex. */
  engine?: BotEngine;
  permission: PermissionLevel;
  /** Actions the bot may take without asking, e.g. "Bash(npm run *)". */
  allowRules: string[];
  /** Actions that always need your approval, whatever the permission level. */
  askRules: string[];
  /** Custom MCP servers (JSON config). */
  mcpServers: Record<string, McpServerEntry>;
  /** Enabled plugins from the built-in catalog. */
  plugins: string[];
  /** Load the user's own Claude Code settings (their MCP servers, plugins, skills). */
  loadUserSettings: boolean;
  /** Paths (globs, relative to the project) this role may edit; anything else is refused. Empty = no limit. */
  editScope?: string[];
  /** Spend cap per calendar month in USD; the bot stops taking turns once reached. */
  monthlyBudgetUsd?: number;
  /** Start every turn in a new Claude Code session instead of resuming: for roles that check or review, whose earlier turns are not worth re-reading. */
  freshSession?: boolean;
  /** Adversarial reviewer: sees the user's request and the change, never teammates' explanations, and tries to refute it. */
  blindReview?: boolean;
  /** Full duplex: long commands and sub-tasks run in the background (start/stop/status tools), and new input reaches a running turn after its current step. */
  fullDuplex?: boolean;
  /** Project used by this bot's direct chat. */
  projectId: ID | null;
  template?: string;
  createdAt: number;
  updatedAt: number;
}

export type ChatKind = 'dm' | 'group';

export interface Chat {
  id: ID;
  kind: ChatKind;
  title: string;
  botIds: ID[];
  /** Group chats: who answers when nobody is @mentioned. */
  leadBotId: ID | null;
  projectId: ID | null;
  createdAt: number;
  updatedAt: number;
  lastMessage?: { text: string; ts: number; author: string };
  unread: number;
  pinned?: boolean;
  /** botId -> Claude Code session id. */
  sessions: Record<ID, string>;
  /** botId -> seq of the last message the bot has already seen. */
  cursors: Record<ID, number>;
  seq: number;
  /** Max automatic bot-to-bot handoffs after one user message. */
  maxHops: number;
  /** The chat's isolated workspace (a Project with `workspace` set); its bots work there instead. */
  workspaceId?: ID | null;
  /** Set from the composer's switches for every bot in this chat; unset = each bot's own setting. */
  permission?: PermissionLevel;
  model?: string;
  effort?: Effort;
  /** botId -> how full its context window was after its last turn (the composer's ring). */
  context?: Record<ID, ContextUsage>;
  /**
   * Two-layer mode (ADR 002): the Router's Claude Code session, and the seq of the last chat message
   * it was given. With subscriptions on (ADR 003): how many events its Router decided on, and how
   * many went straight to subscribed Workers instead (Router decisions avoided).
   */
  /** stoppedAt: the user last stopped the chat (its Router's inbox was dropped then; a restart does not hand it over again, ADR 105). */
  router?: { sessionId?: string; cursor?: number; decided?: number; direct?: number; stoppedAt?: number };
}

/** A bot's context window use, as Claude Code's /context reports it. */
export interface ContextUsage {
  /** The model the bot's session runs on. */
  model?: string;
  used: number;
  /** The window it is measured against (where auto-compaction kicks in). */
  max: number;
  percentage: number;
  at: number;
}

export interface ConsoleEntry {
  level: 'error' | 'warn' | 'info' | 'log';
  text: string;
  ts: number;
  source?: string;
}

export interface RecordedStep {
  type: 'click' | 'fill' | 'select' | 'check' | 'press' | 'navigate' | 'submit';
  selector?: string;
  text?: string;
  value?: string;
  key?: string;
  url?: string;
  ts: number;
}

export interface ElementInfo {
  page: string;
  selector: string;
  tag: string;
  text: string;
  html: string;
  styles: Record<string, string>;
  rect: { x: number; y: number; w: number; h: number };
  /** Source location hint (React/Vue/Svelte dev builds). */
  source?: string;
  component?: string;
}

/** A rendered document preview (GET /api/projects/:id/doc-preview). */
/** An Excel workbook for the preview: the names of its sheets, and one sheet's cells as Excel shows them (server/docText). A CSV is one sheet (server/csvPreview). */
export interface Workbook {
  sheets: { name: string; hidden?: boolean }[];
  shown: {
    /** Which sheet these rows are from. */
    index: number;
    /** Its top left: only as far as there are cells, at most the rows and columns asked for. */
    rows: string[][];
    /** The sheet's real extent; truncated when rows shows only part of it. */
    rowCount: number;
    colCount: number;
    truncated: boolean;
    /** The file goes on past these rows, and rowCount counts only them (a CSV read in part). */
    more?: boolean;
  };
}

export interface DocPreviewInfo {
  /** The content hash: changes with the file's content, and names the page images. */
  key: string;
  /** Pages rendered. */
  pages: number;
  /** Pages in the document. */
  totalPages: number;
  /** True when the document has more pages than were rendered. */
  truncated: boolean;
  /** Pixel size of each rendered page image, in order. */
  sizes: { w: number; h: number }[];
}

export type Attachment =
  | { kind: 'image'; id: ID; name: string; mime: string; url: string }
  | ({ kind: 'element'; id: ID } & ElementInfo)
  | { kind: 'console'; id: ID; page: string; entries: ConsoleEntry[] }
  | { kind: 'file'; id: ID; path: string }
  | { kind: 'recording'; id: ID; page: string; steps: RecordedStep[] }
  /**
   * A page the user pointed at in the document preview: `key` names the render they saw. The
   * server fills `text` with that page's text when the message is sent (a client's is ignored).
   */
  | { kind: 'docpage'; id: ID; path: string; page: number; pages: number; key: string; text?: string }
  /**
   * Cells the user selected in the spreadsheet preview: `range` is Excel's name for them ("B2:D5")
   * on `sheet`, and `rows` the values as the grid showed them, top left first. `cut` when only part
   * of the selection came with it.
   */
  | { kind: 'cells'; id: ID; path: string; sheet: string; range: string; rows: string[][]; cut?: boolean }
  /**
   * A failing test the user picked in the Tests tab: `file` relative to the project, `name` the
   * describe blocks then the test's own title (`titles`), `line` where the test starts. `message` and `stack`
   * are what the runner reported, as the user saw them. `cut` when they were shortened.
   */
  | { kind: 'test'; id: ID; runner: TestRunner; file: string; titles: string[]; line?: number; message: string; stack?: string; cut?: boolean }
  /** An error from the dev server's output the user picked in the Terminal tab: as it was printed, and how often. */
  | { kind: 'server_error'; id: ID; title: string; text: string; count?: number; cut?: boolean }
  /** A problem a checker found, picked in the Problems tab: where it is and the checker's message, as the user saw them. */
  | { kind: 'problem'; id: ID; tool: CheckTool; file: string; line?: number; column?: number; severity: ProblemSeverity; rule?: string; message: string; cut?: boolean }
  /**
   * A request from the API tab and what came back: `request` and `response` as text (first line,
   * headers, body), `status` when a response came, and what the dev server printed meanwhile.
   */
  | { kind: 'http'; id: ID; method: string; path: string; status?: number; request: string; response: string; serverErrors?: string; cut?: boolean }
  /** A chart the user drew in the Files tab: the file (and sheet), the chart's kind and columns, and its numbers as lines (shared/chart statsLines). */
  | { kind: 'chart'; id: ID; path: string; sheet?: string; type: 'line' | 'bar' | 'scatter'; x: string; ys: string[]; summary: string; cut?: boolean };

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ThinkingPart {
  type: 'thinking';
  text: string;
}

export interface ToolPart {
  type: 'tool';
  id: string;
  name: string;
  input: any;
  status: 'running' | 'done' | 'error';
  result?: string;
  images?: string[];
  /** Set when the call came from a sub-agent (Task tool). */
  parent?: string | null;
  startedAt: number;
  endedAt?: number;
}

export interface ApprovalPart {
  type: 'approval';
  id: string;
  toolName: string;
  input: any;
  title: string;
  detail?: string;
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  /** Rule that "always allow" would add, e.g. "Bash(npm run *)". */
  rule?: string;
  /** All of them: a compound command needs one per command it runs. */
  rules?: string[];
  /** Claude Code's own reason for prompting, when it gave one. */
  reason?: string;
  /** What made Crew ask: the level, or the rule that matched. */
  because?: string;
  /** What the action changes, in words a person can judge (the command guard's summary). */
  effects?: string[];
}

export type MessagePart = TextPart | ThinkingPart | ToolPart | ApprovalPart;

export interface MessageTrigger {
  type: 'user' | 'mention' | 'routine' | 'system' | 'job';
  by?: ID;
  routineId?: ID;
  /** type job: the background job whose result started this turn. */
  jobId?: ID;
}

export interface ChatMessage {
  id: ID;
  chatId: ID;
  seq: number;
  ts: number;
  role: 'user' | 'bot' | 'system';
  botId?: ID;
  /** User text, or the concatenated text of a bot turn. */
  text: string;
  /** What the bots receive when it differs from text (an expanded /skill). */
  prompt?: string;
  /** Name of the skill a /command expanded to. */
  skill?: string;
  parts?: MessagePart[];
  attachments?: Attachment[];
  status?: 'queued' | 'streaming' | 'done' | 'error' | 'stopped';
  /**
   * outside-edit: files changed outside the chat, a note about the work itself that blind reviewers
   * see too. stall: the chain stopped without a handoff and the lead was woken. trigger: the
   * Super-agent's event filter thought an event worth the user's attention (always uiOnly).
   * watchdog: a notice the Watchdog sent to a chat outside two-layer mode (always uiOnly). job: a
   * background job's result, delivered to the bot that started it (see jobId). speculative: a
   * speculative run reproduced a problem and its fix passed the project's checks (always uiOnly; see
   * speculationId).
   */
  notice?: 'outside-edit' | 'stall' | 'trigger' | 'watchdog' | 'job' | 'speculative' | 'revert';
  /** notice job: the job whose result this is. */
  jobId?: ID;
  /** notice speculative: the speculative run whose fix is ready (ADR 008). */
  speculationId?: ID;
  /** The turn was cut short by a restart of Crew; what it had written is kept. */
  interrupted?: boolean;
  error?: string;
  turnId?: ID;
  trigger?: MessageTrigger;
  /** model: the one that did most of the turn (Claude Code may use a small model on the side). */
  meta?: {
    /** This turn's cost. */
    costUsd?: number;
    /** The session's running total after this turn, as Claude Code reports it (absent on turns saved before it was kept). */
    sessionCostUsd?: number;
    /** The Claude Code session the turn ran in. */
    sessionId?: string;
    /** This turn's tokens, all models. */
    tokens?: TurnTokens;
    /** The session's running token totals after this turn. */
    sessionTokens?: TurnTokens;
    durationMs?: number;
    numTurns?: number;
    model?: string;
    trace?: TraceRef;
    verdict?: { refuted: number };
    /** Estimated tokens of the prompt Crew injected, and of the same prompt without Inline & Spill (only while recall is on). */
    injected?: { tokens: number; without: number };
  };
  /** Files changed by this bot turn. */
  changes?: { files: string[]; reverted?: boolean };
  /** A note for the human only; never included in bot prompts. */
  uiOnly?: boolean;
  /** Posted by the chat's Router (two-layer mode), speaking as the lead. */
  router?: boolean;
  /** On a Router turn in its log: the ids of the events (messages, Workers, Triggers) the turn handled. */
  batch?: ID[];
  /** A Router reply under the chat profile (ADR 103): what kind of message it is, and the Worker reports behind it. */
  channel?: ChannelMeta;
}

/** What a Router reply is for (ADR 103): the only three things the chat carries. */
export type ReplyKind = 'decision' | 'question' | 'acceptance';

/** A Worker report attached to a Router reply: a gist in the chat, the full report one click away. UI only, never in prompts. */
export interface ReportDetail {
  workerId: ID;
  title: string;
  bot: string;
  status: WorkerOutcome;
  /** At most 30 words, without code or tool output. */
  gist: string;
  /** The full report, capped. */
  report: string;
  /** What Crew did with its changes. */
  landing?: string;
  at: number;
}

export interface ChannelMeta {
  kind: ReplyKind;
  details?: ReportDetail[];
}

export type WebhookFormat = 'slack' | 'feishu';

/** A project's outgoing webhook for Router notifications (ADR 103), as the API shows it: never the full URL. */
export interface WebhookInfo {
  projectId: ID;
  configured: boolean;
  host: string;
  masked: string;
  format: WebhookFormat;
  enabled: boolean;
  kinds: ReplyKind[];
  approvedAt?: number;
  deliveries: WebhookDelivery[];
}

/** What the user changes about a project's webhook; a new URL or format turns it off again. */
export interface WebhookPatch {
  url?: string;
  format?: WebhookFormat;
  enabled?: boolean;
  kinds?: ReplyKind[];
}

export interface WebhookDelivery {
  at: number;
  kind: ReplyKind | 'test';
  chatId?: ID;
  messageId?: ID;
  ok: boolean;
  status?: number;
  error?: string;
  /** What was sent. */
  text: string;
}

export interface Project {
  id: ID;
  name: string;
  path: string;
  createdAt: number;
  updatedAt: number;
  /** Overrides the detected dev command, e.g. "npm run dev". */
  devCommand?: string;
  /** Directory (relative) served when there is no dev server. */
  staticRoot?: string;
  /**
   * The project's own test command (any language), and the JUnit XML or CTRF file it writes,
   * relative to the project: the Tests tab runs it instead of the runners it would detect.
   */
  testCommand?: string;
  testReport?: string;
  /**
   * Variables for every test run (KEY=value lines), ahead of the project's .env: what the tests
   * connect to. A run that would inherit a connection from .env is refused unless testEnvFromDotenv.
   */
  testEnv?: string;
  testEnvFromDotenv?: boolean;
  /**
   * The project's own check command (any linter or type checker), and the SARIF file it writes,
   * relative to the project: the Problems tab runs it instead of the checkers it would detect.
   */
  checkCommand?: string;
  checkReport?: string;
  /** Run in every new workspace of this project before the bots start there, e.g. "npm ci". */
  setupCommand?: string;
  /** How commit messages are written here, e.g. "English, imperative mood". Bots are told; merges follow it. */
  commitGuide?: string;
  /** No AI attribution in commits: neither Claude Code's Co-Authored-By trailer nor Crew's merge footer. */
  noAttribution?: boolean;
  /** Extra rules that always need the user's OK for every bot working here, e.g. "Bash(ssh:*)". */
  askRules?: string[];
  /** Hosts the sandboxed commands of this project may reach, on top of the global list. */
  allowedDomains?: string[];
  /** A workspace merges only after an adversarial review that refuted nothing at its current commit. */
  requireChallenge?: boolean;
  /** Call the adversarial reviewer by itself when a finished change matches these fixed rules. */
  autoChallenge?: AutoChallenge;
  /** Lifecycle skill families this project opted in to (each costs context in every prompt). */
  skillFamilies?: SkillFamily[];
  /** Speculative execution (ADR 008): silent reproduce-and-fix runs on signals from this project. */
  speculative?: ProjectSpeculative;
  /** Environment variables passed through to agent sessions although they look like credentials. */
  passEnv?: string[];
  /**
   * Ports of services on this machine's loopback (a database, a cache) that the project's code Crew
   * runs may reach where its jail has a network of its own (server/jailNet); nothing else there.
   */
  localPorts?: number[];
  /** GitHub as an asynchronous channel (ADR 102): poll these repositories for Triggers; needs superAgent.enabled. */
  github?: GithubChannel;
  framework?: string;
  /** Detected (or configured) dev server command; null for static sites. Filled in by the server. */
  devDetected?: string | null;
  /** Set when this is a chat's isolated workspace: a git worktree of another project. */
  workspace?: WorkspaceInfo;
}

/**
 * A chat's own copy of a project: a git worktree on its own branch, so several chats can work on
 * one project at the same time without touching each other's files. Merged back on request.
 */
export interface WorkspaceInfo {
  /** The project it was branched from. */
  parentId: ID;
  chatId: ID;
  /** e.g. vc/landing-k3x9 */
  branch: string;
  /** Branch the work is merged back into, e.g. main. */
  baseBranch: string;
  /** Top level of the main repository (the parent may be a subfolder of it). */
  repo: string;
  /** Top level of the worktree; the workspace's `path` is the same subfolder inside it. */
  worktree: string;
  createdAt: number;
  mergedAt?: number;
  /** The last adversarial review of this branch. */
  challenge?: ChallengeVerdict;
  /** Set when this is a Worker's workspace: branched from the chat's branch (baseBranch), merged back into it after each turn. */
  workerId?: ID;
  /** A speculative run's throwaway workspace (ADR 008): removed with its branch, never kept. */
  speculative?: boolean;
}

export interface AutoChallenge {
  enabled: boolean;
  /** Changed files matching any of these globs (relative to the project) trigger a review. */
  paths: string[];
  /** So do changes of at least this many lines in total (added plus removed); 0 = no size rule. */
  minLines: number;
}

export interface ChallengeVerdict {
  /** The commit the reviewer saw (after its own counterexample tests were committed). */
  head: string;
  /** How many claims it refuted with a reproducible counterexample; 0 = not refuted. */
  refuted: number;
  at: number;
  messageId: ID;
}

export interface WorkspaceStatus {
  branch: string;
  baseBranch: string;
  path: string;
  /** The project's folder inside the repository ('' when it is the top); file paths below are from the top. */
  prefix: string;
  /** Commits on the workspace branch that the base branch does not have. */
  ahead: number;
  /** Commits on the base branch since the workspace branched off (or last synced). */
  behind: number;
  /** Uncommitted changes in the worktree. */
  dirty: boolean;
  /** Files that differ from the base branch, including uncommitted changes. */
  files: { path: string; status: 'added' | 'modified' | 'deleted' | 'renamed' }[];
  /** An unfinished `git merge` inside the workspace (conflicts being resolved). */
  merging: boolean;
  mergedAt?: number;
  challenge?: ChallengeVerdict;
  /** The project requires a passing adversarial review before merging. */
  requireChallenge?: boolean;
}

/** Merging into the base branch (or syncing from it) either succeeds or stops at conflicts; other failures are errors. */
export type WorkspaceMergeResult = { ok: true; commit: string; files: number } | { ok: false; conflicts: string[] };

export type DevServerStatus = 'stopped' | 'installing' | 'starting' | 'running' | 'error';

export interface DevServerState {
  projectId: ID;
  status: DevServerStatus;
  command?: string;
  url?: string;
  error?: string;
}

/** A test runner the Tests tab knows how to drive and read. */
/** A runner the Tests tab drives: two read from their own JSON, pytest from JUnit XML, and a project's own command from the JUnit XML or CTRF file it writes. */
export type TestRunner = 'vitest' | 'playwright' | 'pytest' | 'bun' | 'custom';

/** A runner and the folder of the project it runs in ('' for the root; a part's folder otherwise, server/projectParts). */
export interface TestTarget {
  runner: TestRunner;
  dir: string;
}

/** A checker the Problems tab runs: the TypeScript compiler, ESLint, Ruff, or the project's own check command. */
export type CheckTool = 'tsc' | 'eslint' | 'ruff' | 'custom';
export type ProblemSeverity = 'error' | 'warning' | 'note';

/** One problem a checker found. Lines and columns count from 1. */
export interface Problem {
  /** Stable within a run: tool, file, place and rule. */
  id: string;
  severity: ProblemSeverity;
  /** The checker's message, without colour codes, cut at PROBLEM_LIMIT. */
  message: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  /** The rule's id (no-unused-vars, F401, TS2322). */
  rule?: string;
  /** The rule's documentation (an https link from the report). */
  ruleUrl?: string;
  /** The tool that found it, when one report holds several (a SARIF file's run). */
  source?: string;
}

/** One file's problems. `file` is relative to the project, or a group that is no file (notAFile). */
export interface ProblemFile {
  tool: CheckTool;
  file: string;
  problems: Problem[];
}

export interface ProblemCounts {
  errors: number;
  warnings: number;
  notes: number;
}

export type CheckRunStatus = 'idle' | 'running' | 'clean' | 'problems' | 'error' | 'stopped';

export interface CheckRunState {
  projectId: ID;
  status: CheckRunStatus;
  /** The checkers this project has, whether or not a run has happened. */
  tools: CheckTool[];
  /** Each checker with the folder it runs in, for a project with parts. */
  targets?: { tool: CheckTool; dir: string }[];
  /** The bot that started the run (check_code); absent when the user did. */
  by?: string;
  commands?: string[];
  startedAt?: number;
  finishedAt?: number;
  results: ProblemFile[];
  /** All problems found, including any beyond what the results keep (PROBLEM_LIMIT). */
  counts: ProblemCounts;
  /** Why the run gave no (or only part of its) results, e.g. the checker crashed before reporting. */
  error?: string;
}
export type TestStatus = 'passed' | 'failed' | 'skipped';

/** A place in the project's own code that a stack trace went through. */
export interface TestFrame {
  file: string;
  line: number;
  column?: number;
}

export interface TestCaseResult {
  /** Stable within a run: runner, file and name. */
  id: string;
  /** The describe blocks, then the test's own title. */
  name: string[];
  status: TestStatus;
  line?: number;
  durationMs?: number;
  /** The failure, without colour codes, cut at TEST_LIMIT. */
  message?: string;
  stack?: string;
  /** The stack's frames that are in the project (not node_modules), first first. */
  frames?: TestFrame[];
}

/** One test file's results. A file can fail without any test failing (it did not load). */
export interface TestFileResult {
  runner: TestRunner;
  /** Relative to the project. */
  file: string;
  status: TestStatus;
  message?: string;
  frames?: TestFrame[];
  tests: TestCaseResult[];
}

export type TestRunStatus = 'idle' | 'running' | 'passed' | 'failed' | 'error' | 'stopped';

export interface TestRunState {
  projectId: ID;
  status: TestRunStatus;
  /** The runners this project has, whether or not a run has happened. */
  runners: TestRunner[];
  /** Each runner with the folder it runs in, for a project with parts. */
  targets?: TestTarget[];
  /** The bot that started the run (run_tests); absent when the user did. */
  by?: string;
  /** The files the last run was limited to; absent when it ran everything. */
  scope?: string[];
  commands?: string[];
  startedAt?: number;
  finishedAt?: number;
  results: TestFileResult[];
  counts: { passed: number; failed: number; skipped: number };
  /** Why the run gave no (or only part of its) results, e.g. the runner crashed before reporting. */
  error?: string;
}

/** An error the dev server printed (server/logErrors): its first line (a Python traceback's last), the lines it took, and where in the project. */
export interface ServerError {
  id: string;
  title: string;
  text: string;
  frames?: TestFrame[];
  /** The same error again (same title and first frame) is counted, not listed twice. */
  count: number;
  firstAt: number;
  lastAt: number;
}

export interface PreviewInfo {
  projectId: ID;
  mode: 'static' | 'proxy';
  port: number;
  /** Where the proxied content really comes from. */
  target: string;
}

export interface Skill {
  name: string;
  title: string;
  description: string;
  icon: string;
  argsHint?: string;
  body: string;
  builtin: boolean;
  updatedAt: number;
  /** The lifecycle family it belongs to (ADR 007); none = a general skill, always available. */
  family?: SkillFamily;
  /** Where it may run; unset = chat and worker. */
  modes?: SkillMode[];
  /** It only reads: a Worker running it cannot edit files. */
  readOnly?: boolean;
}

/** The software lifecycle, the way projects opt in to skills (Apache Magpie's families). */
export type SkillFamily = 'triage' | 'reproduce' | 'draft-fix' | 'review' | 'release' | 'repo-health';

/** chat: the user types /name; worker: a Router-dispatched Worker's playbook; speculative: silent background runs (a later milestone). */
export type SkillMode = 'chat' | 'worker' | 'speculative';

export type RoutineTrigger =
  | { type: 'interval'; minutes: number }
  | { type: 'daily'; time: string; days?: number[] }
  | { type: 'cron'; expr: string }
  | { type: 'file_change'; debounceSec: number }
  | { type: 'git_commit' }
  | { type: 'manual' };

export interface Routine {
  id: ID;
  name: string;
  enabled: boolean;
  botId: ID;
  /** Chat that receives the run; null = the bot's direct chat. */
  chatId: ID | null;
  prompt: string;
  trigger: RoutineTrigger;
  lastRunAt?: number;
  nextRunAt?: number;
  lastStatus?: 'ok' | 'error' | 'running' | 'skipped';
  runCount: number;
  createdAt: number;
}

export interface TurnFile {
  path: string;
  /** null = file did not exist; undefined = unknown (changed by a shell command). */
  before?: string | null;
  after?: string | null;
  binary?: boolean;
  tooLarge?: boolean;
  source: 'tool' | 'watch';
  /**
   * For Word and PowerPoint files: their text before and after the turn (null = did not exist,
   * undefined = not known), so the change can be shown even though the file itself is binary.
   */
  textBefore?: string | null;
  textAfter?: string | null;
  /**
   * For Word and PowerPoint files: the sha256 of their bytes before and after the turn (null = did
   * not exist, undefined = not known). A copy of the "before" bytes is kept under that hash in the
   * project's document backups, so the turn can be undone.
   */
  docBefore?: string | null;
  docAfter?: string | null;
}

export interface TurnRecord {
  id: ID;
  chatId: ID;
  botId: ID;
  messageId: ID;
  projectId: ID;
  startedAt: number;
  endedAt?: number;
  files: TurnFile[];
  reverted?: boolean;
}

export type TurnSummary = Omit<TurnRecord, 'files'> & {
  files: { path: string; status: 'added' | 'modified' | 'deleted' | 'unknown'; source: 'tool' | 'watch' }[];
};

/**
 * How the bots' Claude Code reaches a model: its own login, an Anthropic API key, or another
 * provider's Anthropic-compatible endpoint (DeepSeek, Kimi, GLM, Qwen, OpenRouter, Ollama…).
 */
export type AuthMode = 'claude-code' | 'api-key' | 'provider';

export interface ProviderSettings {
  /** ProviderPreset id, or 'custom'. */
  preset: string;
  baseUrl: string;
  /** Main model: Claude Code's opus / sonnet tiers and the bots' default. */
  model: string;
  /** Cheap model for background work (the haiku tier). */
  fastModel: string;
}

/** A provider whose Anthropic-compatible endpoint Claude Code can use, with its recommended setup. */
export interface ProviderPreset {
  id: string;
  name: string;
  description: string;
  baseUrl: string;
  model: string;
  fastModel: string;
  /** Sub-agents run on the main model rather than the fast one. */
  subagentsUseMain?: boolean;
  /** Further models to offer in the model pickers. */
  models?: string[];
  /** Where to get a key and read the provider's own instructions. */
  docsUrl?: string;
  /** Local servers that need some token but ignore its value. */
  defaultToken?: string;
  /** Variables the provider recommends (timeouts, compaction window). */
  env?: Record<string, string>;
  hint?: string;
}

export interface PublicSettings {
  defaultModel: string;
  authMode: AuthMode;
  hasApiKey: boolean;
  baseUrl: string;
  provider: ProviderSettings;
  hasProviderToken: boolean;
  lanEnabled: boolean;
  port: number;
  projectsRoot: string;
  defaultPermission: PermissionLevel;
  maxHops: number;
  /** The app's logo and icon (Settings → Appearance), for every device and the desktop app. */
  logo: LogoId;
  /** Actions no bot may take, in any project or mode, e.g. "Bash(*prod-server*)". */
  denyRules: string[];
  sandbox: SandboxSettings;
  /** Group-chat routing by a cheap model: off, or shadow (decides and records, never acts). */
  routing: { mode: 'off' | 'shadow' };
  /** A resumed session whose context passes this many tokens starts over with a recap; 0 = never. */
  rotateAtTokens: number;
  /** A turn whose context passes this many tokens is asked to wrap up and hand back; 0 = never. */
  wrapUpAtTokens: number;
  /** Phone push through Bark for approvals left open; the URL itself stays on the server. */
  push: { configured: boolean; afterMinutes: number };
  /** Ask GitHub once a day whether a newer Crew is out; what came back is in UpdateStatus. */
  updateCheck: boolean;
  /** The interface's language; '' follows each browser's. */
  language: '' | 'en' | 'zh';
  /** The first-use guide was finished or skipped. */
  guideDone: boolean;
  /** The event-driven core (Trigger bus, threads, two-stage filter); off = Crew as before. */
  superAgent: SuperAgentSettings;
  /** The local model gateway (ADR 009); keys are never included, only whether each provider has one. */
  gateway: PublicGatewaySettings;
  /** The command guard, the credential-stripped environment and the audit log (ADR 007). */
  safety: SafetySettings;
}

/** Who a gateway call is for: chat turns, two-layer roles, and background one-shot calls. */
export type GatewayRole = 'bot' | 'worker' | 'router' | 'watchdog' | 'speculative' | 'oneshot';

/** One Anthropic-compatible endpoint with one key (several accounts = several providers). */
export interface GatewayProvider {
  /** Used in addresses: <id>/<model>. Letters, digits, '-', '_', '.'. */
  id: string;
  name: string;
  baseUrl: string;
  /** How the key is sent: Authorization: Bearer, or x-api-key (Anthropic's own API). */
  auth: 'bearer' | 'x-api-key';
  /** Models offered in the pickers; any model name works in an address. */
  models: string[];
  /** USD per million tokens, for the usage log's estimate; unset = a built-in Claude price table, else 0. */
  price?: { input: number; output: number };
}

/** An ordered list of provider/model members: the next one answers when one refuses. */
export interface GatewayGroup {
  /** A name without '/'. */
  id: string;
  members: string[];
}

/** A rolling limit on what a role (or one bot) may spend; 0 = no limit on that measure. */
export interface SpendWindow {
  id: string;
  role: GatewayRole | '*';
  /** Only this bot's calls; unset = every call of the role. */
  botId?: string;
  hours: number;
  maxUsd: number;
  maxTokens: number;
}

export interface GatewaySettings {
  enabled: boolean;
  /** 0 = any free port, picked when it starts. Always 127.0.0.1. */
  port: number;
  providers: GatewayProvider[];
  groups: GatewayGroup[];
  /** Where a request without an address goes (a group or provider/model). */
  defaultTarget: string;
  /** Claude Code's haiku tier (its background calls); '' = the role's target. */
  fastTarget: string;
  /** Overrides the role's own model setting, when set. Bots pick through their own model field. */
  roles: Partial<Record<Exclude<GatewayRole, 'bot'>, string>>;
  windows: SpendWindow[];
  /** Replace keys, passwords and emails in prompts with placeholders, restored in replies. */
  masking: boolean;
}

export type PublicGatewaySettings = Omit<GatewaySettings, 'providers'> & { providers: (GatewayProvider & { hasToken: boolean })[] };

export interface GatewayTry {
  member: string;
  /** handed-on: the provider refused (quota, rate limit, outage) and the next member was asked. */
  outcome: 'answered' | 'handed-on' | 'failed' | 'skipped';
  status?: number;
  detail?: string;
  ms: number;
}

/** One call through the gateway, attributed to whoever actually answered. */
export interface GatewayCall {
  id: string;
  at: number;
  role: GatewayRole;
  botId?: string;
  /** The model Claude Code asked for. */
  requested: string;
  /** The group or address it resolved to. */
  target: string;
  provider?: string;
  model?: string;
  outcome: 'ok' | 'error' | 'limited';
  status: number;
  tries: GatewayTry[];
  tokens?: TurnTokens;
  /** Estimated from the provider's price. */
  costUsd: number;
  latencyMs: number;
  stream: boolean;
  masked?: number;
  /** The spend window that refused it. */
  window?: string;
  /** Why it failed. */
  detail?: string;
}

export interface GatewayTotals {
  calls: number;
  costUsd: number;
  tokens: number;
  handedOn: number;
  errors: number;
}

export interface GatewayReport {
  running: boolean;
  url?: string;
  error?: string;
  calls: GatewayCall[];
  /** Over the last 7 days: by provider that answered, and by scope (role or role:botId). */
  byProvider: Record<string, GatewayTotals>;
  byScope: Record<string, GatewayTotals>;
  /** What each window has used now. */
  windows: GatewayWindowState[];
}

export interface GatewayWindowState {
  id: string;
  usedUsd: number;
  usedTokens: number;
  spent: boolean;
  /** Seconds until enough of the window's oldest calls leave it for the next call to go through. */
  retryAfterSec?: number;
}

/** The answer to one tiny test prompt through the running gateway. */
export interface GatewayTest {
  ok: boolean;
  text: string;
  status: number;
  provider?: string;
  model?: string;
  tries: GatewayTry[];
  ms: number;
}

export interface SafetySettings {
  /** Hard rules checked before every tool call, in every permission mode; reads never prompt. */
  guard: boolean;
  /** Tokens and keys from Crew's environment never reach agent sessions, unless a project passes one through. */
  stripCredentials: boolean;
  /** Agent-authored external actions, their approvals and the guard's refusals go to audit.jsonl. */
  audit: boolean;
}

/**
 * The guard's hard rules. credentials, external, network: ADR 007. config: files and settings that
 * decide what runs later; crew-api: Crew's own server; opaque: what would run cannot be read (ADR 104).
 */
export type GuardRule = 'credentials' | 'external' | 'network' | 'config' | 'crew-api' | 'opaque';

/** What the guard makes of an action. */
export type GuardVerdict = { kind: 'deny'; rule: GuardRule; reason: string } | { kind: 'read' } | { kind: 'change'; effects: string[] };

/** Something that leaves the machine in the user's name: drafted by an agent, run only by the user's click. */
export type DraftKind = 'git-push' | 'pr-open' | 'pr-comment' | 'issue-open' | 'issue-comment' | 'review-reply' | 'message';

export interface ExternalDraft {
  id: ID;
  at: number;
  kind: DraftKind;
  chatId: ID | null;
  botId: ID | null;
  workerId?: ID;
  /** Where the command runs. */
  cwd: string;
  /** In words: "origin → crew/landing", "PR #12", "#general". */
  target: string;
  /** The exact argv that runs on approval (no shell); null for a message the user posts. */
  command: string[] | null;
  title?: string;
  body?: string;
  /** The agent's reason, shown on the card. */
  why?: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'discarded';
  decidedAt?: number;
  result?: { exitCode: number; output: string; url?: string };
  /** How to undo it, once known. */
  reverse?: string;
  /** git-push: the remote branch's head before the push ('' = it did not exist). */
  before?: string;
  /** git-push: where the remote pushed to when it was drafted; it must still when it runs (ADR 104). */
  remoteUrl?: string;
}

export interface AuditEntry {
  id: ID;
  at: number;
  event: 'drafted' | 'approved' | 'discarded' | 'ran' | 'failed' | 'blocked';
  /** Who: a bot in a chat, a Worker, a background job of a bot, the Watchdog (botName only), or the user. */
  actor: { botId?: ID; botName?: string; chatId?: ID; workerId?: ID; jobId?: ID; user?: boolean };
  kind?: DraftKind;
  rule?: GuardRule;
  target?: string;
  command?: string;
  cwd?: string;
  detail?: string;
  reverse?: string;
  draftId?: ID;
}

/**
 * Where an event came from. user and routine are always explicit requests; the others are
 * environment events the filter decides on. landing (Crew merged a Worker's branch into its chat's
 * branch) only ever goes to the Workers subscribed to that workspace (ADR 003). job (a background
 * job's result, ADR 004) is an explicit request on the chat's thread, for the bot that started it,
 * and, when Workers subscribe to the folder it ran in, an environment event on that workspace
 * thread that only goes to them, like landing (ADR 010). github (ADR 102) is an issue, a comment, a
 * review comment or a check result a project's poller found; never explicit.
 */
export type TriggerSource = 'user' | 'routine' | 'turn' | 'outside-edit' | 'preview-console' | 'landing' | 'job' | 'speculative' | 'github';

/**
 * Sources whose fast-path rule the user can change. landing has no settings (it only ever goes to
 * subscribers), and neither has a job result: the bot asked for it, and the copy on a workspace
 * thread only ever goes to subscribers. github's rules are per project (Project.github).
 */
export type FilteredSource = Exclude<TriggerSource, 'user' | 'routine' | 'landing' | 'job' | 'speculative' | 'github'>;

/**
 * Per source, deterministic: act on explicit requests only (the rest is recorded as dropped), let
 * the rest through to the cheap model as candidates, or ignore the source (nothing is recorded).
 */
export type SourceMode = 'explicit' | 'candidate' | 'ignore';

export interface SourceRule {
  mode: SourceMode;
  /** Only events matching one of these become candidates: globs for file paths, substrings for error text. Empty = all. */
  allow: string[];
}

export interface SuperAgentSettings {
  enabled: boolean;
  sources: Record<FilteredSource, SourceRule>;
  /** Only events from these projects (a workspace counts as its parent) become candidates; empty = all. */
  projects: ID[];
  /** The slow path's policies, in the user's words: what is worth acting on. */
  policies: string;
  /** Candidates the cheap model sees per hour at most; the rest are dropped. */
  maxCandidatesPerHour: number;
  /** Two-layer mode: a resident Router per group chat that dispatches Workers (ADR 002). */
  router: RouterSettings;
  /** Inline & Spill context and the recall tool (ADR 005). */
  recall: RecallSettings;
  /** The Watchdog: an external control loop on a timer (ADR 006). */
  watchdog: WatchdogSettings;
  /** Speculative execution (ADR 008): the limits every project's silent reproduce-and-fix runs share. */
  speculative: SpeculativeSettings;
}

// ---------------------------------------------------------------------------- speculative execution (ADR 008)

/** The limits shared by all speculative runs: money and machine load are the user's, not a project's. */
export interface SpeculativeSettings {
  /** The runs' model; empty = the Workers' model. */
  model: string;
  /** What today's runs may cost; past it, signals are skipped. */
  dailyBudgetUsd: number;
  /** Runs in flight at once, across projects. */
  maxConcurrent: number;
  /** A run still working after this long is stopped and discarded. */
  maxMinutes: number;
}

/** A project's switch for speculative runs, and how Crew verifies their fixes. */
export interface ProjectSpeculative {
  enabled: boolean;
  /** The project's checks: must fail with the reproduction before the fix and pass after it. Empty = `npm test` when package.json has a real test script. */
  checkCommand: string;
  /** Which signals may start a run. */
  signals: { failingChecks: boolean; consoleErrors: boolean; bugReports: boolean };
  /** A fix changing more lines than this (outside the reproduction) is not surfaced. */
  maxFixLines: number;
}

export type SpeculativeSignal = 'failing-check' | 'console-error' | 'bug-report';

/** skipped: a signal matched but a gate said no. ready: verified, waiting for the user's click. */
export type SpeculationStatus = 'skipped' | 'running' | 'verifying' | 'ready' | 'merged' | 'discarded';

/** One run of the project's check command during verification. */
export interface SpeculativeCheck {
  ok: boolean;
  exitCode: number | null;
  secs: number;
  /** The last lines of its output. */
  tail: string;
}

/** A speculative run (or a signal a gate refused): what it acted on, what it did, and why it stopped. */
export interface Speculation {
  id: ID;
  at: number;
  updatedAt: number;
  signal: SpeculativeSignal;
  /** The Trigger it acted on. */
  triggerId: ID;
  /** The Trigger's fingerprint: the same signal is not speculated on twice in a day. */
  fingerprint: string;
  /** The signal, one line. */
  summary: string;
  /** The rules that matched. */
  reasons: string[];
  /** The root project. */
  projectId: ID | null;
  /** Where it is surfaced. */
  chatId: ID | null;
  status: SpeculationStatus;
  /** Why it was skipped or discarded. */
  why?: string;
  botId?: ID;
  workerId?: ID;
  /** Where a merge applies: the chat's workspace or the project folder. */
  target?: ID;
  checkCommand?: string;
  /** The observed state the throwaway workspace started from, and the run's last commit. */
  base?: string;
  head?: string;
  /** What the run said it did (speculative_result). */
  claim?: { reproduced: boolean; testFiles: string[]; summary: string };
  /** after: the checks at the fix; before: the fix put back to the observed state, the reproduction kept. */
  checks?: { after?: SpeculativeCheck; before?: SpeculativeCheck };
  /** What it changed; test: part of the reproduction. */
  files?: { path: string; added: number; removed: number; test: boolean }[];
  costUsd: number;
  /** The `speculative` Trigger that surfaced it. */
  triggerOut?: ID;
  /** The note in the chat. */
  messageId?: ID;
  /** When it was merged or discarded. */
  decidedAt?: number;
  /** A failing GitHub check it acted on (ADR 011): the pull request, the check and the head commit the run started from. */
  github?: SpeculationGithub;
  /** The comment Crew drafted on that pull request when the fix was verified: posted only on the user's click. */
  draftId?: ID;
  /** The check command Crew is running now, by process group: a restart stops it before the run is discarded (ADR 011). */
  checking?: { pid: number; startedAt: number };
}

export interface RecallSettings {
  /** Prompts inline by locality and spill the rest behind ids; agents get recall(id). Needs superAgent.enabled. */
  enabled: boolean;
  /** Words of anything not adjacent to the turn that are inlined before the rest spills. */
  inlineWords: number;
}

/** Kinds recall resolves; later milestones register more (background jobs). */
export type RecallKind = 'message' | 'chat' | 'env' | 'trigger' | 'thread' | 'worker' | (string & {});

/** A next hop: an id to recall, how it relates, and one line about it. */
export interface RecallLink {
  id: string;
  rel: string;
  summary: string;
}

/** An object as recall sees it: rendered under the Inline & Spill budgets. */
export interface RecallNode {
  id: string;
  kind: RecallKind;
  title: string;
  attrs: [string, string][];
  /** The full content; only the start is inlined, the rest is a read-more away. */
  body: string;
  /** Content from the environment (pages, files, tool output): rendered as data, not instructions. */
  untrusted?: boolean;
  /** Neighbours: the previous and next message, the message it answers. */
  around: RecallLink[];
  links: RecallLink[];
}

export interface RecallResult {
  id: string;
  /** What the agent reads. */
  text: string;
  node: RecallNode;
  /** Estimated tokens of text. */
  tokens: number;
}

export interface WatchdogSettings {
  /** A timer-driven session that checks Workers and errors and can intervene; needs superAgent.enabled. */
  enabled: boolean;
  model: string;
  /** How often the timer ticks. */
  everyMinutes: number;
  /** Ticks that call the model, per hour at most; the rest are skipped. */
  maxTicksPerHour: number;
  /** Actions (nudge, stop, restart, notify, watch, propose) per turn at most. */
  maxActionsPerTick: number;
  /** What the Watchdog's turns may cost per day; past it, ticks are skipped and questions refused. */
  dailyBudgetUsd: number;
  /** A Worker with no progress for this long is flagged as stuck. */
  stuckMinutes: number;
}

/** One tick of the Watchdog (or a maintainer's turn): whether the model was called and why. */
export interface WatchdogTick {
  id: ID;
  at: number;
  kind: 'tick' | 'manual' | 'maintainer';
  outcome: 'ran' | 'skipped' | 'error';
  /** Why it ran (the flags) or was skipped (quiet, healthy, limit, budget, busy). */
  reason: string;
  flags: string[];
  actions: number;
  costUsd: number;
  /** Its turn in the Watchdog's log. */
  messageId?: ID;
}

export type WatchdogActionKind = 'nudge' | 'stop' | 'restart' | 'notify' | 'watch' | 'resolve' | 'propose';

/** Something the Watchdog did, or tried to do and a gate refused. */
export interface WatchdogAction {
  id: ID;
  at: number;
  tickId: ID;
  kind: WatchdogActionKind;
  /** A Worker, chat, watch or proposal id. */
  target: string;
  chatId?: ID;
  text: string;
  refused?: string;
}

/** A failure the Watchdog keeps re-checking until it is healthy. */
export interface WatchdogWatch {
  id: ID;
  /** What is watched: a Worker id, or any key the Watchdog chose. */
  subject: string;
  note: string;
  createdAt: number;
  nextAt: number;
  checks: number;
  /** Opened by code (a transient error) or by the Watchdog. */
  by: 'code' | 'watchdog';
  resolvedAt?: number;
  resolution?: string;
}

/** A change the Watchdog proposes; nothing is applied until a maintainer accepts it. */
export interface WatchdogProposal {
  id: ID;
  at: number;
  /** The trigger policies, or a bot's role description (its prompt). */
  target: 'policies' | 'bot';
  botId?: ID;
  botName?: string;
  before: string;
  after: string;
  rationale: string;
  status: 'pending' | 'accepted' | 'rejected' | 'stale';
  decidedAt?: number;
}

/** The Watchdog as it is right now (not stored). */
export interface WatchdogInfo {
  enabled: boolean;
  state: 'off' | 'idle' | 'thinking' | 'error';
  detail?: string;
  nextTickAt?: number;
  ticksLastHour: number;
  actionsToday: number;
  spentTodayUsd: number;
  /** Speculative runs (ADR 008), which the Watchdog also watches: today's spend against their own daily budget (ADR 011). */
  speculative?: SpeculativeSpend;
  lastTick?: WatchdogTick;
  pendingProposals: number;
  openWatches: number;
}

export interface SpeculativeSpend {
  running: number;
  spentTodayUsd: number;
  dailyBudgetUsd: number;
}

export interface WatchdogOverview extends WatchdogInfo {
  settings: WatchdogSettings;
  ticks: WatchdogTick[];
  actions: WatchdogAction[];
  watches: WatchdogWatch[];
  proposals: WatchdogProposal[];
}

export interface RouterSettings {
  /** Group chats get a Router that talks to the user and dispatches Workers; needs superAgent.enabled. */
  enabled: boolean;
  /** The Router's model: routing and short replies need no more than a lighter one. */
  model: string;
  /** The Workers' model; empty = the chat's model switch, else the default model in Settings. */
  workerModel: string;
  /** Workers active at once in one chat. */
  maxWorkers: number;
  /** Thread subscriptions (ADR 003): later events on a Worker's Threads go straight to it, without a Router call. */
  subscriptions: boolean;
}

/** A Trigger delivered straight to a Worker because it subscribes to the Trigger's Thread. */
export interface WorkerDelivery {
  triggerId: ID;
  threadId: ID;
  at: number;
  source: TriggerSource;
  /** A routine run: the user's own words, which wake the Worker. Else data from the environment. */
  explicit: boolean;
  summary: string;
  /** Inlined: the routine's prompt, or the payload's first words. */
  text: string;
}

export type WorkerStatus = 'starting' | 'running' | 'waiting' | 'done' | 'error' | 'stopped';
/** How a Worker's turn ended. */
export type WorkerOutcome = Extract<WorkerStatus, 'done' | 'error' | 'stopped'>;

/** One task a Router dispatched: its own session with full tools, in its own workspace, reporting back to the Router. */
export interface Worker {
  id: ID;
  /** The chat whose Router dispatched it. */
  chatId: ID;
  /** The member it runs as: role, permission level, editable paths, rules and budget. */
  botId: ID;
  title: string;
  /** The brief the Router wrote. */
  task: string;
  status: WorkerStatus;
  /** What it is waiting for, what it is preparing, or why it failed. */
  detail?: string;
  createdAt: number;
  updatedAt: number;
  model?: string;
  sessionId?: string;
  /** Where it works: its own workspace (a Project with workspace.workerId), or the chat's folder. */
  projectId: ID | null;
  /** Why it works in the chat's folder instead of a workspace of its own. */
  shared?: string;
  /** The commit its branch started from, and its last commit merged into the chat's branch. */
  base?: string;
  landedHead?: string;
  /** Its last turn's report to the Router. */
  /** quiet: the user stopped the whole chat, so the Router was not told (nor is it after a restart, ADR 105). */
  report?: { at: number; status: WorkerOutcome; text: string; quiet?: boolean };
  /** What Crew did with its changes after its last turn. */
  landing?: { at: number; files: string[]; commit?: string; conflicts?: string[]; error?: string };
  turns: number;
  costUsd: number;
  /** Ids of the triggers and messages of the batch that dispatched it. */
  related: ID[];
  /** The lifecycle family whose skills are its playbook. */
  family?: SkillFamily;
  /** Follow-ups from the Router waiting for the current turn to end. */
  pending?: string[];
  dismissedAt?: number;
  /** The Threads it subscribes to (ADR 003): their later Triggers come to it directly. */
  threads?: ID[];
  /** Triggers delivered to it that its session has not read yet. */
  inbox?: WorkerDelivery[];
  /** Triggers it received directly, in all. */
  received?: number;
  /** A speculative run (ADR 008): quiet, unattended, never landed; its record says what came of it. */
  speculation?: ID;
}

/** A chat's Router as it is right now (not stored). */
export interface RouterInfo {
  chatId: ID;
  state: 'idle' | 'thinking' | 'error';
  /** Events waiting for its next turn. */
  queued: number;
  detail?: string;
  since: number;
}

/** Where a Trigger's full content is. */
export type TriggerRef =
  | { kind: 'message'; chatId: ID; messageId: ID }
  | { kind: 'routine'; routineId: ID; chatId: ID; messageId: ID }
  /** Stored beside the log (triggers/payloads/<id>.json): the event has no other home. */
  | { kind: 'payload' };

export interface TriggerFilter {
  /** candidate: waiting for the slow path. */
  verdict: 'act' | 'candidate' | 'drop';
  /** Who decided: rules in code, or the cheap model. */
  stage: 'fast' | 'slow';
  /** The rule that settled it, e.g. explicit-request, duplicate, not-allow-listed, policy. */
  rule: string;
  reason: string;
  slow?: { backend: string; costUsd: number; batch: number; decidedAt: number; invalid?: string };
  /** The notice an act decision posted. */
  delivered?: { chatId: ID; messageId: ID };
  /** The subscribed Workers it went straight to (rule subscribed), with no Router call. */
  direct?: ID[];
  /** A Worker it went to handed it back to its Router. */
  handedBack?: { by: ID; at: number };
}

/** A semi-structured environment event: small by itself, with ids pointing at everything else. */
export interface Trigger {
  id: ID;
  at: number;
  source: TriggerSource;
  threadId: ID;
  projectId: ID | null;
  chatId: ID | null;
  /** One line, at most 200 characters. */
  summary: string;
  ref: TriggerRef;
  /** Ids of tightly related objects: the request a turn answered, the notes an edit produced. */
  related: ID[];
  /** The user, or the user's routine or a bot's handoff, asked for this. */
  explicit: boolean;
  /** Stable hash of the content, for de-duplication. */
  fingerprint: string;
  filter: TriggerFilter;
  /** What acting meant, e.g. "Sent to Chief". */
  action?: string;
  /** A GitHub event's facts (ADR 102), for code that acts on them: which issue or pull request, and a check's outcome. */
  github?: TriggerGithub;
}

/** A speculative run's pull request (ADR 011, ADR 110). */
export interface SpeculationGithub {
  repo: string;
  number: number;
  check: string;
  head: string;
  /** The head was not local: fetched read-only from this remote's pull request ref into the run's repository (ADR 110). */
  fetch?: { remote: string; ref: string };
  /**
   * Pushing a verified fix back to the pull request's branch (ADR 110): the draft that would do it,
   * or why it is not offered (a fork the user cannot push to, no remote for it, an unreadable pull request).
   */
  push?: { remote: string; branch: string; draftId: string } | { refused: string };
}

export interface TriggerGithub {
  kind: 'issue' | 'comment' | 'review-comment' | 'check';
  /** The event's key in its repository (`<kind>:<GitHub id>`): a poll a restart cut off is not published twice. */
  key: string;
  repo: string;
  number: number;
  pr: boolean;
  check?: { name: string; conclusion: string; head: string };
}

/** A stream of related Triggers: one chat topic, one routine, one workspace, or one GitHub issue or pull request. */
export interface Thread {
  id: ID;
  /** chat:<chatId> | routine:<routineId> | workspace:<projectId> | github:<projectId>:<owner/repo>#<n> */
  key: string;
  kind: 'chat' | 'routine' | 'workspace' | 'github';
  title: string;
  projectId: ID | null;
  chatId: ID | null;
  createdAt: number;
  lastAt: number;
  count: number;
  lastTriggerId?: ID;
  /** When an act decision last told the user about this thread (for the cooldown). */
  lastNoticeAt?: number;
  /** A chat thread closes when the chat starts a new topic; the next Trigger opens a new thread. */
  closedAt?: number;
}

export interface TriggerList {
  enabled: boolean;
  triggers: Trigger[];
  threads: Record<ID, Thread>;
  /** Over everything still in the log. */
  /** direct: went straight to subscribed Workers. */
  stats: { total: number; act: number; drop: number; candidate: number; slowCalls: number; slowCostUsd: number; direct: number };
}

/** A Trigger with its payload resolved ("read more") and its neighbours, for walking the graph. */
export interface TriggerDetail {
  trigger: Trigger;
  thread: Thread | null;
  /** The full content, as text (cut at 20,000 characters). */
  detail: string;
  related: Trigger[];
  /** The thread's latest Triggers, newest first. */
  recent: Trigger[];
}

/** The GitHub event kinds a project can watch (ADR 102). */
export interface GithubEvents {
  /** New issues. */
  issues: boolean;
  /** Comments in an issue's or a pull request's conversation. */
  comments: boolean;
  /** Review comments on a pull request's diff. */
  reviewComments: boolean;
  /** Completed check runs on open pull requests' heads. */
  checks: boolean;
}

/** GitHub as an asynchronous channel for one project (ADR 102): what to poll and which events count. */
export interface GithubChannel {
  enabled: boolean;
  /** owner/name of each repository to watch. */
  repos: string[];
  /** How often each repository is polled. */
  everyMinutes: number;
  /** Logins whose issues and comments count; empty = anyone except bots. */
  authors: string[];
  events: GithubEvents;
  /** Events no Worker subscribes to may go to the cheap model; off = only subscribed Workers see GitHub events. */
  candidates: boolean;
}

/** A project's GitHub polling, as it is right now (not stored). */
export interface GithubStatus {
  projectId: ID;
  /** Polling: the channel is on, it has repositories, and so is the Super-agent. */
  active: boolean;
  repos: string[];
  lastPollAt?: number;
  nextPollAt?: number;
  lastError?: string;
  /** Triggers published by the last poll, and in all since Crew started. */
  lastPublished?: number;
  published: number;
}

/** Claude Code's command sandbox: commands are confined, and reach only these domains (plus this machine). */
export interface SandboxSettings {
  enabled: boolean;
  /** Hosts commands may connect to, e.g. "registry.npmjs.org", "*.githubusercontent.com", "10.0.0.5:8080". */
  allowedDomains: string[];
}

export interface SandboxStatus {
  available: boolean;
  /** Programs it needs that are not installed (Linux: bubblewrap, socat). */
  missing: string[];
  /** What to do about it. */
  hint?: string;
  /** Whether the project's code Crew starts (dev server, test runs, jobs) runs without the user's credentials (server/jail). */
  jail?: boolean;
  /** Whether that jail has a network of its own (pasta installed): no service on this machine's localhost, nor the desktop's sockets (server/jailNet). */
  jailNet?: boolean;
}

export interface BotStatus {
  state: 'idle' | 'queued' | 'thinking' | 'tool' | 'waiting' | 'error';
  detail?: string;
  chatId?: ID;
  since: number;
}

export interface PluginDef {
  id: string;
  name: string;
  category: string;
  icon: string;
  description: string;
  server: McpServerEntry;
  /** Env vars / headers the user has to fill in. */
  needs?: string[];
}

export interface BotTemplate {
  id: string;
  name: string;
  emoji: string;
  color: string;
  title: string;
  description: string;
  permission: PermissionLevel;
  /** The role's capability profile: what it costs and what it may touch, not only how it talks. */
  model?: string;
  effort?: Effort;
  editScope?: string[];
  freshSession?: boolean;
  blindReview?: boolean;
  /** Added to the default "always allow" rules for this role. */
  allowRules?: string[];
  plugins?: string[];
}

/** Where the turn's trajectory is: Claude Code's transcript for the session, between these times. */
export interface TraceRef {
  sessionId: string;
  cwd: string;
  from: number;
  to: number;
}

export interface TraceUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  thinking: number;
}

export type TraceBlock = { type: 'thinking'; text: string } | { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: string };

export type TraceStep =
  /** One API call: what the model was asked at this point, and what it answered. */
  | { kind: 'model'; at: number; waitMs: number; model: string; effort?: string; sidechain: boolean; usage: TraceUsage; blocks: TraceBlock[] }
  | { kind: 'tool_result'; at: number; waitMs: number; toolUseId: string; isError: boolean; text: string }
  /** What Crew (or a sub-agent) sent as the user message. */
  | { kind: 'prompt'; at: number; text: string; sidechain: boolean }
  /** Something Claude Code attached on its own (sandbox instructions, reminders). */
  | { kind: 'attachment'; at: number; type: string };

export interface TraceTotals {
  calls: number;
  tools: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  thinking: number;
  durationMs: number;
}

export type TurnTrace = { available: false; reason: string } | { available: true; sessionId: string; file: string; steps: TraceStep[]; totals: TraceTotals };

/** The bot settings an improvement may change: one field of one bot at a time. */
export type ImprovableField = 'description' | 'model' | 'effort' | 'permission' | 'allowRules' | 'askRules' | 'editScope' | 'freshSession' | 'monthlyBudgetUsd' | 'skill';

/** A skill learned from a turn, waiting for the user: the skill and what the safety screen found. */
export interface SkillDraft {
  name: string;
  title: string;
  description: string;
  icon: string;
  argsHint: string;
  body: string;
  /** Things the user should look at before accepting (must-ask commands, hosts outside the sandbox). */
  flags: string[];
}

/** A turn worth learning from: it finished, took real work, and was not refuted. */
export interface SkillCandidate {
  chatId: ID;
  messageId: ID;
  chatTitle: string;
  botName: string;
  ask: string;
  tools: number;
  at: number;
}

/** A proposed change to a bot's setup, backed by evidence from real turns; the user decides. */
export type FrictionKind = 'stall' | 'hop-limit' | 'approval-denied' | 'approval-readonly' | 'approval-slow' | 'outside-edit' | 'turn-error';

/** A moment Crew got in the way (server/friction.ts). `key` groups events with the same cause. */
export interface FrictionEvent {
  at: number;
  kind: FrictionKind;
  key: string;
  detail: string;
  chatId?: ID;
  chatTitle?: string;
  botName?: string;
}

export interface FrictionReport {
  days: number;
  since: number;
  total: number;
  kinds: { kind: FrictionKind; label: string; count: number; groups: { key: string; count: number; examples: FrictionEvent[] }[] }[];
  /** A message for a group working on Crew itself; {lead} stands for its lead's name. Empty when nothing happened. */
  brief: string;
}

export interface Improvement {
  id: ID;
  createdAt: number;
  botId: ID;
  botName: string;
  field: ImprovableField;
  before: unknown;
  after: unknown;
  /** Why, in a few sentences, pointing at what happened. */
  rationale: string;
  /** What should get better, so the effect can be checked later. */
  expected: string;
  evidence: { chatId: ID; messageId: ID; note: string }[];
  status: 'pending' | 'accepted' | 'rejected' | 'reverted' | 'stale';
  /** The proposal as the model wrote it, when the user edited it before deciding. */
  original?: unknown;
  editedAt?: number;
  decidedAt?: number;
  /** The user's reason when rejecting. */
  note?: string;
}

/** How the bot did before and after an accepted change (same number of turns each side, at most). */
export interface ImprovementEffect {
  before: { turns: number; avgCostUsd: number; refuted: number; errors: number };
  after: { turns: number; avgCostUsd: number; refuted: number; errors: number };
}

/** One shadow routing decision: who a cheap router would have picked, and how sure it was. */
export interface RoutingRecord {
  id: ID;
  at: number;
  chatId: ID;
  messageId: ID;
  text: string;
  candidates: { id: ID; name: string }[];
  /** The lead the message actually went to. */
  leadId: ID;
  backend: string;
  choice?: ID;
  /** Largest probability after averaging both candidate orders. */
  confidence?: number;
  probs?: Record<ID, number>;
  costUsd: number;
  /** The router's answer was unusable; counts as "escalate". */
  invalid?: string;
}

export interface RoutingReport {
  mode: 'off' | 'shadow';
  /** Records whose outcome is known (the lead answered and handed over to at most one teammate). */
  labeled: number;
  agreement: number | null;
  bins: { lo: number; hi: number; n: number; correct: number }[];
  /** Local labels still needed before a threshold is suggested. */
  needed: number;
  /**
   * How well confidence separates right from wrong guesses: the chance a random right guess was more
   * confident than a random wrong one. 0.5 is no better than chance. Null until both kinds exist.
   */
  auroc: number | null;
  /** Guesses at confidence >= 0.9 and how many of them were wrong: what a gate would let through wrongly. */
  confident: { n: number; wrong: number };
  /** The smallest threshold whose accepted decisions are accurate enough, judged by a lower bound. */
  threshold: { tau: number; coverage: number; accuracy: number; lower: number } | null;
  /** What the lead's routing-only turns cost on average: what a confident route would save each time. */
  avgRoutingTurnUsd: number | null;
  costUsd: number;
  recent: (RoutingRecord & { label?: ID | 'multi' | null })[];
}

export interface ModelOption {
  id: string;
  label: string;
  /** Rough price class, for choosing a role's model. */
  tier?: 'high' | 'mid' | 'low';
}

/** What a bot's turns cost over a period. */
export interface TurnTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface BotUsage {
  costUsd: number;
  turns: number;
  durationMs: number;
  /** Summed over the turns that recorded tokens (`tokenTurns` of them). */
  tokens: TurnTokens;
  tokenTurns: number;
  /** The turn that re-read the most from the cache. */
  peak?: { chatId: string; messageId: string; cacheRead: number };
}

export interface UsageSummary {
  today: BotUsage;
  month: BotUsage;
}

/** What the update check knows (server/update). It only tells: Crew never downloads or installs a version. */
export interface UpdateStatus {
  /** Crew asks GitHub for the release list once a day (Settings → About). */
  enabled: boolean;
  /** Off by CREW_UPDATE_CHECK=0: the switch in Settings cannot turn it on. */
  locked?: boolean;
  /** The running version. */
  current: string;
  /** The newest release, once a check has answered and there is one. */
  latest?: string;
  /** Once a check has answered: how many releases are newer than `current` (of the newest 20); 0 = up to date. */
  behind?: number;
  /** One of those newer releases lists security fixes. */
  security?: boolean;
  /** The newest release's page, when `behind` > 0. */
  url?: string;
  /** When a check last answered. */
  checkedAt?: number;
  /** Why the latest check failed. What is above is then from the last one that answered, if any did: no error and `behind` 0 is the only "up to date". */
  error?: string;
}

export interface Bootstrap {
  version: string;
  update: UpdateStatus;
  settings: PublicSettings;
  bots: Bot[];
  chats: Chat[];
  projects: Project[];
  skills: Skill[];
  routines: Routine[];
  templates: BotTemplate[];
  plugins: PluginDef[];
  statuses: Record<ID, BotStatus>;
  /** Two-layer mode: Workers not yet dismissed, and the Routers that exist. */
  workers: Worker[];
  routers: RouterInfo[];
  /** Full duplex: background jobs (running ones, and recent finished ones). */
  jobs: BackgroundJob[];
  /** External-action drafts: pending ones and the latest decided. */
  drafts: ExternalDraft[];
  /** Speculative runs (ADR 008): ready fixes and the latest others. */
  speculations: Speculation[];
  devServers: DevServerState[];
  previews: PreviewInfo[];
  models: ModelOption[];
  /** botId → spend today and this month. */
  usage: Record<ID, UsageSummary>;
  providers: ProviderPreset[];
  features: { pty: boolean; browser: boolean; sandbox: SandboxStatus };
  auth: AuthStatus;
  lanUrl?: string;
}

export interface AuthStatus {
  /** Claude Code CLI found on this machine. */
  cliFound: boolean;
  cliPath?: string;
  cliVersion?: string;
  loggedIn: boolean;
  method: string;
  /** Crew can run bots (CLI + login, or an API key). */
  ready: boolean;
  checkedAt: number;
}

/** Server -> client websocket events. */
export type ServerEvent =
  | { t: 'chat'; chat: Chat }
  | { t: 'chat_deleted'; id: ID }
  | { t: 'bot'; bot: Bot }
  | { t: 'bot_deleted'; id: ID }
  | { t: 'bot_status'; botId: ID; status: BotStatus }
  | { t: 'usage'; usage: Record<ID, UsageSummary> }
  | { t: 'msg'; msg: ChatMessage }
  | { t: 'msg_deleted'; chatId: ID; id: ID }
  | { t: 'msg_part'; chatId: ID; id: ID; index: number; part: MessagePart }
  | { t: 'msg_text'; chatId: ID; id: ID; index: number; delta: string }
  | { t: 'project'; project: Project }
  | { t: 'project_deleted'; id: ID }
  | { t: 'devserver'; state: DevServerState }
  | { t: 'devserver_log'; projectId: ID; data: string }
  | { t: 'devserver_errors'; projectId: ID; errors: ServerError[]; version: number }
  | { t: 'tests'; state: TestRunState }
  | { t: 'tests_log'; projectId: ID; data: string }
  | { t: 'checks'; state: CheckRunState }
  | { t: 'checks_log'; projectId: ID; data: string }
  | { t: 'preview'; info: PreviewInfo }
  | { t: 'files_changed'; projectId: ID; paths: string[] }
  | { t: 'term_data'; id: string; data: string }
  | { t: 'term_exit'; id: string; code: number | null }
  | { t: 'bot_log'; projectId: ID; data: string }
  | { t: 'routine'; routine: Routine }
  | { t: 'routine_deleted'; id: ID }
  | { t: 'skill'; skill: Skill }
  | { t: 'skill_deleted'; name: string }
  | { t: 'turn'; turn: TurnSummary }
  | { t: 'settings'; settings: PublicSettings }
  | { t: 'update'; update: UpdateStatus }
  | { t: 'auth'; auth: AuthStatus }
  | { t: 'trigger'; trigger: Trigger; thread: Thread }
  | { t: 'worker'; worker: Worker }
  | { t: 'worker_deleted'; id: ID }
  | { t: 'router'; router: RouterInfo }
  | { t: 'watchdog'; watchdog: WatchdogInfo }
  | { t: 'job'; job: BackgroundJob }
  | { t: 'job_deleted'; id: ID }
  | { t: 'draft'; draft: ExternalDraft }
  | { t: 'audit'; entry: AuditEntry }
  | { t: 'speculation'; speculation: Speculation }
  | {
      t: 'notify';
      title: string;
      body: string;
      chatId?: ID;
      level?: 'info' | 'success' | 'warn' | 'error';
      /** Shown once per page: the server repeats some notices to every browser that connects. */
      key?: string;
      /** What of it are not Crew's words but a bot's (or a person's): shown as they are in every language. */
      quoted?: 'body' | 'all';
    };

/** Client -> server websocket events. */
export type ClientEvent =
  | { t: 'term_open'; id: string; projectId: ID; cols: number; rows: number; command?: string }
  | { t: 'term_input'; id: string; data: string }
  | { t: 'term_resize'; id: string; cols: number; rows: number }
  | { t: 'term_close'; id: string }
  | { t: 'ping' };

/** Messages exchanged with the script injected into previewed pages. */
export type PreviewToHost =
  | { type: 'ready'; url: string; title: string }
  | { type: 'nav'; url: string; title: string }
  | { type: 'console'; entry: ConsoleEntry }
  | { type: 'picked'; info: ElementInfo }
  | { type: 'pick_end' }
  | { type: 'recorded'; step: RecordedStep };

export type HostToPreview = { type: 'hello' } | { type: 'pick'; on: boolean } | { type: 'record'; on: boolean } | { type: 'highlight'; selector: string } | { type: 'history'; dir: -1 | 1 };

// ---------------------------------------------------------------------------- full duplex (ADR 004)

/** waiting: a sub-task waits for the user to answer an approval. */
export type JobStatus = 'running' | 'waiting' | 'done' | 'failed' | 'stopped';

/** Work a full-duplex bot started in the background with `start`; its result comes back as an event. */
export interface BackgroundJob {
  id: ID;
  kind: 'command' | 'task';
  chatId: ID;
  botId: ID;
  /** Where it runs: the chat's workspace or project (null: the home folder). */
  projectId: ID | null;
  cwd: string;
  title: string;
  command?: string;
  task?: string;
  status: JobStatus;
  /** Why it failed or stopped, or what a sub-task is doing. */
  detail?: string;
  /** Ran as a Bash call inside Claude Code's sandbox. */
  sandboxed: boolean;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  timeoutMin: number;
  /** Output so far: lines and bytes written to the log. */
  lines: number;
  bytes: number;
  /** The log hit its size cap; later output was dropped. */
  truncated?: boolean;
  /** The bot message (turn) that called start. */
  startedBy?: ID;
  /** The system message that delivered the result. */
  resultMessageId?: ID;
  triggerId?: ID;
  /** Command jobs: the full log on disk. */
  logFile?: string;
  costUsd?: number;
  /** A command Crew runs itself (not sandboxed): its process group, so a restart stops what is left of it (ADR 105). */
  pid?: number;
}

/** A slice of a job's log ("read more"). */
export interface JobLog {
  job: BackgroundJob;
  /** 1-based line the slice starts at. */
  from: number;
  lines: string[];
  total: number;
}
