import type { ChildProcess } from 'node:child_process';
import type { DevServerState, Project, ServerError } from '../shared/types';
import { bus } from './bus';
import { forwardedHere, hostPort, listenerFor, onHostPort } from './jailNet';
import { ErrorCollector } from './logErrors';
import { ANSI, killGroup, spawnGroup } from './procs';
import { devCommand, getProject, needsInstall, packageManager } from './projects';
import { agentEnvOptions } from './safety';

const URL_RE = /(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w.-]+):(\d{2,5})(\/[^\s'"]*)?/i;
const MAX_LOG = 200_000;
/** How long the output stays quiet before an error in it counts as complete, and the most a reader waits for that. */
const QUIET_MS = 300;
const MAX_WAIT_MS = 2000;
/**
 * Rises with every change to any project's error list, so a client keeps the newest it has seen.
 * It starts at the time Crew starts, so a page that outlived a restart still takes the new lists.
 */
let errorsVersion = Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class DevServer {
  state: DevServerState;
  private proc: ChildProcess | null = null;
  private log = '';
  private stopping = false;
  private urlTimer: NodeJS.Timeout | null = null;
  /** The run whose output named its URL: that URL is on its way (hostPort), later lines don't count. */
  private urlFrom: ChildProcess | null = null;
  /** The errors in this run's output (server/logErrors); null until Crew starts the dev server. */
  private collector: ErrorCollector | null = null;
  private root = '';
  private quiet: NodeJS.Timeout | null = null;
  /** When output last arrived, and how much has arrived in all (a reader marks where it starts). */
  private lastData = 0;
  private written = 0;

  constructor(public projectId: string) {
    this.state = { projectId, status: 'stopped' };
  }

  /** The dev server's process (its group leader), while it runs. */
  pid(): number | undefined {
    return this.proc?.pid;
  }

  /**
   * Where its jail's port is forwarded on this machine, when Crew saw the jail listen there
   * (server/jailNet): never just the port its output names, which it could point anywhere here.
   */
  forwardedPort(): number | undefined {
    if (!this.proc || !this.state.url) return undefined;
    const port = Number(new URL(this.state.url).port);
    return forwardedHere(this.proc, port) ? port : undefined;
  }

  /** The process that listens on this machine for it when its jail has a network of its own (server/jailNet). */
  listener(): number | undefined {
    return this.proc ? listenerFor(this.proc) : undefined;
  }

  /** Whether Crew has started this dev server since it began: only then are its errors read. */
  started(): boolean {
    return !!this.collector;
  }

  /** The complete errors the dev server printed since it last started, oldest first, and the list's version. */
  errors(): { errors: ServerError[]; version: number } {
    return { errors: this.collector?.list() ?? [], version: errorsVersion };
  }

  /**
   * Waits for the output to go quiet (an error being printed is then whole), at most MAX_WAIT_MS,
   * and closes what is open. If it never goes quiet the open error is left to the quiet timer:
   * closing it now would cut it in two.
   */
  async settle(): Promise<void> {
    const until = Date.now() + MAX_WAIT_MS;
    while (this.collector?.busy() && Date.now() - this.lastData < QUIET_MS && Date.now() < until) await sleep(50);
    if (Date.now() - this.lastData >= QUIET_MS) this.collector?.flush();
  }

  /** Where the output is now, for errorsAfter. */
  mark(): number {
    return this.written;
  }

  /**
   * The errors in what the dev server printed after `mark`, once its output goes quiet: read from
   * that output alone, so an error counts as many times as it came meanwhile.
   */
  async errorsAfter(mark: number): Promise<ServerError[]> {
    if (!this.collector) return [];
    await this.settle();
    const added = Math.min(this.written - mark, this.log.length);
    if (added <= 0) return [];
    const c = new ErrorCollector(this.root);
    c.feed(this.log.slice(-added));
    c.flush();
    return c.list();
  }

  clearErrors() {
    this.collector?.clear();
    // Cleared even with no list: whatever a client still shows goes too.
    this.emitErrors();
  }

  private emitErrors() {
    bus.emit({ t: 'devserver_errors', projectId: this.projectId, errors: this.collector?.list() ?? [], version: ++errorsVersion });
  }

  /** A fresh list for a new run, telling the UI as errors come (at most a few times a second). */
  private newCollector(project: Project) {
    if (this.collector) this.collector.onChange = undefined;
    const c = new ErrorCollector(project.path);
    // Each list has its own timer: a change to the old one can't hold back the new one's.
    let timer: NodeJS.Timeout | null = null;
    c.onChange = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (this.collector === c) this.emitErrors();
      }, 250);
      timer.unref();
    };
    this.collector = c;
    this.root = project.path;
    this.emitErrors();
  }

  private set(patch: Partial<DevServerState>) {
    this.state = { ...this.state, ...patch };
    bus.emit({ t: 'devserver', state: this.state });
  }

  private append(data: string) {
    const c = this.collector;
    if (c) {
      c.feed(data);
      // An error is complete once the output goes quiet for a moment.
      if (this.quiet) clearTimeout(this.quiet);
      this.quiet = setTimeout(() => c.flush(), QUIET_MS);
      this.quiet.unref();
    }
    this.lastData = Date.now();
    this.written += data.length;
    this.log += data;
    if (this.log.length > MAX_LOG) this.log = this.log.slice(-MAX_LOG / 2);
    bus.emit({ t: 'devserver_log', projectId: this.projectId, data });
  }

  logs(tail = 20_000): string {
    return this.log.slice(-tail);
  }

  private spawnStep(command: string, project: Project): ChildProcess {
    this.append(`\x1b[36m$ ${command}\x1b[0m\r\n`);
    // The project's code, which agents edit and can start: it runs without the user's credentials (ADR 104).
    const child = spawnGroup(command, project.path, { FORCE_COLOR: '1', BROWSER: 'none', NO_UPDATE_NOTIFIER: '1' }, agentEnvOptions(project));
    const onData = (buf: Buffer) => {
      const text = buf.toString('utf8');
      this.append(text.replace(/(?<!\r)\n/g, '\r\n'));
      if (this.state.status === 'starting' && !this.state.url && this.urlFrom !== child) {
        const plain = text.replace(ANSI, '');
        for (const line of plain.split('\n')) {
          const m = line.match(URL_RE);
          if (!m) continue;
          // Prefer the "Local:" address over "Network:" ones.
          if (/network/i.test(line) && !/local/i.test(line)) continue;
          const host = /^(0\.0\.0\.0|\[::1?\])$/.test(m[2]) ? 'localhost' : m[2];
          this.urlFrom = child;
          // In a jail with a network of its own, the port it names is the jail's: here it may be another (server/jailNet).
          const at = (port: number) => `${m[1]}://${host}:${port}${m[4] || '/'}`;
          void hostPort(child, Number(m[3])).then((port) => {
            if (this.urlFrom === child && this.state.status === 'starting' && !this.state.url) this.onUrl(at(port));
          });
          // It restarted on its port while another program took that port here: the preview follows.
          onHostPort(child, Number(m[3]), (port) => {
            if (this.proc === child && this.state.url) this.setUrl(at(port));
          });
          break;
        }
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    return child;
  }

  private onUrl(url: string) {
    if (this.urlTimer) clearTimeout(this.urlTimer);
    this.urlTimer = null;
    this.set({ status: 'running', url, error: undefined });
  }

  async start(): Promise<DevServerState> {
    if (this.proc && (this.state.status === 'running' || this.state.status === 'starting' || this.state.status === 'installing')) return this.state;
    const project = getProject(this.projectId);
    const command = devCommand(project);
    if (!command) {
      this.set({ status: 'error', error: "No start command found (package.json has no dev/start script). Static sites don't need a dev server." });
      return this.state;
    }
    this.stopping = false;
    this.log = '';
    this.newCollector(project);
    if (needsInstall(project)) {
      const pm = packageManager(project.path);
      this.set({ status: 'installing', command, url: undefined, error: undefined });
      const ok = await new Promise<boolean>((resolve) => {
        const child = this.spawnStep(`${pm} install`, project);
        this.proc = child;
        child.on('exit', (code) => resolve(code === 0));
        child.on('error', () => resolve(false));
      });
      if (this.stopping) return this.state;
      if (!ok) {
        this.proc = null;
        this.set({ status: 'error', error: 'Installing dependencies failed; check the dev server log' });
        return this.state;
      }
    }
    this.set({ status: 'starting', command, url: undefined, error: undefined });
    const child = this.spawnStep(command, project);
    this.proc = child;
    this.urlTimer = setTimeout(() => {
      if (this.state.status === 'starting') this.append("\r\n\x1b[33m[Crew] Couldn't spot the URL in the output; you can type it into the address bar yourself, e.g. http://localhost:3000\x1b[0m\r\n");
    }, 45_000);
    child.on('exit', (code, signal) => {
      if (this.proc !== child) return;
      this.proc = null;
      if (this.urlTimer) clearTimeout(this.urlTimer);
      if (this.stopping) this.set({ status: 'stopped', url: undefined });
      else this.set({ status: 'error', url: undefined, error: `The dev server exited (${signal || `code ${code}`}); check the log` });
      this.append(`\r\n\x1b[90m[process exited ${signal || code}]\x1b[0m\r\n`);
    });
    child.on('error', (e) => {
      this.set({ status: 'error', error: e.message });
    });
    return this.state;
  }

  /** Uses a URL the user typed when the output did not reveal one. */
  setUrl(url: string) {
    this.set({ status: this.proc ? 'running' : this.state.status, url });
  }

  async stop(): Promise<void> {
    const child = this.proc;
    this.stopping = true;
    if (!child || child.pid === undefined) {
      this.set({ status: 'stopped', url: undefined });
      return;
    }
    await killGroup(child);
    this.proc = null;
    this.set({ status: 'stopped', url: undefined });
  }

  async restart() {
    await this.stop();
    return this.start();
  }
}

const servers = new Map<string, DevServer>();

/** The project's dev server's port on this machine, when its jail's own listener is forwarded there (a test run in the jail may reach it). */
export const devServerForwardedPort = (projectId: string) => servers.get(projectId)?.forwardedPort();

export function devServer(projectId: string): DevServer {
  let s = servers.get(projectId);
  if (!s) {
    s = new DevServer(projectId);
    servers.set(projectId, s);
  }
  return s;
}

/** Stops a project's dev server and drops it (its workspace was removed). */
export async function disposeDevServer(projectId: string) {
  const s = servers.get(projectId);
  if (!s) return;
  await s.stop();
  servers.delete(projectId);
}

export function devServerStates(): DevServerState[] {
  return [...servers.values()].map((s) => s.state).filter((s) => s.status !== 'stopped');
}

export async function stopAllDevServers() {
  await Promise.all([...servers.values()].map((s) => s.stop()));
}
