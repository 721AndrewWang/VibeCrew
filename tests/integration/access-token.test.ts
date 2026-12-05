// Crew's API takes no request without the access token, from this machine either: a loopback
// connection says nothing about who asks (the project's code may reach it through a local proxy or
// any other relay the agent fence can't see past). The desktop app sends the token as a header, a
// browser gets it as a cookie from the ?token= link.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { type CrewServer, startServer } from '../helpers/server';

let crew: CrewServer;
beforeAll(async () => {
  crew = await startServer();
});
afterAll(() => crew?.stop());

const wsStatus = (headers: Record<string, string>) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(`${crew.base.replace('http', 'ws')}/ws`, { headers });
    ws.on('open', () => {
      ws.close();
      resolve(101);
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => resolve(0));
  });

describe("Crew's access token", () => {
  it('is needed for the API and the page from this machine too; only the health probe goes without', async () => {
    expect((await fetch(`${crew.base}/api/bootstrap`)).status).toBe(401);
    expect((await fetch(`${crew.base}/api/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"maxHops":27}' })).status).toBe(401);
    expect((await fetch(`${crew.base}/api/health`)).status).toBe(200);
    const page = await fetch(`${crew.base}/`, { redirect: 'manual' });
    expect(page.status).toBe(401);
    expect(page.headers.get('set-cookie')).toBeNull();
    expect((await fetch(`${crew.base}/api/bootstrap`, { headers: { 'x-crew-token': crew.token } })).status).toBe(200);
    expect((await fetch(`${crew.base}/api/bootstrap`, { headers: { 'x-crew-token': `${crew.token}x` } })).status).toBe(401);
  });

  it('comes as a cookie from the ?token= link, which then works on its own', async () => {
    const link = await fetch(`${crew.base}/?token=${encodeURIComponent(crew.token)}`, { redirect: 'manual' });
    expect(link.status).toBe(302);
    expect(link.headers.get('location')).toBe('/');
    const cookie = (link.headers.get('set-cookie') ?? '').split(';')[0];
    expect(cookie).toBe(`vc_token=${encodeURIComponent(crew.token)}`);
    expect((await fetch(`${crew.base}/api/bootstrap`, { headers: { cookie } })).status).toBe(200);
  });

  it("still works when the browser holds another Crew's cookie (another port, an older token), and replaces it", async () => {
    // Cookies don't keep ports apart: a Crew on another port of localhost, or this one before its token changed, left its own.
    const stale = 'vc_token=some-other-crews-token';
    const link = await fetch(`${crew.base}/?token=${encodeURIComponent(crew.token)}`, { redirect: 'manual', headers: { cookie: stale } });
    expect(link.status).toBe(302);
    expect((link.headers.get('set-cookie') ?? '').split(';')[0]).toBe(`vc_token=${encodeURIComponent(crew.token)}`);
    // A wrong link with a right cookie is no link: the cookie still works, and nothing is set.
    const cookie = `vc_token=${encodeURIComponent(crew.token)}`;
    const wrong = await fetch(`${crew.base}/?token=nope`, { redirect: 'manual', headers: { cookie, 'sec-fetch-site': 'none' } });
    expect(wrong.status).toBe(200);
    expect(wrong.headers.get('set-cookie')).toBeNull();
    // A header outranks a stale cookie as before.
    expect((await fetch(`${crew.base}/api/bootstrap`, { headers: { cookie: stale, 'x-crew-token': crew.token } })).status).toBe(200);
  });

  it('is needed for the WebSocket too', async () => {
    expect(await wsStatus({})).toBe(401);
    expect(await wsStatus({ 'x-crew-token': crew.token })).toBe(101);
  });

  it("won't run a project's file as a page of Crew's, nor take the cookie from another port's page", async () => {
    const b = await crew.api('GET', '/bootstrap');
    fs.writeFileSync(`${b.projects[0].path}/x.html`, '<script>fetch("/api/settings")</script>');
    const raw = await fetch(`${crew.base}/api/projects/${b.projects[0].id}/raw?path=x.html`, { headers: { 'x-crew-token': crew.token } });
    expect(raw.headers.get('content-security-policy')).toBe('sandbox');
    expect(raw.headers.get('x-content-type-options')).toBe('nosniff');
    const cookie = `vc_token=${encodeURIComponent(crew.token)}`;
    expect((await fetch(`${crew.base}/api/bootstrap`, { headers: { cookie, 'sec-fetch-site': 'same-site' } })).status).toBe(401);
    expect((await fetch(`${crew.base}/api/bootstrap`, { headers: { cookie, 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
  });
});
