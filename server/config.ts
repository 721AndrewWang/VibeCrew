import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json';
import { replaceFile } from './dataFiles';
import { migrate } from './migrations';

export const APP_VERSION: string = pkg.version;
export const APP_NAME = 'Crew';
/** Demo mode: scripted bots instead of a model (CREW_FAKE_AGENT=1). */
export const FAKE_AGENT = process.env.CREW_FAKE_AGENT === '1';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WEB_DIST = path.join(ROOT_DIR, 'web', 'dist');
export const INJECT_SCRIPT = path.join(ROOT_DIR, 'server', 'inject', 'preview-inject.js');

export const HOME_DIR = path.resolve(process.env.CREW_HOME || path.join(os.homedir(), '.crew'));
migrateFromVibeCrew();
export const DATA = {
  settings: path.join(HOME_DIR, 'settings.json'),
  bots: path.join(HOME_DIR, 'bots.json'),
  chats: path.join(HOME_DIR, 'chats.json'),
  projects: path.join(HOME_DIR, 'projects.json'),
  routines: path.join(HOME_DIR, 'routines.json'),
  messages: path.join(HOME_DIR, 'messages'),
  skills: path.join(HOME_DIR, 'skills'),
  uploads: path.join(HOME_DIR, 'uploads'),
  turns: path.join(HOME_DIR, 'turns'),
  /** Copies of Word and PowerPoint files from before bot turns, per project, so a turn can be undone. */
  docBackups: path.join(HOME_DIR, 'doc-backups'),
  memory: path.join(HOME_DIR, 'memory'),
  /** Git worktrees of chats that work in an isolated workspace. */
  worktrees: path.join(HOME_DIR, 'worktrees'),
  /** Proposed changes to bots and what the user decided (the improvement ledger). */
  improvements: path.join(HOME_DIR, 'improvements.json'),
  /** Shadow routing decisions. */
  routing: path.join(HOME_DIR, 'routing.json'),
  /** The update check's last answer (server/update): a cache, written on the first answer. */
  update: path.join(HOME_DIR, 'update.json'),
  /** Moments Crew got in the way, one JSON line each (server/friction.ts). */
  friction: path.join(HOME_DIR, 'friction.jsonl'),
  /** The Trigger bus (server/triggers): created on its first write, so only once the feature is on. */
  triggers: path.join(HOME_DIR, 'triggers', 'triggers.jsonl'),
  threads: path.join(HOME_DIR, 'triggers', 'threads.json'),
  triggerPayloads: path.join(HOME_DIR, 'triggers', 'payloads'),
  /** Two-layer mode's Workers (server/layers): written on the first dispatch. */
  workers: path.join(HOME_DIR, 'workers.json'),
  /** The model gateway's usage log (server/gateway): written on its first call. */
  gatewayCalls: path.join(HOME_DIR, 'gateway', 'calls.jsonl'),
  /** The Watchdog (server/watchdog): created on its first write, so only once it is on. */
  watchdog: path.join(HOME_DIR, 'watchdog'),
  watchdogTicks: path.join(HOME_DIR, 'watchdog', 'ticks.jsonl'),
  watchdogActions: path.join(HOME_DIR, 'watchdog', 'actions.jsonl'),
  watchdogWatches: path.join(HOME_DIR, 'watchdog', 'watches.json'),
  watchdogProposals: path.join(HOME_DIR, 'watchdog', 'proposals.json'),
  /** Speculative runs (server/speculative, ADR 008): created on the first record, so only once a project opted in. */
  speculative: path.join(HOME_DIR, 'speculative'),
  speculations: path.join(HOME_DIR, 'speculative', 'runs.jsonl'),
  /** Full duplex's background jobs (server/jobs): created on the first job. */
  jobs: path.join(HOME_DIR, 'jobs', 'jobs.json'),
  jobLogs: path.join(HOME_DIR, 'jobs'),
  /** External-action drafts (ADR 007): written on the first draft. */
  drafts: path.join(HOME_DIR, 'drafts.json'),
  /** The audit log (ADR 007): written only while settings.safety.audit is on. */
  audit: path.join(HOME_DIR, 'audit.jsonl'),
  /** Page images of previewed documents (server/docPreview); made at start, private to the user. */
  docPreviews: path.join(HOME_DIR, 'doc-previews'),
  /** Earlier versions of the JSON files, and damaged ones (server/dataFiles); private, they hold the settings' keys. */
  backups: path.join(HOME_DIR, 'backups'),
};

