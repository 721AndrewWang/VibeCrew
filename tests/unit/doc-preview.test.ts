import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DATA } from '../../server/config';
import { BWRAP_DIRS, docPageText, docPreview, docPreviewPage, docPreviewStats, isPreviewable } from '../../server/docPreview';
import { credentialPath } from '../../server/guard';
import { guardContext } from '../../server/safety';
import type { Project } from '../../shared/types';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'docs');

/** Where the preview looks: the sandbox's PATH for its tools, the system's own folders for bwrap. */
function inSystem(cmd: string): boolean {
  return ['/usr/bin', '/bin', '/usr/local/bin'].some((d) => fs.existsSync(path.join(d, cmd)));
}
// Rendering needs LibreOffice, poppler and bubblewrap; machines without them skip these.
const canRender = ['soffice', 'pdftoppm', 'pdfinfo', 'bwrap'].every(inSystem);

let dir: string;
let outside: string;
let project: Project;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-docprev-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-docprev-out-'));
  for (const f of fs.readdirSync(FIXTURES)) fs.copyFileSync(path.join(FIXTURES, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'plain text');
  fs.copyFileSync(path.join(FIXTURES, 'two-pages.docx'), path.join(outside, 'secret.docx'));
  fs.symlinkSync(path.join(outside, 'secret.docx'), path.join(dir, 'link.docx'));
  project = { id: 'p_docprev', name: 'Doc preview', path: dir } as Project;
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.CREW_DOC_PREVIEW_MAX_PAGES;
  delete process.env.CREW_DOC_PREVIEW_TIMEOUT_MS;
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const KEY = 'a'.repeat(64);

describe('isPreviewable', () => {
  it('takes Word, PowerPoint and PDF files, in any letter case', () => {
    for (const p of ['a.docx', 'b/c.PPTX', 'd.pdf', 'e.Pdf']) expect(isPreviewable(p), p).toBe(true);
  });
  it('refuses everything else', () => {
    for (const p of ['a.txt', 'b.xlsx', 'c.doc', 'docx', 'd.docx.txt', '']) expect(isPreviewable(p), p).toBe(false);
  });
});

describe('docPreview guards', () => {
  it('refuses a path outside the project', async () => {
    await expect(docPreview(project, '../x.docx')).rejects.toMatchObject({ status: 400 });
  });
  it('refuses a link that leads outside the project', async () => {
    await expect(docPreview(project, 'link.docx')).rejects.toMatchObject({ status: 400 });
  });
  it('refuses a file type it cannot preview', async () => {
    await expect(docPreview(project, 'notes.txt')).rejects.toMatchObject({ status: 415 });
  });
  it('says so when the file is missing', async () => {
    await expect(docPreview(project, 'missing.docx')).rejects.toMatchObject({ status: 404 });
  });
  it('refuses a named pipe at once instead of waiting on it', async () => {
    // An agent can make one; opening it for reading would block the whole server until a writer came.
    execFileSync('mkfifo', [path.join(dir, 'pipe.pdf')]);
    await expect(docPreview(project, 'pipe.pdf')).rejects.toMatchObject({ status: 400 });
  });
  it('has its cache folder, private to the user, before any preview', () => {
    // An absent folder can't be denied to a sandbox started before it appears.
    expect((fs.statSync(DATA.docPreviews).mode & 0o777).toString(8)).toBe('700');
  });
  it('refuses a page number that is not a positive whole number', () => {
    for (const page of [0, -1, 1.5, Number.NaN]) expect(() => docPreviewPage(KEY, page), String(page)).toThrow(expect.objectContaining({ status: 400 }));
  });
  it("keeps agents' commands from reading the page cache", () => {
    const ctx = guardContext(dir, project);
    expect(credentialPath(path.join(DATA.docPreviews, KEY, '1.png'), ctx)).not.toBeNull();
    expect(credentialPath(path.join(dir, 'two-pages.docx'), ctx)).toBeNull();
  });
  it('has no page text for a key or page it does not know', () => {
    for (const [key, page] of [
      ['../../etc', 1],
      [KEY, 1],
      [KEY, 0],
      [KEY, 1.5],
    ] as const)
      expect(docPageText(key, page), `${key} ${page}`).toBeNull();
  });
  it('refuses a key that is not one of its own', () => {
    for (const key of ['../../etc', 'A'.repeat(64), 'a'.repeat(63), '']) expect(() => docPreviewPage(key, 1), key).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => docPreviewPage(KEY, 1)).toThrow(expect.objectContaining({ status: 404 }));
  });
});

