import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import type { CrewServer } from '../helpers/server';
import { allowFailedRequest, expect, openChat, test } from './fixtures';

// Code peek: where a bot's message names a file, or a tool call touched one, the file as it is on
// disk opens right there, like an editor's peek view, so what the bot says can be checked against
// the code itself.

const SHOTS = process.env.CREW_SHOTS;

/** A chat with one bot and its project's folder. */
async function dm(crew: CrewServer) {
  const b = await crew.api('GET', '/bootstrap');
  const chat = b.chats.find((c: any) => c.kind === 'dm' && c.projectId);
  const dir: string = b.projects.find((p: any) => p.id === chat.projectId).path;
  return { chat, dir };
}

async function say(page: Page, text: string) {
  await page.locator('.composer textarea').fill(text);
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg-foot').last()).toBeVisible({ timeout: 30_000 });
}

test('a file named in a reply opens as a peek at that line, and follows the file on disk', async ({ page, crew }) => {
  const { chat, dir } = await dm(crew);
  const file = path.join(dir, 'index.html');
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  await openChat(page, crew, chat.id);
  await say(page, 'Please cite the code');
  const reply = page.locator('.msg.bot .md').last();

  // Inline code with a line: the peek opens below it, on that line of the real file.
  await reply.locator('code.code-path', { hasText: 'index.html:6' }).click();
  const peek = reply.locator('.code-peek');
  await expect(peek).toHaveAttribute('data-path', 'index.html');
  await expect(peek.locator('.peek-place')).toHaveText(`Line 6 of ${lines.length}`);
  await expect(peek.locator('.cm-peek-line')).toHaveCount(1);
  await expect(peek.locator('.cm-peek-line')).toHaveText(lines[5].trim());
  if (SHOTS) {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.screenshot({ path: `${SHOTS}/code-peek.png` });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: `${SHOTS}/code-peek-dark.png` });
    await page.emulateMedia({ colorScheme: 'light' });
  }

  // The file changes on disk: the peek shows what line 6 is now.
  fs.writeFileSync(file, `${['<!-- moved down -->', ...lines].join('\n')}\n`);
  await expect(peek.locator('.cm-peek-line')).toHaveText(lines[4].trim());
  await expect(peek.locator('.peek-place')).toHaveText(`Line 6 of ${lines.length + 1}`);

  // A line the file does not have is said so, not papered over.
  fs.writeFileSync(file, 'one\ntwo\n');
  await expect(peek.locator('.peek-note')).toHaveText(/There is no line 6: the file has 2 lines/);
  await expect(peek.locator('.cm-peek-line')).toHaveCount(0);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  await expect(peek.locator('.cm-peek-line')).toHaveText(lines[5].trim());

  // Escape closes it, and the reference clicked again opens and closes it.
  await page.keyboard.press('Escape');
  await expect(peek).toHaveCount(0);
  await reply.locator('code.code-path', { hasText: 'index.html:6' }).click();
  await expect(peek).toHaveCount(1);
  await reply.locator('code.code-path', { hasText: 'index.html:6' }).click();
  await expect(peek).toHaveCount(0);

  // A Markdown link to a file is a reference too: it peeks instead of leaving the page.
  const url = page.url();
  await reply.locator('a.file-link', { hasText: 'index.html:14' }).click();
  await expect(peek.locator('.peek-place')).toHaveText(`Line 14 of ${lines.length}`);
  await expect(peek.locator('.cm-peek-line')).toHaveText(lines[13].trim());
  expect(page.url()).toBe(url);

  // The message is drawn again around an open peek (as while a reply is still being written): the
  // peek stays the node it was, scrolled where it was. Here a file appears that makes `console.log` a file name.
  const logName = reply.locator('code', { hasText: 'console.log' });
  await expect(logName).not.toHaveClass(/code-path/);
  const scroller = peek.locator('.cm-scroller');
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const top = await scroller.evaluate((el) => el.scrollTop);
  await peek.evaluate((el) => {
    (el as unknown as { kept: boolean }).kept = true;
  });
  fs.writeFileSync(path.join(dir, 'console.log'), 'now a file\n');
  await expect(logName).toHaveClass(/code-path/);
  expect(await peek.evaluate((el) => (el as unknown as { kept?: boolean }).kept)).toBe(true);
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(top);
  await expect(reply.locator('a.file-link', { hasText: 'index.html:14' })).toHaveAttribute('aria-expanded', 'true');

  // A double click on a line of the peek goes to that line in the editor.
  await peek.locator('.cm-line', { hasText: '<h1>' }).dblclick();
  const editor = page.locator('.computer .doc-editor[data-path="index.html"]');
  await expect(editor).toBeVisible();
  await expect(editor.locator('.cm-activeLine')).toHaveText(lines.find((l) => l.includes('<h1>'))!.trim());
  await peek.getByRole('button', { name: 'Close peek' }).click();
  await expect(peek).toHaveCount(0);

  // A bare name is a reference when the project has that file; the keyboard opens and closes it.
  const styles = reply.locator('code.code-path', { hasText: 'styles.css' });
  await styles.focus();
  await page.keyboard.press('Enter');
  await expect(peek).toHaveAttribute('data-path', 'styles.css');
  await expect(peek.locator('.peek-place')).toHaveText(/^\d+ lines$/);
  await page.keyboard.press('Escape');
  await expect(peek).toHaveCount(0);
  await expect(styles).toBeFocused();

  // A file that is not there: the peek says so.
  allowFailedRequest(page, /\/file\?path=no-such-file\.ts/);
  await reply.locator('code.code-path', { hasText: 'no-such-file.ts:3' }).click();
  await expect(peek.locator('.peek-note')).toHaveText(/no such file in the project/);
  await expect(peek.getByRole('button', { name: 'Open in editor' })).toHaveCount(0);
});

