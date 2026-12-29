// The update check's pure parts and its one request (server/update/releases.ts): what counts as a
// version, which releases are newer, and every way the request can fail without a false "up to date".
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pkg from '../../package.json' with { type: 'json' };
import { answerDueIn, compareVersions, DAY_MS, fetchReleases, HOUR_MS, parseVersion, readReleases, readSaved, releaseUrl } from '../../server/update/releases';

const APP_VERSION: string = pkg.version;
const rel = (tag: string, extra: Record<string, unknown> = {}) => ({ tag_name: tag, draft: false, prerelease: false, body: '', ...extra });

describe('parseVersion', () => {
  it('takes x.y.z with or without the v', () => {
    expect(parseVersion('v0.3.1')).toEqual([0, 3, 1]);
    expect(parseVersion('12.0.7')).toEqual([12, 0, 7]);
  });
  it('refuses everything else', () => {
    for (const t of ['v0.3', '0.3.1-beta', 'v1.2.3.4', ' 0.3.1', '0.3.1\n', 'v0.3.1<script>', 'latest', '', '1.2.999999', 123, null, undefined, {}]) expect(parseVersion(t), String(t)).toBeNull();
  });
});

describe('compareVersions', () => {
  it('compares numbers, not text', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('v1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.3.1', '0.3.2')).toBeLessThan(0);
  });
});

describe('readReleases', () => {
  it('finds the newest release whatever the order, and counts the ones ahead', () => {
    expect(readReleases([rel('v0.3.0'), rel('v0.4.0'), rel('v0.3.1'), rel('v0.2.0')], '0.3.0')).toEqual({ latest: '0.4.0', behind: 2, security: false });
  });
  it('says so when this version is the newest, or ahead of every release', () => {
    expect(readReleases([rel('v0.3.1'), rel('v0.3.0')], '0.3.1')).toEqual({ latest: '0.3.1', behind: 0, security: false });
    expect(readReleases([rel('v0.3.1')], '0.4.0')).toEqual({ latest: '0.3.1', behind: 0, security: false });
  });
  it('leaves out drafts, prereleases and tags that are not versions', () => {
    // The release workflow tags with a v: a bare 5.0.0 is not one of its releases, and its page would not be where the link points.
    const list = [rel('v9.0.0', { draft: true }), rel('v8.0.0', { prerelease: true }), rel('nightly'), rel('v7.0.0-rc1'), null, 'v6.0.0', { tag_name: 5 }, rel('5.0.0'), rel('v0.3.2')];
    expect(readReleases(list, '0.3.1')).toEqual({ latest: '0.3.2', behind: 1, security: false });
  });
  it('flags security fixes in any newer release, from its Security heading only', () => {
    const fixes = '### Fixed\n\n- A thing.\n\n### Security\n\n- Updated ws.';
    expect(readReleases([rel('v0.3.2'), rel('v0.3.1', { body: fixes })], '0.3.0').security).toBe(true);
    // The fix is in the version already running.
    expect(readReleases([rel('v0.3.2'), rel('v0.3.1', { body: fixes })], '0.3.1').security).toBe(false);
    // Prose that mentions the word is not the heading.
    expect(readReleases([rel('v0.3.2', { body: '### Changed\n\n- Reworded the Security notes.\nSecurity is nice.' })], '0.3.1').security).toBe(false);
    expect(readReleases([rel('v0.3.2', { body: 42 })], '0.3.1').security).toBe(false);
    // GitHub sends release notes with CRLF line ends.
    expect(readReleases([rel('v0.3.2', { body: '### Fixed\r\n\r\n- A thing.\r\n\r\n### Security\r\n\r\n- Updated ws.\r\n' })], '0.3.1').security).toBe(true);
  });
  it('reads an empty list as no release at all', () => {
    expect(readReleases([], '0.3.1')).toEqual({ latest: null, behind: 0, security: false });
  });
  it('refuses an answer that is not a list, or a version of its own it cannot read', () => {
    for (const bad of [{ message: 'API rate limit exceeded' }, null, 'v9.9.9', 7]) expect(() => readReleases(bad, '0.3.1'), JSON.stringify(bad)).toThrow(/not a list/);
    expect(() => readReleases([rel('v9.9.9')], 'dev')).toThrow(/version/);
  });
});

