import path from 'node:path';
import type { Bot, BotEngine, PermissionLevel } from '../../shared/types';
import { definedFunction, RUNS_INPUT, scanShell, splitSegments } from '../hardening/commands';

export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch']);
/** Tools without side effects; Claude Code normally runs them without asking. */
const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'Task', 'Agent', 'BashOutput', 'TaskOutput', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool']);

/** The outcome and, in words the user sees, what settled it. */
export type Decision = { behavior: 'allow'; because: string } | { behavior: 'ask'; because: string } | { behavior: 'deny'; message: string; because: string };

export const LEVEL_LABEL: Record<PermissionLevel, string> = { auto: 'Full auto', edits: 'Auto-edit files', ask: 'Ask every step', review: 'Auto (AI-reviewed)', plan: 'Read-only' };

function parseRule(rule: string): { tool: string; spec?: string } {
  const m = rule.trim().match(/^([^()]+?)(?:\((.*)\))?$/);
  if (!m) return { tool: rule.trim() };
  return { tool: m[1].trim(), spec: m[2]?.trim() };
}

function wildcard(spec: string): RegExp {
  // Legacy "prefix:*" means "starts with prefix".
  let s = spec.endsWith(':*') ? spec.slice(0, -2) + '*' : spec;
  s = s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${s}$`, 's');
}

export function glob(spec: string): RegExp {
  let s = '';
  for (let i = 0; i < spec.length; i++) {
    const c = spec[i];
    if (c === '*' && spec[i + 1] === '*') {
      s += '.*';
      i++;
      if (spec[i + 1] === '/') i++;
    } else if (c === '*') s += '[^/]*';
    else if (c === '?') s += '[^/]';
    else s += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${s}$`);
}

/**
 * Splits a shell command into the simple commands it runs, quoting read the way bash reads it (see
 * `scanShell`); a heredoc body that surely stays text is what a command reads, not one of them.
 */
export function splitCommand(cmd: string): string[] {
  return splitSegments(cmd)
    .filter((s) => !s.data)
    .map((s) => s.text);
}

function filePathOf(input: any): string | undefined {
  return input?.file_path || input?.notebook_path || input?.path;
}

