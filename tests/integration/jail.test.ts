// The project's code that Crew runs itself can't reach the user's credentials: a bot edits that
// code, and a test run (or the dev server, or hot reload) runs it outside the bot's sandbox
// (server/jail.ts). Here a test command tries to read an SSH key, a .netrc and the SSH agent.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestRunState } from '../../shared/types';
import { type CrewServer, startServer, tempDir, waitFor } from '../helpers/server';

const bwrapWorks = (() => {
  try {
    execFileSync('/usr/bin/bwrap', ['--dev-bind', '/', '/', '--', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

let crew: CrewServer;
let home: string;

beforeAll(async () => {
  home = tempDir('crew-home');
  fs.mkdirSync(path.join(home, '.ssh'));
  fs.writeFileSync(path.join(home, '.ssh', 'id_test'), 'SECRET-KEY');
  fs.writeFileSync(path.join(home, '.netrc'), 'machine codeup login me password SECRET-NETRC');
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), 'SECRET-CODEX');
  crew = await startServer({
    env: {
      HOME: home,
      SSH_AUTH_SOCK: path.join(home, '.ssh', 'agent.sock'),
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      DISPLAY: ':1',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/crew-gateway',
    },
  });
});
afterAll(() => crew?.stop());

describe.skipIf(!bwrapWorks)("the project's code, run by Crew", () => {
  it("can't read the user's SSH keys, .netrc or any other program's tokens, nor reach the SSH agent or the desktop", async () => {
    const b = await crew.api('GET', '/bootstrap');
    const id = b.projects[0].id;
    const read = (f: string) => `$(cat ${f} 2>/dev/null || echo none)`;
    const command = `printf '<testsuite><testcase name="t"><failure message="%s|%s|%s|%s|%s"/></testcase></testsuite>' "${read('~/.ssh/id_test')}" "${read('~/.netrc')}" "${read('~/.codex/auth.json')}" "\${SSH_AUTH_SOCK:-nosock}" "\${DISPLAY:-nodisplay}" > report.xml`;
    expect((await crew.api('PATCH', `/projects/${id}`, { testCommand: command, testReport: 'report.xml' })).status).toBe(200);
    const r = await crew.api('POST', `/projects/${id}/tests/run`, {});
    expect(r.status).toBe(200);
    const s = await waitFor(async () => {
      const st = (await crew.api('GET', `/projects/${id}/tests`)).run as TestRunState;
      return st.status === 'running' ? null : st;
    }, 60_000);
    expect(s.results[0].tests[0].message).toBe('none|none|none|nosock|nodisplay');
  });

  it("can't read the project's .env in a test run, nor reach the session bus, nor see Crew's own model connection; and the run isn't refused for it", async () => {
    const b = await crew.api('GET', '/bootstrap');
    const id = b.projects[0].id;
    fs.writeFileSync(path.join(b.projects[0].path, '.env'), 'DEEPSEEK_API_KEY=SECRET-DOTENV\n');
    const command = `printf '<testsuite><testcase name="t"><failure message="%s|%s|%s"/></testcase></testsuite>' "$(cat .env 2>/dev/null | tr -d '\\n' || echo none)" "\${DBUS_SESSION_BUS_ADDRESS:-nobus}" "\${ANTHROPIC_BASE_URL:-nomodel}" > report.xml`;
    expect((await crew.api('PATCH', `/projects/${id}`, { testCommand: command, testReport: 'report.xml', testEnv: 'DEEPSEEK_API_KEY=' })).status).toBe(200);
    const r = await crew.api('POST', `/projects/${id}/tests/run`, {});
    expect(r.error).toBeUndefined();
    const s = await waitFor(async () => {
      const st = (await crew.api('GET', `/projects/${id}/tests`)).run as TestRunState;
      return st.status === 'running' ? null : st;
    }, 60_000);
    expect(s.results[0].tests[0].message).toBe('|nobus|nomodel');
  });
});
