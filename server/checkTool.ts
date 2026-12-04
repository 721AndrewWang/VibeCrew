// check_code: a bot runs the project's checkers as the Problems tab's run, so the user sees it,
// and gets back what they found. Like run_tests (server/testTool.ts), the commands are the bot's:
// they pass its gate as a Bash call would and run as its background jobs do, inside the sandbox
// when the bot's commands are confined.

import type { CheckRunState, CheckTool, Problem } from '../shared/types';
import { fail, ok, type ToolHandler } from './agents/toolResult';
import { checkRun } from './checkRunner';
import type { JobHost } from './jobs/tools';
import { ANSI } from './procs';
import { botExecutor } from './testTool';
import { defuseUntrusted, untrusted } from './untrusted';

/** How long the tool waits for the run before handing the bot a note instead of the results. */
const WAIT_MS = 20 * 60_000;
const SUMMARY_PROBLEMS = 20;
const SUMMARY_MESSAGE = 600;
const SUMMARY_OUTPUT_LINES = 40;

const NAME: Record<CheckTool, string> = { tsc: 'tsc', eslint: 'ESLint', ruff: 'Ruff', custom: "the project's check command" };

export const CHECK_CODE_HELP =
  "Run the project's checkers (the TypeScript compiler, ESLint, Ruff, or the project's own check command) and get back what they found: each problem's file, line, severity, rule and message. Use it to check your work after changing code, alongside run_tests, instead of starting the checkers with Bash: the user sees the results in Crew's Problems tab. It checks the whole project and waits for the run to end.";

const STILL_RUNNING = `The checks are still running after ${WAIT_MS / 60_000} minutes. The user can follow them in the Problems tab; say so in your reply rather than waiting.`;

/** Text the project's checkers gave Crew: only plain paths and rule ids stay outside a block. */
const plainPath = (f: string) => /^[\w./@+-]{1,200}$/.test(f);
/** A rule id Crew vouches for: tsc's own codes. Any other's is named by the project's plugins or command. */
const plainRule = (tool: CheckTool, r: string) => tool === 'tsc' && /^TS\d{1,6}$/.test(r);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const and = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);

/** What a finished (or stopped) run found, for the bot: counts, then each problem, errors first. */
export function checkSummary(run: CheckRunState, output: string): string {
  const c = run.counts;
  const time = run.finishedAt && run.startedAt ? ` (${((run.finishedAt - run.startedAt) / 1000).toFixed(1)} s)` : '';
  const found = and([c.errors && plural(c.errors, 'error'), c.warnings && plural(c.warnings, 'warning'), c.notes && plural(c.notes, 'note')].filter((x): x is string => !!x));
  const head =
    run.status === 'stopped'
      ? `The checks were stopped before they finished${found ? ` (${found} so far)` : ''}. The user (or Crew closing) stopped them: don't start them again unless they ask.`
      : run.status === 'error'
        ? `The checks went wrong:\n${untrusted('check-output', cut(`${(run.error || 'the checker gave no results').replace(/\.$/, '')}.`, 2000))}${found ? `\nBefore that: ${found}.` : ''}`
        : found
          ? `Checks found ${found}${time}.`
          : `No problems: ${and(run.tools.map((t) => NAME[t]))} found nothing${time}.`;
  const lines = [head];
  const tail = run.status === 'error' ? output.replace(ANSI, '').replace(/\r\n?/g, '\n').trimEnd().split('\n').slice(-SUMMARY_OUTPUT_LINES).join('\n') : '';
  if (tail.trim()) lines.push(`The end of the output:\n${untrusted('check-output', cut(tail, 6000))}`);
  const all: { file: string; tool: CheckTool; p: Problem }[] = [];
  for (const f of run.results) for (const p of f.problems) all.push({ file: f.file, tool: f.tool, p });
  const rank = { error: 0, warning: 1, note: 2 } as const;
  all.sort((a, b) => rank[a.p.severity] - rank[b.p.severity]);
  if (all.length) {
    lines.push('', 'Problems:');
    all.slice(0, SUMMARY_PROBLEMS).forEach(({ file, tool, p }, i) => {
      // Outside the block only what Crew vouches for: a plain path, numbers, the severity, a plain rule id.
      const shownFile = plainPath(file);
      const shownRule = !p.rule || plainRule(tool, p.rule);
      const place = shownFile ? `${file}${p.line ? `:${p.line}${p.column ? `:${p.column}` : ''}` : ''}` : /^tool: /.test(file) ? '(no file)' : '(a file whose name is in the block)';
      const inside = [!shownFile && !/^tool: /.test(file) ? file : '', !shownRule ? `rule: ${p.rule}` : '']
        .filter(Boolean)
        .map((t) => `${cut(t.replace(/[\r\n]+/g, ' '), 300)}\n`)
        .join('');
      lines.push(`${i + 1}. ${defuseUntrusted(`${place} ${p.severity}${p.rule && shownRule ? ` ${p.rule}` : ''}`)}`, untrusted('check-output', inside + cut(p.message, SUMMARY_MESSAGE)));
    });
    if (all.length > SUMMARY_PROBLEMS) lines.push(`…and ${all.length - SUMMARY_PROBLEMS} more; the Problems tab lists them all.`);
    else if (c.errors + c.warnings + c.notes > all.length) lines.push(`…and ${c.errors + c.warnings + c.notes - all.length} more that the Problems tab could not keep.`);
    lines.push('');
  }
  lines.push('The user sees the results in the Problems tab.');
  return lines.join(all.length ? '\n' : ' ').replace(/ \n/g, '\n');
}

async function waitFor(run: ReturnType<typeof checkRun>) {
  let timer: NodeJS.Timeout | undefined;
  const final = await Promise.race([run.finished(), new Promise<null>((r) => (timer = setTimeout(() => r(null), WAIT_MS)))]);
  clearTimeout(timer);
  return final;
}

/** The check_code handler for one bot in one chat. */
export function checkCodeTool(host: JobHost, botName: string): ToolHandler {
  return async () => {
    if (host.level() === 'plan') return fail('You are a read-only role: you cannot run the checkers. Say in your reply what should be checked.');
    const { projectId } = host.where();
    if (!projectId) return fail('This conversation is not linked to a project.');
    try {
      const run = checkRun(projectId);
      // A run going on (the user's, a teammate's) answers the question too: it checks the whole project.
      if (run.running()) {
        const final = await waitFor(run);
        return ok(final ? `A run of the checks was already going; here is how it ended.\n${checkSummary(final, run.logs(8000))}` : STILL_RUNNING);
      }
      const p = run.prepare();
      const commands = p.steps.map((s) => s.command).join(' ; ');
      const denied = await host.gateCommand(commands, 'Check the code');
      if (denied) return fail(`Not run. ${denied}`);
      run.launch(p, botExecutor(host.commandSpec(commands), 'Check the code'), botName);
      const final = await waitFor(run);
      return ok(final ? checkSummary(final, run.logs(8000)) : STILL_RUNNING);
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 409) return fail('The checks are already running (the user or a teammate started them). Wait for that run to end, then call check_code again.');
      return fail(`Not run: ${(e as Error).message}`);
    }
  };
}
