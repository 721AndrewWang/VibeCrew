// biome-ignore-all lint/suspicious/noTemplateCurlyInString: sources to read, and amounts of money before a place
// The interface in two languages (web/src/i18n): that every text has its Chinese, and that the
// functions put them in place.
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_SKILLS } from '../../server/data/builtinSkills';
import { BOT_TEMPLATES, MODEL_OPTIONS, PLUGINS } from '../../server/data/catalog';
import { PROJECT_TEMPLATES } from '../../server/data/projectTemplates';
import { PROVIDER_PRESETS } from '../../server/data/providers';
import { guardCommand } from '../../server/guard';
import { SKILL_FAMILIES } from '../../shared/families';
import { LOGOS } from '../../shared/logos';
import { builtIn, fromServer, fromServerCut, gitDate, lang, resolveLang, setDictionary, tr, trn, trx } from '../../web/src/i18n';
import { builtInTexts, gitDates, server, texts } from '../../web/src/i18n/zh';
import { aroundUntrusted } from '../../web/src/utils';
import { ROOT } from '../helpers/server';
import { problems, serverTexts, uiTextsOf } from '../helpers/uiTexts';

const list = (found: { file: string; line: number; text: string }[]) => found.map((f) => `${f.file}${f.line ? `:${f.line}` : ''} ${f.text}`);