// Missing tools and a sandbox that cannot start are the machine's problem, not the document's: the
// user is told which tool to install (501), and only the document's own failures say it could not
// be rendered (422). A fake bwrap, named by CREW_BWRAP, prints what the real one prints in each case.
describe('docPreview on a machine without its tools', () => {
  let bin: string;
  let savedPath: string | undefined;
  let savedBwrap: string | undefined;
  const savedDirs = [...BWRAP_DIRS];
  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-docprev-bin-'));
    savedPath = process.env.PATH;
    savedBwrap = process.env.CREW_BWRAP;
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    BWRAP_DIRS.splice(0, BWRAP_DIRS.length, ...savedDirs);
    if (savedBwrap === undefined) delete process.env.CREW_BWRAP;
    else process.env.CREW_BWRAP = savedBwrap;
    fs.rmSync(bin, { recursive: true, force: true });
  });

  /** A bwrap that prints `stderr` and exits 1; it records the PATH it was given in bin/path. */
  function fakeBwrap(stderr: string) {
    const script = `#!/bin/sh\necho "$PATH" > '${bin}/path'\nprintf '%s\\n' '${stderr.replace(/'/g, "'\\''")}' >&2\nexit 1\n`;
    fs.writeFileSync(path.join(bin, 'bwrap'), script, { mode: 0o755 });
    process.env.CREW_BWRAP = path.join(bin, 'bwrap');
  }

  /** A copy of a fixture with different bytes, so the content-hash cache never answers for it. */
  function fresh(fixture: string): string {
    const name = `fresh-${crypto.randomUUID()}${path.extname(fixture)}`;
    fs.writeFileSync(path.join(dir, name), Buffer.concat([fs.readFileSync(path.join(FIXTURES, fixture)), crypto.randomBytes(16)]));
    return name;
  }

  it('says bubblewrap is missing, and how to install it', async () => {
    // No bwrap in the system's folders: the lookup searches only the empty bin folder.
    delete process.env.CREW_BWRAP;
    BWRAP_DIRS.splice(0, BWRAP_DIRS.length, bin);
    const err = await docPreview(project, fresh('two-pages.docx')).catch((e) => e);
    expect(err).toMatchObject({ status: 501 });
    expect(err.message).toMatch(/bubblewrap/);
    expect(err.message).toMatch(/apt install bubblewrap/);
  });

  it('lets the sandbox find tools in /usr/local/bin', async () => {
    fakeBwrap('bwrap: execvp soffice: No such file or directory');
    await docPreview(project, fresh('two-pages.docx')).catch(() => {});
    expect(fs.readFileSync(path.join(bin, 'path'), 'utf8').trim().split(':')).toContain('/usr/local/bin');
  });

  // bwrap runs outside the sandbox: one planted in a folder on PATH an agent can write to (~/.local/bin,
  // say) would run unconfined. Only the system's own folders, or CREW_BWRAP, are trusted.
  it.skipIf(!canRender)('ignores a bwrap planted on PATH', async () => {
    fakeBwrap('bwrap: execvp soffice: No such file or directory');
    delete process.env.CREW_BWRAP;
    process.env.PATH = `${bin}:${savedPath}`;
    const info = await docPreview(project, fresh('two-pages-pdf.pdf'));
    expect(info.pages).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(bin, 'path'))).toBe(false);
  });

  it('names LibreOffice when soffice is missing', async () => {
    fakeBwrap('bwrap: execvp soffice: No such file or directory');
    const err = await docPreview(project, fresh('two-pages.docx')).catch((e) => e);
    expect(err).toMatchObject({ status: 501 });
    expect(err.message).toMatch(/LibreOffice/);
    expect(err.message).toMatch(/apt install libreoffice/);
  });

  it('names poppler when pdfinfo is missing', async () => {
    fakeBwrap('bwrap: execvp pdfinfo: No such file or directory');
    const err = await docPreview(project, fresh('two-pages-pdf.pdf')).catch((e) => e);
    expect(err).toMatchObject({ status: 501 });
    expect(err.message).toMatch(/poppler/);
    expect(err.message).toMatch(/apt install poppler-utils/);
  });

  it('names a tool that is there but cannot be run, and not the sandbox', async () => {
    fakeBwrap('bwrap: execvp pdfinfo: Permission denied');
    const err = await docPreview(project, fresh('two-pages-pdf.pdf')).catch((e) => e);
    expect(err).toMatchObject({ status: 501 });
    expect(err.message).toMatch(/pdfinfo could not be run \(Permission denied\)/);
    expect(err.message).not.toMatch(/sandbox/i);
    // It is installed: telling the user to install it would send them the wrong way.
    expect(err.message).not.toMatch(/install/i);
  });

  it('names CREW_BWRAP when it points at nothing, not a missing bubblewrap', async () => {
    process.env.CREW_BWRAP = path.join(bin, 'nowhere', 'bwrap');
    const err = await docPreview(project, fresh('two-pages-pdf.pdf')).catch((e) => e);
    expect(err).toMatchObject({ status: 501 });
    expect(err.message).toContain(`CREW_BWRAP (${path.join(bin, 'nowhere', 'bwrap')})`);
    expect(err.message).not.toMatch(/apt install/);
  });

  it('counts a tool that cannot load its libraries as a machine problem', async () => {
    fakeBwrap('pdfinfo: error while loading shared libraries: libpoppler.so.134: cannot open shared object file: No such file or directory');
    const err = await docPreview(project, fresh('two-pages-pdf.pdf')).catch((e) => e);
    expect(err).toMatchObject({ status: 501 });
    expect(err.message).toMatch(/libpoppler\.so\.134/);
    expect(err.message).toMatch(/reinstall/i);
  });

  it('says the sandbox could not start when bubblewrap itself fails', async () => {
    fakeBwrap('bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.');
    const err = await docPreview(project, fresh('two-pages-pdf.pdf')).catch((e) => e);
    expect(err).toMatchObject({ status: 501 });
    expect(err.message).toMatch(/sandbox/i);
    expect(err.message).toMatch(/user namespaces/);
  });

  it("keeps a tool's own error about a missing file a rendering error, not a missing tool", async () => {
    fakeBwrap("I/O Error: Couldn't open file '/work/doc.pdf': No such file or directory.");
    const err = await docPreview(project, fresh('two-pages-pdf.pdf')).catch((e) => e);
    expect(err).toMatchObject({ status: 422 });
  });
});

