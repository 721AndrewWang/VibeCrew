import { test as base, expect, type Page } from '@playwright/test';
import { type CrewServer, startServer } from '../helpers/server';

export { expect };

const allowedFailures = new WeakMap<Page, RegExp[]>();
const allowedServerErrors = new WeakMap<Page, { url: RegExp; header: [string, string] }[]>();

/**
 * Lets a test expect one kind of server error it provokes on purpose: a response at a matching URL
 * that carries a marking header (e.g. the preview's "dev server hasn't started yet" page, a 503 by
 * design, marked `x-crew-preview: dev-server-not-started`). Any other 5xx still fails the test.
 */
export function allowServerError(page: Page, url: RegExp, header: [string, string]) {
  allowedServerErrors.set(page, [...(allowedServerErrors.get(page) || []), { url, header }]);
}

/**
 * Lets a test expect one refused request (a 4xx it provokes on purpose): Chrome logs every failed
 * resource as a console error. Server errors (5xx) still fail the test.
 */
export function allowFailedRequest(page: Page, url: RegExp) {
  allowedFailures.set(page, [...(allowedFailures.get(page) || []), url]);
}

/**
 * `crew`: a fresh server (own data, demo agent) for each test.
 * `page` fails the test when the page throws, logs a console error, or gets a 5xx from the server.
 * `openChat(page, id)` opens a chat by its address.
 */
export const test = base.extend<{ crew: CrewServer; guide: boolean }>({
  // A new installation opens with the first-use guide; only its own tests want it.
  guide: [false, { option: true }],
  crew: async ({ guide }, use) => {
    const server = await startServer();
    if (!guide) await server.api('PATCH', '/settings', { guideDone: true });
    await use(server);
    await server.stop();
  },
  // Depends on crew so the page closes before the server stops: a request in flight at teardown
  // would otherwise count as a page error.
  page: async ({ page, crew }, use) => {
    // Crew's API takes no request without the access token, from this machine either: the cookie its ?token= link would set.
    await page.context().addCookies([{ name: 'vc_token', value: crew.token, url: crew.base, httpOnly: true, sameSite: 'Strict' }]);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // With the URL, so a failed resource ("Failed to load resource: ... 404") says which one.
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const url = m.location().url;
      if (/^Failed to load resource: the server responded with a status of 4\d\d/.test(m.text()) && allowedFailures.get(page)?.some((re) => re.test(url))) return;
      errors.push(url ? `${m.text()} (${url})` : m.text());
    });
    // A server error during a flow is a bug even when the UI copes with it.
    page.on('response', async (r) => {
      if (r.status() < 500) return;
      if (allowedServerErrors.get(page)?.some((a) => a.url.test(r.url()) && r.headers()[a.header[0]] === a.header[1])) return;
      errors.push(`${r.status()} ${r.request().method()} ${r.url()}: ${await r.text().catch(() => '')}`);
    });
    await use(page);
    expect(errors, 'errors in the page').toEqual([]);
  },
});

export async function openChat(page: Page, crew: CrewServer, chatId: string) {
  await page.goto(`${crew.base}/#/chat/${chatId}`);
  await page.waitForSelector('.composer');
}
