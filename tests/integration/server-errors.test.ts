// Errors the dev server prints are read out of its output (server/logErrors), kept per project and
// served to the Terminal tab; a restart starts the list again.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerError } from '../../shared/types';
import { type CrewServer, startServer, waitFor } from '../helpers/server';

let crew: CrewServer;
let projectId: string;

const SERVER = `import http from 'node:http';
import { load } from './lib.mjs';
const server = http.createServer((req, res) => {
  try {
    if (req.url === '/boom') load();
    res.end('ok');
  } catch (e) {
    console.error(e);
    res.statusCode = 500;
    res.end('error');
  }
});
server.listen(0, () => console.log('ready on http://localhost:' + server.address().port + '/'));
`;
const LIB = 'export function load() {\n  throw new TypeError("Cannot read properties of undefined (reading \'id\')");\n}\n';

const errors = async (): Promise<ServerError[]> => (await crew.api('GET', `/projects/${projectId}/dev/errors`)).errors;

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  projectId = b.projects[0].id;
  const dir = b.projects[0].path;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'api', private: true, scripts: { dev: 'node server.mjs' } }));
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.mjs'), SERVER);
  fs.writeFileSync(path.join(dir, 'lib.mjs'), LIB);
});
afterAll(async () => {
  await crew?.api('POST', `/projects/${projectId}/dev/stop`);
  crew?.stop();
});

describe('dev server errors', () => {
  it('are read out of its output, with where in the project they came from', async () => {
    await crew.api('POST', `/projects/${projectId}/dev/start`);
    const url = await waitFor(async () => (await crew.api('GET', `/projects/${projectId}/dev/logs`)).state.url, 20_000);
    expect(await errors()).toEqual([]);
    await fetch(`${url}boom`);
    await fetch(`${url}boom`);
    const [e, ...rest] = await waitFor(async () => {
      const list = await errors();
      return list.length && list[0].count === 2 ? list : null;
    }, 10_000);
    expect(rest).toEqual([]);
    expect(e.title).toBe("TypeError: Cannot read properties of undefined (reading 'id')");
    expect(e.frames?.[0]).toMatchObject({ file: 'lib.mjs', line: 2 });
  });

  it('start again with the dev server, and can be cleared', async () => {
    await crew.api('POST', `/projects/${projectId}/dev/restart`);
    expect(await errors()).toEqual([]);
    const url = await waitFor(async () => (await crew.api('GET', `/projects/${projectId}/dev/logs`)).state.url, 20_000);
    await fetch(`${url}boom`);
    await waitFor(async () => (await errors()).length === 1, 10_000);
    expect((await crew.api('DELETE', `/projects/${projectId}/dev/errors`)).status).toBe(200);
    expect(await errors()).toEqual([]);
  });
});

describe('the error list', () => {
  it('has a version that rises with each change, and clearing tells the page even with nothing to clear', async () => {
    const before = (await crew.api('GET', `/projects/${projectId}/dev/errors`)).version;
    expect(before).toBeGreaterThan(1_700_000_000_000);
    await crew.api('DELETE', `/projects/${projectId}/dev/errors`);
    const after = (await crew.api('GET', `/projects/${projectId}/dev/errors`)).version;
    expect(after).toBeGreaterThan(before);
  });

  it('is empty for a project whose dev server Crew never started', async () => {
    const other = (await crew.api('GET', '/bootstrap')).projects.find((p: { id: string }) => p.id !== projectId);
    if (!other) return;
    expect((await crew.api('GET', `/projects/${other.id}/dev/errors`)).errors).toEqual([]);
  });
});
