// The document preview routes: page count for a file in a project, then each page as a PNG.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CrewServer, startServer } from '../helpers/server';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'docs');
const canRender = (() => {
  try {
    execFileSync('which', ['soffice'], { stdio: 'ignore' });
    execFileSync('which', ['pdftoppm'], { stdio: 'ignore' });
    execFileSync('which', ['bwrap'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

let crew: CrewServer;
let projectId: string;

beforeAll(async () => {
  crew = await startServer();
  const b = await crew.api('GET', '/bootstrap');
  const project = b.projects[0];
  projectId = project.id;
  fs.mkdirSync(path.join(project.path, 'docs'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, 'two-pages-pdf.pdf'), path.join(project.path, 'docs', 'report.pdf'));
  fs.copyFileSync(path.join(FIXTURES, 'three-slides.pptx'), path.join(project.path, 'docs', 'deck.pptx'));
});
afterAll(() => crew?.stop());

const q = (p: string) => encodeURIComponent(p);

describe('document preview routes', () => {
  it('refuses a path outside the project', async () => {
    const r = await crew.api('GET', `/projects/${projectId}/doc-preview?path=${q('../../etc/passwd.pdf')}`);
    expect(r.status).toBe(400);
  });

  it('refuses a type it cannot preview', async () => {
    const r = await crew.api('GET', `/projects/${projectId}/doc-preview?path=${q('index.html')}`);
    expect(r.status).toBe(415);
  });

  it('refuses a page that is not a number, and a key that is not a key', async () => {
    expect((await fetch(`${crew.base}/api/doc-preview/${'a'.repeat(64)}/abc`, { headers: { 'x-crew-token': crew.token } })).status).toBe(400);
    expect((await fetch(`${crew.base}/api/doc-preview/..%2F..%2Fsettings.json/1`, { headers: { 'x-crew-token': crew.token } })).status).toBe(400);
  });

  it.skipIf(!canRender)('gives the page count and serves each page as a PNG', async () => {
    const info = await crew.api('GET', `/projects/${projectId}/doc-preview?path=${q('docs/deck.pptx')}`);
    expect(info.status).toBe(200);
    expect(info.pages).toBe(3);
    expect(info.key).toMatch(/^[a-f0-9]{64}$/);
    expect(info.truncated).toBe(false);
    const r = await fetch(`${crew.base}/api/doc-preview/${info.key}/2`, { headers: { 'x-crew-token': crew.token } });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await r.arrayBuffer()).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    // Cached under Crew's data folder, nothing written into the project.
    expect(fs.existsSync(path.join(crew.home, 'doc-previews', info.key, '2.png'))).toBe(true);
    const b = await crew.api('GET', '/bootstrap');
    expect(fs.readdirSync(path.join(b.projects[0].path, 'docs')).sort()).toEqual(['deck.pptx', 'report.pdf']);
  });

  it.skipIf(!canRender)('answers 404 for a page past the end', async () => {
    const info = await crew.api('GET', `/projects/${projectId}/doc-preview?path=${q('docs/report.pdf')}`);
    const r = await fetch(`${crew.base}/api/doc-preview/${info.key}/9`, { headers: { 'x-crew-token': crew.token } });
    expect(r.status).toBe(404);
  });
});

describe('a page attached to a message', () => {
  const send = async (attachment: Record<string, unknown>) => {
    const b = await crew.api('GET', '/bootstrap');
    const chatId = b.chats[0].id;
    const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'Shorten this page', attachments: [attachment] });
    expect(sent.status).toBe(200);
    const list = await crew.api('GET', `/chats/${chatId}/messages?limit=200`);
    return list.messages.find((m: any) => m.id === sent.id).attachments[0];
  };

  it.skipIf(!canRender)("carries that page's text, taken by the server, not what the client sent", async () => {
    const info = await crew.api('GET', `/projects/${projectId}/doc-preview?path=${q('docs/report.pdf')}`);
    const a = await send({ kind: 'docpage', id: 'a_1', path: 'docs/report.pdf', page: 2, pages: info.totalPages, key: info.key, text: 'FORGED' });
    expect(a).toMatchObject({ kind: 'docpage', path: 'docs/report.pdf', page: 2, pages: 2, key: info.key });
    expect(a.text).toContain('Page two text.');
    expect(a.text).not.toContain('FORGED');
  });

  it('carries no text for a key it does not know', async () => {
    const a = await send({ kind: 'docpage', id: 'a_2', path: 'x.pdf', page: 1, pages: 1, key: '../../settings.json', text: 'FORGED' });
    expect(a.text).toBeUndefined();
  });
});

describe('cells attached to a message', () => {
  const send = async (attachment: Record<string, unknown>) => {
    const b = await crew.api('GET', '/bootstrap');
    const sent = await crew.api('POST', `/chats/${b.chats[0].id}/messages`, { text: 'Why is rent so high?', attachments: [attachment] });
    expect(sent.status, JSON.stringify(attachment).slice(0, 200)).toBe(200);
    return sent.attachments ?? [];
  };

  it('are kept as the grid sent them, within the limits', async () => {
    const good = { kind: 'cells', id: 'a_1', path: 'budget.xlsx', sheet: 'Budget', range: 'B2:C3', rows: [['3400', 'x'.repeat(5000)]], extra: 'dropped' };
    const [a] = await send(good);
    expect(a).toEqual({ kind: 'cells', id: 'a_1', path: 'budget.xlsx', sheet: 'Budget', range: 'B2:C3', rows: [['3400', 'x'.repeat(500)]], cut: true });
  });

  it('are dropped rather than stored half-formed or failing the message', async () => {
    for (const odd of [
      { kind: 'cells', id: 'a_2', path: 'b.xlsx', sheet: 'S', range: 'B2:C3; x', rows: [] },
      { kind: 'cells', id: 'a_3', path: 'b.xlsx', sheet: 'S', range: 'B2', rows: { length: 1e9 } },
      { kind: 'cells', id: 'a_4', path: 'b.xlsx', range: 'B2', rows: [] },
    ]) {
      expect(await send(odd)).toEqual([]);
    }
  });
});

describe('an odd page attachment', () => {
  it('is dropped rather than stored half-formed or failing the message', async () => {
    const b = await crew.api('GET', '/bootstrap');
    const chatId = b.chats[0].id;
    for (const odd of [
      { kind: 'docpage', id: { toString: 1 }, path: { toString: 1 }, page: 1, pages: 1, key: 'a'.repeat(64) },
      { kind: 'docpage', id: 'a_9', page: 1, pages: 1, key: 'a'.repeat(64) },
    ]) {
      const sent = await crew.api('POST', `/chats/${chatId}/messages`, { text: 'Look at this', attachments: [odd] });
      expect(sent.status, JSON.stringify(odd)).toBe(200);
      expect(sent.attachments ?? []).toEqual([]);
    }
  });
});
