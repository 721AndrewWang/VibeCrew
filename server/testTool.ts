// run_tests: a bot runs the project's tests as the Tests tab's run, so the user sees it, and gets
// a summary of what failed. The commands are the bot's: they pass its gate as a Bash call would
// (deny list, rules, level, an approval card) and run as its background jobs do, inside the
// sandbox when the bot's commands are confined (ARCHITECTURE: Crew never runs a command
// unconfined while the bot's own would be confined).

import { fail, ok, type ToolHandler } from './agents/toolResult';
import { SANDBOX_TIMEOUT_MIN } from './jobs/gates';
import type { CommandSpec } from './jobs/index';
import { runSandboxed } from './jobs/runner';
import type { JobHost } from './jobs/tools';
import { runSummary } from './testReport';
import { directExecutor, type TestExecutor, testRun } from './testRunner';

/** How long the tool waits for the run before handing the bot a note instead of the results. */
const WAIT_MS = 20 * 60_000;

/** Runs each command as the bot's background job would run it: itself, or as a sandboxed Bash call. */
export function botExecutor(spec: CommandSpec, title = 'Run the tests'): TestExecutor {
  const { sandbox } = spec;
  if (!sandbox) return directExecutor(spec.env, spec.envOptions ?? {});
  return (command, cwd, onOutput, extra = {}) => {
    let settle: (code: number | null) => void = () => {};
    const done = new Promise<number | null>((resolve) => {
      settle = resolve;
    });
    const run = runSandboxed(
      command,
      { cwd, title, timeoutMin: SANDBOX_TIMEOUT_MIN, sandbox, denyRules: spec.denyRules, deniedReason: spec.deniedReason, env: { ...spec.agentEnv, ...extra } },
      {
        onOutput,
        onExit: (r) => {
          if (r.error) onOutput(`\n${r.error}\n`);
          settle(r.exitCode);
        },
      },
    );
    return { done, stop: () => run.stop() };
  };
}

export const RUN_TESTS_HELP =
  "Run the project's tests (Vitest, Playwright, bun test, pytest, or the project's own test command; also those of its folders with their own package.json or pyproject.toml, each in its folder) and get back what failed: each failure's file, line, message and the project files its stack went through, or the end of the output when the run itself went wrong. Use it to check your work after changing code, instead of starting the test runner with Bash: the user watches the run in Crew's Tests tab. Give files to run only those test files (paths relative to the project; not with the project's own command, which runs them all); leave it out to run them all. It waits for the run to end; when your commands run in the sandbox, each runner has at most 10 minutes, so prefer the files you changed.";

const STILL_RUNNING = `The tests are still running after ${WAIT_MS / 60_000} minutes. The user can follow them in the Tests tab; say so in your reply rather than waiting.`;

/** The run's final state, or null when it outlasts the wait. */
async function waitFor(run: ReturnType<typeof testRun>) {
  let timer: NodeJS.Timeout | undefined;
  const final = await Promise.race([run.finished(), new Promise<null>((r) => (timer = setTimeout(() => r(null), WAIT_MS)))]);
  clearTimeout(timer);
  return final;
}

/** The run_tests handler for one bot in one chat. */
export function runTestsTool(host: JobHost, botName: string): ToolHandler {
  return async (args) => {
    if (host.level() === 'plan') return fail('You are a read-only role: you cannot run the tests. Say in your reply which tests should be run.');
    const { projectId } = host.where();
    if (!projectId) return fail('This conversation is not linked to a project.');
    const raw = args.files;
    if (raw !== undefined && !(Array.isArray(raw) && raw.length && raw.length <= 200 && raw.every((f) => typeof f === 'string' && f.trim())))
      return fail('files must be a list of 1 to 200 test file paths, relative to the project.');
    const files = raw as string[] | undefined;
    try {
      const run = testRun(projectId);
      // A run going on (the user's, a teammate's) that covers these files answers the question too.
      if (run.covers(files)) {
        const final = await waitFor(run);
        return ok(final ? `A run that covers these tests was already going; here is how it ended.\n${runSummary(final, run.logs(8000))}` : STILL_RUNNING);
      }
      const p = run.prepare(files);
      const commands = p.steps.map((s) => s.command).join(' ; ');
      const denied = await host.gateCommand(commands, 'Run the tests');
      if (denied) return fail(`Not run. ${denied}`);
      run.launch(p, botExecutor(host.commandSpec(commands)), botName);
      const final = await waitFor(run);
      return ok(final ? runSummary(final, run.logs(8000)) : STILL_RUNNING);
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 409) return fail('The tests are already running (the user or a teammate started them). Wait for that run to end, then call run_tests again.');
      return fail(`Not run: ${(e as Error).message}`);
    }
  };
}
