// What a Codex file change says it did, as text: Codex reports a change as a path, a kind and a
// diff (a unified diff for an update, the file's text for a new file; seen in codex-cli 0.154's protocol, not re-checked since). Crew shows a bot's edits,
// and checks them against the file on disk, in Claude Code's terms (old and new text), so the diff
// is read into those. Where it can't be read with certainty, nothing is said: a wrong reading
// would make the chat vouch for, or accuse, an edit on no grounds.

/** Longer diffs are not carried into the chat's messages. */
const MAX_DIFF = 200_000;

export interface ShownInput {
  name: 'Edit' | 'MultiEdit' | 'Write';
  /** Claude Code's input for that tool, without the path. */
  input: Record<string, unknown>;
}

interface Hunk {
  old: string[];
  now: string[];
}

/** The hunks of a unified diff; null when a line in a hunk is none of context, removed or added. */
function hunks(diff: string): Hunk[] | null {
  const out: Hunk[] = [];
  let cur: Hunk | null = null;
  const lines = diff.split('\n');
  // Blank lines at a diff's end are not lines of the file.
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    if (line.startsWith('@@')) {
      cur = { old: [], now: [] };
      out.push(cur);
    } else if (!cur) {
      // File headers come before the first hunk.
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
    } else if (line.startsWith(' ') || line === '') {
      cur.old.push(line.slice(1));
      cur.now.push(line.slice(1));
    } else if (line.startsWith('-')) cur.old.push(line.slice(1));
    else if (line.startsWith('+')) cur.now.push(line.slice(1));
    else return null;
  }
  return out;
}

/** The tool and input a Codex file change is shown as, or null when its diff can't be read as text to check. */
export function shownInput(kind: unknown, diff: unknown): ShownInput | null {
  if (typeof diff !== 'string' || !diff || diff.length > MAX_DIFF) return null;
  // A new file's diff is the file's text, whatever that text looks like (it may itself be a diff).
  if (kind === 'add') return { name: 'Write', input: { content: diff } };
  if (kind !== 'update') return null;
  const edits = hunks(diff)
    ?.map((h) => ({ old_string: h.old.join('\n'), new_string: h.now.join('\n') }))
    .filter((e) => e.old_string !== e.new_string);
  // A hunk that only removes leaves no text to look for in the file.
  if (!edits?.length || edits.some((e) => !e.new_string)) return null;
  return edits.length === 1 ? { name: 'Edit', input: edits[0] } : { name: 'MultiEdit', input: { edits } };
}
