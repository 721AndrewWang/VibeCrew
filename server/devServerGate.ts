// A bot starting or restarting the dev server runs the project's code, which it may just have
// edited, outside its sandbox (in the jail, server/jail.ts, but with the network): so its
// commands' gate decides, as for run_tests, with the dev command as the Bash call it amounts to.

import type { JobHost } from './jobs/tools';

/** Why a bot may not start the dev server now, or null. `command` is the dev command; null for a static site. */
export async function devServerGate(host: JobHost | undefined, command: string | null): Promise<string | null> {
  if (!host) return 'Ask the user to start the dev server (from the preview): a bot starts it only in its own turn, where its commands are checked.';
  if (host.level() === 'plan') return 'You are a read-only role: you cannot start the dev server. Ask the user to start it.';
  if (!command) return null;
  const why = await host.gateCommand(command, 'Start the dev server');
  return why ? `Not started. ${why}` : null;
}
