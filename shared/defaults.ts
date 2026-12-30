// Every Super-agent setting's default, shared by the server (which normalises what is stored
// against them) and the UI (which shows them until the settings arrive).

import type { GithubChannel, ProjectSpeculative, RecallSettings, RouterSettings, SafetySettings, SpeculativeSettings, SuperAgentSettings, WatchdogSettings } from './types';

export const DEFAULT_ROUTER: RouterSettings = {
  enabled: false,
  // Routing, batching events and short replies: a lighter model is enough.
  model: 'claude-sonnet-5',
  // Empty: the chat's model switch, else the default model, which is Claude Code's strongest unless changed.
  workerModel: '',
  maxWorkers: 3,
  // ADR 003: off keeps every event going through the Router, as in ADR 002.
  subscriptions: false,
};

export const DEFAULT_RECALL: RecallSettings = { enabled: false, inlineWords: 50 };

export const DEFAULT_WATCHDOG: WatchdogSettings = {
  enabled: false,
  // Judging progress from a compact snapshot: a lighter model is enough.
  model: 'claude-sonnet-5',
  everyMinutes: 15,
  maxTicksPerHour: 4,
  maxActionsPerTick: 3,
  dailyBudgetUsd: 1,
  stuckMinutes: 20,
};

export const DEFAULT_SPECULATIVE: SpeculativeSettings = {
  // Empty: the Workers' model (a fix wants the strongest one).
  model: '',
  dailyBudgetUsd: 2,
  maxConcurrent: 2,
  maxMinutes: 20,
};

export const DEFAULT_PROJECT_SPECULATIVE: ProjectSpeculative = {
  enabled: false,
  checkCommand: '',
  signals: { failingChecks: true, consoleErrors: true, bugReports: true },
  maxFixLines: 120,
};

/**
 * The default policy lines, by source (ADR 108). The standing rules (server/triggers/standing.ts)
 * settle in code what a line states plainly, while the user's policies still contain it word for word.
 */
export const POLICY_LINES = {
  console:
    "- Preview console errors: act when the error comes from the app's own code (an uncaught exception, a module that fails to load, a failed request to the app's own server). Stay quiet about third-party scripts, browser extensions, ads and analytics.",
  turn: '- Failed bot turns: act when the cause is something the user has to fix (login, budget, a missing tool, a broken setup command). Stay quiet about a one-off network blip that a retry would fix.',
  outsideEdit:
    '- Files changed outside the chat: act only when the change can break what the bots are working on, e.g. dependency manifests, build or framework config, or files a bot changed moments ago. Stay quiet about ordinary edits.',
  github:
    '- GitHub: act on a new issue that reports a bug or asks for a change, a review comment that asks for a change, and a failing check on an open pull request. Stay quiet about thanks, chatter and questions already answered.',
} as const;

export const DEFAULT_POLICIES = [POLICY_LINES.console, POLICY_LINES.turn, POLICY_LINES.outsideEdit, POLICY_LINES.github, '- When unsure, stay quiet.'].join('\n');

export const DEFAULT_SUPER_AGENT: SuperAgentSettings = {
  enabled: false,
  sources: {
    turn: { mode: 'candidate', allow: [] },
    'outside-edit': { mode: 'candidate', allow: [] },
    'preview-console': { mode: 'candidate', allow: [] },
  },
  projects: [],
  policies: DEFAULT_POLICIES,
  maxCandidatesPerHour: 30,
  router: DEFAULT_ROUTER,
  recall: DEFAULT_RECALL,
  watchdog: DEFAULT_WATCHDOG,
  speculative: DEFAULT_SPECULATIVE,
};

/** The guard and the stripped environment are on by default (ADR 007 says why); the audit log is opt-in. */
export const DEFAULT_SAFETY: SafetySettings = { guard: true, stripCredentials: true, audit: false };

export const DEFAULT_GITHUB: GithubChannel = {
  enabled: false,
  repos: [],
  everyMinutes: 5,
  authors: [],
  events: { issues: true, comments: true, reviewComments: true, checks: true },
  candidates: true,
};

/**
 * What one attachment of spreadsheet cells can bring: the grid sends at most `rows` × `cols` values,
 * and the server cuts each value to `cellChars` and the whole to `chars` (server/cellAttachment).
 */
export const CELLS_LIMIT = { rows: 200, cols: 50, cellChars: 500, chars: 20_000 } as const;

/**
 * How much of a test failure the Tests tab keeps and one test attachment brings: the message and
 * stack each cut at these lengths (server/testReport, server/testAttachment), at most `frames`
 * of the project's own stack frames, and of a report at most `files` files of `tests` tests each.
 */
/** A Tests tab group named after a class or suite, because the report named no file Crew found: no file to open or run. */
export const notAFile = (file: string) => /^(class|suite|tool): /.test(file);

/**
 * How much of a checker's report the Problems tab keeps (server/problemFormats): each message cut
 * at `message`, at most `perFile` problems in a file, `files` files and `total` problems in all.
 */
export const PROBLEM_LIMIT = { message: 2000, rule: 200, perFile: 500, files: 2000, total: 10_000 } as const;

export const TEST_LIMIT = { message: 4000, stack: 4000, frames: 20, name: 20, title: 500, files: 2000, tests: 2000 } as const;

/** The dev server errors Crew keeps per project, and how much of each (server/logErrors). */
export const SERVER_ERROR_LIMIT = { errors: 50, text: 4000, lines: 60, title: 300 } as const;

/** How many of the newest releases the update check reads (server/update): from there on, "N releases behind" is a lower bound. */
export const UPDATE_RELEASES_LISTED = 20;
