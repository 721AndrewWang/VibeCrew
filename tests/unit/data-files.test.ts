// Crew's own JSON files: a damaged one is set aside and the last good copy comes back, never an
// empty list saved over the user's data.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DATA } from '../../server/config';
import { DataFileError, damagedNotice, loadJson, mayMissEntries, replaceFile, writeList, writeSettings } from '../../server/dataFiles';
import { credentialPath } from '../../server/guard';
import { migrate, NewerDataError } from '../../server/migrations';
import { guardContext } from '../../server/safety';
import { tempDir } from '../helpers/server';

const setup = () => {
  const home = tempDir('crew-data');
  const file = path.join(home, 'chats.json');
  const damaged = () => {
    const dir = path.join(home, 'backups', 'damaged');
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => fs.readFileSync(path.join(dir, n), 'utf8')) : [];
  };
  return { home, file, damaged, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
};
const ids = (list: { id: string }[]) => list.map((x) => x.id);

describe('a data file', () => {
  it('that is not there yet is empty, and nothing is written for it', () => {
    const { home, file } = setup();
    expect(loadJson(home, file, 'list')).toEqual({ data: [] });
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it.each([
    ['cut short', '[{"id":"a"},{"id"'],
    ['empty', ''],
    ['of another shape', '{"id":"a"}'],
    ['with an entry that is none', '[{"id":"a"},null]'],
  ])('%s comes back as it was before its last save, and is kept aside', (_what, text) => {
    const { home, file, damaged, read } = setup();
    writeList(home, file, [{ id: 'a' }]);
    writeList(home, file, [{ id: 'a' }, { id: 'b' }]);
    fs.writeFileSync(file, text);
    const got = loadJson(home, file, 'list');
    expect(ids(got.data as { id: string }[])).toEqual(['a']);
    expect(got.damaged?.from).toBe(text.includes('null') ? 'entries' : 'copy');
    expect(damaged()).toEqual([text]);
    expect(ids(read())).toEqual(['a']);
    // Settled: the next start finds nothing wrong.
    expect(loadJson(home, file, 'list').damaged).toBeUndefined();
  });

  it('saved only once, or by an older Crew, has a good copy from the next start on', () => {
    const { home, file } = setup();
    fs.writeFileSync(file, '[{"id":"a"}]');
    loadJson(home, file, 'list');
    fs.writeFileSync(file, '');
    expect(loadJson(home, file, 'list')).toMatchObject({ data: [{ id: 'a' }], damaged: { from: 'copy' } });
  });

  it('with a few bad entries keeps the others, newer than the copy', () => {
    const { home, file, damaged } = setup();
    writeList(home, file, [{ id: 'old' }]);
    writeList(home, file, [{ id: 'old' }, { id: 'new' }]);
    const text = '[{"id":"old"},{"id":"new"},{"title":"no id"}]';
    fs.writeFileSync(file, text);
    expect(ids(loadJson(home, file, 'list').data as { id: string }[])).toEqual(['old', 'new']);
    expect(damaged()).toEqual([text]);
  });

  it('whose good copy cannot be read is an error too: the copy may be fine', () => {
    const { home, file } = setup();
    fs.writeFileSync(file, '');
    fs.mkdirSync(path.join(home, 'backups', 'last-good', 'chats.json'), { recursive: true });
    expect(() => loadJson(home, file, 'list')).toThrow(DataFileError);
    expect(fs.readFileSync(file, 'utf8')).toBe('');
  });

  it('that was damaged may miss entries until the damaged copy is deleted', () => {
    const { home, file } = setup();
    expect(mayMissEntries(home, ['chats.json'])).toBe(false);
    fs.writeFileSync(file, '');
    loadJson(home, file, 'list');
    expect(mayMissEntries(home, ['chats.json'])).toBe(true);
    expect(mayMissEntries(home, ['projects.json'])).toBe(false);
    fs.rmSync(path.join(home, 'backups', 'damaged'), { recursive: true });
    expect(mayMissEntries(home, ['chats.json'])).toBe(false);
  });

  it('without a good copy starts empty, with the damaged one kept through later saves', () => {
    const { home, file, damaged } = setup();
    fs.writeFileSync(file, '[{"id":"a"');
    expect(loadJson(home, file, 'list')).toMatchObject({ data: [], damaged: { from: null } });
    writeList(home, file, [{ id: 'new' }]);
    writeList(home, file, [{ id: 'new' }, { id: 'newer' }]);
    expect(damaged()).toEqual(['[{"id":"a"']);
  });

  it('whose good copy is damaged too starts empty', () => {
    const { home, file } = setup();
    writeList(home, file, [{ id: 'a' }]);
    writeList(home, file, [{ id: 'b' }]);
    fs.writeFileSync(file, '');
    fs.writeFileSync(path.join(home, 'backups', 'last-good', 'chats.json'), '[');
    expect(loadJson(home, file, 'list')).toMatchObject({ data: [], damaged: { from: null } });
  });

  it('with only a few whole entries left keeps its good copy too, before a later load replaces that', () => {
    const { home, file, damaged } = setup();
    fs.writeFileSync(file, '[{"id":"a"},{"id":"b"},{"id":"c"}]');
    loadJson(home, file, 'list');
    fs.writeFileSync(file, '[{"id":"a"},null]');
    for (let start = 0; start < 2; start++) expect(ids(loadJson(home, file, 'list').data as { id: string }[])).toEqual(['a']);
    expect(damaged().some((t) => t.includes('"c"'))).toBe(true);
  });

  it('gets the whole entries of a good copy that has a bad one', () => {
    const { home, file, damaged } = setup();
    writeList(home, file, [{ id: 'a' }]);
    writeList(home, file, [{ id: 'b' }]);
    fs.writeFileSync(file, '');
    const copy = '[{"id":"a"},null]';
    fs.writeFileSync(path.join(home, 'backups', 'last-good', 'chats.json'), copy);
    expect(loadJson(home, file, 'list')).toMatchObject({ data: [{ id: 'a' }], damaged: { from: 'copy' } });
    expect(damaged()).toContain(copy);
  });

  it('that is gone starts empty, as whoever deleted it may want, with its good copy kept aside', () => {
    const { home, file, damaged } = setup();
    for (const id of ['a', 'b']) writeList(home, file, [{ id }]);
    fs.rmSync(file);
    expect(loadJson(home, file, 'list')).toMatchObject({ data: [], damaged: { from: 'gone' } });
    expect(mayMissEntries(home, ['chats.json'])).toBe(true);
    // The saves that follow make copies of their own.
    for (const id of ['new', 'newer']) writeList(home, file, [{ id }]);
    expect(damaged().map((t) => ids(JSON.parse(t)))).toEqual([['a']]);
    fs.rmSync(path.join(home, 'backups', 'damaged'), { recursive: true });
    expect(loadJson(home, file, 'list').damaged).toBeUndefined();
  });

  it('that is gone with nothing in its good copy is just not there yet', () => {
    const { home, file, damaged } = setup();
    for (let i = 0; i < 2; i++) writeList(home, file, []);
    fs.rmSync(file);
    expect(loadJson(home, file, 'list')).toEqual({ data: [] });
    expect(damaged()).toEqual([]);
  });

  it('that cannot be recovered for want of space or permission stops the start, as it was', () => {
    const { home, file } = setup();
    fs.writeFileSync(file, '[{"id":"a"');
    fs.mkdirSync(path.join(home, 'backups'));
    fs.writeFileSync(path.join(home, 'backups', 'damaged'), 'in the way');
    expect(() => loadJson(home, file, 'list')).toThrow(DataFileError);
    expect(fs.readFileSync(file, 'utf8')).toBe('[{"id":"a"');
  });

  it('that cannot be read is an error, not an empty one', () => {
    const { home, file } = setup();
    fs.mkdirSync(file);
    expect(() => loadJson(home, file, 'list')).toThrow(DataFileError);
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  it('that Crew can do without is moved aside when it cannot be read, and its copy comes back', () => {
    const { home, file } = setup();
    for (const id of ['a', 'b']) writeList(home, file, [{ id }]);
    fs.rmSync(file);
    fs.mkdirSync(file);
    fs.writeFileSync(path.join(file, 'inside'), 'kept');
    const got = loadJson(home, file, 'list', { vital: false });
    expect(got).toMatchObject({ data: [{ id: 'a' }], damaged: { from: 'copy' } });
    expect(fs.readFileSync(path.join(got.damaged!.kept, 'inside'), 'utf8')).toBe('kept');
    expect(loadJson(home, file, 'list')).toEqual({ data: [{ id: 'a' }] });
  });

  it('is left as it was, with no half-written copy taken for it, when a save fails', () => {
    const { home, file, read } = setup();
    writeList(home, file, [{ id: 'a' }]);
    const loop: Record<string, unknown> = { id: 'b' };
    loop.self = loop;
    expect(() => writeList(home, file, [loop])).toThrow();
    expect(ids(read())).toEqual(['a']);
  });

  it('leaves no half-written file behind when it cannot be replaced', () => {
    const { home, file } = setup();
    fs.mkdirSync(file);
    expect(() => replaceFile(file, '[]')).toThrow();
    expect(fs.readdirSync(home)).toEqual(['chats.json']);
  });
});

describe('settings', () => {
  const file = (home: string) => path.join(home, 'settings.json');

  it('that are damaged are recovered before the migration step stamps them', () => {
    const { home } = setup();
    const saved = { schemaVersion: 1, token: 't', apiKey: 'k' };
    writeSettings(home, file(home), saved);
    fs.writeFileSync(file(home), '{"schemaVersion":');
    migrate(home);
    expect(JSON.parse(fs.readFileSync(file(home), 'utf8'))).toEqual(saved);
    expect((fs.statSync(file(home)).mode & 0o777).toString(8)).toBe('600');
  });

  it('leave no removed key in the copy', () => {
    const { home } = setup();
    writeSettings(home, file(home), { apiKey: 'dummy-key' });
    writeSettings(home, file(home), { apiKey: '' });
    expect(fs.readFileSync(path.join(home, 'backups', 'last-good', 'settings.json'), 'utf8')).not.toContain('dummy-key');
  });

  it('of a newer Crew stop the start before any other file is judged by this one', () => {
    const { home, file: chats } = setup();
    const text = '{"v":2,"items":[{"id":"a"}]}';
    fs.writeFileSync(chats, text);
    writeSettings(home, file(home), { schemaVersion: 99 });
    // As Crew starts: config.ts, before any store.
    const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', "import('./server/store.ts')"], {
      env: { ...process.env, CREW_HOME: home, CREW_PROJECTS: path.join(home, 'p') },
      encoding: 'utf8',
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('newer version of Crew');
    expect(() => migrate(home)).toThrow(NewerDataError);
    expect(fs.readFileSync(chats, 'utf8')).toBe(text);
  });

  it('and a list damaged when a migration comes is recovered for it', () => {
    const { home, file: chats } = setup();
    writeSettings(home, file(home), { schemaVersion: 1 });
    for (const id of ['older', 'old']) writeList(home, chats, [{ id }]);
    fs.writeFileSync(chats, '');
    let seen: unknown;
    migrate(home, [{ version: 2, title: 'two', run: () => (seen = loadJson(home, chats, 'list').data) }], 2);
    expect(seen).toEqual([{ id: 'older' }]);
  });

  it('and a damaged list a migration does not look at is recovered all the same', () => {
    const { home, file: chats } = setup();
    writeSettings(home, file(home), { schemaVersion: 1 });
    for (const id of ['older', 'old']) writeList(home, chats, [{ id }]);
    fs.writeFileSync(chats, '');
    migrate(home, [{ version: 2, title: 'two', run: () => {} }], 2);
    expect(loadJson(home, chats, 'list').data).toEqual([{ id: 'older' }]);
  });

  it('and lists from before a migration do not come back by themselves, but are kept', () => {
    const { home, file: chats } = setup();
    writeSettings(home, file(home), { schemaVersion: 1 });
    for (const id of ['older', 'old']) writeList(home, chats, [{ id }]);
    migrate(home, [{ version: 2, title: 'two', run: () => {} }], 2);
    fs.writeFileSync(chats, '');
    expect(loadJson(home, chats, 'list')).toMatchObject({ data: [], damaged: { from: null } });
    const schema = fs.readdirSync(path.join(home, 'backups')).find((n) => n.startsWith('schema-1-'))!;
    expect(fs.readFileSync(path.join(home, 'backups', schema, 'last-good', 'chats.json'), 'utf8')).toContain('older');
  });
});

describe('the notice', () => {
  it('says that clean-up waits only when it does', () => {
    const { home, file } = setup();
    fs.writeFileSync(file, '');
    loadJson(home, file, 'list');
    expect(damagedNotice(home, true)?.body).toContain('delete that folder');
    expect(damagedNotice(home, false)?.body).not.toContain('delete that folder');
  });
});

describe('a file that cannot be read at all', () => {
  const start = (name: string) => {
    const home = tempDir('crew-data');
    fs.mkdirSync(path.join(home, name));
    return spawnSync(process.execPath, ['--import', 'tsx', '-e', "import('./server/store.ts').then(() => process.exit(0))"], {
      env: { ...process.env, CREW_HOME: home, CREW_PROJECTS: path.join(home, 'p') },
      encoding: 'utf8',
    });
  };

  it.each(['settings.json', 'bots.json', 'chats.json', 'projects.json', 'workers.json'])('stops the start: %s', (name) => {
    const r = start(name);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(name);
  });

  it('does not when Crew can do without it', () => {
    expect(start('drafts.json').status).toBe(0);
  });
});

describe('the copies', () => {
  it('are private to the user, and no bot reads them: they hold the same keys as the settings', () => {
    expect((fs.statSync(DATA.backups).mode & 0o777).toString(8)).toBe('700');
    const ctx = guardContext('/tmp', null);
    for (const f of ['last-good/settings.json', 'damaged/x-settings.json']) expect(credentialPath(path.join(DATA.backups, f), ctx)).not.toBeNull();
  });
});
