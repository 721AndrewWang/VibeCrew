import fs from 'node:fs';
import path from 'node:path';
import { allowFailedRequest, expect, openChat, test } from './fixtures';

// Opening a file by name (Ctrl+P) and searching the project's text (Ctrl+Shift+F), as in an editor.
// The search never shows a secret file's content (server/projectSearch.ts).

const SHOTS = process.env.CREW_SHOTS;

const seed = (dir: string) => {
  fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'deep', 'widget.ts'), 'export const Needle = 1;\nconst needle = Needle + 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'notes.md'), '# Notes\n\nA needle here.\n');
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=needle-secret\n');
};

test.describe('quick open and project search', () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test('Ctrl+P finds a file by part of its name and opens it, at a line when asked', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    seed(b.projects[0].path);
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await expect(wb).toBeVisible();
    await page.keyboard.press('ControlOrMeta+p');
    const qo = page.getByRole('dialog', { name: 'Go to file' });
    await expect(qo).toBeVisible();
    await page.keyboard.type('dpwdg');
    await expect(qo.locator('.qo-row').first()).toContainText('widget.ts');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/quick-open.png` });
    await page.keyboard.type(':2');
    await page.keyboard.press('Enter');
    await expect(qo).toHaveCount(0);
    await expect(wb.locator('.wb-editor-tabs [role="tab"].on')).toHaveText('widget.ts');
    await expect(wb.locator('.doc-editor:not(.hidden) .cm-activeLine')).toContainText('const needle = Needle + 1;');
    // Picked by name only: the focus is in its editor, to type at once.
    await page.keyboard.press('ControlOrMeta+p');
    await page.keyboard.type('notes');
    await page.keyboard.press('Enter');
    await expect(wb.locator('.wb-editor-tabs [role="tab"].on')).toHaveText('notes.md');
    await expect(wb.locator('.doc-editor:not(.hidden) .cm-content')).toBeFocused();
    // Escape closes it without opening anything.
    await page.keyboard.press('ControlOrMeta+p');
    await expect(qo).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(qo).toHaveCount(0);
  });

  test('puts the focus in the picked file even when it takes a while to open', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    seed(b.projects[0].path);
    // The file's content answers after 600 ms, as on a busy machine.
    await page.route(/\/api\/projects\/[^/]+\/file\?path=src%2Fnotes\.md/, async (route) => {
      await new Promise((r) => setTimeout(r, 600));
      await route.continue().catch(() => {});
    });
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await expect(wb).toBeVisible();
    await page.keyboard.press('ControlOrMeta+p');
    await page.keyboard.type('notes');
    await page.keyboard.press('Enter');
    await expect(wb.locator('.wb-editor-tabs [role="tab"].on')).toHaveText('notes.md');
    await expect(wb.locator('.doc-editor:not(.hidden) .cm-content')).toBeFocused();
  });

  test('Ctrl+Shift+F searches the project from a narrow pane, skips secrets, and opens a match at its line', async ({ page, crew }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    const b = await crew.api('GET', '/bootstrap');
    const dir = b.projects[0].path;
    seed(dir);
    await openChat(page, crew, b.chats[0].id);
    await expect(page.locator('.computer .comp-tabs')).toBeVisible();
    // Narrow: the shortcut maximizes the pane into the workbench, with the search box ready to type in.
    await page.keyboard.press('ControlOrMeta+Shift+f');
    const wb = page.locator('.computer.workbench');
    await expect(wb).toBeVisible();
    const box = wb.getByRole('textbox', { name: 'Search the project' });
    await expect(box).toBeFocused();
    await page.keyboard.type('needle');
    const results = wb.locator('.search-results');
    await expect(results.locator('.search-file')).toHaveCount(2);
    await expect(wb.locator('.search-note')).toContainText('4 results in 2 files');
    await expect(results).not.toContainText('needle-secret');
    await expect(results).not.toContainText('.env');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/search.png` });

    // Options narrow it: match case leaves the lowercase ones.
    await wb.getByRole('button', { name: 'Match case' }).click();
    await expect(wb.locator('.search-note')).toContainText('2 results in 2 files');

    // A match opens its file at its line.
    await results.locator('.search-hit', { hasText: 'A needle here.' }).click();
    await expect(wb.locator('.wb-editor-tabs [role="tab"].on')).toHaveText('notes.md');
    await expect(wb.locator('.doc-editor:not(.hidden) .cm-activeLine')).toContainText('A needle here.');

    // A file changing on disk is searched again.
    fs.writeFileSync(path.join(dir, 'src', 'more.txt'), 'one more needle\n');
    await expect(wb.locator('.search-note')).toContainText('3 results in 3 files');
  });

  test("the palette is the window's, opens on any keyboard layout, and gives the focus back when closed", async ({ page, crew }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    const b = await crew.api('GET', '/bootstrap');
    seed(b.projects[0].path);
    await openChat(page, crew, b.chats[0].id);
    const composer = page.locator('.composer textarea');
    await composer.click();
    // Ctrl+P on a Russian layout: the key is "з", in P's place.
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'з', code: 'KeyP', ctrlKey: true, bubbles: true, cancelable: true })));
    const qo = page.getByRole('dialog', { name: 'Go to file' });
    await expect(qo).toBeVisible();
    // Over the whole window, not boxed into the narrow pane.
    const box = await page.locator('.qo-backdrop').boundingBox();
    expect(box?.width).toBe(1100);
    await page.keyboard.press('Escape');
    await expect(qo).toHaveCount(0);
    await expect(composer).toBeFocused();
  });

  test('keeps searching while files keep changing, even when each search takes longer than they do', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const dir = b.projects[0].path;
    seed(dir);
    // Every search answers after 800 ms: slower than files change, and slower than the refresh rate.
    await page.route(/\/api\/projects\/[^/]+\/search\?/, async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue().catch(() => {});
    });
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await page.keyboard.press('ControlOrMeta+Shift+f');
    await page.keyboard.type('needle');
    await expect(wb.locator('.search-note')).toContainText('4 results in 2 files');
    let i = 0;
    const writing = setInterval(() => fs.writeFileSync(path.join(dir, 'src', `gen${i++ % 3}.txt`), `needle ${i}\n`), 100);
    try {
      // While it goes on, newer results still arrive: a refresh doesn't cancel the search under way.
      await expect(wb.locator('.search-note')).toContainText(/[567] results in [345] files/, { timeout: 6000 });
    } finally {
      clearInterval(writing);
    }
  });

  test('keeps searching while a bot keeps changing files', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const dir = b.projects[0].path;
    seed(dir);
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await page.keyboard.press('ControlOrMeta+Shift+f');
    await page.keyboard.type('needle');
    await expect(wb.locator('.search-note')).toContainText('4 results in 2 files');
    // A file written every 100 ms: the results still follow while it goes on.
    let i = 0;
    const writing = setInterval(() => fs.writeFileSync(path.join(dir, 'src', `gen${i++ % 3}.txt`), `needle ${i}\n`), 100);
    try {
      await expect(wb.locator('.search-note')).toContainText(/[567] results in [345] files/, { timeout: 4000 });
    } finally {
      clearInterval(writing);
    }
  });

  test('a malformed regular expression says so', async ({ page, crew }) => {
    // The server refuses it (a 400 the page logs).
    allowFailedRequest(page, /\/search\?/);
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await wb.getByRole('button', { name: 'Search', exact: true }).click();
    await wb.getByRole('button', { name: 'Use regular expression' }).click();
    await wb.getByRole('textbox', { name: 'Search the project' }).fill('needle(');
    await expect(wb.locator('.search-note.error')).toContainText('regular expression');
  });
});
