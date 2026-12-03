import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { documentText, gitDocText, headDocDiff, isTextDoc, isUncovered, readDocs, snapshotDocs } from '../../server/docText';
import { gitStatus } from '../../server/projects';
import type { Project } from '../../shared/types';
import { docx, para, pptx, slide, W, zip } from '../fixtures/officeZip';

const FIX = path.join(__dirname, '../fixtures/docs');

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-doctext-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const put = (rel: string, buf: Buffer) => {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
  return abs;
};
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd });
/** Runs fn and fails if it takes longer than ms. */
async function within<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  const out = await fn();
  expect(Date.now() - t0, `took ${Date.now() - t0} ms`).toBeLessThan(ms);
  return out;
}

describe('documentText', () => {
  it('reads a real Word file, one paragraph per line', async () => {
    expect(await documentText(path.join(FIX, 'one-page.docx'))).toBe('Revised report\nNow on a single page.');
  });

  it('reads a real PowerPoint file slide by slide', async () => {
    const t = await documentText(path.join(FIX, 'three-slides.pptx'));
    expect(t).toMatch(/^## Slide 1\n/);
    expect(t).toContain('## Slide 3');
  });

  it('joins runs, keeps tabs and breaks, and decodes entities', async () => {
    const abs = put('a.docx', docx(`${para('Hello ', 'world')}<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C &amp; &lt;D&gt; &#x4E2D;&#25991;</w:t></w:r></w:p>`));
    expect(await documentText(abs)).toBe('Hello world\nA\tB\nC & <D> 中文');
  });

  it('reads table cells and does not repeat text kept twice for older Word versions', async () => {
    const table = `<w:tbl><w:tr><w:tc>${para('cell 1')}</w:tc><w:tc>${para('cell 2')}</w:tc></w:tr></w:tbl>`;
    const box = `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:txbxContent>${para('in a box')}</w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent>${para('in a box')}</w:txbxContent></mc:Fallback></mc:AlternateContent></w:r></w:p>`;
    expect(await documentText(put('t.docx', docx(table + box)))).toBe('cell 1\ncell 2\nin a box');
  });

  it('leaves out comments and deleted text', async () => {
    const body = `<!-- <w:p><w:r><w:t>hidden</w:t></w:r></w:p> -->${para('kept')}<w:p><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:t>left</w:t></w:r></w:p>`;
    expect(await documentText(put('c.docx', docx(body)))).toBe('kept\nleft');
  });

  it("follows the presentation's slide order, not the file names", async () => {
    const abs = put('s.pptx', pptx({ 1: slide('first file'), 2: slide('second file', 'more') }, [2, 1]));
    expect(await documentText(abs)).toBe('## Slide 1\nsecond file\nmore\n\n## Slide 2\nfirst file');
  });

  it('reads files stored without compression', async () => {
    const abs = put('s.docx', zip({ 'word/document.xml': `<w:document ${W}><w:body>${para('plain')}</w:body></w:document>` }, { store: true }));
    expect(await documentText(abs)).toBe('plain');
  });

  it('says a file is missing (null) apart from one it cannot read (undefined)', async () => {
    expect(await documentText(path.join(dir, 'missing.docx'))).toBeNull();
    expect(await documentText(put('x.docx', Buffer.from('not a zip')))).toBeUndefined();
    expect(await documentText(put('y.docx', zip({ 'other.xml': '<a/>' })))).toBeUndefined();
  });

  it('does not read a link, which could point outside the project', async () => {
    const outside = put('outside/secret.docx', docx(para('secret')));
    fs.symlinkSync(outside, path.join(dir, 'link.docx'));
    expect(await documentText(path.join(dir, 'link.docx'))).toBeUndefined();
  });

  it('knows which files it can read', () => {
    expect(isTextDoc('a/b.DOCX')).toBe(true);
    expect(isTextDoc('deck.pptx')).toBe(true);
    expect(isTextDoc('x.pdf')).toBe(false);
    expect(isTextDoc('~$lock.docx')).toBe(false);
  });
});

describe('documentText against hostile files', () => {
  it('gives up on a part that inflates past the limit instead of filling memory', async () => {
    const huge = `<w:document ${W}><w:body>${para('x'.repeat(1000))}${'<w:p/>'.repeat(5_000_000)}</w:body></w:document>`;
    // The header claims a small size; the limit must hold against what actually inflates.
    expect(await documentText(put('bomb.docx', zip({ 'word/document.xml': huge }, { lie: 100 })))).toBeUndefined();
  });

  it('reads unclosed tags in linear time', async () => {
    // Sized so a quadratic reader would take minutes (80k of these took 15 s before) and a linear
    // one well under a second: the limit stays far from both, so a busy machine can't flip it.
    const fallbacks = put('f.docx', docx(`${para('ok')}${'<mc:Fallback>'.repeat(400_000)}`));
    const opens = put('o.docx', docx(`${para('ok')}${'<a '.repeat(800_000)}`));
    expect(await within(20_000, () => documentText(fallbacks))).toBe('ok');
    expect(await within(20_000, () => documentText(opens))).toBe('ok');
  });

  it("doesn't keep text past the limit", async () => {
    const run = 'y'.repeat(100_000);
    const abs = put('long.docx', docx(Array.from({ length: 25 }, () => para(run)).join('')));
    expect(await documentText(abs)).toBeUndefined();
  });

  it('reads a slide listed many times once, and refuses absurd slide counts', async () => {
    const many = Array.from({ length: 500_000 }, () => 1);
    const abs = put('rep.pptx', pptx({ 1: slide('only') }, many));
    expect(await within(20_000, () => documentText(abs))).toBe('## Slide 1\nonly');
    const slides = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [i + 1, slide('s')]));
    expect(await documentText(put('lots.pptx', pptx(slides, Object.keys(slides).map(Number))))).toBeUndefined();
  });

  it('ends a read that runs out of time, and keeps working afterwards', async () => {
    const big = put('big.docx', docx(Array.from({ length: 4000 }, (_, i) => para(`paragraph ${i} `.repeat(30))).join('')));
    const out = await readDocs([big], 1);
    expect(out.get(big)).toBeUndefined();
    expect(await documentText(path.join(FIX, 'one-page.docx'))).toBe('Revised report\nNow on a single page.');
  });
});

