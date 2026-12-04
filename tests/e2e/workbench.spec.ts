import fs from 'node:fs';
import path from 'node:path';
import { allowFailedRequest, expect, openChat, test } from './fixtures';

// The right pane laid out as an editor's workbench once it is wide enough: an activity bar of views
// (Explorer, Search, Source Control, Testing) beside a side bar, editor tabs (Preview, Files, API), a bottom
// panel (Terminal, Problems) and a status bar. Narrower, it keeps its one-tab-at-a-time layout.

const SHOTS = process.env.CREW_SHOTS;

test.describe('the workbench', () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test('lays the pane out as views, editors, a panel and a status bar', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await expect(wb).toBeVisible();

    // Views on the left; the Explorer's tree is the Files editor's.
    await expect(wb.locator('.wb-activity button')).toHaveCount(4);
    await wb.getByRole('button', { name: 'Explorer' }).click();
    const side = wb.locator('.wb-side');
    await expect(side).toBeVisible();
    await side.locator('.tree-row', { hasText: 'index.html' }).click();
    await expect(wb.locator('.wb-editor-tabs [role="tab"].on')).toHaveText(/index\.html/);
    await expect(wb.locator('.cm-content')).toContainText('<');

    // Another view takes the side bar; clicking the open one closes it.
    await wb.getByRole('button', { name: 'Testing' }).click();
    await expect(side.locator('.tests, .empty').first()).toBeVisible();
    await wb.getByRole('button', { name: 'Testing' }).click();
    await expect(side).toBeHidden();

    // Editors: the preview and the API as tabs beside the file.
    await wb.locator('.wb-editor-tabs [role="tab"]', { hasText: 'API' }).click();
    await expect(wb.locator('.api-tab')).toBeVisible();

    // The status bar opens the Problems panel; the panel's tabs switch, and it closes.
    await wb
      .locator('.wb-status')
      .getByRole('button', { name: /problems/i })
      .click();
    const panel = wb.locator('.wb-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('[role="tab"].on')).toHaveText(/Problems/);
    await panel.locator('[role="tab"]', { hasText: 'Terminal' }).click();
    await expect(panel.locator('[role="tab"].on')).toHaveText(/Terminal/);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/workbench.png` });
    await panel.getByRole('button', { name: 'Close panel' }).click();
    await expect(panel).toBeHidden();
  });

  test('keeps what is open across layouts: an unsaved edit survives maximizing and restoring the pane', async ({ page, crew }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Files' }).click();
    await page.locator('.tree-row', { hasText: 'index.html' }).click();
    await page.locator('.cm-content').click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('<!-- unsaved -->');
    await expect(page.locator('.dirty-dot')).toHaveCount(1);
    // Wide: the workbench, with the same editor, still holding the edit.
    await page.getByRole('button', { name: 'Maximize' }).click();
    await expect(page.locator('.computer.workbench')).toBeVisible();
    await page.locator('.wb-editor-tabs [role="tab"]', { hasText: 'index.html' }).click();
    await expect(page.locator('.cm-content')).toContainText('<!-- unsaved -->');
    await expect(page.locator('.dirty-dot')).toHaveCount(1);
    await page.getByRole('button', { name: 'Restore' }).click();
    await expect(page.locator('.computer .comp-tabs')).toBeVisible();
    await expect(page.locator('.cm-content')).toContainText('<!-- unsaved -->');
  });

  test('mounts the pane once on a wide screen: never the one-tab layout first', async ({ page, crew }) => {
    // Any tab's container taken out of the page means a tab was mounted again (its state lost).
    await page.addInitScript(() => {
      const w = window as unknown as { removed: number };
      w.removed = 0;
      new MutationObserver((list) => {
        for (const m of list) for (const n of m.removedNodes) if (n instanceof Element && (n.matches('.comp-panel') || n.querySelector('.comp-panel'))) w.removed++;
      }).observe(document, { childList: true, subtree: true });
    });
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    await expect(page.locator('.computer.workbench')).toBeVisible();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as unknown as { removed: number }).removed)).toBe(0);
  });

  test('opens several files as editor tabs, each keeping its edits; closing an unsaved one asks', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await wb.getByRole('button', { name: 'Explorer' }).click();
    const tree = wb.locator('.wb-side');
    const tabs = wb.locator('.wb-editor-tabs');
    await tree.locator('.tree-row', { hasText: 'index.html' }).click();
    await tree.locator('.tree-row', { hasText: 'main.js' }).click();
    await expect(tabs.locator('[role="tab"]', { hasText: /\.(html|js)$/ })).toHaveText(['index.html', 'main.js']);
    await expect(tabs.locator('[role="tab"].on')).toHaveText('main.js');

    // An edit in main.js stays when another file is shown and back again, marked unsaved on its tab.
    const editor = wb.locator('.doc-editor:not(.hidden) .cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('// unsaved');
    await expect(tabs.locator('[role="tab"]', { hasText: 'main.js' }).locator('.dirty-dot')).toHaveCount(1);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/workbench-tabs.png` });
    await tabs.locator('[role="tab"]', { hasText: 'index.html' }).click();
    await expect(editor).toContainText('<!doctype html>');
    await tabs.locator('[role="tab"]', { hasText: 'main.js' }).click();
    await expect(editor).toContainText('// unsaved');

    // Closing it asks first; kept, it is still there.
    await tabs.locator('[role="tab"]', { hasText: 'main.js' }).getByRole('button', { name: 'Close main.js' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(tabs.locator('[role="tab"]', { hasText: 'main.js' })).toHaveCount(1);
    // A file with no edits closes at once, and the one left is shown.
    await tabs.locator('[role="tab"]', { hasText: 'index.html' }).getByRole('button', { name: 'Close index.html' }).click();
    await expect(tabs.locator('[role="tab"]', { hasText: 'index.html' })).toHaveCount(0);
    await expect(tabs.locator('[role="tab"].on')).toHaveText('main.js');
  });

  test("shows a bot's change to an open file at once, and says which tab changed", async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await wb.getByRole('button', { name: 'Explorer' }).click();
    await wb.locator('.wb-side .tree-row', { hasText: 'styles.css' }).click();
    await wb.locator('.wb-side .tree-row', { hasText: 'index.html' }).click();
    // Written on disk, as a bot's edit is: the tab of the file not shown flashes, and its text is the new one.
    fs.writeFileSync(path.join(b.projects[0].path, 'styles.css'), 'body { color: rebeccapurple; }\n');
    await expect(wb.locator('.wb-editor-tabs [role="tab"].changed', { hasText: 'styles.css' })).toHaveCount(1);
    await wb.locator('.wb-editor-tabs [role="tab"]', { hasText: 'styles.css' }).click();
    await expect(wb.locator('.doc-editor:not(.hidden) .cm-content')).toContainText('rebeccapurple');
  });

  test('lists changes in the side bar and opens a change as a diff editor', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    fs.writeFileSync(path.join(project.path, 'notes.txt'), 'start\n');
    expect((await crew.api('POST', `/projects/${project.id}/git/commit`, { message: 'start' })).status).toBe(200);
    fs.writeFileSync(path.join(project.path, 'styles.css'), 'body { color: teal; }\n');
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await wb.getByRole('button', { name: 'Source Control' }).click();
    const row = wb.locator('.wb-side .git-section .turn-file', { hasText: 'styles.css' });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    // The diff is an editor, not unfolded in the narrow side bar.
    const tab = wb.locator('.wb-editor-tabs [role="tab"].on');
    await expect(tab).toContainText('styles.css');
    await expect(tab).toContainText('diff');
    await expect(wb.locator('.wb-editor-body .diff-editor .diff-row.add')).toContainText(['color: teal']);
    await expect(wb.locator('.wb-side .git-section .diff-row')).toHaveCount(0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/workbench-diff.png` });
    await tab.getByRole('button', { name: /^Close/ }).click();
    await expect(wb.locator('.wb-editor-tabs [role="tab"]', { hasText: 'diff' })).toHaveCount(0);
  });

  test('keeps unsaved edits when the editor goes away: another view, a reload', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await wb.getByRole('button', { name: 'Explorer' }).click();
    await wb.locator('.wb-side .tree-row', { hasText: 'main.js' }).click();
    await wb.locator('.doc-editor:not(.hidden) .cm-content').click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('// kept');
    const tab = wb.locator('.wb-editor-tabs [role="tab"]', { hasText: 'main.js' });
    await expect(tab.locator('.dirty-dot')).toHaveCount(1);
    // Another view and back: the pane is built anew.
    await page.getByRole('button', { name: 'Bots', exact: true }).click();
    await expect(wb).toHaveCount(0);
    await openChat(page, crew, b.chats[0].id);
    await expect(tab.locator('.dirty-dot')).toHaveCount(1);
    await expect(wb.locator('.doc-editor:not(.hidden) .cm-content')).toContainText('// kept');
    // A reload too.
    await page.waitForTimeout(700);
    await page.reload();
    await expect(tab.locator('.dirty-dot')).toHaveCount(1);
    await expect(wb.locator('.doc-editor:not(.hidden) .cm-content')).toContainText('// kept');
    // A bot changing it meanwhile doesn't take the edits, and says so.
    fs.appendFileSync(path.join(b.projects[0].path, 'main.js'), '// by a bot\n');
    await expect(page.locator('.toast', { hasText: 'main.js changed on disk' })).toBeVisible();
    await expect(wb.locator('.doc-editor:not(.hidden) .cm-content')).toContainText('// kept');
  });

  test('closes a tab from the keyboard, and drops the tab of a file deleted meanwhile without an error', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await wb.getByRole('button', { name: 'Explorer' }).click();
    await wb.locator('.wb-side .tree-row', { hasText: 'index.html' }).click();
    await wb.locator('.wb-side .tree-row', { hasText: 'styles.css' }).click();
    const tabs = wb.locator('.wb-editor-tabs');
    await tabs.getByRole('button', { name: 'Close index.html' }).focus();
    await page.keyboard.press('Enter');
    await expect(tabs.locator('[role="tab"]', { hasText: 'index.html' })).toHaveCount(0);
    await expect(tabs.locator('[role="tab"].on')).toHaveText('styles.css');
    // Deleted while the page is away: after a reload its tab is gone, quietly (the reads of it are refused).
    allowFailedRequest(page, /file\?path=styles\.css/);
    allowFailedRequest(page, /\/styles\.css(\?|$)/);
    await page.waitForTimeout(700);
    fs.unlinkSync(path.join(b.projects[0].path, 'styles.css'));
    await page.reload();
    await expect(page.locator('.computer.workbench')).toBeVisible();
    await expect(tabs.locator('[role="tab"]', { hasText: 'styles.css' })).toHaveCount(0);
    await expect(page.locator('.toast', { hasText: /couldn't open|failed/i })).toHaveCount(0);
  });

  test('unsaved edits outlive the file changing, going away, or a failed read', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const dir = b.projects[0].path;
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    const editor = wb.locator('.doc-editor:not(.hidden) .cm-content');
    const tabs = wb.locator('.wb-editor-tabs');
    await wb.getByRole('button', { name: 'Explorer' }).click();
    for (const f of ['styles.css', 'main.js']) {
      await wb.locator('.wb-side .tree-row', { hasText: f }).click();
      await editor.click();
      await page.keyboard.press('ControlOrMeta+Home');
      await page.keyboard.type(`/* mine: ${f} */`);
    }
    await expect(tabs.locator('.dirty-dot')).toHaveCount(2);
    await page.waitForTimeout(700);
    // While the page is away: a bot rewrites main.js and deletes styles.css.
    await page.goto('about:blank');
    fs.writeFileSync(path.join(dir, 'main.js'), 'console.log("bot");\n');
    fs.unlinkSync(path.join(dir, 'styles.css'));
    allowFailedRequest(page, /file\?path=styles\.css/);
    allowFailedRequest(page, /\/styles\.css(\?|$)/);
    await openChat(page, crew, b.chats[0].id);
    await expect(page.locator('.toast', { hasText: 'main.js changed since your unsaved edits' })).toBeVisible();
    await expect(page.locator('.toast', { hasText: "styles.css isn't there any more" })).toBeVisible();
    await expect(tabs.locator('.dirty-dot')).toHaveCount(2);
    await expect(editor).toContainText('/* mine: main.js */');
    await tabs.locator('[role="tab"]', { hasText: 'styles.css' }).click();
    await expect(editor).toContainText('/* mine: styles.css */');

    // A read that fails keeps the tab; trying again brings the edits back, not the file on disk.
    await page.waitForTimeout(700);
    let fail = true;
    await page.route(/file\?path=main\.js/, (r) => {
      if (!fail) return r.continue();
      fail = false;
      return r.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Busy' }) });
    });
    allowFailedRequest(page, /file\?path=main\.js/);
    await page.reload();
    await tabs.locator('[role="tab"]', { hasText: 'main.js' }).click();
    await wb.getByRole('button', { name: 'Try again' }).click();
    await expect(editor).toContainText('/* mine: main.js */');
    await expect(tabs.locator('[role="tab"]', { hasText: 'main.js' }).locator('.dirty-dot')).toHaveCount(1);
  });

  test('saving and typing on is not news: no warning that the file changed on disk', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    const wb = page.locator('.computer.workbench');
    await wb.getByRole('button', { name: 'Explorer' }).click();
    await wb.locator('.wb-side .tree-row', { hasText: 'main.js' }).click();
    await wb.locator('.doc-editor:not(.hidden) .cm-content').click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('// one');
    const tab = wb.locator('.wb-editor-tabs [role="tab"]', { hasText: 'main.js' });
    await page.keyboard.press('ControlOrMeta+s');
    // Saved; typed on before the save's own change on disk is heard of.
    await expect(tab.locator('.dirty-dot')).toHaveCount(0);
    await page.keyboard.type(' two', { delay: 0 });
    await expect(tab.locator('.dirty-dot')).toHaveCount(1);
    await expect(tab).toHaveClass(/changed/);
    await page.waitForTimeout(300);
    expect(await page.locator('.toast').allInnerTexts()).not.toContainEqual(expect.stringContaining('changed on disk'));
    expect(fs.readFileSync(path.join(b.projects[0].path, 'main.js'), 'utf8')).toContain('// one');
  });

  test('keeps the one-tab layout when the pane is narrow', async ({ page, crew }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    await expect(page.locator('.computer .comp-tabs')).toBeVisible();
    await expect(page.locator('.computer.workbench')).toHaveCount(0);
  });
});