for (const dir of [HOME_DIR, DATA.messages, DATA.skills, DATA.uploads, DATA.turns, DATA.memory, DATA.worktrees]) {
  fs.mkdirSync(dir, { recursive: true });
}
// Made up front and private: the sandbox can only deny a folder that exists when a session starts,
// and previewed pages may come from any project.
for (const dir of [DATA.docPreviews, DATA.backups]) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}
// Before any store reads its file. A folder written by a newer Crew stops the start here.
for (const m of migrate(HOME_DIR)) console.warn(`[migrate] ${m.title} (schema ${m.version})`);

export const DEFAULT_PROJECTS_ROOT = path.resolve(process.env.CREW_PROJECTS || path.join(os.homedir(), 'CrewProjects'));

/**
 * Variables that describe the Claude Code session Crew itself may have been launched from.
 * Passing them on would make the bots' Claude Code processes think they are nested sessions.
 */
const SESSION_VARS = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_AGENT_SDK_VERSION|CLAUDE_PREVIEW_.*|MCP_CONNECTION_NONBLOCKING|MCP_SERVER_CONNECTION_BATCH_SIZE)$/;
/** Set by the desktop app (Electron runs the server as plain Node) and the AppImage runtime. */
const DESKTOP_VARS = /^(ELECTRON_.*|CHROME_DESKTOP|APPIMAGE|APPDIR|OWD|ARGV0)$/;
const KEEP_CLAUDE_CODE_VARS = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_GIT_BASH_PATH',
]);

/** Names that look like a secret: tokens, keys, passwords, credentials (ADR 007). */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|_AUTH$|^AUTH_|SESSION_?KEY|SIGNING_?KEY|CLIENT_?SECRET|WEBHOOK)/i;
/** Well-known ones whose names do not say so, and agent sockets that sign or push for the user. */
const SECRET_VARS = new Set([
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'GPG_AGENT_INFO',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AWS_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AZURE_CLIENT_ID',
  'AZURE_TENANT_ID',
  'KUBECONFIG',
  'DOCKER_AUTH_CONFIG',
  'DOCKER_CONFIG',
  'NETRC',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GH_ENTERPRISE_TOKEN',
  'DATABASE_URL',
  'REDIS_URL',
  'MONGODB_URI',
  'SENTRY_DSN',
  'SLACK_WEBHOOK_URL',
]);

/**
 * The model's own connection, which Claude Code needs to run at all: Anthropic's variables, the
 * Claude Code ones Crew keeps, and the cloud credentials when Claude Code is told to use that cloud.
 */
function modelConnectionVar(name: string, env: NodeJS.ProcessEnv): boolean {
  if (name.startsWith('ANTHROPIC_') || KEEP_CLAUDE_CODE_VARS.has(name)) return true;
  if (env.CLAUDE_CODE_USE_BEDROCK && /^AWS_/.test(name)) return true;
  if (env.CLAUDE_CODE_USE_VERTEX && (/^(GOOGLE_|CLOUDSDK_|GCLOUD_)/.test(name) || name === 'VERTEX_REGION_CLAUDE')) return true;
  if (env.CLAUDE_CODE_USE_FOUNDRY && /^AZURE_/.test(name)) return true;
  return false;
}

/** Whether a variable would hand an agent a credential of the user's (the model's own connection excepted). */
export function isCredentialVar(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (modelConnectionVar(name, env)) return false;
  return SECRET_VARS.has(name) || SECRET_NAME.test(name) || /^AWS_(ACCESS|SECRET|SESSION)/.test(name);
}

export interface CleanEnvOptions {
  /** Drop variables that look like credentials (agent sessions; ADR 007). `extra` is applied after, so the model's own key survives. */
  stripCredentials?: boolean;
  /** Names kept although they look like credentials: a project passes them through on purpose. */
  passEnv?: string[];
}

