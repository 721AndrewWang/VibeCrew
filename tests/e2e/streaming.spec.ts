// A reply that is still being written: what is already drawn stays as it is while more text
// arrives. Putting every block into the page again with every piece cost time that grew with the
// message, and took a selection in the finished paragraphs away under the mouse.
import type { Page } from '@playwright/test';
import type { CrewServer } from '../helpers/server';
import { expect, openChat, test } from './fixtures';

type Tagged = HTMLElement & { drawnBefore?: boolean };

/**
 * Has the demo bot write a reply of two paragraphs: one of its own, then one listing what the
 * request put in backticks, long enough here to be written for several seconds. Resolves with the
 * reply once its second paragraph has begun and the first is drawn for good.
 */
async function longReply(page: Page, crew: CrewServer) {
  const b = await crew.api('GET', '/bootstrap');
  const chat = b.chats.find((c: any) => c.kind === 'dm' && c.projectId);
  await openChat(page, crew, chat.id);
  const asked = Array.from({ length: 80 }, (_, i) => `\`thing-number-${i}\``).join(' ');
  await page.locator('.composer textarea').fill(`Please cite the code ${asked}`);
  await page.keyboard.press('Enter');
  const reply = page.locator('.msg.bot .md', { hasText: 'The title is set' }).last();
  await expect(reply).toContainText('You also asked');
  // The project's file list marks `styles.css` as a file: only then is the first paragraph as it will stay.
  await expect(reply.locator('code.code-path', { hasText: 'styles.css' })).toBeVisible();
  return reply;
}

const length = (el: Element) => el.textContent?.length ?? 0;

test('a reply being written keeps the paragraphs already drawn, and a selection in them', async ({ page, crew }) => {
  const reply = await longReply(page, crew);
  const before = await reply.evaluate((el) => {
    const first = el.querySelector('p') as Tagged;
    first.drawnBefore = true;
    getSelection()?.selectAllChildren(first);
    return { length: el.textContent?.length ?? 0, selected: getSelection()?.toString() ?? '' };
  });
  expect(before.selected).toContain('The title is set');

  // More of the second paragraph arrives.
  await expect.poll(() => reply.evaluate(length)).toBeGreaterThan(before.length + 60);
  const after = await reply.evaluate((el) => ({ sameNode: (el.querySelector('p') as Tagged).drawnBefore === true, selected: getSelection()?.toString() ?? '' }));
  expect(after.sameNode, 'the first paragraph is the node it was').toBe(true);
  expect(after.selected).toBe(before.selected);

  // And the reply ends whole.
  await expect(page.locator('.msg-foot').last()).toBeVisible({ timeout: 30_000 });
  await expect(reply.locator('p')).toHaveCount(2);
  await expect(reply).toContainText('thing-number-79');
});

test('a peek opened in a finished paragraph stays in its place while the reply goes on below it', async ({ page, crew }) => {
  const reply = await longReply(page, crew);
  await reply.locator('code.code-path', { hasText: 'index.html:6' }).click();
  const peek = reply.locator('.code-peek');
  await expect(peek).toHaveAttribute('data-path', 'index.html');
  await expect(peek.locator('.cm-peek-line')).toHaveCount(1);

  const before = await reply.evaluate((el) => {
    (el.querySelector('.peek-host') as Tagged).drawnBefore = true;
    (el.querySelector('p') as Tagged).drawnBefore = true;
    return el.textContent?.length ?? 0;
  });
  await expect.poll(() => reply.evaluate(length)).toBeGreaterThan(before + 60);
  const after = await reply.evaluate((el) => ({
    // What the message holds, in order, leaving out the line breaks between blocks.
    order: [...el.children].map((c) => (c.classList.contains('peek-host') ? 'peek' : c.tagName.toLowerCase())),
    sameHost: (el.querySelector('.peek-host') as Tagged).drawnBefore === true,
    sameParagraph: (el.querySelector('p') as Tagged).drawnBefore === true,
  }));
  expect(after).toEqual({ order: ['p', 'peek', 'p'], sameHost: true, sameParagraph: true });
  await expect(peek.locator('.cm-peek-line')).toHaveCount(1);

  await expect(page.locator('.msg-foot').last()).toBeVisible({ timeout: 30_000 });
  await expect(reply.locator(':scope > *')).toHaveCount(3);
  await expect(peek).toHaveAttribute('data-path', 'index.html');
});
