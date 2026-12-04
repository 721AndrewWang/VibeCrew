// The jail's network (server/jail): a namespace of its own, so the project's code reaches neither
// this machine's loopback services (Crew, a browser's DevTools port, whatever else listens there)
// nor its abstract sockets (the desktop's X11 and ICE, which no folder hides). pasta gives that
// namespace the internet as this machine sees it, but not this machine itself (--no-map-gw: the
// gateway address isn't mapped to its loopback). A helper outside the jail (Python: it needs
// setns(2), which Node lacks) attaches pasta, relays the resolvers this machine has on its own
// loopback and the ports a project names (Project.localPorts) into the jail, and puts whatever the
// jail listens on onto this machine's loopback, so the preview reaches the dev server as before;
// the same port when it is free here, another when it isn't (hostPort). pasta's own forwarding
// would listen on every address, putting a dev server on the network. A service here that listens
// on every address stays reachable through this machine's other addresses (docker0, a tailnet),
// as it is from the network around it: only the loopback is cut off.

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { logger } from './log';

const log = logger('jail');

const HELPER = `import ctypes, fcntl, json, os, socket, subprocess, sys, threading, time

CLONE_NEWUSER = 0x10000000
CLONE_NEWNET = 0x40000000
NS_GET_USERNS = 0xB701
libc = ctypes.CDLL(None, use_errno=True)


def say(*a):
    # Crew gone (it crashed; a job outlives that): what is forwarded keeps working, unreported.
    try:
        print(*a, flush=True)
    except (OSError, ValueError):
        pass


def setns(fd, kind):
    if libc.setns(fd, kind) != 0:
        e = ctypes.get_errno()
        raise OSError(e, os.strerror(e))


def alive(pid):
    return os.path.exists(f"/proc/{pid}/ns/net")


def configured(pid):
    """The jail's network is up once pasta gave it a route (IPv4) or a global address (IPv6)."""
    try:
        with open(f"/proc/{pid}/net/route") as f:
            if len(f.read().strip().splitlines()) > 1:
                return True
        with open(f"/proc/{pid}/net/if_inet6") as f:
            for line in f:
                c = line.split()
                if len(c) >= 6 and c[5] != "lo" and c[3] == "00":
                    return True
    except OSError:
        pass
    return False


def loopback(addr):
    return addr == "::1" or addr.startswith("127.")


def nameservers():
    """The host's resolvers on its own loopback: unreachable from the jail but through a relay."""
    out = []
    try:
        with open("/etc/resolv.conf") as f:
            for line in f:
                c = line.split()
                if len(c) >= 2 and c[0] == "nameserver" and loopback(c[1]) and c[1] not in out:
                    out.append(c[1])
    except OSError:
        pass
    return out


def family(addr):
    return socket.AF_INET6 if ":" in addr else socket.AF_INET


def pipe(a, b):
    def one(x, y):
        try:
            while True:
                d = x.recv(65536)
                if not d:
                    break
                y.sendall(d)
        except OSError:
            pass
        try:
            y.shutdown(socket.SHUT_WR)
        except OSError:
            pass

    t = threading.Thread(target=one, args=(b, a), daemon=True)
    t.start()
    one(a, b)
    t.join()
    a.close()
    b.close()


def spawn(fn, *args):
    threading.Thread(target=fn, args=args, daemon=True).start()


def accepting(srv, handle):
    """Accepts until the socket is closed; a passing error (out of files, of threads) drops one connection, not the loop."""
    while True:
        try:
            c, a = srv.accept()
        except OSError as e:
            if srv.fileno() < 0 or e.errno in (9, 22):
                return
            time.sleep(0.1)
            continue
        try:
            spawn(handle, c, a)
        except RuntimeError:
            c.close()


def stop(s):
    # close() alone leaves a listening socket that another thread waits in accept() on listening.
    try:
        s.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    s.close()


# pasta's words for a machine without a network right now: the jail runs without one too, but the
# namespace works, and what it listens on is still forwarded.
OFFLINE = ("No routable interface", "External interface not usable")


class Jail:
    def __init__(self, pid, pasta):
        self.pid = pid
        self.net = os.open(f"/proc/{pid}/ns/net", os.O_RDONLY | os.O_CLOEXEC)
        # bwrap nests the jail's processes in a user namespace of their own, below the one owning its
        # network: pasta and this helper must join that owner to configure and enter the network.
        user = fcntl.ioctl(self.net, NS_GET_USERNS)
        os.set_inheritable(user, True)
        args = [pasta, "--config-net", "-f", "-q", "-t", "none", "-u", "none", "-T", "none", "-U", "none", "--no-map-gw",
                "--userns", f"/proc/self/fd/{user}", "--netns", f"/proc/{pid}/ns/net"]
        self.pasta = subprocess.Popen(args, pass_fds=(user,), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.offline = False
        end = time.time() + 8
        while not configured(pid):
            if self.pasta.poll() is not None:
                said = self.pasta.stderr.read().decode(errors="replace").strip()
                if not any(w in said for w in OFFLINE):
                    raise RuntimeError("pasta: " + said[-300:])
                self.offline = True
                break
            if time.time() > end or not alive(pid):
                raise RuntimeError("pasta did not configure the jail's network in time")
            time.sleep(0.02)
        # Still one thread: joining a user namespace needs that.
        setns(user, CLONE_NEWUSER)
        os.close(user)
        # Read what pasta says from now on, so a full pipe never stops it.
        if not self.offline:
            spawn(lambda: self.pasta.stderr.read())

    def inside(self, fn):
        """Runs fn on a thread in the jail's network: the sockets it makes are the jail's."""
        out = {}

        def run():
            try:
                setns(self.net, CLONE_NEWNET)
                out["v"] = fn()
            except BaseException as e:
                out["e"] = e

        t = threading.Thread(target=run)
        t.start()
        t.join()
        if "e" in out:
            raise out["e"]
        return out["v"]

    # The jail to this machine: a resolver, or a service the project may reach, at the same address in the jail.
    def relay_tcp(self, addr, port):
        def make():
            s = socket.socket(family(addr), socket.SOCK_STREAM)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind((addr, port))
            s.listen(64)
            return s

        srv = self.inside(make)

        spawn(accepting, srv, lambda c, _a: self.out_tcp(c, addr, port))

    def out_tcp(self, c, addr, port):
        try:
            up = socket.create_connection((addr, port), timeout=10)
            up.settimeout(None)
        except OSError:
            c.close()
            return
        pipe(c, up)

    def relay_udp(self, addr, port):
        def make():
            s = socket.socket(family(addr), socket.SOCK_DGRAM)
            s.bind((addr, port))
            return s

        srv = self.inside(make)

        def one(data, client):
            try:
                s = socket.socket(family(addr), socket.SOCK_DGRAM)
                s.settimeout(5)
                s.sendto(data, (addr, port))
                srv.sendto(s.recv(65535), client)
                s.close()
            except OSError:
                pass

        def serve():
            while True:
                try:
                    data, client = srv.recvfrom(65535)
                    spawn(one, data, client)
                except (OSError, RuntimeError):
                    time.sleep(0.1)

        spawn(serve)

    # This machine to the jail: whatever listens on the jail's loopback, on this machine's loopback.
    def listening(self):
        out = {}
        for name, v6 in (("tcp", False), ("tcp6", True)):
            try:
                with open(f"/proc/{self.pid}/net/{name}") as f:
                    lines = f.read().splitlines()[1:]
            except OSError:
                continue
            for line in lines:
                c = line.split()
                if len(c) < 4 or c[3] != "0A":
                    continue
                hexaddr, hexport = c[1].split(":")
                port = int(hexport, 16)
                if v6:
                    if hexaddr == "0" * 32:
                        target = "::1"
                    elif hexaddr == "0" * 24 + "01000000":
                        target = "::1"
                    elif hexaddr == "0000000000000000FFFF00000100007F":
                        target = "127.0.0.1"
                    else:
                        continue
                else:
                    # 127.0.0.1 or every address: what localhost reaches. Not 127.0.0.2 and the like, which aren't.
                    if hexaddr in ("00000000", "0100007F"):
                        target = "127.0.0.1"
                    else:
                        continue
                out.setdefault(port, target)
        return out

    def forward_in(self, port, target, reserved):
        """Listens on this machine's loopback for a port the jail listens on: the same port when free, another when not."""
        listeners = None
        for want in ([] if port in reserved else [port]) + [0] * 5:
            listeners = self.bind_host(want)
            if listeners:
                break
        if not listeners:
            return []
        say(f"port {port} {listeners[0].getsockname()[1]}")
        for s in listeners:
            spawn(accepting, s, lambda c, _a: self.in_tcp(c, target, port))
        return listeners

    @staticmethod
    def bind_host(want):
        """127.0.0.1 and ::1 at one port (localhost may be either): none when another program holds either; ::1 left out on a machine without IPv6."""
        out = []
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(("127.0.0.1", want))
            s.listen(128)
            out.append(s)
            s6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
            s6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            s6.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s6.bind(("::1", s.getsockname()[1]))
                s6.listen(128)
                out.append(s6)
            except OSError as e:
                s6.close()
                if e.errno == 98:  # EADDRINUSE: another program's ::1 at this port
                    raise
            return out
        except OSError:
            for x in out:
                stop(x)
            return []

    def in_tcp(self, c, target, port):
        try:
            up = self.inside(lambda: socket.create_connection((target, port), timeout=10))
            up.settimeout(None)
        except OSError:
            c.close()
            return
        pipe(c, up)


def info_pid(fd):
    """The jail's first process, from what bwrap writes to its --info-fd."""
    data = b""
    while True:
        chunk = os.read(fd, 4096)
        if not chunk:
            break
        data += chunk
        try:
            return json.loads(data)["child-pid"]
        except ValueError:
            continue
    raise RuntimeError("bwrap said nothing about its jail")


def probe(cfg):
    """Whether a jail of its own network can be set up here at all: bwrap, pasta, the namespaces."""
    ir, iw = os.pipe()
    br, bw = os.pipe()
    b = subprocess.Popen([cfg["bwrap"], *cfg["args"], "--unshare-net", "--info-fd", str(iw), "--block-fd", str(br), "--", "true"],
                         pass_fds=(iw, br), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    os.close(iw)
    os.close(br)
    try:
        pid = info_pid(ir)
        jail = Jail(pid, cfg["pasta"])
        os.write(bw, b"x")
        ok = b.wait(timeout=10) == 0
        jail.pasta.terminate()
        return ok
    except Exception as e:
        say(f"error {e}")
        b.kill()
        return False


def main():
    cfg = json.loads(sys.argv[1])
    if "bwrap" in cfg:
        sys.exit(0 if probe(cfg) else 1)
    pid = cfg["pid"]
    try:
        jail = Jail(pid, cfg["pasta"])
        own = set()
        for addr in nameservers():
            jail.relay_udp(addr, 53)
            jail.relay_tcp(addr, 53)
            own.add(53)
        for port in cfg.get("hostPorts", []):
            for addr in ("127.0.0.1", "::1"):
                try:
                    jail.relay_tcp(addr, port)
                except OSError:
                    pass
            own.add(port)
    except Exception as e:
        say(f"error {e}")
        sys.exit(1)
    say("ready")
    forwards = {}
    reserved = set(cfg.get("reserved", []))
    while alive(pid):
        now = {p: t for p, t in jail.listening().items() if p not in own}
        for p, t in now.items():
            # A bound on what one jail holds here: ports, and the threads waiting on them.
            if p not in forwards and len(forwards) < 64:
                forwards[p] = jail.forward_in(p, t, reserved)
        for p in [p for p in forwards if p not in now]:
            for s in forwards.pop(p):
                stop(s)
            say(f"closed {p}")
        time.sleep(0.25)
    jail.pasta.terminate()
    os._exit(0)


main()
`;

