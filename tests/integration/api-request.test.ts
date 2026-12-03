// The API tab's requests go to the project's own dev server, and come back with what the server
// printed meanwhile (server/apiRequest). A dev server that names another place, or a port that is not
// its own (Crew's, say), gets no request.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CrewServer, startServer, waitFor } from '../helpers/server';

let crew: CrewServer;
let projectId: string;
let dir: string;

const SERVER = `import http from 'node:http';
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/boom') {
      console.error(new TypeError('no item'));
      res.statusCode = 500;
      return res.end('error');
    }
    if (req.url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.write('data: one\\n\\n');
    }
    if (req.url === '/redirect') {
      res.statusCode = 302;
      res.setHeader('Location', 'http://example.com/');
      return res.end();
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ method: req.method, url: req.url, body, debug: req.headers['x-debug'] ?? null, type: req.headers['content-type'] ?? null }));
  });
});
server.listen(0, () => console.log('ready on ' + (process.env.PRINT_URL || 'http://localhost:' + server.address().port + '/')));
`;

const send = (req: Record<string, unknown>) => crew.api('POST', `/projects/${projectId}/request`, req);

async function startDev(script: string) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'api', private: true, scripts: { dev: script } }));
  await crew.api('POST', `/projects/${projectId}/dev/restart`);
  return waitFor(async () => (await crew.api('GET', `/projects/${projectId}/dev/logs`)).state.url, 20_000);
}

beforeAll(async () => {
  crew = await startServer({ env: { CREW_REQUEST_TIMEOUT_MS: '1500' } });
  const b = await crew.api('GET', '/bootstrap');
  projectId = b.projects[0].id;
  dir = b.projects[0].path;
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.mjs'), SERVER);
});
afterAll(async () => {
  await crew?.api('POST', `/projects/${projectId}/dev/stop`);
  crew?.stop();
});

describe('requests to the dev server', () => {
  it('are refused while it is not running', async () => {
    const r = await send({ method: 'GET', path: '/' });
    expect(r.status).toBe(409);
  });

  it('go to it and bring back the response', async () => {
    await startDev('node server.mjs');
    const r = await send({ method: 'POST', path: '/api/items?x=1', headers: { 'X-Debug': 'yes' }, body: '{"a":1}' });
    expect(r.status).toBe(200);
    expect(r.response.status).toBe(200);
    // A JSON body sent with no Content-Type is sent as JSON: a server's JSON parser would skip it otherwise.
    expect(JSON.parse(r.response.body)).toEqual({ method: 'POST', url: '/api/items?x=1', body: '{"a":1}', debug: 'yes', type: 'application/json' });
    expect(r.response.headers).toContainEqual(['content-type', 'application/json']);
    expect(r.errors).toEqual([]);
  });

  it('bring back the errors the server printed while they ran', async () => {
    const r = await send({ method: 'GET', path: '/boom' });
    expect(r.response.status).toBe(500);
    expect(r.errors.map((e: { title: string }) => e.title)).toEqual(['TypeError: no item']);
  });

  it('keep what came of a response that never ends', async () => {
    const r = await send({ method: 'GET', path: '/stream' });
    expect(r.response.status).toBe(200);
    expect(r.response.body).toContain('data: one');
    expect(r.response.truncated).toBe(true);
  });

  it('keep the Content-Type given, and add none to a body that is not JSON', async () => {
    const given = await send({ method: 'POST', path: '/x', headers: { 'content-type': 'text/plain' }, body: '{"a":1}' });
    expect(JSON.parse(given.response.body).type).toBe('text/plain');
    const text = await send({ method: 'POST', path: '/x', body: 'name=x' });
    expect(JSON.parse(text.response.body).type).toBe('text/plain;charset=UTF-8');
  });

  it('do not follow a redirect elsewhere', async () => {
    const r = await send({ method: 'GET', path: '/redirect' });
    expect(r.response.status).toBe(302);
    expect(r.response.headers).toContainEqual(['location', 'http://example.com/']);
  });

  it('are refused when the dev server names a place off this machine', async () => {
    await startDev('PRINT_URL=http://example.com:80/ node server.mjs');
    expect((await send({ method: 'GET', path: '/' })).status).toBe(409);
  });

  it("are refused when the dev server shares Crew's port on another address and names Crew's", async () => {
    // Linux lets 127.0.0.2:P sit beside Crew's 127.0.0.1:P: a listener of the dev server's on the port is not enough.
    const crewPort = new URL(crew.base).port;
    const sharer = SERVER.replace('server.listen(0, ', `server.listen(${crewPort}, '127.0.0.2', `);
    fs.writeFileSync(path.join(dir, 'sharer.mjs'), sharer);
    await startDev(`PRINT_URL=http://127.0.0.1:${crewPort}/ node sharer.mjs`);
    const r = await send({ method: 'POST', path: '/api/settings/test-connection' });
    expect(r.status).toBe(409);
    expect(r.error).toMatch(/not the dev server/i);
  });

  it("are marked, so Crew's own API refuses one that reaches it however it got there", async () => {
    const r = await fetch(`${crew.base}/api/health`, { headers: { 'X-Crew-Dev-Request': '1' } });
    expect(r.status).toBe(403);
    expect((await fetch(`${crew.base}/api/health`)).status).toBe(200);
    // Not only the API: the page and its files too (the page's response sets the access cookie).
    const page = await fetch(`${crew.base}/`, { headers: { 'X-Crew-Dev-Request': '1' } });
    expect(page.status).toBe(403);
    expect(page.headers.get('set-cookie')).toBeNull();
  });

  it("are refused to a port that is not the dev server's own, such as Crew's", async () => {
    await startDev(`PRINT_URL=http://localhost:${new URL(crew.base).port}/ node server.mjs`);
    const r = await send({ method: 'GET', path: '/api/bootstrap' });
    expect(r.status).toBe(409);
    expect(r.error).toMatch(/not the dev server/i);
  });

  it('are refused, saying why, for a project with no dev server', async () => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'static', private: true }));
    const r = await send({ method: 'GET', path: '/' });
    expect(r.status).toBe(409);
    expect(r.error).toMatch(/no dev server/i);
  });
});
