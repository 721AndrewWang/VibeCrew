import fs from 'node:fs';
import path from 'node:path';
import { allowServerError, expect, openChat, test } from './fixtures';

// The API tab: a request to the project's own dev server, its response, the errors the server printed
// meanwhile, and the exchange attached to a message (server/apiRequest).

const SHOTS = process.env.CREW_SHOTS;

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
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ method: req.method, url: req.url, body }));
  });
});
server.listen(0, () => console.log('ready on http://localhost:' + server.address().port + '/'));
`;

test('sends a request to the dev server, shows the response and the server errors, and attaches it', async ({ page, crew }) => {
  // The preview answers its "dev server hasn't started yet" page (a 503 by design) while the dev server starts.
  allowServerError(page, /^http:\/\/127\.0\.0\.1:\d+\/$/, ['x-crew-preview', 'dev-server-not-started']);
  const b = await crew.api('GET', '/bootstrap');
  const project = b.projects[0];
  fs.writeFileSync(path.join(project.path, 'package.json'), JSON.stringify({ name: 'api', private: true, scripts: { dev: 'node server.mjs' } }));
  fs.mkdirSync(path.join(project.path, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(project.path, 'server.mjs'), SERVER);

  await openChat(page, crew, b.chats[0].id);
  await page.locator('.comp-tab', { hasText: 'API' }).click();
  await expect(page.locator('.api-tab')).toContainText('The dev server is not running');
  await crew.api('POST', `/projects/${project.id}/dev/start`);
  await expect(page.locator('.api-base')).toHaveText(/^http:\/\/localhost:\d+$/, { timeout: 20_000 });

  await page.getByLabel('Method').selectOption('POST');
  await page.getByLabel('Path').fill('/api/items');
  await page.getByLabel('Body').fill('{"name":"x"}');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.locator('.api-status')).toHaveText('200 OK');
  await expect(page.locator('.api-body')).toContainText('"method": "POST"');
  await expect(page.locator('.api-body')).toContainText('"body": "{\\"name\\":\\"x\\"}"');

  await page.getByLabel('Method').selectOption('GET');
  await page.getByLabel('Path').fill('/boom');
  await page.getByLabel('Path').press('Enter');
  await expect(page.locator('.api-status')).toHaveText('500 Internal Server Error');
  await expect(page.locator('.api-errors .srv-title')).toHaveText('TypeError: no item');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'api-tab.png') });

  await page.getByRole('button', { name: 'Attach to message' }).first().click();
  await expect(page.locator('.composer .att-chip.att-http')).toHaveText('GET /boom · 500');

  // History: the first request comes back with a click.
  await page.locator('.api-history-item', { hasText: 'POST /api/items' }).click();
  await expect(page.getByLabel('Path')).toHaveValue('/api/items');
  await expect(page.getByLabel('Body')).toHaveValue('{"name":"x"}');
  await crew.api('POST', `/projects/${project.id}/dev/stop`);
});