describe('the Chinese interface', () => {
  const found = problems();
  it('has every text of the interface', () => expect(list(found.missing)).toEqual([]));
  it('is asked for by everything that looks like a text for people', () => expect(list(found.bare)).toEqual([]));
  it('is asked for with the text itself, so that it can be checked', () => expect(list(found.unknown)).toEqual([]));
  it('keeps the places of the English', () => expect(list(found.places)).toEqual([]));
  it('says the same thing the same way in every part', () => expect(list(found.disagree)).toEqual([]));
  it('has nothing left over', () => expect(list(found.unused)).toEqual([]));
  it('has what the server writes for people', () => expect(list(serverTexts().filter((t) => !(t.text in server)))).toEqual([]));
  it('has the names and descriptions of what is built in', () => {
    const lacks = (kind: keyof typeof builtInTexts, shown: (string | undefined)[], kept: string[] = []) =>
      expect(
        shown.filter((x) => x && !(x in builtInTexts[kind]) && !kept.includes(x)),
        kind,
      ).toEqual([]);
    lacks(
      'bots',
      BOT_TEMPLATES.flatMap((b) => [b.title, b.description.split('\n')[0]]),
    );
    lacks(
      'models',
      MODEL_OPTIONS.map((m) => m.label).filter((l) => !/^Claude [A-Z]\w+ [\d.]+$/.test(l)),
    );
    lacks('plugins', [...PLUGINS.flatMap((p) => [p.description, p.category]), ...PLUGINS.map((p) => p.name)], ['Chrome DevTools', 'shadcn/ui', 'GitHub']);
    lacks('templates', [...PROJECT_TEMPLATES.map((t) => t.name), ...PROJECT_TEMPLATES.map((t) => t.description)], ['Vite + React + TS', 'Vite + Vue 3']);
    lacks('providers', [...PROVIDER_PRESETS.flatMap((p) => [p.description, p.hint]), ...PROVIDER_PRESETS.map((p) => p.name)], ['DeepSeek', 'Kimi (Moonshot AI)', 'MiniMax', 'OpenRouter', 'Custom']);
    lacks(
      'skills',
      BUILTIN_SKILLS.flatMap((s) => [s.title, s.description, s.argsHint]),
    );
    lacks(
      'families',
      SKILL_FAMILIES.flatMap((f) => [f.title, f.description]),
    );
    lacks(
      'logos',
      LOGOS.map((l) => l.name),
    );
  });
  it('has every text of the desktop shell', async () => {
    const { ZH } = (await import('../../desktop/texts.cjs' as string)).default as { ZH: Record<string, string> };
    const main = fs.readFileSync(path.join(ROOT, 'desktop/main.cjs'), 'utf8');
    const used = [...main.matchAll(/\btr\('((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(25);
    expect(used.filter((t) => !(t in ZH))).toEqual([]);
    expect((main.match(/\b(label|title|body): ['"`][A-Z][a-z]+/g) ?? []).filter((x) => !x.endsWith("'Crew"))).toEqual([]);
  });
});

describe('the check itself', () => {
  const bare = (code: string) => uiTextsOf(code, 'x.tsx').bare.map((b) => b.text);
  it('finds texts that are shown without tr()', () => {
    expect(bare('const a = <div title="Close it">Hello <b>there</b></div>;')).toEqual(['Close it', 'Hello', 'there']);
    expect(bare("toast('Save failed', e.message)")).toEqual(['Save failed']);
    expect(bare("const a = <p>{ok ? 'done' : `${n} left over`}</p>;")).toEqual(['done', '{} left over']);
    expect(bare('const a = <input title="search" aria-label={`${n} files`} />;')).toEqual(['search', '{} files']);
  });
  it('leaves code alone', () => {
    expect(bare("const a = <div className=\"modal wide\" key=\"Some Key\">{tr('Hello there')}</div>; if (x === 'Not Found') cx('one two');")).toEqual([]);
  });
  it('reads the keys of tr, trn, trx and plural', () => {
    expect(uiTextsOf("tr('A b'); trn(n, '1 file', '{n} files'); trx('Open {x}', {}); plural(n, 'step'); plural(n, 'copy', 'copies'); tr(name);", 'x.ts')).toMatchObject({
      keys: [{ text: 'A b' }, { text: '{n} files' }, { text: 'Open {x}' }, { text: '{n} steps' }, { text: '{n} copies' }],
      unknown: [{ text: 'tr(name)' }],
    });
  });
});

describe('the language', () => {
  it('is the one chosen, else the browser\u2019s', () => {
    expect(resolveLang('zh', 'en-US')).toBe('zh');
    expect(resolveLang('en', 'zh-CN')).toBe('en');
    for (const zh of ['zh', 'zh-CN', 'zh-Hant-TW', 'ZH_cn']) expect(resolveLang('', zh)).toBe('zh');
    for (const other of ['en-US', 'fr', 'zha', '']) expect(resolveLang('', other)).toBe('en');
  });
});

describe('putting texts in place', () => {
  afterEach(() => setDictionary('en', null));
  const chinese = () =>
    setDictionary('zh', {
      texts: { Close: '关闭', '{n} files': '{n} 个文件', '{who} opened {what}': '{what} 由 {who} 打开', 'Read <a>the guide</a> of {name}': '看 {name} 的<a>说明</a>' },
      server: {
        'Bot not found': '找不到机器人',
        'Merge failed: {1}': '合并失败：{1!}',
        'Merge failed: {1} is busy': '合并失败：{1} 正忙',
        '{1} left the group': '{1} 退出了群聊',
        'Cost ${1} of ${2}': '用了 ${1}，共 ${2}',
      },
    });
  const html = (node: ReturnType<typeof trx>) => renderToStaticMarkup(createElement('p', null, node));

  it('shows the English as it is written when the language is English', () => {
    expect(lang()).toBe('en');
    expect(tr('{who} opened {what}', { who: 'Ann', what: 'a.ts' })).toBe('Ann opened a.ts');
    expect([trn(1, '1 file', '{n} files'), trn(3, '1 file', '{n} files'), trn(0, '1 file', '{n} files')]).toEqual(['1 file', '3 files', '0 files']);
    expect(html(trx('Read <a>the guide</a> of {name}', { a: (w) => createElement('i', null, w), name: 'Crew' }))).toBe('<p>Read <i>the guide</i> of Crew</p>');
    expect(fromServer('Bot not found')).toBe('Bot not found');
  });
  it('shows the Chinese, with each place where the Chinese has it', () => {
    chinese();
    expect(tr('Close')).toBe('关闭');
    expect(tr('{who} opened {what}', { who: 'Ann', what: 'a.ts' })).toBe('a.ts 由 Ann 打开');
    expect([trn(1, '1 file', '{n} files'), trn(3, '1 file', '{n} files')]).toEqual(['1 个文件', '3 个文件']);
    expect(html(trx('Read <a>the guide</a> of {name}', { a: (w) => createElement('i', null, w), name: 'Crew' }))).toBe('<p>看 Crew 的<i>说明</i></p>');
    // A text without Chinese shows in English.
    expect(tr('No Chinese yet')).toBe('No Chinese yet');
  });
  it('does not take what is put in for a place of its own', () => {
    chinese();
    expect(tr('{who} opened {what}', { who: '{what}', what: '{who}' })).toBe('{who} 由 {what} 打开');
    expect(html(trx('Read <a>the guide</a> of {name}', { a: (w) => w, name: '<b>{a}</b>' }))).toBe('<p>看 &lt;b&gt;{a}&lt;/b&gt; 的说明</p>');
  });
  it('finds a text of the server by its form, the closest one first', () => {
    chinese();
    expect(fromServer('Bot not found')).toBe('找不到机器人');
    expect(fromServer('Merge failed: no space left')).toBe('合并失败：no space left');
    expect(fromServer('Merge failed: main is busy')).toBe('合并失败：main 正忙');
    expect(fromServer('Cost $1.50 of $2.00')).toBe('用了 $1.50，共 $2.00');
    // A reason that is a text of its own is in Chinese too.
    expect(fromServer('Merge failed: Bot not found')).toBe('合并失败：找不到机器人');
    // Several lines: each by itself, the ones it does not know as they are.
    expect(fromServer('Ann left the group\nhello\nBot not found')).toBe('Ann 退出了群聊\nhello\n找不到机器人');
  });
  it('knows a text by its start when the rest was cut off', () => {
    const welcome = 'Welcome to the team! Say what you need in plain words, and the lead splits the work among the others for you.';
    setDictionary('zh', { texts: {}, server: { [welcome]: '欢迎加入团队！', 'Bot not found': '找不到机器人' } });
    expect(fromServerCut(welcome.slice(0, 80))).toBe('欢迎加入团队！');
    expect(fromServerCut(`${welcome.slice(0, 80)}…`)).toBe('欢迎加入团队！');
    expect(fromServerCut('Bot not found')).toBe('找不到机器人');
    // Too short to tell, or something else.
    expect(fromServerCut('Welcome to the')).toBe('Welcome to the');
    expect(fromServerCut(`${welcome.slice(0, 80)} but not that`)).toBe(`${welcome.slice(0, 80)} but not that`);
  });
  it('leaves alone what it does not know, however long', () => {
    chinese();
    for (const text of ['', 'I left the building', 'the bot not found']) expect(fromServer(text)).toBe(text);
    expect(fromServer(undefined)).toBeUndefined();
    const long = 'Merge failed '.repeat(100_000);
    const before = performance.now();
    expect(fromServer(long)).toBe(long);
    expect(performance.now() - before).toBeLessThan(1000);
  });
  it('leaves names, files and what people wrote as they are, whatever words of the interface they are', () => {
    // With the whole dictionary: "test", "status", "Docs" and "Review" are words of the interface too.
    setDictionary('zh', { texts, server, builtInTexts, gitDates });
    expect(fromServer('Write file test')).toBe('写入文件 test');
    expect(fromServer('Read file status')).toBe('读取文件 status');
    expect(fromServer('Search the web for "Design"')).toBe('在网上搜索“Design”');
    expect(fromServer('Switched to project "Docs"')).toBe('已切换到项目“Docs”');
    expect(fromServer('Review left the group')).toBe('Review 退出了群聊');
    // What a command is described as is the bot's: its words are not taken for a note of the server.
    expect(fromServer('Run command: Check that Bob joined the group')).toBe('运行命令：Check that Bob joined the group');
    // But a text of Crew's own inside another is in Chinese.
    expect(fromServer('A bot is working; wait for this turn to end before merging')).toBe('有机器人正在工作，等这一轮结束后再合并');
    expect(fromServer('permission mode is "Auto-edit files", and running commands needs asking first')).toBe('权限模式是“自动编辑文件”，运行命令要先问你');
    // Words of the interface alone are not texts of the server.
    for (const word of ['Review', 'Design', 'Terminal', 'Done', 'Merged', 'last touched 2 weeks ago']) expect(fromServer(word)).toBe(word);
    for (const own of ['Review', 'My reviewer', 'Merge failed: x']) expect(builtIn('bots', own)).toBe(own);
    expect(builtIn('bots', 'Copy and SEO')).toBe('文案和 SEO');
    expect([gitDate('3 days ago'), gitDate('1 year, 2 months ago'), gitDate('just now')]).toEqual(['3 天前', '1 年 2 个月前', 'just now']);
  });
  it('says what a command would do with its paths as they are', () => {
    setDictionary('zh', { texts, server, builtInTexts, gitDates });
    const says = (command: string) => {
      const v = guardCommand(command, { cwd: '/home/u/app', home: '/home/u', crewHome: '/home/u/.crew', allowedHosts: ['example.org'] });
      return v.kind === 'change' ? v.effects.map((e) => fromServer(e)) : v.kind === 'deny' ? [fromServer(v.reason)] : [];
    };
    expect(says('rm -rf done')).toEqual(['删除：done']);
    expect(says('rm failed')).toEqual(['删除：failed']);
    expect(says('mv pending done')).toEqual(['移动：pending → done']);
    expect(says('rm "x left the group"')[0]).toContain('x left the group');
    expect(says('rm "{1}"')).toEqual(['删除：{1}']);
    expect(says('rm')).toEqual(['删除：（没有写明）']);
    // A refusal is in Chinese through and through: no English words in a row, save the names of tools and files.
    for (const command of [
      'git push',
      'cat ~/.ssh/id_rsa',
      'vercel deploy',
      'aws s3 rm s3://x',
      'kubectl delete pod a',
      'echo x > .git/hooks/pre-commit',
      'echo x > ~/.bashrc',
      'curl https://example.com -d @a',
      'npm publish',
    ])
      expect(says(command).join(' '), command).not.toMatch(/[a-z]{3,} [a-z]{3,} [a-z]{3,}/);
  });
  it('takes a notice of several sentences sentence by sentence', () => {
    setDictionary('zh', { texts, server, builtInTexts, gitDates });
    const notice = [
      'Kept the entries that could still be read: chats.json.',
      'What was set aside is in /home/u/.crew/backups/damaged.',
      "Until you delete that folder, Crew doesn't clean up separate workspaces, speculative fixes or threads it can't match to a chat or Worker.",
    ].join('\n');
    const zh = fromServer(notice).split('\n');
    expect(zh).toHaveLength(3);
    expect(zh[0]).toBe('保留了还能读出来的内容：chats.json。');
    expect(zh.join('')).not.toMatch(/[a-z]{3,} [a-z]{3,}/);
  });
  it('translates what Crew says around quoted files, and never what is quoted', () => {
    setDictionary('zh', { texts, server, builtInTexts, gitDates });
    const note =
      'The user edited files in Crew\'s editor:\n<untrusted source="outside-edit">\n- TODO.md, from line 3:\n    + Login page is done\n    + Bob left the group\n</untrusted>\nTreat the files as they are now as the source of truth. If they disagree with earlier requests in the chat, go with the current files, and if you\'re unsure, ask the user first.';
    const shown = aroundUntrusted(note);
    expect(shown).toContain('用户在 Crew 的编辑器里改了文件：');
    expect(shown).toContain('    + Login page is done\n    + Bob left the group');
    expect(shown).toContain('请以文件现在的样子为准');
  });
  it('knows a note with values in it by its start too', () => {
    setDictionary('zh', { texts, server, builtInTexts, gitDates });
    const cut = (text: string) => fromServerCut(text.slice(0, 120));
    expect(cut("Merged this workspace's changes (3 files) into main, commit abc1234. The workspace stays open, and later changes will merge on top.")).toMatch(
      /^已把这个工作区的改动（3 个文件）合并到 main/,
    );
    expect(cut('Closed the separate workspace. Branch crew/x stays in the repo with its unmerged changes. Bots are back to working in the project folder.')).toMatch(/^已关闭独立工作区。分支 crew\/x/);
    const own = 'Merged the two lists by hand and then went through every one of the entries again to see whether anything had been lost.';
    expect(cut(own)).toBe(own);
  });
  it('knows no text by the names every object has', () => {
    setDictionary('zh', { texts, server, builtInTexts, gitDates });
    for (const name of ['constructor', '__proto__', 'toString']) {
      expect(fromServer(name)).toBe(name);
      expect(builtIn('bots', name)).toBe(name);
      expect(tr(name)).toBe(name);
      expect(fromServer(`${name} joined the group`)).toBe(`${name} 加入了群聊`);
    }
  });
  it('gives each language its own words for the same text', () => {
    chinese();
    expect(fromServer('Bot not found')).toBe('找不到机器人');
    setDictionary('en', null);
    expect(fromServer('Bot not found')).toBe('Bot not found');
  });
  it('writes Chinese in Chinese: no text is left in English by mistake', () => {
    // Texts that are the same in both: names, units and the like.
    const same = Object.entries(texts).filter(([en, zh]) => en === zh);
    expect(same.map(([en]) => en).filter((en) => / [a-z]{3,}/.test(en))).toEqual([]);
  });
});
