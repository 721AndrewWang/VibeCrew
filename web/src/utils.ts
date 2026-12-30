import type { BotStatus, Chat, PermissionLevel, PublicSettings, Skill, ToolPart } from '../../shared/types';
// (As trCount where the text is put together here: tests/helpers/uiTexts.ts reads the texts of trn().)
import { builtIn, fromServer, tr, trn as trCount, trn } from './i18n';

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(' ');
}

const pad = (n: number) => String(n).padStart(2, '0');
const WEEKDAYS = [tr('Sun'), tr('Mon'), tr('Tue'), tr('Wed'), tr('Thu'), tr('Fri'), tr('Sat')];
const MONTHS = [tr('Jan'), tr('Feb'), tr('Mar'), tr('Apr'), tr('May'), tr('Jun'), tr('Jul'), tr('Aug'), tr('Sep'), tr('Oct'), tr('Nov'), tr('Dec')];

export function fmtClock(ts: number) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function isSameDay(a: number, b: number) {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

/** Sidebar-style time: 14:03 / Yesterday / Wed / Sep 3 */
export function fmtShort(ts: number) {
  const now = Date.now();
  if (isSameDay(ts, now)) return fmtClock(ts);
  if (isSameDay(ts, now - 86_400_000)) return tr('Yesterday');
  const d = new Date(ts);
  if (now - ts < 6 * 86_400_000) return WEEKDAYS[d.getDay()];
  if (d.getFullYear() === new Date().getFullYear()) return tr('{month} {day}', { month: MONTHS[d.getMonth()], day: d.getDate() });
  return tr('{year}/{month}/{day}', { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() });
}

/** "22:52" today, otherwise "Yesterday 22:52", "Mon 22:52", "Sep 3 22:52". */
export function fmtWhen(ts: number) {
  return isSameDay(ts, Date.now()) ? fmtClock(ts) : `${fmtShort(ts)} ${fmtClock(ts)}`;
}

export function fmtDay(ts: number) {
  const now = Date.now();
  if (isSameDay(ts, now)) return tr('Today');
  if (isSameDay(ts, now - 86_400_000)) return tr('Yesterday');
  const d = new Date(ts);
  const at = { weekday: WEEKDAYS[d.getDay()], month: MONTHS[d.getMonth()], day: d.getDate(), year: d.getFullYear() };
  return d.getFullYear() === new Date().getFullYear() ? tr('{weekday}, {month} {day}', at) : tr('{month} {day}, {year}', at);
}

/** "claude-opus-5-5" → "Opus 5.5" (a date suffix dropped); other providers' model ids stay as they are. */
export function modelLabel(id: string | undefined): string {
  if (!id) return '';
  const m = id.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} ${m[2]}${m[3] ? `.${m[3]}` : ''}${m[4] ? ' (1M)' : ''}`;
}

export function fmtDuration(ms: number) {
  if (ms < 1000) return tr('{ms}ms', { ms });
  const s = Math.round(ms / 1000);
  if (s < 60) return tr('{s}s', { s });
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? tr('{m}m {s}s', { m, s: s % 60 }) : tr('{m}m', { m });
  return tr('{h}h {m}m', { h: Math.floor(m / 60), m: m % 60 });
}

/** The list with `x` added, or without it when it was in. */
export function toggled<T>(list: T[], x: T): T[] {
  return list.includes(x) ? list.filter((y) => y !== x) : [...list, x];
}

/** "1 file" / "3 files". Its Chinese is kept under the form for many: "{n} files". */
export function plural(n: number, one: string, many = `${one}s`) {
  return trCount(n, `{n} ${one}`, `{n} ${many}`);
}

/** "in 5 minutes" / "3 hours ago". */
export function fmtRelative(ts: number, now = Date.now()) {
  const diff = ts - now;
  const abs = Math.abs(diff);
  const count = (unit: number) => Math.max(1, Math.round(abs / unit));
  if (abs < 3_600_000) {
    const n = count(60_000);
    return diff >= 0 ? trn(n, 'in 1 minute', 'in {n} minutes') : trn(n, '1 minute ago', '{n} minutes ago');
  }
  if (abs < 86_400_000) {
    const n = count(3_600_000);
    return diff >= 0 ? trn(n, 'in 1 hour', 'in {n} hours') : trn(n, '1 hour ago', '{n} hours ago');
  }
  const n = count(86_400_000);
  return diff >= 0 ? trn(n, 'in 1 day', 'in {n} days') : trn(n, '1 day ago', '{n} days ago');
}

/** Dollars: cents below $10, whole dollars from there. */
export function fmtUsd(n: number) {
  return n >= 10 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`;
}

