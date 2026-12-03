import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, openChat, test } from './fixtures';

// The Changes tab compares Word and PowerPoint files by their text (server/docText).

const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'docs');

test.describe('comparing Word files in the Changes tab', () => {
  test('shows an uncommitted edit to a Word file as a text diff', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const project = b.projects[0];
    const doc = path.join(project.path, 'report.docx');
    fs.copyFileSync(path.join(FIXTURES, 'two-pages.docx'), doc);
    expect((await crew.api('POST', `/projects/${project.id}/git/commit`, { message: 'add report' })).status).toBe(200);
    fs.copyFileSync(path.join(FIXTURES, 'one-page.docx'), doc);

    await openChat(page, crew, b.chats[0].id);
    await page.locator('.comp-tab', { hasText: 'Changes' }).click();
    const file = page.locator('.git-section .turn-file', { hasText: 'report.docx' });
    await expect(file).toBeVisible({ timeout: 15_000 });
    await file.click();
    await expect(page.locator('.git-section .diff-note')).toContainText("Comparing the document's body text");
    await expect(page.locator('.git-section .diff-row.del')).toContainText(['Quarterly report', 'Page one text.', 'Page two text.']);
    await expect(page.locator('.git-section .diff-row.add')).toContainText(['Revised report', 'Now on a single page.']);
    await expect(page.locator('.git-section')).not.toContainText('Binary files');
  });

  test("shows what a bot's turn changed in a Word file, and says when the text stayed the same", async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    const chat = b.chats[0];
    const project = b.projects.find((p: { id: string }) => p.id === chat.projectId) ?? b.projects[0];
    fs.copyFileSync(path.join(FIXTURES, 'one-page.docx'), path.join(project.path, 'report.docx'));
    fs.copyFileSync(path.join(FIXTURES, 'one-page.docx'), path.join(project.path, 'styled.docx'));
    // A turn as the recorder leaves it after a command rewrote two documents.
    const turn = {
      id: crypto.randomUUID(),
      chatId: chat.id,
      botId: b.bots[0].id,
      messageId: 'm',
      projectId: project.id,
      startedAt: Date.now() - 1000,
      endedAt: Date.now(),
      files: [
        { path: 'report.docx', source: 'watch', binary: true, textBefore: 'Revised report\nTotal: 120', textAfter: 'Revised report\nNow on a single page.' },
        { path: 'styled.docx', source: 'watch', binary: true, textBefore: 'Revised report\nNow on a single page.', textAfter: 'Revised report\nNow on a single page.' },
      ],
    };
    fs.mkdirSync(path.join(crew.home, 'turns', chat.id), { recursive: true });
    fs.writeFileSync(path.join(crew.home, 'turns', chat.id, `${turn.id}.json`), JSON.stringify(turn));

    await openChat(page, crew, chat.id);
    await page.locator('.comp-tab', { hasText: 'Changes' }).click();
    const report = page.locator('.turn-file', { hasText: 'report.docx' }).first();
    await expect(report, 'listed as modified, not as changed by a command').toContainText('Modified', { timeout: 15_000 });
    await report.click();
    await expect(page.locator('.diff-row.del')).toContainText(['Total: 120']);
    await expect(page.locator('.diff-row.add')).toContainText(['Now on a single page.']);
    await expect(page.getByText('Binary file, no diff available')).toHaveCount(0);

    await page.locator('.turn-file', { hasText: 'styled.docx' }).first().click();
    await expect(page.getByText("The body text didn't change; only formatting, images, layout, headers or notes did.")).toBeVisible();
  });
});
