// ADR 111 phase 4: a bot's engine is one of its basic settings. Choosing Codex says whether Codex
// can run on this computer (and if not, what to do) and what a bot on Codex doesn't have yet; the
// model field then takes a Codex model, empty for Codex's own default.
import { expect, test } from './fixtures';

test('a bot can be set to run on Codex, and back to Claude Code', async ({ page, crew }) => {
  const b = await crew.api('GET', '/bootstrap');
  const chief = b.bots.find((x: any) => x.name === 'Chief');
  await page.goto(crew.base);
  await page.locator('.sb-nav-item[title="Bots"]').click();
  await page.locator('.bot-card', { hasText: 'Chief' }).locator('.bc-avatar').click();
  const engine = page.getByLabel('Engine');
  await expect(engine).toHaveValue('claude-code');
  await engine.selectOption('codex');
  // Whether it can run here: in this test, Codex isn't set up, and the editor says what to do.
  await expect(page.locator('.engine-status')).toBeVisible();
  await expect(page.locator('.engine-status')).toContainText(/Codex|bubblewrap|Linux/);
  await expect(page.locator('.engine-missing')).toContainText('Workers');
  const model = page.getByPlaceholder("Codex's default");
  await model.fill('gpt-5.5');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await crew.api('GET', '/bootstrap')).bots.find((x: any) => x.id === chief.id)).toMatchObject({ engine: 'codex', model: 'gpt-5.5' });

  await page.locator('.bot-card', { hasText: 'Chief' }).locator('.bc-avatar').click();
  await expect(page.getByLabel('Engine')).toHaveValue('codex');
  await page.getByLabel('Engine').selectOption('claude-code');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await crew.api('GET', '/bootstrap')).bots.find((x: any) => x.id === chief.id).engine).toBeUndefined();
});
