// The egress proxy for an engine's jail (ADR 111 phase 2). The jail has no network of its own
// (--unshare-net); a trusted socat inside it forwards a loopback port to this proxy's Unix socket,
// and the engine (and every command it runs) is pointed at it with HTTPS_PROXY. The proxy only opens
// CONNECT tunnels, and only to the host:port pairs it was given (the model's API): anything else, a
// plain request, a malformed or endless one, is refused. It reads no traffic inside a tunnel.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { logger } from './log';

const log = logger('egress');

/** A request line and headers longer than this is refused: no unbounded buffering. */
const MAX_HEAD = 8 * 1024;
/** A connection that hasn't sent its request by then is closed. */
const HEAD_TIMEOUT_MS = 10_000;
/** At most this many connections at once (each holds a file descriptor or two of Crew's own). */
const MAX_CONNECTIONS = 64;
/** A tunnel with nothing in either direction for this long is closed. */
const IDLE_MS = 5 * 60_000;
/** How long a refused connection may stay to read its answer before it is closed for it. */
const REFUSE_LINGER_MS = 1000;

export interface EgressProxy {
  socketPath: string;
  /** Connections from the jail it holds now (each a file descriptor of Crew's), refused ones included. */
  connections(): number;
  close(): Promise<void>;
}

export interface EgressOptions {
  socketPath: string;
  /** Allowed `host:port` pairs, matched exactly (host case aside). */
  allow: string[];
  /** Told of each refused destination (for the log the user sees). */
  onRefuse?: (destination: string) => void;
  maxConnections?: number;
  idleMs?: number;
}

/** A host name or IPv4/bracketed IPv6 address and a port, as CONNECT names them; null when it is anything else. */
export function parseAuthority(s: string): { host: string; port: number } | null {
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):(\d{1,5})$/.exec(s);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1].toLowerCase(), port };
}

/** A Unix socket's path can hold about 108 bytes; past that, listen fails with a bare EINVAL. */
const MAX_SOCKET_PATH = 100;

/**
 * A short path for an egress socket: a folder of its own (0700) in the temp folder, so a long state
 * folder (under a long home or project path) can't make the socket's path too long. The jail binds it
 * back over its private /tmp.
 */
export function egressSocketPath(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-egress-')), 's.sock');
}

export async function startEgressProxy(o: EgressOptions): Promise<EgressProxy> {
  if (Buffer.byteLength(o.socketPath) > MAX_SOCKET_PATH)
    throw new Error(`The egress socket's path is too long for a Unix socket (${Buffer.byteLength(o.socketPath)} bytes, at most ${MAX_SOCKET_PATH}): use egressSocketPath()`);
  const allowed = new Set(o.allow.map((a) => a.toLowerCase()));
  const sockets = new Set<net.Socket>();
  /** The jail's side of each connection, while Crew holds it. */
  const held = new Set<net.Socket>();
  const max = o.maxConnections ?? MAX_CONNECTIONS;
  const idleMs = o.idleMs ?? IDLE_MS;
  let clients = 0;
  const server = net.createServer((client) => {
    client.on('error', () => {});
    held.add(client);
    client.on('close', () => held.delete(client));
    /** Answers and closes: the descriptor goes even if the other side never closes its end. */
    const refuse = (status: string) => {
      client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      setTimeout(() => client.destroy(), REFUSE_LINGER_MS).unref();
    };
    // Over the cap: refused at once, so slow or idle connections can't use up Crew's file descriptors.
    if (clients >= max) {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      refuse('503 Service Unavailable');
      return;
    }
    clients++;
    sockets.add(client);
    client.on('close', () => {
      clients--;
      sockets.delete(client);
    });
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), HEAD_TIMEOUT_MS);
    const answer = (status: string) => {
      clearTimeout(timer);
      refuse(status);
    };
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > MAX_HEAD) {
          client.off('data', onData);
          answer('431 Request Header Fields Too Large');
        }
        return;
      }
      client.off('data', onData);
      clearTimeout(timer);
      const rest = head.subarray(end + 4);
      const [method, authority] = head.subarray(0, end).toString('latin1').split('\r\n')[0].split(' ');
      if (method !== 'CONNECT') return answer('405 Method Not Allowed');
      const to = parseAuthority(authority ?? '');
      if (!to) return answer('400 Bad Request');
      const destination = `${to.host}:${to.port}`;
      if (!allowed.has(destination)) {
        o.onRefuse?.(destination);
        log.info(`refused a connection to ${destination}`);
        return answer('403 Forbidden');
      }
      const host = to.host.startsWith('[') ? to.host.slice(1, -1) : to.host;
      const upstream = net.connect(to.port, host);
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.once('connect', () => {
        // Quiet for too long in both directions: the tunnel goes.
        for (const side of [client, upstream]) {
          side.setTimeout(idleMs);
          side.on('timeout', () => {
            client.destroy();
            upstream.destroy();
          });
        }
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => {
        if (!client.destroyed && client.bytesWritten === 0) answer('502 Bad Gateway');
        else client.destroy();
      });
      client.on('close', () => upstream.destroy());
    };
    client.on('data', onData);
  });
  fs.rmSync(o.socketPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.socketPath, () => resolve());
  });
  // Only this user may connect: the socket goes into the jail, nowhere else.
  fs.chmodSync(o.socketPath, 0o600);
  return {
    socketPath: o.socketPath,
    connections: () => held.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => {
          fs.rmSync(o.socketPath, { force: true });
          // The folder egressSocketPath() made for it goes too, once nothing else is in it.
          const dir = path.dirname(o.socketPath);
          if (path.basename(dir).startsWith('crew-egress-')) {
            try {
              fs.rmdirSync(dir);
            } catch {
              /* not empty: another socket lives there */
            }
          }
          resolve();
        });
      }),
  };
}
