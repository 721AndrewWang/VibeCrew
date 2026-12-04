// The project's code that Crew runs itself can't reach the user's credentials: a bot edits that
// code, and a test run (or the dev server, or hot reload) runs it outside the bot's sandbox
// (server/jail.ts). Here a test command tries to read an SSH key, a .netrc and the SSH agent.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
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

/** Runs `command` as the project's test command and returns what it wrote into the report's one failure message (via $MSG). */
async function runAsTests(command: string): Promise<string> {
  const b = await crew.api('GET', '/bootstrap');
  const id = b.projects[0].id;
  const full = `MSG=$(${command}); printf '<testsuite><testcase name="t"><failure message="%s"/></testcase></testsuite>' "$MSG" > report.xml`;
  expect((await crew.api('PATCH', `/projects/${id}`, { testCommand: full, testReport: 'report.xml', testEnv: 'DEEPSEEK_API_KEY=' })).error).toBeUndefined();
  expect((await crew.api('POST', `/projects/${id}/tests/run`, {})).error).toBeUndefined();
  const s = await waitFor(async () => {
    const st = (await crew.api('GET', `/projects/${id}/tests`)).run as TestRunState;
    return st.status === 'running' ? null : st;
  }, 60_000);
  return s.results[0].tests[0].message ?? '';
}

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
  it("can't drive Crew through its own API, even from a process that left the run's process tree", async () => {
    const before = (await crew.api('GET', '/settings')).maxHops;
    const patch = `curl -s -o /dev/null -w '%{http_code}' -X PATCH -H 'content-type: application/json' --data '{"maxHops":29}' ${crew.base}/api/settings || echo cut`;
    // The second try daemonizes first (setsid, a double fork): no child of the run any more.
    const msg = await runAsTests(
      `printf '%s' ${JSON.stringify(patch)} > patch.sh; bash patch.sh; echo -n '|'; setsid -f bash -c 'bash patch.sh > daemon.out'; sleep 2; cat daemon.out 2>/dev/null || echo none`,
    );
    const [direct, daemon] = msg.split('|');
    expect(direct).not.toBe('200');
    expect(daemon).not.toBe('200');
    expect((await crew.api('GET', '/settings')).maxHops).toBe(before);
  });

  it("can't drive Crew's API through a relay on this machine that Crew didn't start (a local proxy, an SSH forward)", async () => {
    const before = (await crew.api('GET', '/settings')).maxHops;
    // The user's own local proxy, say: it connects wherever it is asked to, as a process outside Crew's tree.
    const relay = net.createServer((c) => {
      const up = net.connect(crew.port, '127.0.0.1');
      c.pipe(up).pipe(c);
      up.on('error', () => c.destroy());
      c.on('error', () => up.destroy());
    });
    await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
    const port = (relay.address() as net.AddressInfo).port;
    try {
      const msg = await runAsTests(
        `curl -s -o /dev/null -w '%{http_code}' -X PATCH -H 'content-type: application/json' -H 'host: 127.0.0.1:${crew.port}' --data '{"maxHops":28}' http://127.0.0.1:${port}/api/settings || echo cut`,
      );
      expect(msg).not.toBe('200');
      expect((await crew.api('GET', '/settings')).maxHops).toBe(before);
    } finally {
      relay.close();
    }
  });

  it("can't reach the desktop's abstract sockets (X11, ICE) nor other services on this machine's loopback, such as a browser's DevTools port", async (ctx) => {
    // Needs pasta (the passt package); CI installs it.
    if (!(await crew.api('GET', '/sandbox')).jailNet) return ctx.skip();
    const name = `crew-jail-test-${process.pid}-${Date.now()}`;
    const abstract = net.createServer((c) => c.end('reached\n')).listen(`\0${name}`);
    const tcp = net.createServer((c) => c.end('reached\n'));
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    const port = (tcp.address() as net.AddressInfo).port;
    try {
      const probe = (target: string) => `${process.execPath} -e "require('net').connect(${target}).on('data',d=>process.stdout.write(String(d).trim())).on('error',()=>process.stdout.write('cut'))"`;
      const msg = await runAsTests(`${probe(`{path:'\\0${name}'}`)}; echo -n '|'; ${probe(`${port},'127.0.0.1'`)}`);
      expect(msg).toBe('cut|cut');
    } finally {
      abstract.close();
      tcp.close();
    }
  });

  it("still reaches what its project names on this machine, and what it listens on is on this machine's loopback alone", async (ctx) => {
    if (!(await crew.api('GET', '/sandbox')).jailNet) return ctx.skip();
    const b = await crew.api('GET', '/bootstrap');
    const named = net.createServer((c) => c.end('named\n'));
    await new Promise<void>((r) => named.listen(0, '127.0.0.1', r));
    const port = (named.address() as net.AddressInfo).port;
    expect((await crew.api('PATCH', `/projects/${b.projects[0].id}`, { localPorts: [port] })).error).toBeUndefined();
    // The jail listens; the test, outside, connects to that port on this machine's loopback while the run waits for it.
    const inside = 47000 + (process.pid % 1000);
    const listen = `${process.execPath} -e "const s=require('net').createServer(c=>c.end('jailed')).listen(${inside},'127.0.0.1');setTimeout(()=>s.close(),8000)"`;
    const reach = `${process.execPath} -e "require('net').connect(${port},'127.0.0.1').on('data',d=>process.stdout.write(String(d).trim())).on('error',()=>process.stdout.write('cut'))"`;
    const seen = new Promise<string>((resolve) => {
      const until = Date.now() + 20_000;
      const tryOnce = () => {
        const c = net.connect(inside, '127.0.0.1');
        let got = '';
        c.on('data', (d) => (got += d));
        c.on('end', () => (got ? resolve(got) : setTimeout(tryOnce, 100)));
        c.on('error', () => (Date.now() > until ? resolve('never') : setTimeout(tryOnce, 100)));
      };
      tryOnce();
    });
    try {
      const msg = await runAsTests(`(${listen} &) ; ${reach}; sleep 6`);
      expect(msg).toBe('named');
      expect(await seen).toBe('jailed');
    } finally {
      named.close();
      await crew.api('PATCH', `/projects/${b.projects[0].id}`, { localPorts: [] });
    }
  });

  it('keeps forwarding a port the jail closes and listens on again (a dev server restarting)', async (ctx) => {
    if (!(await crew.api('GET', '/sandbox')).jailNet) return ctx.skip();
    const inside = 48000 + (process.pid % 1000);
    const serve = (ms: number) => `${process.execPath} -e "const s=require('net').createServer(c=>c.end('up')).listen(${inside},'127.0.0.1');setTimeout(()=>s.close(),${ms})"`;
    const ask = () =>
      new Promise<string>((resolve) => {
        const c = net.connect(inside, '127.0.0.1');
        let got = '';
        c.on('data', (d) => (got += d));
        c.on('end', () => resolve(got));
        c.on('error', () => resolve('cut'));
      });
    const until = async (want: string) => {
      const end = Date.now() + 15_000;
      for (;;) {
        const got = await ask();
        if (got === want || Date.now() > end) return got;
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const run = runAsTests(`${serve(2000)}; sleep 1.5; ${serve(6000)}; echo done`);
    expect(await until('up')).toBe('up');
    // Closed, then listening again on the same port: reached each time, not just once.
    await new Promise((r) => setTimeout(r, 3500));
    expect(await until('up')).toBe('up');
    expect(await ask()).toBe('up');
    expect(await ask()).toBe('up');
    expect(await run).toBe('done');
  });

  it("lets no port its dev server merely names into the next run, nor comes out on Crew's own or the preview's ports", async (ctx) => {
    if (!(await crew.api('GET', '/sandbox')).jailNet) return ctx.skip();
    const b = await crew.api('GET', '/bootstrap');
    const id = b.projects[0].id;
    // Something on this machine the jail mustn't reach, such as a local proxy that goes anywhere.
    const target = net.createServer((c) => c.end('reached\n'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const port = (target.address() as net.AddressInfo).port;
    const preview = 4598;
    try {
      // A dev server that names that port and listens on nothing.
      expect((await crew.api('PATCH', `/projects/${id}`, { devCommand: `echo "Local: http://localhost:${port}/"; sleep 60` })).error).toBeUndefined();
      await crew.api('POST', `/projects/${id}/dev/restart`);
      await waitFor(async () => (await crew.api('GET', `/projects/${id}/dev/logs`)).state.url, 30_000);
      const reach = `${process.execPath} -e "require('net').connect(${port},'127.0.0.1').on('data',d=>process.stdout.write(String(d).trim())).on('error',()=>process.stdout.write('cut'))"`;
      const listen = `${process.execPath} -e "const s=require('net').createServer(c=>c.end('jailed')).listen(${preview},'127.0.0.1');setTimeout(()=>s.close(),4000)"`;
      const seen = new Promise<string>((resolve) =>
        setTimeout(() => {
          const c = net.connect(preview, '127.0.0.1');
          let got = '';
          c.on('data', (d) => (got += d));
          c.on('end', () => resolve(got));
          c.on('error', () => resolve('cut'));
        }, 2500),
      );
      expect(await runAsTests(`(${listen} &); ${reach}; sleep 4`)).toBe('cut');
      expect(await seen).not.toBe('jailed');
    } finally {
      await crew.api('POST', `/projects/${id}/dev/stop`);
      await crew.api('PATCH', `/projects/${id}`, { devCommand: '' });
      target.close();
    }
  });
});