describe('releaseUrl', () => {
  it('is built from the version, never taken from the answer', () => {
    expect(releaseUrl('0.4.0')).toBe('https://github.com/721AndrewWang/VibeCrew/releases/tag/v0.4.0');
  });
});

describe('answerDueIn', () => {
  const now = 1_800_000_000_000;
  it('is due at once without an answer for this version', () => {
    expect(answerDueIn(null, now, '0.3.1')).toBe(0);
    expect(answerDueIn({ checkedAt: now - HOUR_MS, for: '0.3.0' }, now, '0.3.1')).toBe(0);
  });
  it('waits out the rest of the day after an answer, and no longer', () => {
    expect(answerDueIn({ checkedAt: now, for: '0.3.1' }, now, '0.3.1')).toBe(DAY_MS);
    expect(answerDueIn({ checkedAt: now - HOUR_MS, for: '0.3.1' }, now, '0.3.1')).toBe(DAY_MS - HOUR_MS);
    expect(answerDueIn({ checkedAt: now - DAY_MS, for: '0.3.1' }, now, '0.3.1')).toBe(0);
    expect(answerDueIn({ checkedAt: now - 9 * DAY_MS, for: '0.3.1' }, now, '0.3.1')).toBe(0);
  });
  it('does not trust an answer dated in the future', () => {
    expect(answerDueIn({ checkedAt: now + 1, for: '0.3.1' }, now, '0.3.1')).toBe(0);
    expect(answerDueIn({ checkedAt: now + 5 * DAY_MS, for: '0.3.1' }, now, '0.3.1')).toBe(0);
  });
});

describe('readSaved', () => {
  const now = 1_800_000_000_000;
  const good = { latest: '0.4.0', behind: 2, security: true, checkedAt: now - HOUR_MS, for: '0.3.1' };
  const text = (o: unknown) => JSON.stringify(o);
  it('takes an answer whose parts agree', () => {
    expect(readSaved(text(good), now)).toEqual(good);
    expect(readSaved(text({ ...good, latest: '0.3.1', behind: 0, security: false }), now)).toEqual({ ...good, latest: '0.3.1', behind: 0, security: false });
    // Ahead of every release, and no release at all.
    expect(readSaved(text({ ...good, latest: '0.3.0', behind: 0, security: false }), now)).not.toBeNull();
    expect(readSaved(text({ ...good, latest: null, behind: 0, security: false }), now)).not.toBeNull();
    // A check has failed since the answer: kept, so that a restart does not forget it.
    expect(readSaved(text({ ...good, failedSince: true }), now)).toEqual({ ...good, failedSince: true });
    expect(readSaved(text({ ...good, failedSince: false }), now)).toEqual(good);
    // Whatever else the file holds is dropped.
    expect(readSaved(text({ ...good, url: 'https://evil.example', error: '<b>x</b>' }), now)).toEqual(good);
  });
  it('refuses one that is damaged, misshapen or cannot all be true', () => {
    const bad: unknown[] = [
      { ...good, latest: null },
      { ...good, latest: 'v0.4.0' },
      { ...good, latest: '0.4.0-beta' },
      { ...good, latest: '0.3.0' },
      { ...good, behind: 0 },
      { ...good, latest: '0.3.1', behind: 0 },
      { ...good, behind: -1 },
      { ...good, behind: 1.5 },
      { ...good, behind: '2' },
      { ...good, security: 'yes' },
      { ...good, checkedAt: now + 1 },
      { ...good, checkedAt: 0 },
      { ...good, checkedAt: '2027' },
      { ...good, for: 'v0.3.1' },
      { ...good, for: 'dev' },
      { ...good, failedSince: 'no' },
      [good],
      null,
      7,
    ];
    for (const [i, b] of bad.entries()) expect(readSaved(text(b), now), `#${i}`).toBeNull();
    expect(readSaved('{"latest":', now)).toBeNull();
    expect(readSaved('', now)).toBeNull();
  });
});