describe('snapshotDocs', () => {
  it('reads every document, hidden folders too, and marks what it did not go into', async () => {
    put('report.docx', docx(para('one')));
    put('deep/sub/deck.pptx', pptx({ 1: slide('s') }, [1]));
    put('.drafts/hidden.docx', docx(para('hidden')));
    put('node_modules/pkg/x.docx', docx(para('no')));
    put('build/out.docx', docx(para('no')));
    put('~$report.docx', Buffer.from('lock'));
    put('notes.txt', Buffer.from('no'));
    fs.symlinkSync(path.join(dir, 'deep'), path.join(dir, 'linked'));
    const s = await snapshotDocs(dir);
    expect(s.complete).toBe(true);
    expect([...s.texts.keys()].sort()).toEqual(['.drafts/hidden.docx', 'deep/sub/deck.pptx', 'report.docx']);
    expect(s.texts.get('report.docx')).toBe('one');
    for (const rel of ['node_modules/pkg/x.docx', 'build/out.docx', 'linked/sub/deck.pptx']) expect(isUncovered(s, rel), rel).toBe(true);
    expect(isUncovered(s, 'new.docx')).toBe(false);
  });

  it('stops at the file limit and says the snapshot is incomplete', async () => {
    for (let i = 0; i < 5; i++) put(`d${i}.docx`, docx(para(String(i))));
    const s = await snapshotDocs(dir, { maxFiles: 3 });
    expect(s.complete).toBe(false);
    expect(s.texts.size).toBe(3);
  });

  it('stops when out of time and says the snapshot is incomplete', async () => {
    for (let i = 0; i < 5; i++) put(`d${i}.docx`, docx(para(String(i))));
    const s = await snapshotDocs(dir, { ms: 0 });
    expect(s.complete).toBe(false);
  });

  it('stops holding texts past its budget and says the snapshot is incomplete', async () => {
    for (let i = 0; i < 4; i++) put(`d${i}.docx`, docx(para('z'.repeat(1000))));
    const s = await snapshotDocs(dir, { maxChars: 2500 });
    expect(s.complete).toBe(false);
    expect(s.texts.size).toBe(2);
  });

  it('counts time spent waiting behind other reads against its own limit', async () => {
    // A long job ahead in the queue: a walk through a big system folder, until its time runs out.
    const small = path.join(FIX, 'one-page.docx');
    const t0 = Date.now();
    const busy = snapshotDocs('/usr', { ms: 800 });
    const waited = await readDocs([small], 100);
    const ms = Date.now() - t0;
    await busy;
    expect(Date.now() - t0, 'the walk takes longer than the short deadline').toBeGreaterThan(400);
    expect(ms, `waited ${ms} ms`).toBeLessThan(400);
    expect(waited.get(small)).toBeUndefined();
  });

  it('keeps the server free while it reads', async () => {
    for (let i = 0; i < 40; i++) put(`d${i}.docx`, docx(Array.from({ length: 400 }, (_, j) => para(`d${i} p ${j} `.repeat(20))).join('')));
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const t0 = Date.now();
    await snapshotDocs(dir);
    clearInterval(timer);
    const ms = Date.now() - t0;
    // Reading on the server's own thread would let no timer run until it was done.
    expect(ticks, `${ticks} ticks in ${ms} ms`).toBeGreaterThan(ms / 5 / 4);
  });
});

