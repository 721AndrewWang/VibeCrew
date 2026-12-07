import { describe, expect, it } from 'vitest';
import { locateTool, parseFileHref, parseFileRef, relToRoot, toolFile, windowOf } from '../../web/src/peek';

const ROOT = '/home/me/site';

describe('parseFileRef: inline code that names a file', () => {
  it('takes a path, with or without a place in it', () => {
    expect(parseFileRef('src/app.ts')).toEqual({ path: 'src/app.ts' });
    expect(parseFileRef('./src/app.ts:42')).toEqual({ path: 'src/app.ts', line: 42 });
    expect(parseFileRef('src/app.ts:42:7')).toEqual({ path: 'src/app.ts', line: 42 });
    expect(parseFileRef('src/app.ts:42-50')).toEqual({ path: 'src/app.ts', line: 42, endLine: 50 });
    expect(parseFileRef('src/app.ts#L42')).toEqual({ path: 'src/app.ts', line: 42 });
    expect(parseFileRef('src/app.ts#L42-L50')).toEqual({ path: 'src/app.ts', line: 42, endLine: 50 });
    expect(parseFileRef('pages/[id].tsx:3')).toEqual({ path: 'pages/[id].tsx', line: 3 });
  });
  it('reads a range given backwards as the range it is, and drops line 0', () => {
    expect(parseFileRef('a.ts:50-42')).toEqual({ path: 'a.ts', line: 42, endLine: 50 });
    expect(parseFileRef('a.ts:0')).toEqual({ path: 'a.ts' });
    expect(parseFileRef('a.ts:7-7')).toEqual({ path: 'a.ts', line: 7 });
  });
  it('makes a path inside the project folder relative to it', () => {
    expect(parseFileRef(`${ROOT}/src/app.ts:9`, ROOT)).toEqual({ path: 'src/app.ts', line: 9 });
  });
  it('does not take a file elsewhere on the machine for one of the project', () => {
    for (const t of ['/src/app.ts', '/etc/hosts.conf:3', '/package.json']) expect(parseFileRef(t, ROOT), t).toBeNull();
    expect(parseFileRef('/src/app.ts')).toBeNull();
    expect(parseFileHref('/issues/12', ROOT)).toBeNull();
  });
  it('does not take versions, addresses and numbers for files', () => {
    for (const t of ['v1.2.3', '0.3.0', '3.14', '127.0.0.1:3000', '1.2.3:5']) expect(parseFileRef(t), t).toBeNull();
  });
  it('leaves alone what is not a file name', () => {
    for (const t of ['npm run dev', 'useState()', 'foo', 'a b.ts', 'https://example.com/a.ts', '', '--flag=x.y', 'x.ts:', 'x.ts:abc']) expect(parseFileRef(t), t).toBeNull();
  });
});

describe('parseFileHref: a Markdown link to a file', () => {
  it('takes links relative to the project', () => {
    expect(parseFileHref('src/app.ts#L42')).toEqual({ path: 'src/app.ts', line: 42 });
    expect(parseFileHref('src/app.ts#L42-L50')).toEqual({ path: 'src/app.ts', line: 42, endLine: 50 });
    expect(parseFileHref('src/app.ts:42')).toEqual({ path: 'src/app.ts', line: 42 });
    expect(parseFileHref('./Makefile')).toEqual({ path: 'Makefile' });
    expect(parseFileHref('docs/My%20Notes.md#intro')).toEqual({ path: 'docs/My Notes.md' });
    expect(parseFileHref('app.ts:42')).toEqual({ path: 'app.ts', line: 42 });
    expect(parseFileHref('src/app.ts?plain=1#L12')).toEqual({ path: 'src/app.ts', line: 12 });
    expect(parseFileHref('src/app.ts#L3:9')).toEqual({ path: 'src/app.ts' });
  });
  it('takes absolute and file: links into the project', () => {
    expect(parseFileHref(`${ROOT}/src/app.ts#L3`, ROOT)).toEqual({ path: 'src/app.ts', line: 3 });
    expect(parseFileHref(`file://${ROOT}/src/app.ts`, ROOT)).toEqual({ path: 'src/app.ts' });
  });
  it('leaves web links, anchors and folders alone', () => {
    for (const h of [
      'https://example.com/a.ts',
      'http://localhost:3000/',
      'mailto:a@b.c',
      '#top',
      '//cdn.example.com/x.js',
      'src/',
      '',
      '?q=1',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'tel:5551234',
      'mailto:12',
      '%E0%A4%A',
    ])
      expect(parseFileHref(h, ROOT), h).toBeNull();
  });
});

describe('relToRoot', () => {
  it('gives the path inside the folder, and nothing for a path outside it', () => {
    expect(relToRoot(`${ROOT}/a/b.ts`, ROOT)).toBe('a/b.ts');
    expect(relToRoot(`${ROOT}-other/a.ts`, ROOT)).toBeNull();
    expect(relToRoot(ROOT, ROOT)).toBeNull();
    expect(relToRoot('/elsewhere/a.ts', ROOT)).toBeNull();
    expect(relToRoot('/a.ts', undefined)).toBeNull();
    expect(relToRoot(`${ROOT}/a.ts`, `${ROOT}/`)).toBe('a.ts');
  });
});