describe.skipIf(!canRender)('docPreview rendering', () => {
  it('renders every page of a Word file as a PNG, with its size', async () => {
    const info = await docPreview(project, 'two-pages.docx');
    expect(info).toMatchObject({ pages: 2, totalPages: 2, truncated: false });
    expect(info.sizes).toHaveLength(2);
    for (const s of info.sizes) expect(s.w > 0 && s.h > s.w).toBe(true); // portrait pages
    for (const page of [1, 2]) expect(fs.readFileSync(docPreviewPage(info.key, page)).subarray(0, 4)).toEqual(PNG);
    // The PDF stays beside the pages, for the page text later on.
    expect(
      fs
        .readFileSync(path.join(DATA.docPreviews, info.key, 'doc.pdf'))
        .subarray(0, 5)
        .toString(),
    ).toBe('%PDF-');
  });

  it("keeps each page's text beside its image", async () => {
    const info = await docPreview(project, 'two-pages.docx');
    expect(docPageText(info.key, 1)).toContain('Page one text.');
    expect(docPageText(info.key, 1)).not.toContain('Page two text.');
    expect(docPageText(info.key, 2)).toContain('Page two text.');
    expect(docPageText(info.key, 3)).toBeNull();
  });

  it('keeps Chinese page text whole, however the output arrives', async () => {
    // Over 160 KB of text: it reaches the server in several pieces, and a piece can end mid-character.
    // A copy no earlier run has rendered, so the text comes from this code, not an old cache entry.
    const bytes = fs.readFileSync(path.join(FIXTURES, 'chinese-long.docx'));
    fs.writeFileSync(path.join(dir, 'chinese-run.docx'), Buffer.concat([bytes, Buffer.from(`\n${crypto.randomUUID()}`)]));
    const info = await docPreview(project, 'chinese-run.docx');
    expect(info.pages).toBeGreaterThan(20);
    expect(docPageText(info.key, 1)).toContain('第一页开头：区域销售汇总');
    const all = Array.from({ length: info.pages }, (_, i) => docPageText(info.key, i + 1) ?? '').join('');
    expect(all.length).toBeGreaterThan(40_000);
    expect(all).not.toContain('\uFFFD');
  });

  it('renders one image per slide of a PowerPoint file', async () => {
    const info = await docPreview(project, 'three-slides.pptx');
    expect(info.pages).toBe(3);
    for (const s of info.sizes) expect(s.w > s.h).toBe(true); // landscape slides
  });

  it('renders a PDF', async () => {
    expect((await docPreview(project, 'two-pages-pdf.pdf')).pages).toBe(2);
  });

  it('says when it stopped short of the last page', async () => {
    process.env.CREW_DOC_PREVIEW_MAX_PAGES = '1';
    fs.copyFileSync(path.join(FIXTURES, 'two-pages-pdf.pdf'), path.join(dir, 'long.pdf'));
    const info = await docPreview(project, 'long.pdf');
    expect(info).toMatchObject({ pages: 1, totalPages: 2, truncated: true });
    expect(info.sizes).toHaveLength(1);
    expect(docPageText(info.key, 1)).toContain('Page one text.');
    expect(docPageText(info.key, 2)).toBeNull(); // not rendered, so no text either
  });

  it('refuses a page past the end', async () => {
    const info = await docPreview(project, 'two-pages.docx');
    expect(() => docPreviewPage(info.key, 3)).toThrow(expect.objectContaining({ status: 404 }));
  });

  it('serves the second request from the cache', async () => {
    await docPreview(project, 'two-pages.docx');
    const before = docPreviewStats().renders;
    const again = await docPreview(project, 'two-pages.docx');
    expect(again.pages).toBe(2);
    expect(docPreviewStats().renders).toBe(before);
  });

  it('renders again after the file changes', async () => {
    const file = path.join(dir, 'changing.pptx');
    fs.copyFileSync(path.join(FIXTURES, 'three-slides.pptx'), file);
    const first = await docPreview(project, 'changing.pptx');
    expect(first.pages).toBe(3);
    fs.copyFileSync(path.join(FIXTURES, 'two-pages.docx'), file); // saved over with other content
    const second = await docPreview(project, 'changing.pptx');
    expect(second.key).not.toBe(first.key);
  });

  it('notices a change that keeps the size and the modification time', async () => {
    const file = path.join(dir, 'same-size.pdf');
    fs.copyFileSync(path.join(FIXTURES, 'two-pages-pdf.pdf'), file);
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000); // whole seconds, so the time can be put back exactly
    const st = fs.statSync(file);
    const first = await docPreview(project, 'same-size.pdf');
    const bytes = fs.readFileSync(file);
    const at = bytes.indexOf('%%EOF');
    bytes[at - 2] = bytes[at - 2] === 0x0a ? 0x20 : 0x0a; // a whitespace byte before the end marker
    fs.writeFileSync(file, bytes);
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    expect(fs.statSync(file).size).toBe(st.size);
    expect(fs.statSync(file).mtimeMs).toBe(st.mtimeMs);
    const second = await docPreview(project, 'same-size.pdf');
    expect(second.key).not.toBe(first.key);
  });

  it('renders a file only once when asked for it several times at once', async () => {
    fs.copyFileSync(path.join(FIXTURES, 'two-pages.docx'), path.join(dir, 'burst.docx'));
    // Content no earlier run has seen (the unit tests' CREW_HOME, and so the cache, outlives a run).
    const bytes = fs.readFileSync(path.join(dir, 'burst.docx'));
    fs.writeFileSync(path.join(dir, 'burst.docx'), Buffer.concat([bytes, Buffer.from(`\n${crypto.randomUUID()}`)]));
    const before = docPreviewStats().renders;
    const all = await Promise.all([1, 2, 3, 4].map(() => docPreview(project, 'burst.docx')));
    expect(new Set(all.map((a) => a.key)).size).toBe(1);
    expect(docPreviewStats().renders).toBe(before + 1);
  });

  it('reports a file LibreOffice cannot read as unrenderable, not as a crash', async () => {
    fs.writeFileSync(path.join(dir, 'broken.docx'), 'not really a docx');
    await expect(docPreview(project, 'broken.docx')).rejects.toMatchObject({ status: 422 });
  });

  it('refuses a .pdf that is not a PDF', async () => {
    fs.writeFileSync(path.join(dir, 'broken.pdf'), '<html>not a pdf</html>');
    await expect(docPreview(project, 'broken.pdf')).rejects.toMatchObject({ status: 422 });
  });

  it('does not follow links in a document to files outside it or to the network', async () => {
    const outsideImage = '/tmp/crew-docprev-outside.png';
    fs.copyFileSync(path.join(FIXTURES, 'two-pages-pdf.pdf'), outsideImage); // any file: it must not be read
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(47613, '127.0.0.1', resolve));
    try {
      const info = await docPreview(project, 'linked-images.docx');
      expect(info.pages).toBeGreaterThan(0);
      expect(hits).toEqual([]);
      const images = execFileSync('pdfimages', ['-list', path.join(DATA.docPreviews, info.key, 'doc.pdf')], { encoding: 'utf8' });
      expect(images.trim().split('\n').length).toBe(2); // the two header lines only: no image was pulled in
    } finally {
      server.close();
      fs.rmSync(outsideImage, { force: true });
    }
  });

  it('stops every LibreOffice process when a render runs out of time', async () => {
    process.env.CREW_DOC_PREVIEW_TIMEOUT_MS = '300';
    fs.writeFileSync(path.join(dir, 'slow.docx'), Buffer.concat([fs.readFileSync(path.join(FIXTURES, 'two-pages.docx')), Buffer.from(`\n${crypto.randomUUID()}`)]));
    await expect(docPreview(project, 'slow.docx')).rejects.toMatchObject({ status: 504 });
    await new Promise((r) => setTimeout(r, 1000));
    const left = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' })
      .split('\n')
      // Only this test converts a .docx; the integration file may render a .pptx at the same time.
      .filter((l) => l.includes('soffice') && l.includes('/work/in.docx'));
    expect(left).toEqual([]);
  });
});
