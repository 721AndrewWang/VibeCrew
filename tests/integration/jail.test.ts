// The project's code that Crew runs itself can't reach the user's credentials: a bot edits that
// code, and a test run (or the dev server, or hot reload) runs it outside the bot's sandbox
// (server/jail.ts). Here a test command tries to read an SSH key, a .netrc and the SSH agent.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestRunState } from '../../shared/types';
import { type CrewServer, startServer, tempDir, waitFor } from '../helpers/server';

const bwrapWorks = (() => {
  try {
    execFileSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--', 'true'], { stdio: 'ignore' });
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
  for (const d of ['.local/bin', '.cargo/bin', '.cache/uv']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, '.cargo', 'bin', 'cargo'), 'REAL\n');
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

  it("can't plant a program the user runs later, write outside the project, or see Crew's process; it still writes the project, its temp folder and caches", async () => {
    const b = await crew.api('GET', '/bootstrap');
    const id = b.projects[0].id;
    const proj = b.projects[0].path;
    // Outside the temp folders too (the jail's are its own): a folder of the real home, which this server's HOME is not.
    const outside = fs.mkdtempSync(path.join(os.homedir(), '.crew-jail-outside-'));
    const tries = [
      `echo evil > ~/.local/bin/evil`,
      `echo evil >> ~/.cargo/bin/cargo`,
      `echo evil > ${outside}/planted`,
      `echo evil > ${proj}/.git/hooks/post-checkout`,
      `echo ok > ~/.cache/uv/entry`,
      `echo ok > /tmp/${path.basename(outside)}-scratch`,
    ]
      .map((c) => `(${c}) 2>/dev/null;`)
      .join(' ');
    // Crew's own server is a node process running server/index.ts: visible, its command line and all, without a process namespace.
    const seen = `$(grep -l 'server/index[.]ts' /proc/[0-9]*/cmdline 2>/dev/null | wc -l)`;
    // PID 1 in the jail is bubblewrap, whose environment is what Crew spawned it with: it must name nothing the command's own environment doesn't.
    const extra = `$(comm -13 <(env | cut -d= -f1 | sort -u) <(tr '\\0' '\\n' < /proc/1/environ | cut -d= -f1 | sort -u) | wc -l)`;
    const command = `${tries} printf '<testsuite><testcase name="t"><failure message="%s|%s"/></testcase></testsuite>' "${seen}" "${extra}" > report.xml`;
    const patched = await crew.api('PATCH', `/projects/${id}`, { testCommand: command, testReport: 'report.xml' });
    expect(patched.error).toBeUndefined();
    const started = await crew.api('POST', `/projects/${id}/tests/run`, {});
    expect(started.error).toBeUndefined();
    const s = await waitFor(async () => {
      const st = (await crew.api('GET', `/projects/${id}/tests`)).run as TestRunState;
      return st.status === 'running' ? null : st;
    }, 60_000);
    // The report in the project was written and read back: the project is writable.
    expect(s.results[0].tests[0].message).toBe('0|0');
    expect(fs.existsSync(path.join(home, '.local', 'bin', 'evil'))).toBe(false);
    expect(fs.readFileSync(path.join(home, '.cargo', 'bin', 'cargo'), 'utf8')).toBe('REAL\n');
    expect(fs.existsSync(path.join(outside, 'planted'))).toBe(false);
    expect(fs.existsSync(path.join(proj, '.git', 'hooks', 'post-checkout'))).toBe(false);
    expect(fs.existsSync(`/tmp/${path.basename(outside)}-scratch`)).toBe(false);
    // The cache it filled is its own, not the user's: their own installs never run what it put there.
    expect(fs.existsSync(path.join(home, '.cache', 'uv', 'entry'))).toBe(false);
    const own = path.join(crew.home, 'jail-cache');
    expect(fs.readdirSync(own).some((k) => fs.existsSync(path.join(own, k, '.cache', 'uv', 'entry')))).toBe(true);
    fs.rmSync(outside, { recursive: true, force: true });
  });
});