/** What attaching a jail's network takes. */
export interface NetTools {
  pasta: string;
  python: string;
}

/**
 * Whether a jail of its own network works here: bwrap with `args` (its other namespaces), pasta
 * attached, Python's setns. A machine offline right now passes (its jails get no network, as it
 * has none). null: cut off (a busy machine), which says nothing.
 */
export function probeNet(tools: NetTools, bwrap: string, args: string[]): boolean | null {
  const r = spawnSync(tools.python, ['-I', '-c', HELPER, JSON.stringify({ bwrap, args, pasta: tools.pasta })], { encoding: 'utf8', timeout: 15_000, env: { PATH: '/usr/bin:/bin' } });
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') return null;
  if (r.status !== 0) log.warn(`a jail with a network of its own doesn't work here: ${(r.stdout || r.error?.message || '').trim().slice(0, 300)}`);
  return r.status === 0;
}

interface Attached {
  /** The helper: it holds this machine's side of every port the jail listens on. */
  helper?: number;
  ports: Map<number, number>;
  events: EventEmitter;
  ended: boolean;
}
const attached = new WeakMap<ChildProcess, Attached>();

/**
 * Gives a jail started with --unshare-net --info-fd 3 --block-fd 4 its network, then lets its
 * command run. When that fails the command runs all the same, with no network but its own loopback:
 * a run that fails beats one in the open.
 */