function matchOne(rule: string, toolName: string, input: any, cwd: string, segment?: string): boolean {
  const { tool, spec } = parseRule(rule);
  if (tool.startsWith('mcp__')) return toolName === tool || toolName.startsWith(tool + '__');
  const sameTool = tool === toolName || (tool === 'Edit' && EDIT_TOOLS.has(toolName));
  if (!sameTool) return false;
  if (!spec || spec === '*') return true;
  if (toolName === 'Bash') return wildcard(spec).test(segment ?? String(input?.command || '').trim());
  if (EDIT_TOOLS.has(toolName) || toolName === 'Read') {
    const fp = filePathOf(input);
    if (!fp) return false;
    const abs = path.resolve(cwd, fp);
    const rel = path.relative(cwd, abs).split(path.sep).join('/');
    const pattern = spec.replace(/^\.\//, '');
    if (path.isAbsolute(pattern) || pattern.startsWith('~')) return glob(pattern.replace(/^~/, process.env.HOME || '~')).test(abs);
    return !rel.startsWith('..') && glob(pattern).test(rel);
  }
  if (toolName === 'WebFetch') {
    const m = spec.match(/^domain:(.+)$/);
    if (!m) return false;
    try {
      const host = new URL(String(input?.url)).hostname;
      return host === m[1] || host.endsWith('.' + m[1]);
    } catch {
      return false;
    }
  }
  return true;
}

/** True when the rules cover the whole action (every part of a compound shell command). */
/** Commands that only read or print, and cannot write files themselves. */
const HELPERS = new Set(['cd', 'pwd', 'true', 'false', 'echo', 'printf', 'head', 'tail', 'wc', 'cut', 'tr', 'nl', 'cat', 'basename', 'dirname', 'date', 'column', 'grep', 'ls']);

/**
 * A part of a command that needs no rule: a helper above, without command substitution or output
 * written to a file (2>&1 and /dev/null are fine).
 */
export function harmless(seg: string): boolean {
  const s = withoutSafeRedirects(seg);
  // `<(…)` runs a command as surely as `$(…)` does; the scan also finds one split by a line continuation.
  if (!s || /[`>]|\$\(|<\(/.test(s) || scanShell(s).substitutions.length || definedFunction(s) !== null) return false;
  return HELPERS.has(s.split(/\s+/)[0]);
}

/** A part without the redirections that write nothing: 2>&1, >&2, >/dev/null. */
function withoutSafeRedirects(seg: string): string {
  return seg.trim().replace(/\s*(\d?>&\d|&?\d?>{1,2}\s*\/dev\/null)/g, '');
}

/** How deep commandParts reads substitutions inside substitutions (each level rescans the text inside). */
const MAX_NESTING = 8;

/**
 * Every simple command a command line runs: its own parts, then the parts of the commands nested
 * in $(…), `…`, <(…) and >(…), however deep. A rule that covers `npm test $(…)` says nothing about
 * what runs inside the $(…). Past MAX_NESTING levels the rest is only cut at every separator and
 * opening (more parts, so blocked actions and ask rules still see it), and marked `deep`, which no
 * allow rule covers.
 */
function commandParts(cmd: string, run = false): { parts: string[]; deep: boolean } {
  const parts: string[] = [];
  let level = [cmd];
  for (let depth = 0; level.length; depth++) {
    if (depth > MAX_NESTING) {
      for (const body of level) parts.push(...body.split(/\$\(|[<>]\(|[`;&|\n(]/).filter((p) => p.trim()));
      return { parts, deep: true };
    }
    const next: string[] = [];
    for (const text of level) {
      const { segments, substitutions } = scanShell(text);
      // `run`: only what runs, for rules that allow; refusing and must-ask rules read text bodies too.
      for (const seg of segments) if (seg.text.trim() && !(run && seg.data)) parts.push(seg.text);
      next.push(...substitutions);
    }
    level = next;
  }
  return { parts, deep: false };
}

/**
 * Words that start a part without being its command: `if x; then git push; fi` has the parts
 * `if x`, `then git push` and `fi`. Closers (fi, done, esac, }) may carry a redirection or a `)`.
 * Not `coproc` (the word after it may be a name) nor `((`, which starts arithmetic, not a command.
 */
const LEADING_SYNTAX = /^(?:(?:if|then|else|elif|do|while|until|!|\{|time(?:\s+-p)?(?:\s+--)?)(?=\s|$)|(?:fi|done|esac|\})(?=[\s)<>&|;]|$)|\((?!\())\s*/;

/** The text with quoted and escaped characters blanked out, same length: what is left is shell syntax. */
function maskQuotes(s: string): string {
  return s.replace(/\$'(?:[^'\\]|\\[\s\S])*'|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]/g, (m) => '_'.repeat(m.length));
}

/** A part from its command on: without the reserved words and grouping before it, or the `)` closing a group after it. */
function withoutSyntax(seg: string): string {
  let s = seg.trim();
  for (let m = LEADING_SYNTAX.exec(s); m?.[0]; m = LEADING_SYNTAX.exec(s)) s = s.slice(m[0].length);
  // `(cd a && npm test)` gives `npm test)`. Only unmatched closers go: `echo $(x)` keeps its own.
  for (;;) {
    const m = maskQuotes(s);
    if (!/\)\s*$/.test(m) || (m.match(/\)/g) || []).length <= (m.match(/\(/g) || []).length) break;
    s = s.replace(/\)\s*$/, '');
  }
  return s.trim();
}

/**
 * True when a part, syntax taken off, is one plain command: no bracket left outside quotes but
 * those of $(…), <(…) and >(…). Anything else means the first word may not be what runs: a function
 * defined under a helper's name (`cat () { rm …; }`), a case pattern, `if (npm test) then rm …`.
 */