describe('fetchReleases', () => {
  const servers: http.Server[] = [];
  const serve = async (handler: http.RequestListener) => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url || '');
      handler(req, res);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases`, hits, server };
  };
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  });
  const json = (res: http.ServerResponse, data: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));

  it('returns the parsed list, asking as a plain client that names no version', async () => {
    let headers: http.IncomingHttpHeaders = {};
    const s = await serve((req, res) => {
      headers = req.headers;
      json(res, [rel('v0.3.2')]);
    });
    expect(await fetchReleases(s.url)).toEqual([rel('v0.3.2')]);
    expect(headers['user-agent']).toBe('Crew');
    expect(headers.accept).toBe('application/vnd.github+json');
    expect(JSON.stringify(headers)).not.toContain(APP_VERSION);
  });
  it('fails on a refusal or a rate limit, with the status', async () => {
    for (const status of [403, 429, 404, 500]) {
      const s = await serve((_req, res) => json(res, { message: 'no' }, status));
      await expect(fetchReleases(s.url), String(status)).rejects.toThrow(new RegExp(`HTTP ${status}`));
    }
  });
  it('fails on a body cut short', async () => {
    const s = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '5000' });
      res.write('[{"tag_name":"v9.');
      res.socket?.destroy();
    });
    await expect(fetchReleases(s.url)).rejects.toThrow();
  });
  it('fails on a whole body that is not JSON', async () => {
    const s = await serve((_req, res) => res.writeHead(200).end('<html>captive portal</html>'));
    await expect(fetchReleases(s.url)).rejects.toThrow(/JSON/);
  });
  it('fails when no answer comes in time, headers or body', async () => {
    const silent = await serve(() => {});
    await expect(fetchReleases(silent.url, { timeoutMs: 300 })).rejects.toThrow('no answer in time');
    const stalls = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('[');
    });
    await expect(fetchReleases(stalls.url, { timeoutMs: 300 })).rejects.toThrow('no answer in time');
  });
  it('fails on a body larger than a release list can be', async () => {
    const s = await serve((_req, res) => res.writeHead(200).end(JSON.stringify([rel('v9.9.9', { body: 'x'.repeat(17 * 1024 * 1024) })])));
    await expect(fetchReleases(s.url)).rejects.toThrow(/large/);
  });
  it('follows a redirect on the same site (a renamed repository)', async () => {
    const s = await serve((req, res) => {
      if (req.url === '/releases') res.writeHead(301, { location: '/repositories/1/releases' }).end();
      else json(res, [rel('v0.3.2')]);
    });
    expect(await fetchReleases(s.url)).toEqual([rel('v0.3.2')]);
    expect(s.hits).toEqual(['/releases', '/repositories/1/releases']);
  });
  it('refuses a redirect to another site without going there', async () => {
    const other = await serve((_req, res) => json(res, [rel('v9.9.9')]));
    const s = await serve((_req, res) => res.writeHead(302, { location: other.url }).end());
    await expect(fetchReleases(s.url)).rejects.toThrow(/redirect/i);
    expect(other.hits).toEqual([]);
  });
  it('gives up on a redirect loop', async () => {
    const s = await serve((_req, res) => res.writeHead(302, { location: '/releases' }).end());
    await expect(fetchReleases(s.url)).rejects.toThrow(/redirect/i);
    expect(s.hits.length).toBeLessThanOrEqual(4);
  });
  it('asks only over https, except on this machine', async () => {
    await expect(fetchReleases('http://example.invalid/releases')).rejects.toThrow(/https/);
    await expect(fetchReleases('ftp://127.0.0.1/releases')).rejects.toThrow(/https/);
    await expect(fetchReleases('not a url')).rejects.toThrow();
  });
});

describe('fetchReleases through a proxy', () => {
  const VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
  let kept: Record<string, string | undefined> = {};
  const open: { server: net.Server; sockets: net.Socket[] }[] = [];
  const pending = Symbol('pending');
  /** The error a request ends with, or `pending` when it has not ended after `ms`. */
  const outcome = (p: Promise<unknown>, ms: number) =>
    Promise.race([
      p.then(
        () => 'answered',
        (e: unknown) => e,
      ),
      new Promise((r) => setTimeout(() => r(pending), ms)),
    ]);
  /** A proxy that takes CONNECT and does `then` with the socket. */
  const proxy = async (then: (s: net.Socket) => void) => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => {
      sockets.push(s);
      s.on('error', () => {});
      s.once('data', () => then(s));
    });
    open.push({ server, sockets });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  beforeEach(() => {
    kept = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
    for (const k of VARS) delete process.env[k];
  });
  afterEach(async () => {
    for (const k of VARS) {
      if (kept[k] === undefined) delete process.env[k];
      else process.env[k] = kept[k];
    }
    for (const { server, sockets } of open.splice(0)) {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  });

  it('gives up in time when the proxy opens the tunnel and nothing comes through it', async () => {
    process.env.HTTPS_PROXY = await proxy((s) => s.write('HTTP/1.1 200 Connection Established\r\n\r\n'));
    const out = await outcome(fetchReleases('https://releases.invalid/list', { timeoutMs: 400 }), 3000);
    expect(out).not.toBe(pending);
    expect((out as Error).message).toBe('no answer in time');
  });
  it('gives up in time when the proxy takes the request and never answers it', async () => {
    process.env.HTTPS_PROXY = await proxy(() => {});
    const out = await outcome(fetchReleases('https://releases.invalid/list', { timeoutMs: 400 }), 3000);
    expect(out).not.toBe(pending);
    expect((out as Error).message).toBe('no answer in time');
  });
  it('fails in words of its own when the proxy refuses, or is not there', async () => {
    process.env.HTTPS_PROXY = await proxy((s) => s.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
    expect(((await outcome(fetchReleases('https://releases.invalid/list'), 3000)) as Error).message).toBe("couldn't reach the release list");
    // A proxy that hangs up on every connection, as one that is shutting down does.
    process.env.HTTPS_PROXY = await proxy((sock) => sock.destroy());
    expect(((await outcome(fetchReleases('https://releases.invalid/list'), 3000)) as Error).message).toBe("couldn't reach the release list");
  });
});

describe('what a failed request says', () => {
  it('is one of a few fixed sentences: nothing the other side chose', async () => {
    const other = http.createServer((_q, r) => r.end('[]'));
    const first = http.createServer((_q, r) => r.writeHead(302, { location: `http://localhost:${(other.address() as AddressInfo).port}/<b>evil</b>` }).end());
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => first.listen(0, '127.0.0.1', r));
    try {
      const e = (await fetchReleases(`http://127.0.0.1:${(first.address() as AddressInfo).port}/releases`).catch((x) => x)) as Error;
      expect(e.message).toBe('a redirect to another site was refused');
      // A server that hangs up without answering.
      const rude = net.createServer((sock) => sock.destroy());
      await new Promise<void>((r) => rude.listen(0, '127.0.0.1', r));
      try {
        expect(((await fetchReleases(`http://127.0.0.1:${(rude.address() as AddressInfo).port}/releases`).catch((x) => x)) as Error).message).toBe("couldn't reach the release list");
      } finally {
        await new Promise((r) => rude.close(r));
      }
    } finally {
      first.closeAllConnections();
      await new Promise((r) => first.close(r));
      if (other.listening) await new Promise((r) => other.close(r));
    }
  });
});