describe('locateTool: where a tool call touched the file, and whether the file still shows it', () => {
  const file = ['one', 'two', 'three', 'four', 'five', ''].join('\n');

  it('finds an edit that is in the file', () => {
    expect(locateTool('Edit', { old_string: 'TWO', new_string: 'two\nthree' }, file)).toEqual({ line: 2, endLine: 3, verdict: 'match' });
    expect(locateTool('Edit', { old_string: 'x', new_string: 'five\n' }, file)).toEqual({ line: 5, verdict: 'match' });
  });
  it('says so when the edit is not in the file', () => {
    expect(locateTool('Edit', { old_string: 'two', new_string: 'deux' }, file)).toEqual({ verdict: 'differs' });
  });
  it('does not take text that was there before the edit as proof of it', () => {
    // "thr" is in the file, but so is what the edit says it replaced: undone, or never made, or
    // the same word written elsewhere since. Nothing can be said, and no line pointed at.
    expect(locateTool('Edit', { old_string: 'four', new_string: 'thr' }, file)).toEqual({});
    expect(locateTool('Edit', { old_string: 'ab', new_string: 'xa' }, 'xab\n')).toEqual({});
    // An edit that adds to what it replaced keeps the old text, by design.
    expect(locateTool('Edit', { old_string: 'four', new_string: 'four\nfive' }, file)).toEqual({ line: 4, endLine: 5, verdict: 'match' });
  });
  it('reads past what Claude Code changes as it writes: spaces at line ends, the style of quotes', () => {
    expect(locateTool('Edit', { old_string: 'x', new_string: '  bar();  \n' }, 'a\n  bar();\n')).toEqual({ line: 2, verdict: 'match' });
    expect(locateTool('Edit', { old_string: 'x', new_string: "say 'yo'" }, 'say \u2018yo\u2019\n')).toEqual({ line: 1, verdict: 'match' });
  });
  it('takes no path with ".." or "." steps, and no line number that is none', () => {
    for (const t of ['src/../a.ts', '../a.ts:3', 'a/./b.ts']) expect(parseFileRef(t), t).toBeNull();
    expect(parseFileHref('src/../a.ts')).toBeNull();
    expect(parseFileRef('a.ts:99999999999999999999')).toEqual({ path: 'a.ts' });
    expect(locateTool('Read', { offset: 1.5 }, file)).toEqual({});
  });
  it('points at no line when the new text is there more than once', () => {
    const twice = 'return [];\nx\nreturn [];\n';
    expect(locateTool('Edit', { old_string: 'return null;', new_string: 'return [];' }, twice)).toEqual({ verdict: 'match' });
  });
  it('gives no verdict where the replaced text still being there proves nothing', () => {
    // "foo.foo.bar" → "foo.bar": the file still has the old text because the new text is part of it.
    expect(locateTool('Edit', { old_string: 'foo.bar', new_string: 'bar' }, 'x = foo.bar\n')).toEqual({});
  });
  it('reads Windows line ends and a byte order mark as the tools write them', () => {
    const crlf = '\uFEFFh\r\nx\r\ny\r\nz\r\n';
    expect(locateTool('Edit', { old_string: 'a\nb', new_string: 'x\ny' }, crlf)).toEqual({ line: 2, endLine: 3, verdict: 'match' });
    expect(locateTool('Write', { content: 'h\nx\ny\nz\n' }, crlf)).toEqual({ verdict: 'match' });
  });
  it('does not count blank lines around the new text as its place', () => {
    expect(locateTool('Edit', { old_string: 'x', new_string: '\nthree\n' }, file)).toEqual({ line: 3, verdict: 'match' });
  });
  it('checks a deletion by the absence of what it removed', () => {
    expect(locateTool('Edit', { old_string: 'six', new_string: '' }, file)).toEqual({ verdict: 'match' });
    expect(locateTool('Edit', { old_string: 'four', new_string: '' }, file)).toEqual({ verdict: 'differs' });
  });
  it('compares a written file as a whole', () => {
    expect(locateTool('Write', { content: file }, file)).toEqual({ verdict: 'match' });
    expect(locateTool('Write', { content: `${file}more` }, file)).toEqual({ verdict: 'differs' });
  });
  it('vouches for several edits only when all of them are there', () => {
    const edits = [
      { old_string: 'a', new_string: 'four' },
      { old_string: 'b', new_string: 'two' },
    ];
    expect(locateTool('MultiEdit', { edits }, file)).toEqual({ line: 4, verdict: 'match' });
    // A later edit of the same call may have rewritten an earlier one: no verdict either way.
    expect(locateTool('MultiEdit', { edits: [...edits, { old_string: 'c', new_string: 'gone' }] }, file)).toEqual({ line: 4 });
    expect(locateTool('MultiEdit', { edits: [] }, file)).toEqual({});
  });
  it('points a read at the lines it read', () => {
    expect(locateTool('Read', { offset: 2, limit: 3 }, file)).toEqual({ line: 2, endLine: 4 });
    expect(locateTool('Read', { offset: 4 }, file)).toEqual({ line: 4 });
    expect(locateTool('Read', {}, file)).toEqual({});
  });
  it('has nothing to say about other tools or odd input', () => {
    expect(locateTool('Bash', { command: 'ls' }, file)).toEqual({});
    expect(locateTool('Edit', undefined, file)).toEqual({});
    expect(locateTool('Edit', { new_string: 5 }, file)).toEqual({});
  });
});

