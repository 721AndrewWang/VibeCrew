import { execFileSync } from 'node:child_process';
import { expect, openChat, test } from './fixtures';

// A repository Crew won't run git in (server/safeGit.ts) says why in the Changes tab, and how to fix
// it, instead of looking like a folder that is not a repository yet.

test('the Changes tab names the git settings Crew refuses, and offers no commit', async ({ page, crew }) => {
  const b = await crew.api('GET', '/bootstrap');
  const project = b.projects[0];
  execFileSync('git', ['config', 'mailmap.file', '/elsewhere/mailmap'], { cwd: project.path, env: { ...process.env, ...crew.env } });

  await openChat(page, crew, b.chats[0].id);
  await page.locator('.comp-tab', { hasText: 'Changes' }).click();
  const refused = page.locator('.git-section .git-refused');
  await expect(refused).toContainText('mailmap.file', { timeout: 15_000 });
  await expect(refused).toContainText('git config --local --unset-all mailmap.file');
  await expect(page.locator('.git-section')).not.toContainText('not a Git repo yet');
  await expect(page.locator('.git-section .commit-box')).toHaveCount(0);
});
