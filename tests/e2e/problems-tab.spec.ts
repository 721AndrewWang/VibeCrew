import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../helpers/server';
import { expect, openChat, test } from './fixtures';

// The Problems tab: run the project's TypeScript compiler, see an error, go to its line, attach it to a message.

const SHOTS = process.env.CREW_SHOTS;

test.describe('Problems tab', () => {
  test('runs the checkers, shows what they found and attaches a problem to a message', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    const chatId = b.chats[0].id;
    const dir = project.path;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, devDependencies: { typescript: '*' } }));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [] }, include: ['src'] }));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'ok.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const x = 1;\nexport const n: number = "s";\n');

    await openChat(page, crew, chatId);
    await page.locator('.comp-tab', { hasText: 'Problems' }).click();
    await expect(page.locator('.tests-status')).toHaveText('TypeScript · not run yet');
    await page.getByRole('button', { name: 'Run checks' }).click();
    await expect(page.locator('.tests-status')).toHaveText(/^1 error · /, { timeout: 60_000 });
    await expect(page.locator('.comp-tab', { hasText: 'Problems' }).locator('.tab-badge')).toHaveText('1');

    // The file with an error is listed and open, with the problem's rule and place.
    await expect(page.locator('.t-file .fpath')).toHaveText(['src/b.ts']);
    const problem = page.locator('.p-problem.error');
    await expect(problem.locator('.p-message')).toHaveText("Type 'string' is not assignable to type 'number'.");
    await expect(problem.locator('.p-rule')).toHaveText('TS2322');
    await expect(problem.locator('.p-place')).toHaveText('2:14');
    await problem.locator('.p-problem-main').click();
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'problems-tab.png') });

    // Attach it, and send it.
    await problem.getByRole('button', { name: 'Attach to message' }).click();
    await expect(page.locator('.composer .att-chip.att-problem')).toHaveText('b.ts:2 · TS2322');
    await page.locator('.composer textarea').fill('Fix this');
    await page.keyboard.press('Enter');
    await expect(page.locator('.msg.me .att-chip.att-problem')).toHaveText('b.ts:2 · TS2322');
    const list = await crew.api('GET', `/chats/${chatId}/messages?limit=200`);
    const sent = list.messages.find((m: { text: string }) => m.text === 'Fix this');
    expect(sent.attachments).toEqual([expect.objectContaining({ kind: 'problem', tool: 'tsc', file: 'src/b.ts', line: 2, column: 14, severity: 'error', rule: 'TS2322' })]);

    // It opens the file at its line.
    await page.locator('.comp-tab', { hasText: 'Problems' }).click();
    await problem.getByRole('button', { name: 'Go to line 2' }).click();
    await expect(page.locator('.comp-tab.on')).toHaveText('Files');
    await expect(page.locator('.cm-activeLine')).toContainText('export const n: number = "s";');

    // Fixed, the next run is clean and the badge goes.
    fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const x = 1;\nexport const n: number = 2;\n');
    await page.locator('.comp-tab', { hasText: 'Problems' }).click();
    await page.getByRole('button', { name: 'Run checks' }).click();
    await expect(page.locator('.tests-status')).toHaveText(/^No problems · /, { timeout: 60_000 });
    await expect(page.locator('.tests-list')).toContainText('TypeScript found no problems.');
    await expect(page.locator('.comp-tab', { hasText: 'Problems' }).locator('.tab-badge')).toHaveCount(0);
  });
});