function plainCommand(core: string): boolean {
  const m = maskQuotes(core);
  return !/(?:^|[^$<>])\(/.test(m) && (m.match(/\(/g) || []).length === (m.match(/\)/g) || []).length;
}

/** Redirections before the command name: `>/dev/null git push`, `2>&1 git push`. */
const LEADING_REDIRECTS = /^(?:\d*(?:&>>?|<<<|<<-?|<>|>>|>\||>&|<&|>|<)\s*(?:'[^']*'|"[^"]*"|[^\s;&|<>()'"]+)\s*)+/;

/** A piece's command, past syntax, coprocess and function headers, and redirections. */
function askCore(piece: string): string {
  let s = piece.trim();
  for (let prev = ''; prev !== s; ) {
    prev = s;
    s = withoutSyntax(s)
      .replace(/^coproc\s+(?:[A-Za-z_]\w*\s+(?=[{(]))?/, '')
      .replace(/^function\s+[^\s(){}]+\s*/, '')
      .replace(LEADING_REDIRECTS, '')
      .trim();
  }
  return s;
}

/**
 * What a blocked action or an ask rule is matched against, for one part: the part itself (unless
 * `bare`), and the command of each piece of it between brackets outside quotes (a case pattern's
 * `)`, a function's `() {`, `if (x) then y`), past syntax, redirections and leading assignments.
 * More forms only ever ask more.
 */
function matchForms(seg: string, bare = false): string[] {
  const m = maskQuotes(seg);
  const pieces = [seg];
  let last = 0;
  for (let i = 0; i < m.length; i++) {
    const bracket = m[i] === ')' || (m[i] === '(' && !'$<>'.includes(m[i - 1] ?? '')) || ((m[i] === '{' || m[i] === '}') && /\s/.test(m[i - 1] ?? ' ') && /\s/.test(m[i + 1] ?? ' '));
    if (!bracket) continue;
    pieces.push(seg.slice(last, i));
    last = i + 1;
  }
  if (last) pieces.push(seg.slice(last));
  const forms = bare ? [] : [seg];
  for (const piece of pieces) for (const f of withoutAssignments(askCore(piece))) forms.push(askCore(f));
  return [...new Set(forms.filter((f) => f.trim()))];
}

/**
 * One leading `NAME=value` and the space after it, read as the shell reads the value: quoted parts,
 * backslash escapes (`a\ b` is one value) and plain characters. Each part starts with a different
 * character, so matching is linear whatever the input (a value is checked on every Bash call).
 */
const ASSIGNMENT = /^\s*([A-Za-z_][A-Za-z0-9_]*)=((?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s'"\\])*)\s+/;

/** A shell segment's leading variable assignments (`FOO=1 BAR='x y' cmd`): their names and values, and the command after them. */
function leadingAssignments(seg: string): { names: string[]; values: string[]; rest: string } {
  const names: string[] = [];
  const values: string[] = [];
  let rest = seg;
  for (let m = ASSIGNMENT.exec(rest); m; m = ASSIGNMENT.exec(rest)) {
    names.push(m[1]);
    values.push(m[2]);
    rest = rest.slice(m[0].length);
  }
  return { names, values, rest: rest.trim() };
}

/** The segment and, when it sets variables first, the command after them: what a blocked action or an ask rule is matched against. */
function withoutAssignments(seg: string): string[] {
  const { names, rest } = leadingAssignments(seg);
  return names.length && rest ? [seg, rest] : [seg];
}

/**
 * Variables an allow rule looks past: they only name an output file or turn colour and CI mode
 * on or off, so they cannot make the command run other code (LD_PRELOAD or NODE_OPTIONS could).
 * Crew sets one itself for run_tests (server/testRunner.ts).
 */
const PLAIN_VALUE = /^(?:[\w./:@+,=-]|'[^']*')*$/;
const HARMLESS_ASSIGNMENTS = new Set(['PLAYWRIGHT_JSON_OUTPUT_NAME', 'FORCE_COLOR', 'NO_COLOR', 'CI', 'ESLINT_USE_FLAT_CONFIG']);

export function rulesAllow(rules: string[], toolName: string, input: any, cwd: string): boolean {
  if (!rules.length) return false;
  if (toolName === 'Bash') {
    const { parts: segs, deep } = commandParts(String(input?.command || ''), true);
    if (deep) return false;
    const allowed = (seg: string) => {
      const { names, values, rest } = leadingAssignments(seg);
      // Harmless names with plain values only (words and single-quoted text): `CI="$(…)"` runs a
      // command of its own, and the shell ends a value at & < > (`CI=1&touch x` runs touch).
      const plain = names.every((n) => HARMLESS_ASSIGNMENTS.has(n)) && values.every((v) => PLAIN_VALUE.test(v));
      const target = names.length && plain && rest ? rest : seg;
      return rules.some((r) => matchOne(r, toolName, input, cwd, target));
    };
    // `cd dir; git log | head`: only git log needs a rule. `{ npm test; } 2>&1`: the `} 2>&1` runs nothing.
    const covered = (seg: string) => {
      const core = withoutSyntax(seg);
      // A case item (`a) npm test`) is never covered: the pattern is not a command, but a part
      // that only looks like one cannot be told apart from it here.
      // A function defined here runs its body under its name: no rule for the name covers it.
      if (definedFunction(seg) !== null) return false;
      return !withoutSafeRedirects(core) || (plainCommand(core) && (harmless(core) || allowed(core)));
    };
    // Parts nested in $(…) and the like are among them: each needs a rule or must be harmless.
    return segs.length > 0 && segs.every(covered);
  }
  return rules.some((r) => matchOne(r, toolName, input, cwd));
}

/** The first rule that matches any part of the action, or null. */
export function matchingRule(rules: string[], toolName: string, input: any, cwd: string): string | null {
  if (!rules.length) return null;
  if (toolName === 'Bash') {
    // `X=1 rm -rf build`, `then rm -rf build` and `echo $(rm -rf build)` are all rm: a blocked
    // action or an ask rule sees past assignments and shell syntax, and into substitutions.
    const cmd = String(input?.command || '');
    const segs = commandParts(cmd).parts.flatMap((seg) => matchForms(seg));
    for (const seg of segs) for (const r of rules) if (matchOne(r, toolName, input, cwd, seg)) return r;
    return null;
  }
  return rules.find((r) => matchOne(r, toolName, input, cwd)) ?? null;
}

/** The words of a shell segment after the command, unquoted, without options. */
function segmentArgs(seg: string): string[] {
  const words = seg.trim().match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return words
    .slice(1)
    .map((w) => w.replace(/^["']|["']$/g, ''))
    .filter((w) => w && !w.startsWith('-'));
}

/**
 * A must-ask rule names an action (deploy, ssh, rm -rf) or a file (.env). A segment that only reads
 * and prints (harmless) cannot take the action, so the action rules do not apply to it; the
 * Read/Edit rules still do, checked against the files it names. A file argument with a wildcard is
 * not expanded here, so such a segment falls back to the plain rules.
 * Returns the rule the segment must ask under, or null.
 */
function readOnlySegmentRule(rules: string[], seg: string, cwd: string): string | null {
  const args = segmentArgs(seg);
  if (args.some((a) => /[*?[]/.test(a))) return rules.find((r) => matchOne(r, 'Bash', { command: seg }, cwd, seg)) ?? null;
  // A rule about the reading command itself (Bash(ls*), Bash(cat *)) still applies; one that only
  // matched an argument (Bash(*deploy*) on `grep x deploy.sh`) does not.
  const cmd = seg.trim().split(/\s+/)[0];
  const aboutCommand = rules.find((r) => [cmd, `${cmd} `].some((c) => matchOne(r, 'Bash', { command: c }, cwd, c)));
  if (aboutCommand) return aboutCommand;
  for (const r of rules) {
    const { tool } = parseRule(r);
    if (tool !== 'Read' && tool !== 'Edit') continue;
    if (args.some((a) => matchOne(r, tool, { file_path: a }, cwd))) return r;
  }
  return null;
}

/**
 * The must-ask rule this action falls under, or null. Like matchingRule, except that a part of a
 * shell command that only reads and prints is held only to the rules about files it reads.
 */
export function askRuleFor(rules: string[], toolName: string, input: any, cwd: string): string | null {
  if (!rules.length) return null;
  if (toolName !== 'Bash') return matchingRule(rules, toolName, input, cwd);
  const cmd = String(input?.command || '');
  // The command of each part, past syntax and assignments, and those nested in substitutions.
  for (const seg of commandParts(cmd).parts.flatMap((part) => matchForms(part, true))) {
    const hit = harmless(seg) ? readOnlySegmentRule(rules, seg, cwd) : (rules.find((r) => matchOne(r, 'Bash', input, cwd, seg)) ?? null);
    if (hit) return hit;
  }
  return null;
}

/** A rule as Claude Code reports it: a string, or { toolName, ruleContent }. */
export function ruleText(rule: unknown): string {
  if (typeof rule === 'string') return rule;
  if (rule && typeof rule === 'object') {
    const r = rule as { toolName?: unknown; ruleContent?: unknown };
    if (typeof r.toolName === 'string') return typeof r.ruleContent === 'string' && r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName;
  }
  return JSON.stringify(rule) ?? String(rule);
}

/** True when any rule matches any part of the action. */
export function rulesTouch(rules: string[], toolName: string, input: any, cwd: string): boolean {
  return matchingRule(rules, toolName, input, cwd) !== null;
}

export function insideDir(dir: string, p: string | undefined): boolean {
  if (!p) return false;
  const root = path.resolve(dir);
  const abs = path.resolve(root, p);
  return abs === root || abs.startsWith(root + path.sep);
}

/**
 * Crew's approval gate. Claude Code has already applied the bot's allow/ask rules
 * (passed as settings); this sees whatever it would have prompted for.
 * `projectRules` are the project's own must-ask rules, named apart from the bot's.
 */
export function decide(bot: Bot, level: PermissionLevel, toolName: string, input: any, cwd: string, opts: { matchedAskRule?: unknown; projectRules?: string[]; readOnlyCommand?: boolean }): Decision {
  const mode = `permission mode is "${LEVEL_LABEL[level]}"`;
  if (toolName.startsWith('mcp__crew__')) return { behavior: 'allow', because: "Crew's own tool" };
  if (READ_ONLY.has(toolName) && !opts.matchedAskRule) return { behavior: 'allow', because: 'read-only action' };
  if (toolName === 'ExitPlanMode' && level === 'plan') {
    return {
      behavior: 'deny',
      message: 'You are a read-only role and cannot make changes. Give your plan or conclusions directly in your reply, and the user or a teammate will carry them out.',
      because: `${mode}, so it cannot start making changes`,
    };
  }
  // A role's lane: edits outside it are refused, so the work goes to the teammate whose lane it is.
  if (
    EDIT_TOOLS.has(toolName) &&
    bot.editScope?.length &&
    !rulesAllow(
      bot.editScope.map((g) => `Edit(${g})`),
      toolName,
      input,
      cwd,
    )
  ) {
    const scope = bot.editScope.join(', ');
    return {
      behavior: 'deny',
      message: `This file is outside your area (you may only edit: ${scope}). Do not work around this with the command line. @ the teammate who owns it, or ask the user to change "Editable paths only" in your settings.`,
      because: `the role's area only covers ${scope}`,
    };
  }
  const botRule = askRuleFor(bot.askRules, toolName, input, cwd);
  if (botRule) return { behavior: 'ask', because: `bot "always ask" rule ${botRule}` };
  const projectRule = opts.projectRules?.length ? askRuleFor(opts.projectRules, toolName, input, cwd) : null;
  if (projectRule) return { behavior: 'ask', because: `project "always ask" rule ${projectRule}` };
  // Claude Code's ask list is these same bot and project rules, matched on the raw text
  // (`grep x deploy.sh` hits *deploy*). When its match is one of them, the checks above already
  // decided, part by part; only a rule from elsewhere (settings files) still asks here.
  if (opts.matchedAskRule) {
    const ours = toolName === 'Bash' && matchingRule([...bot.askRules, ...(opts.projectRules || [])], toolName, input, cwd) !== null;
    if (!ours) return { behavior: 'ask', because: `ask rule in Claude Code settings ${ruleText(opts.matchedAskRule)}` };
  }
  // The command guard read every part of it as a read (ADR 007): reads never prompt, at any level,
  // as Read, Grep and Glob never did. Must-ask rules above still win.
  if (toolName === 'Bash' && opts.readOnlyCommand) return { behavior: 'allow', because: 'the command only reads (command guard)' };
  // Only reading and printing (cd, cat, head, echo…): no need to ask when edits are allowed anyway.
  if (toolName === 'Bash' && (level === 'edits' || level === 'review')) {
    const segs = splitCommand(String(input?.command || '')).filter((seg) => seg.trim());
    if (segs.length && segs.every(harmless)) return { behavior: 'allow', because: `${mode}, and this command only reads and prints` };
  }
  // Rules added with "always allow" during this session.
  const allowRule = matchingRule(bot.allowRules, toolName, input, cwd);
  if (allowRule && rulesAllow(bot.allowRules, toolName, input, cwd)) return { behavior: 'allow', because: `"always allow" rule ${allowRule}` };
  switch (level) {
    case 'auto':
      return { behavior: 'allow', because: mode };
    case 'edits':
      if (EDIT_TOOLS.has(toolName)) {
        return insideDir(cwd, filePathOf(input))
          ? { behavior: 'allow', because: `${mode}, and the file is in the project` }
          : { behavior: 'ask', because: `${mode}, but this file is outside the project` };
      }
      if (WEB_TOOLS.has(toolName)) return { behavior: 'allow', because: `${mode}, and looking things up online changes nothing` };
      return allowRule
        ? { behavior: 'ask', because: `${mode}; "always allow" rule ${allowRule} only covers part of the command` }
        : { behavior: 'ask', because: `${mode}, and running commands needs asking first` };
    default:
      return { behavior: 'ask', because: allowRule ? `${mode}; "always allow" rule ${allowRule} only covers part of the command` : mode };
  }
}

/**
 * Plan mode on an engine that has none of its own (Codex, ADR 111): Claude Code keeps edits and
 * changing commands out before Crew's gate is asked; on Codex the gate refuses them itself, outright,
 * so no approval (or "always allow" rule) turns a read-only role into an editor. Null: not refused.
 */
export function planRefusal(engine: BotEngine | undefined, level: PermissionLevel, toolName: string, readOnlyCommand: boolean): string | null {
  if (engine !== 'codex' || level !== 'plan') return null;
  if (EDIT_TOOLS.has(toolName) || (toolName === 'Bash' && !readOnlyCommand))
    return 'This bot is in plan mode: it reads and plans but changes nothing. Describe the change instead of making it; the user switches the mode to carry it out.';
  return null;
}

export function permissionModeFor(level: PermissionLevel): 'default' | 'acceptEdits' | 'plan' | 'auto' {
  switch (level) {
    case 'edits':
      return 'acceptEdits';
    case 'review':
      return 'auto';
    case 'plan':
      return 'plan';
    default:
      return 'default';
  }
}

function short(s: string, n = 80) {
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/** Title and details for an approval card. */
export function describeAction(toolName: string, input: any, cwd: string): { title: string; detail?: string } {
  const rel = (p?: string) => (p ? path.relative(cwd, path.resolve(cwd, p)) || '.' : '');
  switch (toolName) {
    case 'Bash':
      return { title: input?.description ? `Run command: ${short(input.description, 60)}` : 'Run command', detail: String(input?.command || '') };
    case 'Write':
      return {
        title: `Write file ${rel(input?.file_path)}`,
        detail: String(input?.content || '')
          .split('\n')
          .slice(0, 40)
          .join('\n'),
      };
    case 'Edit':
      return {
        title: `Edit file ${rel(input?.file_path)}`,
        detail: `- ${String(input?.old_string || '')
          .split('\n')
          .join('\n- ')}\n+ ${String(input?.new_string || '')
          .split('\n')
          .join('\n+ ')}`,
      };
    case 'MultiEdit':
      return { title: `Edit file ${rel(input?.file_path)} (${input?.edits?.length || 0} edits)` };
    case 'NotebookEdit':
      return { title: `Edit notebook ${rel(input?.notebook_path)}` };
    case 'WebFetch':
      return { title: `Fetch web page ${short(String(input?.url || ''), 70)}`, detail: input?.prompt };
    case 'WebSearch':
      return { title: `Search the web for "${short(String(input?.query || ''), 50)}"` };
    case 'Read':
      return { title: `Read file ${rel(input?.file_path)}` };
    default:
      if (toolName.startsWith('mcp__')) {
        const [, server, ...rest] = toolName.split('__');
        return { title: `Use plugin ${server} · ${rest.join('__')}`, detail: JSON.stringify(input, null, 2).slice(0, 2000) };
      }
      return { title: `Use tool ${toolName}`, detail: JSON.stringify(input, null, 2).slice(0, 2000) };
  }
}

/** The rule "always allow" adds for this action. */
/** The rule for one simple command, e.g. "git log --oneline" → Bash(git log*). */
/** Shell syntax that can start a command part without being the command: `{ a; }`, `if x; then y; fi`. */
const SHELL_SYNTAX = new Set(['{', '}', '(', ')', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'time']);

/** The words of a command part from the command on: no grouping, control words or VAR=value. */
function commandWords(seg: string): string[] {
  const tokens = seg.trim().replace(/\)+$/, '').split(/\s+/).filter(Boolean);
  for (;;) {
    if (tokens.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    else if (tokens.length && SHELL_SYNTAX.has(tokens[0])) tokens.shift();
    else if (tokens.length && /^\(+./.test(tokens[0])) tokens[0] = tokens[0].replace(/^\(+/, '');
    else break;
  }
  return tokens;
}

function commandRule(seg: string): string | undefined {
  const tokens = commandWords(seg);
  // Nothing left, or a command that is itself syntax or an expansion (`[`, `$(…)`, `for`, `case`):
  // no rule beats a rule that allows far more than was asked.
  if (!tokens.length || !/^[A-Za-z0-9_.~/][\w.~/+-]*$/.test(tokens[0]) || tokens[0] === 'for' || tokens[0] === 'case') return undefined;
  // A shell or a wrapper (bash -c, sudo, xargs, ssh…) runs whatever it is given: a rule for it would allow every command.
  if (RUNS_INPUT.has(tokens[0].split('/').pop() ?? '')) return undefined;
  if (/^(npm|pnpm|yarn|bun)$/.test(tokens[0]) && tokens[1] === 'run' && tokens[2]) return `Bash(${tokens.slice(0, 3).join(' ')}*)`;
  if (/^(npm|pnpm|yarn|bun|npx|bunx|uv|uvx|git|node|python3?|pip3?|docker|cargo|go|make)$/.test(tokens[0]) && tokens[1] && !tokens[1].startsWith('-')) return `Bash(${tokens[0]} ${tokens[1]}*)`;
  return `Bash(${tokens[0]}*)`;
}

/**
 * What "always allow" should add. For a compound command that is one rule per command it runs
 * (helpers like cd or head need none): a rule for its first command alone would not cover the rest.
 */
export function suggestRules(toolName: string, input: any, cwd: string): string[] {
  if (toolName !== 'Bash') {
    const r = suggestRule(toolName, input, cwd);
    return r ? [r] : [];
  }
  const segs = splitCommand(String(input?.command || '')).filter((seg) => seg.trim());
  // `(cd app` is the cd helper once the grouping is off.
  const needed = segs.filter((seg) => !harmless(seg) && !harmless(commandWords(seg).join(' ')));
  return [...new Set((needed.length ? needed : segs.slice(0, 1)).map(commandRule).filter((r): r is string => !!r))];
}

export function suggestRule(toolName: string, input: any, cwd: string): string | undefined {
  if (toolName === 'Bash') {
    const first = splitCommand(String(input?.command || '')).find((seg) => seg.trim());
    return first ? commandRule(first) : undefined;
  }
  if (EDIT_TOOLS.has(toolName)) {
    const fp = filePathOf(input);
    if (!fp || insideDir(cwd, fp)) return 'Edit';
    return `Edit(${path.dirname(path.resolve(cwd, fp))}/**)`;
  }
  if (toolName === 'WebFetch') {
    try {
      return `WebFetch(domain:${new URL(String(input?.url)).hostname})`;
    } catch {
      return 'WebFetch';
    }
  }
  return toolName;
}
