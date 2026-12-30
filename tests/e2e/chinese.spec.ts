// The interface in Chinese (web/src/i18n): every page, the server's own words, and switching.
import type { Page } from '@playwright/test';
import { allowFailedRequest, expect, openChat, test } from './fixtures';

/** Texts of the page with English words in a row that are not names or code: what a translation missed. */
async function english(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out = new Set<string>();
    // A command in a Chinese sentence ("请运行：sudo apt install socat") is no English.
    const words = (text: string) => (/\p{Script=Han}/u.test(text) ? text.replace(/\b(sudo|npm|git|claude|codex) [^\p{Script=Han}（），。：]*/gu, '') : text);
    const sentence = (text: string) => /[A-Za-z]{2,} [a-z]{2,} [a-z]{2,}/.test(words(text));
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      // Code, what is typed or shown as it is, and the page of the user's own project.
      if (!el || el.closest('code, pre, kbd, .mono, textarea, input, option, script, style, .cm-editor, .xterm, iframe')) continue;
      const text = (walker.currentNode.textContent || '').trim();
      if (sentence(text) && el.getClientRects().length) out.add(text);
    }
    for (const el of document.querySelectorAll('[title], [placeholder], [aria-label]'))
      for (const a of ['title', 'placeholder', 'aria-label']) {
        const text = el.getAttribute(a) || '';
        if (sentence(text) && !/[\\/{}]/.test(text)) out.add(`${a}: ${text}`);
      }
    return [...out];
  });
}

test('every page is in Chinese, with no English sentence left', async ({ page, crew }) => {
  await crew.api('PATCH', '/settings', { language: 'zh', superAgent: { enabled: true, router: { enabled: true }, watchdog: { enabled: true } } });
  // As on a computer that lacks a part of the sandbox, whatever this one has.
  await page.route('**/api/bootstrap', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.features.sandbox = {
      available: false,
      missing: ['socat'],
      hint: 'Missing socat in /usr/bin, /bin, /usr/local/bin (PATH is not searched: a copy there could be planted). On Ubuntu, run: sudo apt install socat',
    };
    await route.fulfill({ response, json });
  });
  await page.goto(crew.base);
  await page.waitForSelector('.composer');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  // The note the server left in the first chat.
  await expect(page.locator('.msg-list')).toContainText('欢迎使用 Crew');
  const left: Record<string, string[]> = {};
  const look = async (name: string) => {
    // (The sample project's name is the user's to change; an example shows real error texts.)
    const texts = (await english(page)).filter((x) => x !== 'My first site' && !x.startsWith('placeholder: 例如'));
    if (texts.length) left[name] = texts;
  };
  await look('chat');
  const pages = await page.locator('.sidebar nav button, .sidebar .nav button').count();
  expect(pages).toBeGreaterThan(5);
  for (let i = 0; i < pages; i++) {
    const button = page.locator('.sidebar nav button, .sidebar .nav button').nth(i);
    const name = (await button.textContent()) || String(i);
    await button.click();
    await page.waitForTimeout(400);
    await look(name);
  }
  expect(left).toEqual({});
});

test('a language chosen elsewhere is taken over when the page is next opened', async ({ page, crew }) => {
  const b = await crew.api('GET', '/bootstrap');
  await page.goto(crew.base);
  await page.waitForSelector('.composer');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await crew.api('PATCH', '/settings', { language: 'zh' });
  // An open page is not loaded again under the user: the next time it opens.
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await openChat(page, crew, b.chats[0].id);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
});

test('the language is chosen in Settings, and what was being typed is still there', async ({ page, crew }) => {
  await page.goto(crew.base);
  await page.locator('.composer textarea').fill('half a sentence');
  await page.locator('.sidebar').getByRole('button', { name: 'Settings' }).click();
  const chinese = page.getByRole('radiogroup', { name: 'Language' }).getByRole('radio', { name: '中文' });
  // Settings typed and not saved would be lost: it asks first, and does nothing on a no.
  await chinese.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await chinese.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Change' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  // Back where the user was.
  await expect(page.getByRole('radiogroup', { name: '语言' })).toBeVisible();
  await page.locator('.sidebar').getByRole('button', { name: '对话', exact: true }).click();
  await expect(page.locator('.composer textarea')).toHaveValue('half a sentence');
  expect((await crew.api('GET', '/bootstrap')).settings.language).toBe('zh');
  // And back.
  await page.locator('.sidebar').getByRole('button', { name: '设置' }).click();
  await page.getByRole('radiogroup', { name: '语言' }).getByRole('radio', { name: 'English' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '切换' }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test("the server's errors are in Chinese", async ({ page, crew }) => {
  allowFailedRequest(page, /\/api\/bots/);
  await crew.api('PATCH', '/settings', { language: 'zh' });
  await page.goto(crew.base);
  await page.waitForSelector('.composer');
  // A name that is taken: the server refuses it, in English.
  const taken = await crew.api('POST', '/bots', { name: 'Pixel', title: 'x' });
  expect(taken.error).toBe("There's already a bot called Pixel");
  await page.locator('.sidebar').getByRole('button', { name: '机器人' }).click();
  await page.getByRole('button', { name: '新建机器人' }).first().click();
  const form = page.getByRole('dialog');
  await form.getByRole('button', { name: '空白机器人' }).click();
  await form.locator('.blank-form .field.grow input').first().fill('Pixel');
  await form.getByRole('button', { name: '创建' }).click();
  await expect(page.locator('.toast')).toContainText('已经有一个叫 Pixel 的机器人');
});

test('an approval says in Chinese what it is for, with names and commands as they are', async ({ page, crew }) => {
  await crew.api('PATCH', '/settings', { language: 'zh' });
  await page.goto(crew.base);
  await page.locator('.sidebar').getByRole('button', { name: '设置' }).click();
  // The command guard's own page shows the same texts as an approval does.
  const box = page.getByLabel('要试的命令');
  await box.fill('rm -rf test');
  await box.press('Enter');
  await expect(page.locator('.approval-effects')).toContainText('删除：test');
  // The server itself says it in English, as it does to the bots.
  expect(JSON.stringify(await crew.api('POST', '/guard/check', { command: 'rm -rf test' }))).toContain('Deletes: test');
});

test.describe('a Chinese browser', () => {
  test.use({ locale: 'zh-CN' });
  test('gets the Chinese interface without choosing it', async ({ page, crew }) => {
    await page.goto(crew.base);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(page.locator('.sidebar')).toContainText('设置');
  });
});
