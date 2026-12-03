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

  test('attach selected cells to the message', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    const chatId = b.chats[0].id;
    fs.copyFileSync(path.join(FIXTURES, 'budget-libreoffice.xlsx'), path.join(project.path, 'budget.xlsx'));
    await openChat(page, crew, chatId);
    await page.locator('.comp-tab', { hasText: 'Files' }).click();
    await page.locator('.tree-row', { hasText: 'budget.xlsx' }).click();
    const grid = page.locator('.sheet-grid');
    await expect(grid).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.sheet-selbar')).toHaveText('Select cells to attach them to your message.');

    // Drag from B2 to C3.
    const cell = (r: number, c: number) => grid.locator(`td[data-r="${r}"][data-c="${c}"]`);
    await cell(1, 1).hover();
    await page.mouse.down();
    await cell(2, 2).hover();
    await page.mouse.up();
    await expect(grid.locator('td.sel')).toHaveCount(4);
    await expect(page.locator('.sheet-range')).toHaveText('B2:C3');

    // Ctrl+C copies it as a spreadsheet would paste it; Escape drops it.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.keyboard.press('ControlOrMeta+c');
    const shownText = async (r: number, c: number) => (await cell(r, c).textContent()) ?? '';
    const want = [`${await shownText(1, 1)}\t${await shownText(1, 2)}`, `${await shownText(2, 1)}\t${await shownText(2, 2)}`].join('\n');
    expect(want).toContain('3400\t2026-12-01');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(want);
    await page.keyboard.press('Escape');
    await expect(grid.locator('td.sel')).toHaveCount(0);

    // Shift+click on a header takes whole columns from the anchor's.
    await cell(1, 1).click();
    await grid.locator('thead th[data-c="2"]').click({ modifiers: ['Shift'] });
    await expect(page.locator('.sheet-range')).toHaveText(/^B1:C\d+$/);

    await cell(1, 1).click();
    await cell(2, 2).click({ modifiers: ['Shift'] });
    // Shift+click grows it; a column header takes the whole column.
    await cell(3, 2).click({ modifiers: ['Shift'] });
    await expect(page.locator('.sheet-range')).toHaveText('B2:C4');
    await grid.locator('thead th[data-c="0"]').click();
    await expect(page.locator('.sheet-range')).toHaveText(/^A1:A\d+$/);
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(grid.locator('td.sel')).toHaveCount(0);

    await cell(1, 0).click();
    await cell(2, 1).click({ modifiers: ['Shift'] });
    await page.getByRole('button', { name: 'Attach to message' }).click();
    const draft = page.locator('.composer .att-chip.att-cells');
    await expect(draft).toHaveText('budget.xlsx · Budget!A2:B3');
    await page.locator('.composer textarea').fill('Why is rent so high?');
    await page.keyboard.press('Enter');
    await expect(draft, 'the draft is cleared once sent').toHaveCount(0);
    await expect(page.locator('.msg.me .att-chip.att-cells')).toHaveText('budget.xlsx · Budget!A2:B3');

    const list = await crew.api('GET', `/chats/${chatId}/messages?limit=200`);
    const sent = list.messages.find((m: { text: string }) => m.text === 'Why is rent so high?');
    expect(sent.attachments).toEqual([
      expect.objectContaining({
        kind: 'cells',
        path: 'budget.xlsx',
        sheet: 'Budget',
        range: 'A2:B3',
        rows: [
          ['Rent', '3400'],
          [expect.any(String), expect.any(String)],
        ],
      }),
    ]);
    expect(sent.attachments[0].cut).toBeUndefined();
  });

  test('show a CSV as a table, follow edits to its text, and read GB18030', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    fs.writeFileSync(path.join(project.path, 'costs.csv'), 'Item,Amount\nRent,3400\n"Food, misc",612.5\n');
    // 项目,金额 / 房租,3400, as Excel saves it on a Chinese system.
    fs.writeFileSync(path.join(project.path, 'gb.csv'), Buffer.from([0xcf, 0xee, 0xc4, 0xbf, 0x2c, 0xbd, 0xf0, 0xb6, 0xee, 0x0a, 0xb7, 0xbf, 0xd7, 0xe2, 0x2c, 0x33, 0x34, 0x30, 0x30, 0x0a]));
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Files' }).click();
    await page.locator('.tree-row', { hasText: 'costs.csv' }).click();

    const grid = page.locator('.sheet-grid');
    await expect(grid).toBeVisible({ timeout: 15_000 });
    await expect(grid.locator('thead th')).toHaveText(['', 'A', 'B']);
    await expect(grid.locator('tbody tr').nth(2).locator('td')).toHaveText(['Food, misc', '612.5']);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'csv-table.png') });

    // The text view edits the file; the table follows before it is saved.
    await page.getByRole('group', { name: 'Show as' }).getByRole('button', { name: 'Text' }).click();
    await expect(grid).toHaveCount(0);
    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('Gas,80');
    await page.getByRole('group', { name: 'Show as' }).getByRole('button', { name: 'Table' }).click();
    await expect(grid.locator('tbody tr').nth(3).locator('td')).toHaveText(['Gas', '80']);

    // Unsaved, its cells can be selected but not attached: the bot would read other values.
    await grid.locator('td[data-r="3"][data-c="0"]').click();
    const attachButton = page.getByRole('button', { name: 'Attach to message' });
    await expect(attachButton).toBeDisabled();
    await expect(page.locator('.sheet-selbar')).toContainText('Save the file');
    // Ctrl/⌘+S saves from the table too.
    await page.keyboard.press('ControlOrMeta+s');
    await expect(attachButton).toBeEnabled();
    expect(fs.readFileSync(path.join(project.path, 'costs.csv'), 'utf8')).toContain('Gas,80');

    // Cells attach like an Excel file's, the file's name standing for the sheet.
    await grid.locator('td[data-r="1"][data-c="0"]').click();
    await grid.locator('td[data-r="1"][data-c="1"]').click({ modifiers: ['Shift'] });
    await page.getByRole('button', { name: 'Attach to message' }).click();
    await expect(page.locator('.composer .att-chip.att-cells')).toHaveText('costs.csv · costs!A2:B2');

    // Not UTF-8: the server reads it for the table.
    page.once('dialog', (d) => d.accept());
    await page.locator('.tree-row', { hasText: 'gb.csv' }).click();
    await expect(grid.locator('tbody tr').nth(1).locator('td')).toHaveText(['房租', '3400'], { timeout: 15_000 });
    await expect(grid.locator('tbody tr').first().locator('td')).toHaveText(['项目', '金额']);
    // Its text can't be edited here: saving it would lose the characters the browser couldn't read.
    // (It can still be shown as a chart, so the switch is there, without Text.)
    await expect(page.getByRole('group', { name: 'Show as' }).getByRole('button', { name: 'Text' })).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Show as' }).getByRole('button', { name: 'Chart' })).toHaveCount(1);
  });
});
