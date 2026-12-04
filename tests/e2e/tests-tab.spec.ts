import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../helpers/server';
import { expect, openChat, test } from './fixtures';

// The Tests tab: run the project's vitest tests, see a failure, open its line, attach it to a message.

const SHOTS = process.env.CREW_SHOTS;

test.describe('Tests tab', () => {
  test('runs the tests, shows why one failed and attaches it to a message', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    const chatId = b.chats[0].id;
    const dir = project.path;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, devDependencies: { vitest: '*' } }));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['tests/**/*.test.mjs'] } };\n");
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'ok.test.mjs'), "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n");
    fs.writeFileSync(
      path.join(dir, 'tests', 'math.test.mjs'),
      "import { describe, expect, it } from 'vitest';\ndescribe('math', () => {\n  it('adds', () => { expect(1 + 1).toBe(2); });\n  it('compares', () => {\n    expect({ a: 1 }).toEqual({ a: 2 });\n  });\n});\n",
    );

    await openChat(page, crew, chatId);
    await page.locator('.comp-tab', { hasText: 'Tests' }).click();
    await expect(page.locator('.tests-status')).toHaveText('Vitest · not run yet');
    await page.getByRole('button', { name: 'Run all' }).click();
    await expect(page.locator('.tests-status')).toHaveText(/^1 failed · 2 passed · /, { timeout: 60_000 });
    await expect(page.locator('.comp-tab', { hasText: 'Tests' }).locator('.tab-badge')).toHaveText('1');

    // The failed file comes first and open; the passing one stays closed.
    await expect(page.locator('.t-file .fpath')).toHaveText(['tests/math.test.mjs', 'tests/ok.test.mjs']);
    const failed = page.locator('.t-test.failed');
    await expect(failed.locator('.t-name')).toHaveText('math › compares');
    await failed.locator('.t-test-head').click();
    await expect(failed.locator('.t-message')).toContainText('expected { a: 1 } to deeply equal { a: 2 }');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'tests-tab.png') });

    // Attach it, and send it.
    await failed.getByRole('button', { name: 'Attach to message' }).click();
    const draft = page.locator('.composer .att-chip.att-test');
    await expect(draft).toHaveText('math.test.mjs · compares');
    await page.locator('.composer textarea').fill('Fix this test');
    await page.keyboard.press('Enter');
    await expect(page.locator('.msg.me .att-chip.att-test')).toHaveText('math.test.mjs · compares');
    const list = await crew.api('GET', `/chats/${chatId}/messages?limit=200`);
    const sent = list.messages.find((m: { text: string }) => m.text === 'Fix this test');
    expect(sent.attachments).toEqual([
      expect.objectContaining({ kind: 'test', runner: 'vitest', file: 'tests/math.test.mjs', titles: ['math', 'compares'], line: 4, message: expect.stringContaining('deeply equal') }),
    ]);

    // A frame opens the file at its line.
    await page.locator('.comp-tab', { hasText: 'Tests' }).click();
    await failed.locator('.t-frame', { hasText: 'tests/math.test.mjs:5' }).click();
    await expect(page.locator('.comp-tab.on')).toHaveText('Files');
    await expect(page.locator('.cm-activeLine')).toContainText('expect({ a: 1 }).toEqual({ a: 2 });');

    // With the file open and edited, a frame only moves to the line: the unsaved edit stays.
    await page.locator('.cm-content').press('End');
    await page.keyboard.type(' // unsaved');
    await page.locator('.comp-tab', { hasText: 'Tests' }).click();
    await failed.locator('.t-frame', { hasText: 'tests/math.test.mjs:5' }).click();
    await expect(page.locator('.cm-activeLine')).toContainText('// unsaved');
    await page.locator('.cm-content').press('ControlOrMeta+z');

    // Fix it, and run just that file again.
    fs.writeFileSync(path.join(dir, 'tests', 'math.test.mjs'), "import { expect, it } from 'vitest';\nit('compares', () => { expect({ a: 2 }).toEqual({ a: 2 }); });\n");
    await page.locator('.comp-tab', { hasText: 'Tests' }).click();
    await page.getByRole('button', { name: 'Run failed files' }).click();
    await expect(page.locator('.tests-status')).toHaveText(/^Ran 1 file · 1 passed · /, { timeout: 60_000 });
    await expect(page.locator('.t-file .fpath')).toHaveText(['tests/math.test.mjs']);
    await expect(page.locator('.comp-tab', { hasText: 'Tests' }).locator('.tab-badge')).toHaveCount(0);
  });

  test("shows a bot's own run, with the bot's name", async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const dir = b.projects[0].path;
    const chief = b.bots.find((x: { name: string }) => x.name === 'Chief');
    const chatId = b.chats.find((c: { kind: string; botIds: string[] }) => c.kind === 'dm' && c.botIds[0] === chief.id).id;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, devDependencies: { vitest: '*' } }));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'vitest.config.mjs'), "export default { test: { include: ['tests/**/*.test.mjs'] } };\n");
    fs.mkdirSync(path.join(dir, 'tests'));
    fs.writeFileSync(path.join(dir, 'tests', 'math.test.mjs'), "import { expect, it } from 'vitest';\nit('compares', () => { expect(1).toBe(2); });\n");

    await openChat(page, crew, chatId);
    await page.locator('.comp-tab', { hasText: 'Tests' }).click();
    await page.locator('.composer textarea').fill('please run the tests');
    await page.keyboard.press('Enter');
    await expect(page.locator('.tests-status')).toHaveText(/^Run by Chief · 1 failed · 0 passed · /, { timeout: 60_000 });
    await expect(page.locator('.t-test.failed .t-name')).toHaveText('compares');
    await expect(page.locator('.msg.bot').last()).toContainText('Tests failed: 1 failed', { timeout: 30_000 });
  });

  test("runs the project's own test command, set in its settings, and reads its JUnit XML", async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const dir = b.projects[0].path;
    fs.writeFileSync(path.join(dir, 'calc_test.go'), 'package calc\n');
    fs.writeFileSync(
      path.join(dir, 'report.src'),
      '<testsuite><testcase classname="calc" name="TestAdd" file="calc_test.go" line="3"/><testcase classname="calc" name="TestDiv" file="calc_test.go" line="9"><failure message="want 2, got 3">calc_test.go:11: want 2, got 3</failure></testcase></testsuite>',
    );
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.sb-nav-item[title="Projects"]').click();
    await page.locator('.pc-actions').first().getByRole('button', { name: 'Settings' }).click();
    await page
      .locator('.field', { has: page.locator('label', { hasText: /^Test command$/ }) })
      .locator('input')
      .fill('cp report.src report.xml; exit 1');
    await page
      .locator('.field', { has: page.locator('label', { hasText: /^Test report file$/ }) })
      .locator('input')
      .fill('report.xml');
    await page.locator('.btn.primary', { hasText: /Save$/ }).click();
    await expect(page.locator('.toast', { hasText: 'Project settings saved' })).toBeVisible();

    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Tests' }).click();
    await expect(page.locator('.tests-status')).toHaveText('The test command · not run yet');
    await page.getByRole('button', { name: 'Run all' }).click();
    await expect(page.locator('.tests-status')).toHaveText(/^1 failed · 1 passed · /, { timeout: 30_000 });
    await expect(page.locator('.t-test.failed .t-name')).toHaveText('TestDiv');
    // It runs every test: no file is run by itself.
    await expect(page.getByRole('button', { name: 'Run failed files' })).toHaveCount(0);
    await expect(page.locator('.t-file-head').getByTitle(/again$/)).toHaveCount(0);
  });

  test('says when a project has no test runner', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Tests' }).click();
    await expect(page.getByRole('heading', { name: 'No tests to run yet' })).toBeVisible();
  });
});