describe('toolFile: the project file a tool call names', () => {
  it('takes an absolute path inside the project, and a relative one as given (Codex)', () => {
    expect(toolFile(`${ROOT}/src/a.ts`, ROOT)).toBe('src/a.ts');
    expect(toolFile('src/a.ts', ROOT)).toBe('src/a.ts');
    expect(toolFile('./notes.md', ROOT)).toBe('notes.md');
  });
  it('takes nothing outside the project', () => {
    for (const p of ['/etc/hosts', '../x.ts', 'a/../../x.ts', '', 5, undefined]) expect(toolFile(p, ROOT), String(p)).toBeNull();
    expect(toolFile('src/a.ts', undefined)).toBeNull();
  });
});

describe('windowOf: the part of a file a peek shows', () => {
  const big = Array.from({ length: 120_000 }, (_, i) => `line ${i + 1}`).join('\n');

  it('shows a file of ordinary size whole', () => {
    expect(windowOf('a\nb\nc\n', 2)).toEqual({ text: 'a\nb\nc\n', first: 1, total: 3, partial: false, cut: false });
    expect(windowOf('', undefined)).toEqual({ text: '', first: 1, total: 0, partial: false, cut: false });
  });
  it('shows the lines around the place in a very long file, under their real numbers', () => {
    const w = windowOf(big, 20_000, 20_010);
    expect(w.partial).toBe(true);
    expect(w.total).toBe(120_000);
    expect(w.first).toBe(19_001);
    const lines = w.text.split('\n');
    expect(lines[0]).toBe('line 19001');
    expect(lines[20_000 - w.first]).toBe('line 20000');
    expect(lines.length).toBe(2010);
    expect(lines[lines.length - 1]).toBe('line 21010');
  });
  it('shows the start of a very long file when no place is given, and its end for a place past it', () => {
    expect(windowOf(big, undefined).first).toBe(1);
    expect(windowOf(big, undefined).text.split('\n').length).toBe(2000);
    const past = windowOf(big, 999_999);
    expect(past.text.split('\n').pop()).toBe('line 120000');
    // A range wider than the part shown starts at its start and stops there.
    const wide = windowOf(big, 50_000, 119_000);
    expect(wide.first).toBe(49_001);
    expect(wide.text.split('\n').length).toBe(4000);
  });
  it('shows a long file whole while an editor would take it, and in part once it is larger', () => {
    const lock = Array.from({ length: 15_000 }, (_, i) => `  "dep-${i}": "1.0.0",`).join('\n');
    expect(windowOf(lock, 9000)).toMatchObject({ partial: false, first: 1, total: 15_000, text: lock });
    const heavy = Array.from({ length: 30_000 }, (_, i) => `row ${i + 1} ${'.'.repeat(80)}`).join('\n');
    expect(windowOf(heavy, 20_000)).toMatchObject({ partial: true, first: 19_001, total: 30_000 });
  });
  it('counts lines as the editor does, whatever ends them', () => {
    expect(windowOf('a\r\nb\r\n', 1).total).toBe(2);
    const cr = Array.from({ length: 50 }, (_, i) => `l${i + 1}`).join('\r');
    expect(windowOf(cr, 40)).toMatchObject({ total: 50, partial: false, cut: false, text: cr });
    // A long file with lone "\r"s before the place: the window still holds the line asked for.
    const mixed = Array.from({ length: 110_000 }, (_, i) => (i < 100 ? `a${i}\rb${i}` : `L${i}`)).join('\n');
    const w = windowOf(mixed, 3101);
    expect(w.text.split('\n')[3101 - w.first]).toBe('L3000');
  });
  it('cuts lines too long to draw, and says so', () => {
    const w = windowOf(`short\n${'x'.repeat(50_000)}\nend\n`, 1);
    expect(w.cut).toBe(true);
    expect(w.partial).toBe(false);
    const lines = w.text.split('\n');
    expect(lines[0]).toBe('short');
    expect(lines[1].length).toBeLessThan(2100);
    expect(lines[1].endsWith('…')).toBe(true);
    expect(lines[2]).toBe('end');
  });
});