describe('git versions of a document', () => {
  it('reads a document as git keeps it at a revision, and null when it is not there', async () => {
    git(dir, 'init', '-q');
    put('sub/r.docx', docx(para('committed')));
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'one');
    put('sub/r.docx', docx(para('edited')));
    expect(await gitDocText(dir, 'HEAD', 'sub/r.docx')).toBe('committed');
    expect(await gitDocText(dir, 'HEAD', 'new.docx')).toBeNull();
    expect(await gitDocText(dir, 'HEAD', '../outside.docx')).toBeUndefined();
  });

  it('lists renamed files with spaces in their names as they are', async () => {
    git(dir, 'init', '-q');
    put('a b.docx', docx(para('spaced')));
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'one');
    git(dir, 'mv', 'a b.docx', 'c d.docx');
    put('new file.docx', docx(para('n')));
    const st = await gitStatus({ path: dir } as Project);
    const paths = st.repo ? st.files?.map((f) => f.path) : [];
    expect(paths).toEqual(['a b.docx -> c d.docx', 'new file.docx']);
    expect(await headDocDiff(dir, 'a b.docx -> c d.docx')).toEqual({ before: 'spaced', after: 'spaced' });
    // A rename only in the worktree has its R in the second column.
    git(dir, 'commit', '-qm', 'two');
    git(dir, 'mv', 'c d.docx', 'e f.docx');
    git(dir, 'reset', '-q');
    git(dir, 'add', '-N', 'e f.docx');
    const st2 = await gitStatus({ path: dir } as Project);
    expect(st2.repo ? st2.files : []).toContainEqual({ code: ' R', path: 'c d.docx -> e f.docx' });
  });

  it('compares the last commit with the disk for a project inside a bigger repo, and across a rename', async () => {
    git(dir, 'init', '-q');
    put('app/old.docx', docx(para('first')));
    put('app/keep.docx', docx(para('v1')));
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'one');
    put('app/keep.docx', docx(para('v2')));
    git(dir, 'mv', 'app/old.docx', 'app/new.docx');
    const project = path.join(dir, 'app');
    // git status names files from the top of the repo, wherever the project is.
    expect(await headDocDiff(project, 'app/keep.docx')).toEqual({ before: 'v1', after: 'v2' });
    expect(await headDocDiff(project, 'app/old.docx -> app/new.docx')).toEqual({ before: 'first', after: 'first' });
    expect(await headDocDiff(project, 'app/gone.docx')).toEqual({ before: null, after: null });
    expect(await headDocDiff(project, '../../etc/x.docx')).toEqual({ before: undefined, after: undefined });
  });
});

describe('the desktop build', () => {
  it('reads documents from the bundled server too', async () => {
    // The worker runs from source text, so it must survive the same bundling as the server.
    const out = path.join(dir, 'docText.mjs');
    await build({
      entryPoints: [path.join(__dirname, '../../server/docText.ts')],
      outfile: out,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      packages: 'external',
      logLevel: 'silent',
    });
    const mod = await import(pathToFileURL(out).href);
    expect(await mod.documentText(path.join(FIX, 'one-page.docx'))).toBe('Revised report\nNow on a single page.');
  });
});
