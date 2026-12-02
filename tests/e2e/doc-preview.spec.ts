import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import type { CrewServer } from '../helpers/server';
import { allowFailedRequest, expect, openChat, test } from './fixtures';

// The Files tab shows Word, PowerPoint and PDF files as page images (server/docPreview).

const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'docs');
const canRender = ['soffice', 'pdftoppm', 'pdfinfo', 'bwrap'].every((cmd) => {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});

async function setUp(page: Page, crew: CrewServer, files: Record<string, string>) {
  const b = await crew.api('GET', '/bootstrap');
  const project = b.projects[0];
  for (const [name, fixture] of Object.entries(files)) fs.copyFileSync(path.join(FIXTURES, fixture), path.join(project.path, name));
  await openChat(page, crew, b.chats[0].id);
  await page.locator('.comp-tab', { hasText: 'Files' }).click();
  return project as { id: string; path: string };
}

async function open(page: Page, name: string) {
  await page.locator('.tree-row', { hasText: name }).click();
}

/** Every page image has loaded and has pixels. */
async function pagesLoaded(page: Page) {
  return page.locator('.doc-page img').evaluateAll((imgs) => imgs.length > 0 && imgs.every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0));
}

test.describe('document preview in the Files tab', () => {
  test.skip(!canRender, 'needs LibreOffice, poppler and bubblewrap');

  test('shows each page of a Word file, and follows edits to it', async ({ page, crew }) => {
    const project = await setUp(page, crew, { 'report.docx': 'two-pages.docx' });
    await open(page, 'report.docx');
    const pages = page.locator('.doc-page');
    await expect(pages, 'one figure per page').toHaveCount(2, { timeout: 30_000 });
    await expect(pages.nth(0).locator('figcaption')).toHaveText('Page 1 of 2');
    await expect.poll(() => pagesLoaded(page), { timeout: 15_000 }).toBe(true);
    await expect(page.locator('.editor-body')).not.toContainText('binary file');

    // A bot (or anyone) saves the file again: the preview follows without reopening it.
    fs.copyFileSync(path.join(FIXTURES, 'one-page.docx'), path.join(project.path, 'report.docx'));
    await expect(pages, 'the edited file has one page').toHaveCount(1, { timeout: 30_000 });
    await expect(pages.nth(0).locator('figcaption')).toHaveText('Page 1 of 1');
    await expect.poll(() => pagesLoaded(page), { timeout: 15_000 }).toBe(true);
  });

  test('holds each slide its own shape before the image arrives', async ({ page, crew }) => {
    const project = await setUp(page, crew, { 'deck.pptx': 'three-slides.pptx' });
    const info = await crew.api('GET', `/projects/${project.id}/doc-preview?path=deck.pptx`);
    // Page images are held back, so what is measured is the space reserved for them, not the images.
    const held: (() => Promise<void>)[] = [];
    let release = false;
    await page.route('**/api/doc-preview/*/*', (route) => (release ? route.continue() : held.push(() => route.continue())));
    await open(page, 'deck.pptx');
    const imgs = page.locator('.doc-page img');
    await expect(imgs).toHaveCount(3, { timeout: 30_000 });
    await expect.poll(() => held.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(await imgs.nth(0).evaluate((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0), 'no image has arrived yet').toBe(false);
    const box = await imgs.nth(0).boundingBox();
    const want = info.sizes[0].w / info.sizes[0].h;
    expect(want, 'slides are landscape').toBeGreaterThan(1);
    expect(box && box.height > 0, 'space is reserved').toBe(true);
    expect(box && Math.abs(box.width / box.height - want) < 0.03, `reserved ${box?.width}×${box?.height}, slide ratio ${want.toFixed(3)}`).toBe(true);
    // Let the images through so the page ends without requests in flight.
    release = true;
    for (const go of held.splice(0)) await go();
    await expect.poll(() => pagesLoaded(page), { timeout: 15_000 }).toBe(true);
  });

  test('says it is working while the first render runs', async ({ page, crew }) => {
    await setUp(page, crew, { 'report.pdf': 'two-pages-pdf.pdf' });
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await page.route('**/doc-preview?**', async (route) => {
      await held;
      await route.continue();
    });
    await open(page, 'report.pdf');
    await expect(page.locator('.doc-preview-status')).toContainText('Rendering pages');
    release();
    await expect(page.locator('.doc-page')).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator('.doc-preview-status')).toHaveCount(0);
  });

  test('tells the user when only the first pages are shown', async ({ page, crew }) => {
    await setUp(page, crew, { 'long.pdf': 'two-pages-pdf.pdf' });
    // A 300-page document cut at 200 pages: the server's answer, shrunk to two pages for the test.
    await page.route('**/doc-preview?**', async (route) => {
      const res = await route.fetch();
      const info = await res.json();
      await route.fulfill({ response: res, json: { ...info, totalPages: 300, truncated: true } });
    });
    await open(page, 'long.pdf');
    await expect(page.locator('.doc-page')).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator('.doc-preview-note')).toHaveText('Showing the first 2 of 300 pages.');
    await expect(page.locator('.doc-page').nth(1).locator('figcaption')).toHaveText('Page 2 of 300');
  });

  test('attaches a page to the message by clicking it', async ({ page, crew }) => {
    await setUp(page, crew, { 'report.pdf': 'two-pages-pdf.pdf' });
    await open(page, 'report.pdf');
    await expect(page.locator('.doc-page')).toHaveCount(2, { timeout: 30_000 });
    await page.getByRole('button', { name: 'Attach page 2 to your message' }).click();
    const draft = page.locator('.composer .att-chip.att-docpage');
    await expect(draft).toHaveCount(1);
    await expect(draft).toHaveText('report.pdf · p.2');
    await page.locator('.composer textarea').fill('Make this page shorter');
    await page.keyboard.press('Enter');
    await expect(draft, 'the draft is cleared once sent').toHaveCount(0);
    const sent = page.locator('.msg.me .att-chip.att-docpage');
    await expect(sent).toHaveCount(1);
    await expect(sent).toHaveText('report.pdf · p.2');
  });

  test('explains a file it cannot show instead of failing quietly', async ({ page, crew }) => {
    const b = await crew.api('GET', '/bootstrap');
    fs.writeFileSync(path.join(b.projects[0].path, 'broken.docx'), 'not really a docx');
    await setUp(page, crew, {});
    allowFailedRequest(page, /\/doc-preview\?path=broken\.docx$/); // the 422 is the point
    await open(page, 'broken.docx');
    await expect(page.locator('.doc-preview-error')).toContainText('content does not match its type');
    await expect(page.locator('.doc-page')).toHaveCount(0);
  });
});
