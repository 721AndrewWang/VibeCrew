import fs from 'node:fs';
import path from 'node:path';
import { allowServerError, expect, openChat, test } from './fixtures';

// Errors in the dev server's output: a badge on the Terminal tab, a list beside the output, the
// project's lines to open, and an error to attach to a message (server/logErrors).

const SHOTS = process.env.CREW_SHOTS;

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

test('dev server errors show beside the output, open where they happened, and attach to a message', async ({ page, crew }) => {
  // The preview answers its "dev server hasn't started yet" page (a 503 by design) while the dev server starts.
  allowServerError(page, /^http:\/\/127\.0\.0\.1:\d+\/$/, ['x-crew-preview', 'dev-server-not-started']);
  const b = await crew.api('GET', '/bootstrap');
  const project = b.projects[0];
  const chatId = b.chats[0].id;
  fs.writeFileSync(path.join(project.path, 'package.json'), JSON.stringify({ name: 'api', private: true, scripts: { dev: 'node server.mjs' } }));
  fs.mkdirSync(path.join(project.path, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(project.path, 'server.mjs'), SERVER);
  fs.writeFileSync(path.join(project.path, 'lib.mjs'), "export function load() {\n  throw new TypeError('no user');\n}\n");
  await crew.api('POST', `/projects/${project.id}/dev/start`);
  let url = '';
  await expect.poll(async () => (url = (await crew.api('GET', `/projects/${project.id}/dev/logs`)).state.url || ''), { timeout: 20_000 }).toMatch(/^http/);

  await openChat(page, crew, chatId);
  await page.locator('.comp-tab', { hasText: 'Terminal' }).click();
  await fetch(`${url}boom`);
  await expect(page.locator('.comp-tab', { hasText: 'Terminal' }).locator('.tab-badge')).toHaveText('1', { timeout: 10_000 });
  await fetch(`${url}boom`);

  await page.getByRole('button', { name: /^Errors/ }).click();
  const item = page.locator('.srv-error');
  await expect(item).toHaveCount(1);
  await expect(item.locator('.srv-title')).toHaveText('TypeError: no user');
  await expect(item.locator('.srv-count')).toHaveText('×2', { timeout: 10_000 });
  await item.locator('.srv-head').click();
  await expect(item.locator('.srv-text')).toContainText('at load');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'server-errors.png') });

  await item.getByRole('button', { name: 'Attach to message' }).click();
  await expect(page.locator('.composer .att-chip.att-server_error')).toHaveText('TypeError: no user');

  await item.locator('.t-frame', { hasText: 'lib.mjs:2' }).click();
  await expect(page.locator('.comp-tab.on')).toHaveText('Files');
  await expect(page.locator('.cm-activeLine')).toContainText("throw new TypeError('no user');");

  await page.locator('.comp-tab', { hasText: 'Terminal' }).click();
  await page.getByRole('button', { name: 'Clear errors' }).click();
  await expect(item).toHaveCount(0);
  await expect(page.locator('.comp-tab', { hasText: 'Terminal' }).locator('.tab-badge')).toHaveCount(0);
  await crew.api('POST', `/projects/${project.id}/dev/stop`);
});
