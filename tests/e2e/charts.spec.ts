import fs from 'node:fs';
import path from 'node:path';
import { expect, openChat, test } from './fixtures';

// The Files tab draws an Excel or CSV file as a chart (shared/chart), and a chart attaches to a message.

const SHOTS = process.env.CREW_SHOTS;
const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'docs');

test.describe('charts', () => {
  test('a CSV file as a chart: the suggested one, then other kinds and columns, attached to a message', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    fs.writeFileSync(path.join(project.path, 'sales.csv'), 'Month,Revenue,Cost\n2026-01,1200,800\n2026-02,1350,820\n2026-03,980,900\n');
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Files' }).click();
    await page.locator('.tree-row', { hasText: 'sales.csv' }).click();
    await page.getByRole('button', { name: 'Chart' }).click();

    const chart = page.locator('.chart-view');
    await expect(chart.locator('svg polyline')).toHaveCount(2);
    await expect(chart.getByLabel('Chart type')).toHaveValue('line');
    await expect(chart.getByLabel('X axis')).toHaveValue('0');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'chart.png') });

    await chart.getByLabel('Chart type').selectOption('bar');
    await expect(chart.locator('svg rect.bar')).toHaveCount(6);
    await chart.getByRole('checkbox', { name: 'Cost' }).uncheck();
    await expect(chart.locator('svg rect.bar')).toHaveCount(3);

    await chart.getByRole('button', { name: 'Attach to message' }).click();
    await expect(page.locator('.composer .att-chip.att-chart')).toHaveText('sales.csv · Revenue by Month');

    // The chart follows the file when it changes.
    fs.writeFileSync(path.join(project.path, 'sales.csv'), 'Month,Revenue,Cost\n2026-01,1200,800\n2026-02,1350,820\n2026-03,980,900\n2026-04,1500,910\n');
    await expect(chart.locator('svg rect.bar')).toHaveCount(4);
  });

  test('a sheet of a workbook as a chart', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    fs.copyFileSync(path.join(FIXTURES, 'budget-libreoffice.xlsx'), path.join(b.projects[0].path, 'budget.xlsx'));
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Files' }).click();
    await page.locator('.tree-row', { hasText: 'budget.xlsx' }).click();
    await expect(page.locator('.sheet-grid')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Chart' }).click();
    await expect(page.locator('.chart-svg svg')).toBeVisible();
    await expect(page.locator('.sheet-tab')).toHaveText(['Budget', 'Notes']);
  });
});
