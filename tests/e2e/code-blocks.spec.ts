// Code blocks in a reply get their colours from a worker (web/src/highlight.ts): highlight.js takes
// seconds on some text and cannot be stopped, and run where the page is drawn it froze the chat
// with every piece of a reply that arrived.
import type { Locator, Page } from '@playwright/test';
import type { CrewServer } from '../helpers/server';
import { allowFailedRequest, expect, openChat, test } from './fixtures';

const TS = 'export const answer: number = 42;\nfunction twice(n: number) {\n  return n * 2;\n}\n';
/**
 * How long the page may go without running a timer, in ms. With highlight.js where the page is
 * drawn it was minutes; what is left is the drawing itself, which on a slow machine takes its time.
 */
const STALLED = 5000;

/** Has the demo bot write `fenced` (a fenced code block) back; resolves with the reply as soon as it has begun. */
async function repeated(page: Page, fenced: string): Promise<Locator> {
  const before = await page.locator('.msg.bot .md', { hasText: 'Here it is again' }).count();
  await page.locator('.composer textarea').fill(`Please repeat the code\n${fenced}`);
  await page.keyboard.press('Enter');
  const reply = page.locator('.msg.bot .md', { hasText: 'Here it is again' }).nth(before);
  await expect(reply).toBeVisible();
  return reply;
}

/** Opens the chat with a bot that has a project; resolves with that chat and another one. */
async function open(page: Page, crew: CrewServer) {
  const b = await crew.api('GET', '/bootstrap');
  const chat = b.chats.find((c: any) => c.kind === 'dm' && c.projectId);
  await openChat(page, crew, chat.id);
  return { chat, other: b.chats.find((c: any) => c.id !== chat.id) };
}

