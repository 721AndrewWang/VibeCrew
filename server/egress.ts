// The egress proxy for an engine's jail (ADR 111 phase 2). The jail has no network of its own
// (--unshare-net); a trusted socat inside it forwards a loopback port to this proxy's Unix socket,
// and the engine (and every command it runs) is pointed at it with HTTPS_PROXY. The proxy only opens
// CONNECT tunnels, and only to the host:port pairs it was given (the model's API): anything else, a
// plain request, a malformed or endless one, is refused. It reads no traffic inside a tunnel.

import fs from 'node:fs';
import net from 'node:net';
import { logger } from './log';

const log = logger('egress');

/** A request line and headers longer than this is refused: no unbounded buffering. */
const MAX_HEAD = 8 * 1024;
/** A connection that hasn't sent its request by then is closed. */
const HEAD_TIMEOUT_MS = 10_000;

export interface EgressProxy {
  socketPath: string;
  close(): Promise<void>;
}

export interface EgressOptions {
  socketPath: string;
  /** Allowed `host:port` pairs, matched exactly (host case aside). */
  allow: string[];
  /** Told of each refused destination (for the log the user sees). */
  onRefuse?: (destination: string) => void;
}

/** A host name or IPv4/bracketed IPv6 address and a port, as CONNECT names them; null when it is anything else. */
export function parseAuthority(s: string): { host: string; port: number } | null {
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):(\d{1,5})$/.exec(s);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1].toLowerCase(), port };
}

export async function startEgressProxy(o: EgressOptions): Promise<EgressProxy> {
  const allowed = new Set(o.allow.map((a) => a.toLowerCase()));
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), HEAD_TIMEOUT_MS);
    const answer = (status: string) => {
      clearTimeout(timer);
      client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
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
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => {
          fs.rmSync(o.socketPath, { force: true });
          resolve();
        });
      }),
  };
}
