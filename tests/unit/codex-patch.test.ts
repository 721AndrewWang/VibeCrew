import { describe, expect, it } from 'vitest';
import { shownInput } from '../../server/engines/codex/patch';

// What a Codex file change says it did, as the text Crew shows and checks against the file
// (Claude Code's Edit / MultiEdit / Write inputs).

describe('shownInput: a Codex file change as an edit that can be checked', () => {
  it('reads one hunk of a unified diff as an edit: what was there, and what is there now', () => {
    const diff = ['@@ -1,3 +1,3 @@', ' function a() {', '-  return 1;', '+  return 2;', ' }'].join('\n');
    expect(shownInput('update', diff)).toEqual({ name: 'Edit', input: { old_string: 'function a() {\n  return 1;\n}', new_string: 'function a() {\n  return 2;\n}' } });
  });
  it('reads several hunks as several edits, skipping file headers and the no-newline mark', () => {
    const diff = ['--- a/x.ts', '+++ b/x.ts', '@@ -1,2 +1,2 @@', '-one', '+uno', ' two', '@@ -9,2 +9,3 @@', ' nine', '+nine and a half', ' ten', '\\ No newline at end of file'].join('\n');
    expect(shownInput('update', diff)).toEqual({
      name: 'MultiEdit',
      input: {
        edits: [
          { old_string: 'one\ntwo', new_string: 'uno\ntwo' },
          { old_string: 'nine\nten', new_string: 'nine\nnine and a half\nten' },
        ],
      },
    });
  });
  it('reads a new file as its text, whatever the text looks like', () => {
    expect(shownInput('add', 'hello\nworld\n')).toEqual({ name: 'Write', input: { content: 'hello\nworld\n' } });
    // A file of phone numbers, and a file that is itself a diff: neither is taken apart.
    expect(shownInput('add', '+1 555 0100\n+1 555 0101\n')).toEqual({ name: 'Write', input: { content: '+1 555 0100\n+1 555 0101\n' } });
    const patch = '--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n';
    expect(shownInput('add', patch)).toEqual({ name: 'Write', input: { content: patch } });
  });
  it('reads lines of a hunk that begin with diff marks themselves, and ignores blank lines after the diff', () => {
    const diff = '@@ -1,2 +1,2 @@\n--- old comment\n+++i;\n keep\n\n\n';
    expect(shownInput('update', diff)).toEqual({ name: 'Edit', input: { old_string: '-- old comment\nkeep', new_string: '++i;\nkeep' } });
  });
  it('says nothing about a hunk that only removes: there is no text to look for', () => {
    expect(shownInput('update', '@@ -3 +2,0 @@\n-}')).toBeNull();
  });
  it('says nothing where the change cannot be read as text to check', () => {
    expect(shownInput('update', 'not a diff')).toBeNull();
    expect(shownInput('update', '')).toBeNull();
    expect(shownInput('update', undefined)).toBeNull();
    expect(shownInput('delete', 'gone')).toBeNull();
    expect(shownInput('add', undefined)).toBeNull();
    // A line that is neither context, added nor removed: not a diff we know how to read.
    expect(shownInput('update', '@@ -1 +1 @@\n-a\n+b\nstray')).toBeNull();
    expect(shownInput('update', `@@ -1 +1 @@\n-a\n+${'b'.repeat(300_000)}`)).toBeNull();
  });
});
