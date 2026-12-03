import fs from 'node:fs';
import path from 'node:path';
import { xlsx } from '../fixtures/officeZip';
import { allowFailedRequest, expect, openChat, test } from './fixtures';

// The Files tab shows Excel files as a grid per sheet, and the Changes tab compares them row by row (server/docText).

const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'docs');
const SHOTS = process.env.CREW_SHOTS;

test.describe('Excel files', () => {
  test('show as a grid, sheet by sheet, and follow edits', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    const file = path.join(project.path, 'budget.xlsx');
    fs.copyFileSync(path.join(FIXTURES, 'budget-libreoffice.xlsx'), file);
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Files' }).click();
    await page.locator('.tree-row', { hasText: 'budget.xlsx' }).click();

    const grid = page.locator('.sheet-grid');
    await expect(grid).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.sheet-tab')).toHaveText(['Budget', 'Notes']);
    await expect(grid.locator('thead th')).toHaveText(['', 'A', 'B', 'C', 'D']);
    await expect(grid.locator('tbody tr').nth(1).locator('td')).toHaveText(['Rent', '3400', '2026-12-01', '12.5%']);
    await expect(grid.locator('tbody tr').nth(4).locator('td').nth(1)).toHaveText('4000.5');
    await expect(grid.locator('tbody tr').nth(1).locator('td').nth(1), 'numbers sit on the right').toHaveClass(/num/);
    await expect(page.locator('.editor-body')).not.toContainText('binary file');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'sheet-budget.png') });

    await page.locator('.sheet-tab', { hasText: 'Notes' }).click();
    await expect(grid.locator('tbody td').first()).toHaveText('Checked by Andrew');

    // A bot saves the workbook again: the grid follows, on the same sheet.
    fs.copyFileSync(path.join(FIXTURES, 'budget.xlsx'), file);
    fs.utimesSync(file, new Date(), new Date());
    await page.locator('.sheet-tab', { hasText: 'Budget' }).click();
    await expect(grid.locator('tbody tr').nth(3).locator('td').first()).toHaveText('销售汇总');
  });

  test('says when a file is not a workbook it can read', async ({ page, crew }) => {
    allowFailedRequest(page, /sheet-preview/);
    const b = await crew.api('GET', '/bootstrap');
    fs.writeFileSync(path.join(b.projects[0].path, 'broken.xlsx'), 'not a workbook');
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Files' }).click();
    await page.locator('.tree-row', { hasText: 'broken.xlsx' }).click();
    await expect(page.locator('.sheet-preview [role="alert"]')).toContainText("can't be read", { timeout: 15_000 });
  });

  test('show an uncommitted edit as a row by row diff', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    const file = path.join(project.path, 'budget.xlsx');
    const row = (cells: string[]) => `<row>${cells.map((c) => `<c t="inlineStr"><is><t>${c}</t></is></c>`).join('')}</row>`;
    const book = (rent: string) => xlsx([{ name: 'Budget', data: row(['Item', 'Amount']) + row(['Rent', rent]) + row(['Groceries', '612.5']) }]);
    fs.writeFileSync(file, book('3400'));
    expect((await crew.api('POST', `/projects/${project.id}/git/commit`, { message: 'add budget' })).status).toBe(200);
    fs.writeFileSync(file, book('3550'));
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Changes' }).click();
    const entry = page.locator('.git-section .turn-file', { hasText: 'budget.xlsx' });
    await expect(entry).toBeVisible({ timeout: 15_000 });
    await entry.click();
    await expect(page.locator('.git-section .diff-row.del')).toHaveText([/Rent \| 3400/]);
    await expect(page.locator('.git-section .diff-row.add')).toHaveText([/Rent \| 3550/]);
  });
});