export function attachNet(child: ChildProcess, tools: NetTools, hostPorts: number[], reserved: number[] = []) {
  const info = child.stdio[3] as Readable | null;
  const block = child.stdio[4] as Writable | null;
  const state: Attached = { ports: new Map(), events: new EventEmitter(), ended: false };
  attached.set(child, state);
  let helper: ChildProcess | null = null;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    block?.end('x');
  };
  const end = () => {
    state.ended = true;
    state.events.emit('change');
    clearTimeout(timer);
    helper?.kill();
    release();
  };
  child.once('exit', end);
  block?.on('error', () => {});
  const timer = setTimeout(() => {
    log.warn("the jail's network wasn't ready in time: its command runs without one");
    release();
  }, 15_000);
  let text = '';
  info?.on('data', (d: Buffer) => {
    if (helper || state.ended) return;
    text += d.toString('utf8');
    let pid: number;
    try {
      pid = Number(JSON.parse(text)['child-pid']);
    } catch {
      return;
    }
    helper = spawn(tools.python, ['-I', '-c', HELPER, JSON.stringify({ pid, pasta: tools.pasta, hostPorts, reserved })], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    state.helper = helper.pid;
    // Python gone since the probe, or out of processes: the command runs, without a network.
    helper.on('error', (e) => {
      log.warn(`the jail's network helper didn't start (${e.message}): its command runs without a network`);
      clearTimeout(timer);
      state.helper = undefined;
      release();
    });
    let out = '';
    helper.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8');
      let i = out.indexOf('\n');
      while (i >= 0) {
        const line = out.slice(0, i).trim();
        out = out.slice(i + 1);
        i = out.indexOf('\n');
        const [word, a, b] = line.split(' ');
        if (word === 'ready') {
          clearTimeout(timer);
          release();
        } else if (word === 'error') {
          clearTimeout(timer);
          log.warn(`the jail's network couldn't be set up (${line.slice(6)}): its command runs without one`);
          release();
        } else if (word === 'port') {
          state.ports.set(Number(a), Number(b));
          state.events.emit('change');
        } else if (word === 'closed') {
          state.ports.delete(Number(a));
          state.events.emit('change');
        }
      }
    });
    helper.stderr?.on('data', (c: Buffer) => log.debug(`jail network: ${c.toString('utf8').trim()}`));
    helper.on('exit', () => {
      if (!released) log.warn("the jail's network helper ended early: its command runs without a network");
      clearTimeout(timer);
      state.helper = undefined;
      release();
    });
  });
  info?.on('error', () => {});
  info?.on('end', () => {
    if (!helper) release();
  });
}