test('with Ctrl, a file named in a reply opens in the editor at its line', async ({ page, crew }) => {
  const { chat, dir } = await dm(crew);
  const lines = fs.readFileSync(path.join(dir, 'index.html'), 'utf8').split('\n');
  await openChat(page, crew, chat.id);
  await say(page, 'Please cite the code');
  await page
    .locator('.msg.bot .md')
    .last()
    .locator('code.code-path', { hasText: 'index.html:6' })
    .click({ modifiers: ['ControlOrMeta'] });
  const editor = page.locator('.computer .doc-editor[data-path="index.html"]');
  await expect(editor.locator('.cm-activeLine')).toHaveText(lines[5].trim());
  await expect(page.locator('.code-peek')).toHaveCount(0);
});

test('a tool call that wrote a file is checked against the file on disk', async ({ page, crew }) => {
  const { chat, dir } = await dm(crew);
  await openChat(page, crew, chat.id);
  await say(page, 'Please create a file');
  const group = page.locator('.msg.bot .tool-group').last();
  await group.locator('.tool-group-head').click();
  const write = group.locator('.tool', { hasText: 'crew-demo.md' });
  await write.locator('.tool-row').click();
  await write.getByRole('button', { name: 'Peek', exact: true }).click();
  const peek = write.locator('.code-peek');
  await expect(peek).toHaveAttribute('data-path', 'crew-demo.md');
  await expect(peek.locator('.cm-content')).toContainText('# Demo');
  await expect(peek.locator('.peek-verdict')).toHaveText(/In the file now/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/code-peek-tool.png` });

  // Someone changes the file afterwards: what the call wrote is no longer what is there.
  fs.appendFileSync(path.join(dir, 'crew-demo.md'), 'changed later\n');
  await expect(peek.locator('.peek-verdict')).toHaveText(/Not in the file now/);
  await expect(peek.locator('.cm-content')).toContainText('changed later');

  await write.getByRole('button', { name: 'Peek', exact: true }).click();
  await expect(peek).toHaveCount(0);
});
