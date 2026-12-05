import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type EgressProxy, egressSocketPath, startEgressProxy } from '../../server/egress';

// ADR 111 phase 2: an engine's jail has no network of its own; it reaches the hosts it may (the
// model's API) through Crew's egress proxy on a Unix socket, which opens CONNECT tunnels only to
// allowed host:port pairs and refuses everything else.

let target: http.Server;
let targetPort = 0;
let proxy: EgressProxy;
let sock = '';
const refused: string[] = [];

beforeAll(async () => {
  target = http.createServer((_req, res) => res.end('hello from target'));
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  targetPort = (target.address() as net.AddressInfo).port;
  sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-egress-')), 'egress.sock');
  proxy = await startEgressProxy({ socketPath: sock, allow: [`127.0.0.1:${targetPort}`], onRefuse: (to) => refused.push(to) });
});
afterAll(async () => {
  await proxy?.close();
  target?.close();
});

/** Sends raw bytes to the proxy and returns what it answers until it closes, or until `until` is seen. */
function ask(raw: string | Buffer, until?: RegExp): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock);
    let got = '';
    c.on('data', (d) => {
      got += d;
      if (until?.test(got)) {
        c.destroy();
        resolve(got);
      }
    });
    c.on('end', () => resolve(got));
    c.on('close', () => resolve(got));
    c.on('error', reject);
    c.write(raw);
  });
}

describe('the egress proxy', () => {
  it('opens a tunnel to an allowed host:port', async () => {
    const got = await ask(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`, /hello from target/);
    expect(got).toMatch(/^HTTP\/1\.1 200/);
    expect(got).toContain('hello from target');
  });

  it('refuses a host or port that is not allowed, and says where it was going', async () => {
    const got = await ask(`CONNECT 127.0.0.1:${targetPort + 1} HTTP/1.1\r\n\r\n`);
    expect(got).toMatch(/^HTTP\/1\.1 403/);
    expect(refused).toContain(`127.0.0.1:${targetPort + 1}`);
    expect(await ask('CONNECT example.com:443 HTTP/1.1\r\n\r\n')).toMatch(/^HTTP\/1\.1 403/);
  });

  it('only tunnels: a plain request is refused, a malformed one too', async () => {
    expect(await ask(`GET http://127.0.0.1:${targetPort}/ HTTP/1.1\r\nHost: x\r\n\r\n`)).toMatch(/^HTTP\/1\.1 405/);
    expect(await ask('CONNECT nonsense HTTP/1.1\r\n\r\n')).toMatch(/^HTTP\/1\.1 400/);
  });

  it('closes a connection whose request never ends (no unbounded buffering)', async () => {
    const got = await ask(Buffer.alloc(20_000, 'a'));
    expect(got === '' || /^HTTP\/1\.1 431/.test(got)).toBe(true);
  });

  it('matches allowed hosts exactly, case aside: no suffix tricks', async () => {
    const p2 = await startEgressProxy({ socketPath: `${sock}2`, allow: ['api.openai.com:443'] });
    try {
      const at = (raw: string) =>
        new Promise<string>((resolve) => {
          const c = net.connect(`${sock}2`);
          let got = '';
          c.on('data', (d) => {
            got += d;
            c.destroy();
            resolve(got);
          });
          c.on('close', () => resolve(got));
          c.write(raw);
        });
      expect(await at('CONNECT api.openai.com.evil.example:443 HTTP/1.1\r\n\r\n')).toMatch(/403/);
      expect(await at('CONNECT evil.example#api.openai.com:443 HTTP/1.1\r\n\r\n')).toMatch(/40[03]/);
      expect(await at('CONNECT api.openai.com:80 HTTP/1.1\r\n\r\n')).toMatch(/403/);
    } finally {
      await p2.close();
    }
  });

  it("holds a bounded number of connections and closes an idle tunnel: a jailed command can't use up Crew's file descriptors", async () => {
    const p3 = await startEgressProxy({ socketPath: `${sock}3`, allow: [`127.0.0.1:${targetPort}`], maxConnections: 3, idleMs: 200 });
    const open: net.Socket[] = [];
    try {
      for (let i = 0; i < 3; i++) open.push(net.connect(`${sock}3`));
      await new Promise((r) => setTimeout(r, 50));
      // The fourth, over the cap, is refused at once.
      const fourth = await new Promise<string>((resolve) => {
        const c = net.connect(`${sock}3`);
        let got = '';
        c.on('data', (d) => (got += d));
        c.on('close', () => resolve(got));
      });
      expect(fourth).toMatch(/^HTTP\/1\.1 503/);
      for (const c of open) c.destroy();
      await new Promise((r) => setTimeout(r, 50));
      // A tunnel that goes quiet is closed after idleMs.
      const closedAfter = await new Promise<number>((resolve) => {
        const started = Date.now();
        const c = net.connect(`${sock}3`);
        // Read what arrives (the 200), or a paused socket never sees the far end close.
        c.resume();
        c.on('close', () => resolve(Date.now() - started));
        c.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\n\r\n`);
      });
      expect(closedAfter).toBeGreaterThanOrEqual(150);
      expect(closedAfter).toBeLessThan(2000);
    } finally {
      for (const c of open) c.destroy();
      await p3.close();
    }
  });

  it('closes a refused connection even when the other side never does: a refusal holds no descriptor', async () => {
    const p4 = await startEgressProxy({ socketPath: `${sock}4`, allow: [], maxConnections: 1 });
    const clients: net.Socket[] = [];
    // A client that keeps its end open for ever (allowHalfOpen, never ends).
    const stubborn = (raw?: string) => {
      const c = net.connect({ path: `${sock}4`, allowHalfOpen: true });
      c.on('error', () => {});
      c.resume();
      if (raw) c.write(raw);
      clients.push(c);
    };
    try {
      stubborn();
      await new Promise((r) => setTimeout(r, 50));
      // Over the cap, and refused for where it goes: Crew lets go of both within a moment though they never close.
      stubborn();
      stubborn('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
      await new Promise((r) => setTimeout(r, 50));
      expect(p4.connections()).toBeGreaterThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 1500));
      // Only the first, still waiting to send its request, is held.
      expect(p4.connections()).toBe(1);
    } finally {
      for (const c of clients) c.destroy();
      await p4.close();
    }
  });

  it('says plainly when its socket path is too long for a Unix socket, and offers a short one', async () => {
    const long = path.join(os.tmpdir(), 'x'.repeat(120), 'egress.sock');
    await expect(startEgressProxy({ socketPath: long, allow: [] })).rejects.toThrow(/too long/);
    const short = egressSocketPath();
    expect(Buffer.byteLength(short)).toBeLessThan(100);
    const p5 = await startEgressProxy({ socketPath: short, allow: [] });
    expect((fs.statSync(path.dirname(short)).mode & 0o777).toString(8)).toBe('700');
    await p5.close();
  });
});