/** Token counts: 950, 1.2k, 45k, 1.3M. */
export function fmtTokens(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function fmtBytes(n?: number) {
  if (n === undefined) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** A chat's title for people to read: the group Crew makes on its first start is named in the interface's language, until it is renamed. */
export function chatTitle(chat: Pick<Chat, 'title'>): string;
export function chatTitle(chat: Pick<Chat, 'title'> | undefined): string | undefined;
export function chatTitle(chat: Pick<Chat, 'title'> | undefined): string | undefined {
  return chat?.title === 'Web team' ? tr('Web team') : chat?.title;
}

export function basename(p: string) {
  return p.split('/').filter(Boolean).pop() || p;
}

export function shortPath(p: string | undefined, root?: string) {
  if (!p) return '';
  let s = p;
  if (root && s.startsWith(root + '/')) s = s.slice(root.length + 1);
  const home = s.match(/^\/(home|Users)\/[^/]+/);
  if (home) s = '~' + s.slice(home[0].length);
  return s;
}

function trunc(s: unknown, n = 60) {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

export interface ToolInfo {
  icon: string;
  verb: string;
  /** Progressive form for "busy" status lines, e.g. "Reading". */
  doing: string;
  target: string;
}

/** Human-readable description of a tool call. */
export function toolInfo(name: string, input: any, root?: string): ToolInfo {
  const fp = (p: unknown) => shortPath(String(p || ''), root);
  switch (name) {
    case 'Read':
      return { icon: '📖', verb: tr('Read'), doing: tr('Reading'), target: fp(input?.file_path) };
    case 'Write':
      return { icon: '📝', verb: tr('Write'), doing: tr('Writing'), target: fp(input?.file_path) };
    case 'Edit':
      return { icon: '✏️', verb: tr('Edit'), doing: tr('Editing'), target: fp(input?.file_path) };
    case 'MultiEdit':
      return {
        icon: '✏️',
        verb: tr('Edit'),
        doing: tr('Editing'),
        target: input?.edits?.length ? tr('{file} ({edits})', { file: fp(input?.file_path), edits: plural(input.edits.length, 'edit') }) : fp(input?.file_path),
      };
    case 'NotebookEdit':
      return { icon: '📓', verb: tr('Edit notebook'), doing: tr('Editing notebook'), target: fp(input?.notebook_path) };
    case 'Bash':
      return { icon: '▶️', verb: tr('Run'), doing: tr('Running'), target: trunc(input?.command, 80) };
    case 'BashOutput':
    case 'TaskOutput':
      return { icon: '📟', verb: tr('Check output'), doing: tr('Checking output'), target: '' };
    case 'KillShell':
    case 'KillBash':
      return { icon: '⏹', verb: tr('Stop background command'), doing: tr('Stopping background command'), target: '' };
    case 'Glob':
      return { icon: '🗂️', verb: tr('Find files'), doing: tr('Finding files'), target: trunc(input?.pattern) };
    case 'Grep':
      return { icon: '🔎', verb: tr('Search'), doing: tr('Searching'), target: `“${trunc(input?.pattern, 40)}”` };
    case 'LS':
      return { icon: '🗂️', verb: tr('List'), doing: tr('Listing'), target: fp(input?.path) };
    case 'WebFetch':
      return { icon: '🌐', verb: tr('Fetch'), doing: tr('Fetching'), target: trunc(input?.url, 70) };
    case 'WebSearch':
      return { icon: '🌐', verb: tr('Search web'), doing: tr('Searching the web'), target: `“${trunc(input?.query, 40)}”` };
    case 'Task':
    case 'Agent':
      return { icon: '🧑‍🚀', verb: tr('Spawn subagent'), doing: tr('Running subagent'), target: trunc(input?.description || input?.prompt, 50) };
    case 'TodoWrite':
      return { icon: '✅', verb: tr('Update todo list'), doing: tr('Updating todo list'), target: '' };
    case 'Skill':
      return { icon: '⚡', verb: tr('Use skill'), doing: tr('Using skill'), target: trunc(input?.skill || input?.name) };
    case 'ExitPlanMode':
      return { icon: '📋', verb: tr('Submit plan'), doing: tr('Submitting plan'), target: '' };
    case 'mcp__crew__preview_screenshot':
      return {
        icon: '📸',
        verb: tr('Screenshot preview'),
        doing: tr('Taking screenshot'),
        target: [input?.path || tr('current page'), input?.device && input.device !== 'desktop' && (input.device === 'mobile' ? tr('phone') : tr('tablet')), input?.fullPage && tr('full page')]
          .filter(Boolean)
          .join(' · '),
      };
    case 'mcp__crew__preview_console':
      return { icon: '🩺', verb: tr('Check console'), doing: tr('Checking console'), target: input?.path || tr('current page') };
    case 'mcp__crew__browser_act':
      return {
        icon: '🖱️',
        verb: tr('Use browser'),
        doing: tr('Using browser'),
        target: `${input?.path ? input.path + ' · ' : ''}${plural(input?.steps?.length || 0, 'step')}`,
      };
    case 'mcp__crew__dev_server':
      return {
        icon: '🚀',
        verb: tr('Dev server'),
        doing: tr('Managing dev server'),
        target: ({ start: tr('start'), stop: tr('stop'), restart: tr('restart'), status: tr('status'), logs: tr('logs') } as Record<string, string>)[input?.action] || '',
      };
    case 'mcp__crew__remember':
      return { icon: '🧠', verb: tr('Remember'), doing: tr('Saving memory'), target: trunc(input?.note, 60) };
    case 'mcp__crew__notify_user':
      return { icon: '🔔', verb: tr('Notify you'), doing: tr('Notifying you'), target: trunc(input?.title, 40) };
    default:
      if (name.startsWith('mcp__')) {
        const [, server, ...rest] = name.split('__');
        return { icon: '🧩', verb: `${server} ·`, doing: tr('Using {server}', { server }), target: rest.join('__') };
      }
      return { icon: '🔧', verb: name, doing: tr('Running {name}', { name }), target: '' };
  }
}

export function toolDuration(p: ToolPart) {
  if (!p.endedAt) return '';
  return fmtDuration(p.endedAt - p.startedAt);
}

export function statusLabel(s: BotStatus | undefined): { text: string; tone: 'idle' | 'busy' | 'wait' | 'error' | 'queued' } {
  if (!s || s.state === 'idle') return { text: tr('Idle'), tone: 'idle' };
  switch (s.state) {
    case 'queued':
      return { text: tr('Queued'), tone: 'queued' };
    case 'thinking':
      return { text: fromServer(s.detail) || tr('Thinking…'), tone: 'busy' };
    case 'tool': {
      const d = s.detail || '';
      const info = d.includes(' · ') ? null : toolInfo(d, {});
      return { text: info ? `${info.doing}…` : fromServer(d), tone: 'busy' };
    }
    case 'waiting':
      return { text: tr('Waiting for your approval: {detail}', { detail: fromServer(s.detail || '') }), tone: 'wait' };
    case 'error':
      return { text: s.detail ? tr('Error: {detail}', { detail: fromServer(s.detail) }) : tr('Something went wrong'), tone: 'error' };
    default:
      return { text: '', tone: 'idle' };
  }
}

export const PERMISSION_INFO: Record<PermissionLevel, { label: string; icon: string; desc: string }> = {
  auto: { label: tr('Full auto'), icon: '🚀', desc: tr('Edits files and runs commands without asking; only actions on the "Always ask" list need your approval') },
  edits: { label: tr('Auto-edit files'), icon: '✏️', desc: tr('Edits project files directly; asks before running commands (except read-only and allowlisted ones)') },
  ask: { label: tr('Ask every step'), icon: '✋', desc: tr('Every edit and command needs your OK (except allowlisted ones)') },
  review: { label: tr('Auto (AI-reviewed)'), icon: '🛡️', desc: tr("Like Claude Code's Auto mode: an AI reviewer lets safe actions through and blocks risky ones") },
  plan: { label: tr('Read-only'), icon: '👀', desc: tr('Can only read, analyze, and propose a plan; changes nothing') },
};

export const EFFORT_OPTIONS = [
  { id: '', label: tr('Default') },
  { id: 'low', label: tr('Low (fastest)') },
  { id: 'medium', label: tr('Medium') },
  { id: 'high', label: tr('High') },
  { id: 'xhigh', label: tr('Extra high') },
  { id: 'max', label: tr('Max') },
];

/** A skill's title, description or hint: in the interface's language when the skill comes with Crew. */
export function skillText(s: Pick<Skill, 'builtin' | 'title' | 'description' | 'argsHint'>, what: 'title' | 'description' | 'argsHint'): string {
  const text = s[what] ?? '';
  return s.builtin ? builtIn('skills', text) : text;
}

export function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform);
}

export function copyText(text: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  return Promise.resolve();
}

/** The model gateway's addresses for the model pickers: groups first, then each provider's models. */
export function gatewayOptions(gw: Pick<PublicSettings['gateway'], 'groups' | 'providers'>): { id: string; label: string }[] {
  return [
    ...gw.groups.map((g) => ({ id: g.id, label: tr('{id} (group: {members})', { id: g.id, members: g.members.join(' → ') || tr('empty') }) })),
    ...gw.providers.flatMap((p) => p.models.map((m) => ({ id: `${p.id}/${m}`, label: `${p.id}/${m}` }))),
  ];
}

/** Text with the agents' `<untrusted …>` labels (ADR 104) taken out, for people to read. */
export function withoutUntrustedTags(text: string): string {
  return text.replace(/<untrusted\b[^>]*>\n?/g, '').replace(/\n?<\/untrusted>/g, '');
}

/** The same for a note of Crew's with files' contents quoted in it: Crew's words in the interface's language, what is quoted as it is. */
export function aroundUntrusted(text: string): string {
  return text
    .split(/(<untrusted\b[^>]*>[\s\S]*<\/untrusted>)/)
    .map((part, i) => (i % 2 ? withoutUntrustedTags(part) : fromServer(part)))
    .join('');
}

const shownNotices = new Set<string>();

/** True the first time a page sees a keyed notice (the server repeats some on every reconnect); always true without a key. */
export function firstNotice(key: string | undefined): boolean {
  if (!key) return true;
  if (shownNotices.has(key)) return false;
  shownNotices.add(key);
  return true;
}
