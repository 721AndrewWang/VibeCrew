import { expect, openChat, test } from './fixtures';

// The right pane laid out as an editor's workbench once it is wide enough: an activity bar of views
// (Explorer, Source Control, Testing) beside a side bar, editor tabs (Preview, Files, API), a bottom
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
    await expect(wb.locator('.wb-activity button')).toHaveCount(3);
    await wb.getByRole('button', { name: 'Explorer' }).click();
    const side = wb.locator('.wb-side');
    await expect(side).toBeVisible();
    await side.locator('.tree-row', { hasText: 'index.html' }).click();
    await expect(wb.locator('.wb-editor-tabs [role="tab"].on')).toHaveText(/Files/);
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
    await page.locator('.wb-editor-tabs [role="tab"]', { hasText: 'Files' }).click();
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

  test('keeps the one-tab layout when the pane is narrow', async ({ page, crew }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    await expect(page.locator('.computer .comp-tabs')).toBeVisible();
    await expect(page.locator('.computer.workbench')).toHaveCount(0);
  });
});