/** process.env without the variables of an enclosing Claude Code session (and, for agents, without the user's credentials). */
export function cleanEnv(extra: Record<string, string | undefined> = {}, opts: CleanEnvOptions = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const pass = new Set(opts.passEnv || []);
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SESSION_VARS.test(k) || DESKTOP_VARS.test(k)) continue;
    if (k.startsWith('CLAUDE_CODE_') && !KEEP_CLAUDE_CODE_VARS.has(k)) continue;
    if (k.startsWith('CREW_')) continue;
    if (opts.stripCredentials && !pass.has(k) && isCredentialVar(k)) continue;
    out[k] = v;
  }
  // The desktop app runs this server without the user's NODE_OPTIONS; programs we start get them back.
  if (process.env.CREW_USER_NODE_OPTIONS && out.NODE_OPTIONS === undefined) out.NODE_OPTIONS = process.env.CREW_USER_NODE_OPTIONS;
  // Paths the AppImage launcher prepended (its bundled libraries break system programs).
  for (const k of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
    if (!out[k]) continue;
    const v = out[k]
      .split(':')
      .filter((p) => p && !p.includes('/.mount_'))
      .join(':');
    if (v) out[k] = v;
    else delete out[k];
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Where `claude` was found (often a symlink the native installer repoints on each update). */
let claudeCandidate: string | undefined;

function resolveExecutable(candidate: string): string | null {
  try {
    const real = fs.realpathSync(candidate);
    fs.accessSync(real, fs.constants.X_OK);
    return real;
  } catch {
    return null;
  }
}

/**
 * Locates the Claude Code CLI the bots run on. The candidate is re-resolved on every call, so an
 * auto-update that repoints the symlink (and deletes the old version) is followed; a miss is
 * never cached, so a later install is found.
 */
export function findClaudeExecutable(refresh = false): string | null {
  if (claudeCandidate && !refresh) {
    const real = resolveExecutable(claudeCandidate);
    if (real) return real;
  }
  const candidates = [process.env.CREW_CLAUDE_PATH, process.env.CLAUDE_PATH].filter(Boolean) as string[];
  try {
    const found = execFileSync('bash', ['-lc', 'command -v claude'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (found) candidates.push(found);
  } catch {
    /* not on PATH */
  }
  candidates.push(path.join(os.homedir(), '.local', 'bin', 'claude'), path.join(os.homedir(), '.claude', 'local', 'claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude');
  for (const c of candidates) {
    const real = resolveExecutable(c);
    if (real) {
      claudeCandidate = c;
      return real;
    }
  }
  claudeCandidate = undefined;
  return null;
}

let chromePath: string | undefined;

/**
 * Locates a Chrome/Chromium binary for headless screenshots and browser tests. The cached path is
 * checked again on every call: Playwright deletes old ms-playwright/chromium-NNNN builds on upgrade.
 */
export function findChrome(): string | null {
  if (chromePath) {
    try {
      fs.accessSync(chromePath, fs.constants.X_OK);
      return chromePath;
    } catch {
      chromePath = undefined;
    }
  }
  const home = os.homedir();
  const candidates = [
    process.env.CREW_CHROME_PATH,
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean) as string[];
  try {
    const pw = path.join(home, '.cache', 'ms-playwright');
    for (const d of fs
      .readdirSync(pw)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse()) {
      candidates.push(path.join(pw, d, 'chrome-linux64', 'chrome'), path.join(pw, d, 'chrome-linux', 'chrome'));
    }
  } catch {
    /* no playwright cache */
  }
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      chromePath = c;
      return c;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Tailscale gives each device an address in 100.64.0.0/10 (the carrier-grade NAT range). */
export function isTailscaleIp(ip: string): boolean {
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(ip);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

/** Interfaces that are not the machine's own network: containers, bridges, VPN tunnels. */
const VIRTUAL_IFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|tailscale|utun|tun|wg|zt)/;

function ipv4s(): { name: string; address: string }[] {
  return Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    (list || []).filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')).map((i) => ({ name, address: i.address })),
  );
}

/** The address other devices on the local network reach this machine at. */
export function lanAddress(): string | null {
  return ipv4s().find((i) => !VIRTUAL_IFACE.test(i.name) && !isTailscaleIp(i.address))?.address ?? null;
}

/** This machine's address in the user's tailnet, when Tailscale is running. */
export function tailscaleAddress(): string | null {
  return ipv4s().find((i) => isTailscaleIp(i.address))?.address ?? null;
}

/**
 * Crew used to be called VibeCrew. On the first start after the rename its data folder
 * (~/.vibecrew) and default projects folder (~/VibeCrewProjects) move to the new names, and the
 * saved paths follow. Folders given through CREW_HOME / CREW_PROJECTS are left alone.
 */
function migrateFromVibeCrew() {
  if (process.env.CREW_HOME) return;
  const home = os.homedir();
  const move = (from: string, to: string) => {
    try {
      if (fs.existsSync(to) || !fs.lstatSync(from).isDirectory()) return false;
      fs.renameSync(from, to);
      return true;
    } catch {
      return false;
    }
  };
  move(path.join(home, '.vibecrew'), HOME_DIR);
  if (process.env.CREW_PROJECTS) return;
  const oldRoot = path.join(home, 'VibeCrewProjects');
  const newRoot = path.join(home, 'CrewProjects');
  if (!move(oldRoot, newRoot)) return;
  // The projects folder moved: settings.json and projects.json keep absolute paths.
  const esc = (p: string) => JSON.stringify(p).slice(1, -1);
  for (const name of ['settings.json', 'projects.json']) {
    const file = path.join(HOME_DIR, name);
    try {
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes(esc(oldRoot))) replaceFile(file, text.split(esc(oldRoot)).join(esc(newRoot)), { mode: fs.statSync(file).mode & 0o777 });
    } catch {
      /* not there yet */
    }
  }
}
