// The first-use guide (web/src/components/Guide.tsx): shown once to someone new, and out of the way after.
import type { Page } from '@playwright/test';
import { allowFailedRequest, expect, test } from './fixtures';

test.use({ guide: true });

const dialog = (page: Page) => page.getByRole('dialog');

test('someone new is led through language, model and project, then around the page, once', async ({ page, crew }) => {
  await page.goto(crew.base);
  await expect(dialog(page)).toContainText('Welcome to Crew');

  // A click beside it does not lose the guide.
  await page.mouse.click(5, 5);
  await dialog(page).getByRole('button', { name: 'Next' }).click();

  // No model is connected in a test: the settings for it are here, and it can wait.
  await expect(dialog(page)).toContainText('Connect a model');
  await expect(dialog(page)).toContainText('Connection method');
  await dialog(page).getByRole('button', { name: 'Do it later' }).click();

  // The sample project is ready; a dialog of the guide's own comes back to it.
  await expect(dialog(page)).toContainText('This chat works in My first site now.');
  await dialog(page).getByRole('button', { name: 'Open my own folder' }).click();
  await expect(dialog(page)).not.toContainText('Choose a project');
  await dialog(page).getByRole('button', { name: 'Close' }).click();
  await expect(dialog(page)).toContainText('Choose a project');
  await dialog(page).getByRole('button', { name: 'Next' }).click();

  // Each place it talks about is lit, and the words are on the page beside it.
  for (const [title, at] of [
    ['Who you talk to', '.sidebar'],
    ['Say what you want', '.composer'],
    ['How much they may do alone', '.composer .switch-pill'],
    ['See the result, and undo edits', '.computer'],
  ]) {
    await expect(dialog(page)).toContainText(title);
    const place = (await page.locator(at).first().boundingBox())!;
    await expect.poll(async () => Math.round((await page.locator('.guide-light').boundingBox())!.x)).toBe(Math.round(place.x - 4));
    const words = (await dialog(page).boundingBox())!;
    const size = page.viewportSize()!;
    expect(words.x).toBeGreaterThanOrEqual(0);
    expect(words.y).toBeGreaterThanOrEqual(0);
    expect(words.x + words.width).toBeLessThanOrEqual(size.width);
    expect(words.y + words.height).toBeLessThanOrEqual(size.height);
    await dialog(page)
      .getByRole('button', { name: /^(Next|Start working)$/ })
      .click();
  }
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(async () => (await crew.api('GET', '/bootstrap')).settings.guideDone).toBe(true);
  await page.reload();
  await page.waitForSelector('.composer');
  await expect(dialog(page)).toHaveCount(0);
});

test('choosing Chinese turns the page Chinese and the guide goes on from there', async ({ page, crew }) => {
  await page.goto(crew.base);
  await dialog(page).getByRole('radio', { name: '中文' }).click();
  await expect(dialog(page)).toContainText('欢迎使用 Crew');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await dialog(page).getByRole('button', { name: '下一步' }).click();
  await expect(dialog(page)).toContainText('连接模型');
  // Loaded again in the middle, it is where it was.
  await page.reload();
  await expect(dialog(page)).toContainText('连接模型');
});

test('signing in in the terminal puts the guide aside until the user comes back', async ({ page, crew }) => {
  await page.goto(crew.base);
  await dialog(page).getByRole('button', { name: 'Next' }).click();
  const signIn = dialog(page).getByRole('button', { name: 'Sign in from Crew terminal' });
  test.skip(!(await signIn.isVisible()), 'Claude Code is not installed here, so there is nothing to sign in with');
  await signIn.click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('.guide-card')).toContainText('Finish signing in in the terminal');
  await page.locator('.guide-card').getByRole('button', { name: 'Back to the guide' }).click();
  await expect(dialog(page)).toContainText('Connect a model');
});

test('skipped, it does not come back, but Settings can show it again', async ({ page, crew }) => {
  await page.goto(crew.base);
  await dialog(page).getByRole('button', { name: 'Skip the guide' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(async () => (await crew.api('GET', '/bootstrap')).settings.guideDone).toBe(true);
  await page.reload();
  await page.waitForSelector('.composer');
  await expect(dialog(page)).toHaveCount(0);
  await page.locator('.sidebar').getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Show the guide' }).click();
  await expect(dialog(page)).toContainText('Welcome to Crew');
});

test('on a phone the guide sets up and leaves out the look around', async ({ page, crew }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(crew.base);
  await dialog(page).getByRole('button', { name: 'Next' }).click();
  await dialog(page).getByRole('button', { name: 'Do it later' }).click();
  await dialog(page).getByRole('button', { name: 'Next' }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('.composer')).toBeVisible();
});

test('the page behind takes neither keys nor focus while its places are shown', async ({ page, crew }) => {
  await page.goto(crew.base);
  for (const name of ['Next', 'Do it later', 'Next', 'Next']) await dialog(page).getByRole('button', { name }).click();
  await expect(dialog(page)).toContainText('Say what you want');
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog(page).evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  // Something of the page asks for the focus: it does not get it, and what is typed goes nowhere.
  await page.locator('.composer textarea').evaluate((el) => el.focus());
  await page.keyboard.type('hello');
  await expect(page.locator('.composer textarea')).toHaveValue('');
  await expect(dialog(page)).toContainText('Say what you want');
  // A press on the dimmed page does not take the keyboard from it either.
  await page.mouse.click(900, 300);
  await page.keyboard.press('ArrowLeft');
  await expect(dialog(page)).toContainText('Who you talk to');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
});

test('finished on one device, the guide is over on the others, and a lost connection does not bring it back', async ({ page, crew }) => {
  await page.goto(crew.base);
  await dialog(page).getByRole('button', { name: 'Next' }).click();
  await expect(dialog(page)).toContainText('Connect a model');
  await crew.api('PATCH', '/settings', { guideDone: true });
  await expect(dialog(page)).toHaveCount(0);
  await page.reload();
  await page.waitForSelector('.composer');
  await expect(dialog(page)).toHaveCount(0);
});

test('skipped while the server could not be told, it does not come back when the connection does', async ({ page, crew }) => {
  allowFailedRequest(page, /\/api\/settings/);
  let drop = () => {};
  await page.routeWebSocket(/\/ws/, (ws) => {
    ws.connectToServer();
    drop = () => void ws.close();
  });
  await page.goto(crew.base);
  await page.route('**/api/settings', (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 400, json: { error: 'no' } }) : route.continue()));
  await dialog(page).getByRole('button', { name: 'Skip the guide' }).click();
  await expect(dialog(page)).toHaveCount(0);
  // The connection is lost and comes back: the page takes the server's state anew, where the guide is still due.
  const again = page.waitForResponse('**/api/bootstrap');
  drop();
  expect((await (await again).json()).settings.guideDone).toBe(false);
  await expect(page.locator('.offline-bar')).toHaveCount(0);
  await expect(dialog(page)).toHaveCount(0);
});

test('when the place it shows goes from the page, the guide goes on or ends instead of vanishing', async ({ page, crew }) => {
  await page.goto(crew.base);
  for (const name of ['Next', 'Do it later', 'Next', 'Next', 'Next']) await dialog(page).getByRole('button', { name }).click();
  await expect(dialog(page)).toContainText('How much they may do alone');
  await page.setViewportSize({ width: 500, height: 780 });
  await page.addStyleTag({ content: '.composer .switch-pill { display: none !important }' });
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(async () => (await crew.api('GET', '/bootstrap')).settings.guideDone).toBe(true);
});