/** Whether `port` on this machine is where the helper forwards one of the jailed `child`'s own listeners. */
export const forwardedHere = (child: ChildProcess, port: number) => [...(attached.get(child)?.ports.values() ?? [])].includes(port);

/** The process that listens here for the jailed `child` (its network helper), when it has a network of its own. */
export const listenerFor = (child: ChildProcess): number | undefined => attached.get(child)?.helper;

/**
 * Where on this machine's loopback the jailed `child`'s `port` is: the same port unless that was
 * taken here. Waits up to `waitMs` for the helper to see the port listen; `port` for a child that
 * shares this machine's network.
 */
export async function hostPort(child: ChildProcess, port: number, waitMs = 10_000): Promise<number> {
  const s = attached.get(child);
  if (!s) return port;
  const end = Date.now() + waitMs;
  while (!s.ports.has(port) && !s.ended && Date.now() < end) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, Math.max(0, end - Date.now()));
      s.events.once('change', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
  return s.ports.get(port) ?? port;
}

/** Calls `fn` with the new port on this machine whenever the jailed `child`'s `port` comes out somewhere else (it closed and listened again while another program took the old one). */
export function onHostPort(child: ChildProcess, port: number, fn: (hostPort: number) => void) {
  const s = attached.get(child);
  if (!s) return;
  let last = s.ports.get(port);
  s.events.on('change', () => {
    const now = s.ports.get(port);
    if (now !== undefined && now !== last) fn(now);
    if (now !== undefined) last = now;
  });
}
