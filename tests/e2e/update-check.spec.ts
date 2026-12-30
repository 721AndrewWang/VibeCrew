// The update check in the browser: a newer release marks the Settings button and is named in
// Settings → About with a link to it; a failed check and a check that is off say so; the switch and
// "Check now" reach the server, which asks a stand-in for GitHub's release list.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import type { UpdateStatus } from '../../shared/types';
import { startServer } from '../helpers/server';
import { expect, test } from './fixtures';

/** Opens Crew as if the server's check had answered `update`. */
async function openWith(page: Page, base: string, update: Partial<UpdateStatus>) {
  await page.unroute('**/api/bootstrap');
  await page.route('**/api/bootstrap', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { ...body, update: { enabled: true, current: body.version, ...update } } });
  });
  await page.goto(base);
  await page.locator('.sb-nav-item[title="Settings"]').waitFor();
}

const about = (page: Page) => page.locator('.card', { has: page.locator('h2', { hasText: /^About$/ }) });
const dot = (page: Page) => page.locator('.sb-nav-item[title="Settings"] .nav-dot');

test('a newer release marks Settings and is named in About, with a link to it', async ({ page, crew }) => {
  const url = 'https://github.com/721AndrewWang/VibeCrew/releases/tag/v99.0.0';
  await openWith(page, crew.base, { latest: '99.0.0', behind: 2, security: true, url, checkedAt: Date.now() - 120_000 });
  await expect(dot(page)).toBeVisible();
  await page.locator('.sb-nav-item[title="Settings"]').click();
  await expect(about(page)).toContainText('Crew 99.0.0 is out');
  await expect(about(page)).toContainText('2 releases newer than yours, with security fixes.');
  await expect(about(page)).toContainText('Checked 2 minutes ago');
  const link = about(page).getByRole('link', { name: 'Release notes and download' });
  await expect(link).toHaveAttribute('href', url);
  await expect(link).toHaveAttribute('target', '_blank');
});

test('up to date, a failed check and a check that is off each say so, without the mark', async ({ page, crew }) => {
  await openWith(page, crew.base, { latest: '0.0.0', behind: 0, security: false, checkedAt: Date.now() - 120_000 });
  await page.locator('.sb-nav-item[title="Settings"]').click();
  await expect(about(page)).toContainText('Up to date');
  await expect(about(page).getByRole('link', { name: 'Release notes and download' })).toHaveCount(0);
  await expect(dot(page)).toHaveCount(0);

  await openWith(page, crew.base, { error: 'HTTP 403' });
  await page.locator('.sb-nav-item[title="Settings"]').click();
  await expect(about(page)).toContainText("Couldn't check for a newer version");
  await expect(about(page)).toContainText('HTTP 403.');
  await expect(about(page)).not.toContainText('Up to date');
  await expect(dot(page)).toHaveCount(0);

  // The test server's own state: off where it was started, so the switch is fixed.
  await page.unroute('**/api/bootstrap');
  await page.goto(crew.base);
  await page.locator('.sb-nav-item[title="Settings"]').click();
  await expect(about(page)).toContainText('Not checking for newer versions');
  await expect(about(page)).toContainText('CREW_UPDATE_CHECK=0');
  await expect(about(page).getByRole('switch', { name: 'Check for newer versions' })).toBeDisabled();
  await expect(about(page).getByRole('button', { name: 'Check now' })).toBeDisabled();
});

test('the switch and Check now reach the server', async ({ page }) => {
  const state = { hits: 0, body: [] as unknown[] };
  const releases = http.createServer((_req, res) => {
    state.hits++;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.body));
  });
  await new Promise<void>((r) => releases.listen(0, '127.0.0.1', r));
  const server = await startServer({ env: { CREW_UPDATE_CHECK: '1', CREW_UPDATE_URL: `http://127.0.0.1:${(releases.address() as AddressInfo).port}/releases` } });
  await server.api('PATCH', '/settings', { guideDone: true });
  try {
    await page.context().addCookies([{ name: 'vc_token', value: server.token, url: server.base, httpOnly: true, sameSite: 'Strict' }]);
    await page.goto(server.base);
    await page.locator('.sb-nav-item[title="Settings"]').click();
    await expect(about(page)).toContainText('Up to date');
    await expect(dot(page)).toHaveCount(0);

    // A release comes out; the page hears of it from the server once it is asked to check.
    state.body = [{ tag_name: 'v99.0.0', draft: false, prerelease: false, body: '### Security\n\n- A hole closed.' }];
    await about(page).getByRole('button', { name: 'Check now' }).click();
    await expect(about(page)).toContainText('Crew 99.0.0 is out');
    await expect(about(page)).toContainText('1 release newer than yours, with security fixes.');
    await expect(dot(page)).toBeVisible();
    expect(state.hits).toBe(2);

    const toggle = about(page).getByRole('switch', { name: 'Check for newer versions' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(about(page)).toContainText('Not checking for newer versions');
    await expect(dot(page)).toHaveCount(0);
    expect((await server.api('GET', '/bootstrap')).settings.updateCheck).toBe(false);

    await toggle.click();
    await expect(about(page)).toContainText('Crew 99.0.0 is out');
    expect((await server.api('GET', '/bootstrap')).settings.updateCheck).toBe(true);
    expect(state.hits).toBe(2);
  } finally {
    await page.goto('about:blank');
    await server.stop();
    releases.closeAllConnections();
    await new Promise((r) => releases.close(r));
  }
});