test('a code block is coloured while it is being written, and stays coloured from then on', async ({ page, crew }) => {
  await open(page, crew);
  // Long enough to be written for some seconds: the worker has to start within them, on a slow machine too.
  const code = TS.repeat(250).trimEnd();
  // What the growing block looks like, each time the page is painted: how much code, and how much of it is coloured.
  await page.evaluate(() => {
    const seen: { length: number; spans: number }[] = [];
    (window as any).seen = seen;
    const look = () => {
      const blocks = document.querySelectorAll('.msg.bot .md pre code');
      const block = blocks[blocks.length - 1];
      if (block) seen.push({ length: block.textContent?.length ?? 0, spans: block.querySelectorAll('span').length });
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  const reply = await repeated(page, `\`\`\`ts\n${code}\n\`\`\``);
  await expect(reply).toContainText('That is all of it.', { timeout: 60_000 });
  const block = reply.locator('pre code');
  await expect(block.locator('.hljs-keyword').first()).toBeVisible();
  await expect.poll(() => block.evaluate((el) => el.textContent)).toBe(code);

  const seen: { length: number; spans: number }[] = await page.evaluate(() => (window as any).seen);
  const first = seen.findIndex((s) => s.spans > 0);
  expect(first, 'the block was coloured at some point').toBeGreaterThanOrEqual(0);
  expect(seen[first].length, 'and already while it was growing').toBeLessThan(code.length);
  expect(
    seen.slice(first).filter((s) => s.spans === 0),
    'once coloured, it was never drawn plain again',
  ).toEqual([]);

  // Opened again, the chat shows it coloured as well.
  await page.reload();
  await expect(page.locator('.msg.bot .md pre code .hljs-keyword').first()).toBeVisible();
});

test('text that highlight.js takes seconds on does not stall the page, and the blocks after it are still coloured', async ({ page, crew }) => {
  await open(page, crew);
  // The longest the page went without running a timer, in ms: counting the time it is not running one right now.
  await page.evaluate(() => {
    let longest = 0;
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 20);
    (window as any).stalled = () => Math.max(longest, performance.now() - last);
  });
  const stalled = () => page.evaluate(() => (window as any).stalled() as number);
  // One run of letters and digits, 30,000 long, with no language named: highlight.js tries every language on it, for seconds.
  const blob = Array.from({ length: 30_000 }, (_, i) => 'abcdefghijklmnopqrstuvwxyz0123456789'[(i * 7) % 36]).join('');
  const reply = await repeated(page, `\`\`\`\n${blob}\n\`\`\``);
  for (;;) {
    expect(await stalled(), 'the longest the page did not respond, in ms').toBeLessThan(STALLED);
    if (await reply.getByText('That is all of it.').isVisible()) break;
    await page.waitForTimeout(200);
  }
  await expect.poll(() => reply.locator('pre code').evaluate((el) => el.textContent)).toBe(blob);

  // The worker is not lost to that block: the next one gets its colours.
  const next = await repeated(page, `\`\`\`ts\n${TS.trimEnd()}\n\`\`\``);
  await expect(next.locator('pre code .hljs-keyword').first()).toBeVisible({ timeout: 20_000 });
  expect(await stalled(), 'the longest the page did not respond, in ms').toBeLessThan(STALLED);
});

test('the Copy button of a coloured code block copies the code', async ({ page, crew, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, crew);
  const reply = await repeated(page, `\`\`\`ts\n${TS.trimEnd()}\n\`\`\``);
  await expect(reply).toContainText('That is all of it.');
  await expect(reply.locator('pre code .hljs-keyword').first()).toBeVisible();
  await reply.locator('.code-copy').click();
  await expect(reply.locator('.code-copy')).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(TS.trimEnd());
});

test('a chat left while its code is being written shows the code coloured when it is opened again', async ({ page, crew }) => {
  const { chat, other } = await open(page, crew);
  const code = TS.repeat(300).trimEnd();
  const writing = await repeated(page, `\`\`\`ts\n${code}\n\`\`\``);
  // Away in the middle of the reply (the message is taken out of the page, with a block it has asked for), and back.
  expect(await writing.getByText('That is all of it.').count(), 'the reply is still being written').toBe(0);
  await openChat(page, crew, other.id);
  await expect(page.locator('.msg.bot .md', { hasText: 'Here it is again' })).toHaveCount(0);
  await openChat(page, crew, chat.id);
  const reply = page.locator('.msg.bot .md', { hasText: 'Here it is again' });
  await expect(reply).toContainText('That is all of it.', { timeout: 30_000 });
  await expect.poll(() => reply.locator('pre code').evaluate((el) => el.textContent)).toBe(code);
  await expect(reply.locator('pre code .hljs-keyword').first()).toBeVisible();
});

test('when the worker cannot be loaded, code is shown plain and whole, and can be copied', async ({ page, crew, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  allowFailedRequest(page, /highlight\.worker/);
  await page.route(/highlight\.worker/, (route) => route.fulfill({ status: 404, body: 'gone' }));
  const warnings: string[] = [];
  page.on('console', (m) => m.type() === 'warning' && warnings.push(m.text()));
  await open(page, crew);
  const code = TS.repeat(40).trimEnd();
  const reply = await repeated(page, `\`\`\`ts\n${code}\n\`\`\``);
  await expect(reply).toContainText('That is all of it.', { timeout: 30_000 });
  await expect.poll(() => reply.locator('pre code').evaluate((el) => el.textContent)).toBe(code);
  // It is said once that workers are no longer tried (after the third that did not load).
  await expect.poll(() => warnings.filter((w) => w.includes('Code blocks stay uncoloured')).length).toBe(1);
  await expect(reply.locator('pre code span')).toHaveCount(0);
  await reply.locator('.code-copy').click();
  await expect(reply.locator('.code-copy')).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
  // The next reply is plain too, and nothing more is said.
  const next = await repeated(page, `\`\`\`ts\n${TS.trimEnd()}\n\`\`\``);
  await expect(next).toContainText('That is all of it.');
  await expect(next.locator('pre code span')).toHaveCount(0);
  expect(warnings.filter((w) => w.includes('Code blocks stay uncoloured'))).toHaveLength(1);
});

test('colours that arrive later change only their own block: the text around it is not drawn again', async ({ page, crew }) => {
  await open(page, crew);
  const blocks = Array.from({ length: 6 }, (_, i) => `\`\`\`ts\nexport const n${i} = ${i};\n${TS.trimEnd()}\n\`\`\``);
  const reply = await repeated(page, blocks.join('\n\n'));
  await expect(reply).toContainText('That is all of it.', { timeout: 30_000 });
  await expect(reply.locator('pre code .hljs-keyword').first()).toBeVisible();

  // The chat is opened again, and this time the worker is held back: the reply is drawn plain first.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route(/highlight\.worker/, async (route) => {
    await held;
    await route.continue();
  });
  await page.reload();
  const again = page.locator('.msg.bot .md', { hasText: 'Here it is again' });
  await expect(again.locator('pre code')).toHaveCount(6);
  await expect(again.locator('pre code span')).toHaveCount(0);
  // The paragraph after the blocks is marked and selected, and the blocks are marked, before any colour is there.
  const before = await again.evaluate((el) => {
    const last = el.querySelector(':scope > p:last-of-type') as HTMLElement & { drawnBefore?: boolean };
    last.drawnBefore = true;
    getSelection()?.selectAllChildren(last);
    for (const block of el.querySelectorAll('.code-block')) (block as HTMLElement & { drawnBefore?: boolean }).drawnBefore = true;
    return getSelection()?.toString() ?? '';
  });
  expect(before).toBe('That is all of it.');

  release();
  await expect(again.locator('pre code .hljs-keyword')).not.toHaveCount(0);
  await expect.poll(() => again.locator('pre code').evaluateAll((all) => all.filter((c) => c.querySelector('span')).length)).toBe(6);
  const after = await again.evaluate((el) => ({
    sameParagraph: (el.querySelector(':scope > p:last-of-type') as HTMLElement & { drawnBefore?: boolean }).drawnBefore === true,
    sameBlocks: [...el.querySelectorAll('.code-block')].filter((b) => (b as HTMLElement & { drawnBefore?: boolean }).drawnBefore === true).length,
    selected: getSelection()?.toString() ?? '',
  }));
  expect(after).toEqual({ sameParagraph: true, sameBlocks: 6, selected: 'That is all of it.' });
});

test('a reply with code is coloured at once when it is drawn anew for a peek', async ({ page, crew }) => {
  await open(page, crew);
  const blocks = Array.from({ length: 3 }, (_, i) => `\`\`\`ts\nexport const n${i} = ${i};\n${TS.trimEnd()}\n\`\`\``);
  const reply = await repeated(page, blocks.join('\n\n'));
  await expect(reply).toContainText('That is all of it.', { timeout: 30_000 });
  const coloured = () => reply.locator('pre code').evaluateAll((all) => all.filter((c) => c.querySelector('span')).length);
  await expect.poll(coloured).toBe(3);
  // Every time the page changes under the message: are its three blocks there, and coloured? (Opening a peek puts the blocks after it into the page anew.)
  await reply.evaluate((el) => {
    const w = window as any;
    w.plain = 0;
    new MutationObserver(() => {
      const all = [...el.querySelectorAll('pre code')];
      if (all.length !== 3 || all.some((c) => !c.querySelector('span'))) w.plain++;
    }).observe(el, { childList: true, subtree: true });
  });
  await reply.locator('code.code-path', { hasText: 'index.html:6' }).click();
  await expect(reply.locator('.code-peek')).toHaveAttribute('data-path', 'index.html');
  expect(await coloured()).toBe(3);
  await reply.locator('code.code-path', { hasText: 'index.html:6' }).click();
  await expect(reply.locator('.code-peek')).toHaveCount(0);
  expect(await coloured()).toBe(3);
  expect(await page.evaluate(() => (window as any).plain), 'times the blocks were seen plain or missing').toBe(0);
});

test('a block given up while it was coloured in part is shown plain, as it is when the chat is opened again', async ({ page, crew }) => {
  // The worker as it is, except that it never finishes a text with a certain word in it.
  await page.route(/highlight\.worker/, async (route) => {
    const response = await route.fetch();
    const never = ';(() => { const run = self.onmessage; self.onmessage = (e) => { if (e.data.text.includes("NEVER-DONE")) for (;;); run(e); }; })();';
    await route.fulfill({ response, body: (await response.text()) + never });
  });
  await open(page, crew);
  // Written for about a second and coloured as it grows; then comes the word.
  const code = `${TS.repeat(100)}// NEVER-DONE\n${TS.trimEnd()}`;
  const reply = await repeated(page, `\`\`\`ts\n${code}\n\`\`\``);
  const block = reply.locator('pre code');
  await expect(block.locator('.hljs-keyword').first()).toBeVisible();
  await expect(reply).toContainText('That is all of it.', { timeout: 30_000 });
  // Given up, three seconds after the worker got the first state with the word: plain, all of it, and the text whole.
  await expect(block.locator('span')).toHaveCount(0, { timeout: 15_000 });
  expect(await block.evaluate((el) => el.textContent)).toBe(code);
  await page.reload();
  const again = page.locator('.msg.bot .md', { hasText: 'Here it is again' }).locator('pre code');
  await expect(again).toHaveText(/NEVER-DONE/);
  await page.waitForTimeout(500);
  await expect(again.locator('span')).toHaveCount(0);
});
