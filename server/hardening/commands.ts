// What the command guard (ADR 007) missed when the model is assumed compromised (ADR 104): a
// single `&` between commands, `cd` before a relative path, command names computed at run time,
// scripts piped into a shell, programs hidden in variables and git settings, credential stores
// reached by glob or through a folder, other processes' environments, writes to configuration that
// runs later, Crew's own API, and publishing or cloud tools that act with the user's accounts.
// Pure: the guard calls it per simple command and passes a way to judge a nested command.

import type { GuardRule, GuardVerdict } from '../../shared/types';
import { credentialReach, expandHome, hasGlob, type PathContext, procSecret, protectedWrite, resolveWord, secretInText } from './paths';

export interface Segment {
  text: string;
  /** What joined it to the command before it: '|' for a pipe; '' for the first. */
  after: '' | '|' | '&&' | '||' | ';' | '&' | '\n';
  /**
   * A line of a heredoc body that surely stays text (a quoted delimiter, found where bash finds
   * it, fed to a program that isn't a shell): what that program reads, not a command. Checks that
   * refuse still read it; rules that allow, and what a person is shown it runs, leave it out.
   */
  data?: true;
}

/**
 * Programs that may run what they read as shell commands, or start one that does: a heredoc fed
 * to them is commands, not text. Wrappers count, since what they start reads the same input.
 */
export const RUNS_INPUT = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'fish',
  'busybox',
  'source',
  '.',
  'eval',
  'exec',
  'xargs',
  'env',
  'sudo',
  'doas',
  'su',
  'nohup',
  'nice',
  'ionice',
  'timeout',
  'time',
  'command',
  'builtin',
  'ssh',
  'parallel',
  'watch',
  'script',
  'stdbuf',
  'setsid',
  'chroot',
  'unshare',
  'nsenter',
  'flock',
  'unbuffer',
  'chronic',
  'coproc',
  'at',
  'batch',
]);
/** Keywords and grouping a simple command may start with: `then ls () (…)`, `! f()`, `{ f () {`, `time -p --`. */
const LEADING = /^(?:(?:then|else|elif|do|if|while|until)\s+|time(?:\s+-p)?(?:\s+--)?\s+|[!({]\s*)+/;
const DEFINITION = /^[^\s;&|()<>'"`$]+\s*\(\s*\)/;

/**
 * The body of a function a command defines (`ls () (touch x)`, `echo() { …; }`, `function ls { …; }`),
 * or null when it defines none. Under a familiar name it runs whatever its body says, later in the
 * same command: a part that defines one is judged by its body, never as the command it is named after.
 */
export function definedFunction(seg: string): string | null {
  const s = seg.replace(/\\\n/g, '').trim().replace(LEADING, '');
  const m = DEFINITION.exec(s) ?? /^function\s+[^\s;&|()<>]+(?:\s*\(\s*\))?/.exec(s) ?? (/^function(?:\s|$)/.test(s) ? [s] : null);
  return m ? s.slice(m[0].length).trim() : null;
}

/** Words before a command that aren't it: shell keywords and grouping. */
const NOT_COMMAND = new Set(['then', 'do', 'else', 'elif', '!', '{', '(', 'if', 'while', 'until']);

/** Whether a command on a heredoc's line (the one it is fed to, or one it is piped into) may run it as commands. */
function feedsShell(owner: string): boolean {
  const words = owner
    .trim()
    .split(/[ \t]+/)
    .filter(Boolean);
  let i = 0;
  // Before the name: keywords, assignments (A=1, A+=1, a[0]=1) and redirections (2>&1, >x, << 'E', < x).
  const REDIRECT = /^(?:\d+|&)?(?:<<<|<<-?|<>|>>|>\||>&|<&|&>>?|>|<)/;
  for (; i < words.length; i++) {
    const w = words[i];
    if (NOT_COMMAND.has(w) || /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(w)) continue;
    const r = REDIRECT.exec(w);
    if (!r) break;
    // An operator alone takes the next word as its target.
    if (r[0].length === w.length) i++;
  }
  const name = (words[i] ?? '').replace(/^[({]+/, '');
  // Unknown (nothing before <<, a quoted or computed name): it may be anything.
  if (!name || /['"\\$`]/.test(name)) return true;
  return RUNS_INPUT.has(name.split('/').pop() ?? name);
}

/**
 * A command line read the way bash reads it, as far as rule checks need: its simple commands, with
 * what joined each to the one before (`&&`, `||`, `;`, `|`, `|&`, newline, and a single `&`, but
 * not the `&` of a redirection: `2>&1`, `&>`, `>&2`), and the commands nested in `$(…)`, `` `…` ``,
 * `<(…)` and `>(…)` (outermost only).
 *
 * A quote read the wrong way hides every command after it, so quoting follows bash: nothing escapes
 * inside '…'; inside "…" a backslash escapes only $ ` " \ and newline; outside quotes it escapes any
 * character; $'…' takes backslash escapes; $(…), `…` and ${…} have their own quotes, and inside `…`
 * the first unescaped backtick ends it whatever is open; a # starting a word begins a comment (not
 * after `$(…)` or `${…}`, which end mid-word). Where bash's reading is in doubt the scan errs towards
 * more parts: commands inside $(…) and `…` are split too, and heredoc bodies, though data, are split
 * on every separator with quotes ignored, so a body that ends elsewhere than we think hides nothing.
 */
export function scanShell(line: string): { segments: Segment[]; substitutions: string[] } {
  type Frame = {
    kind: 'sq' | 'ansi' | 'dq' | 'brace' | 'paren' | 'arith' | 'bt' | 'case';
    start: number;
    subst?: boolean;
    closer?: string;
    inDq?: boolean;
    /** A group's ( : where the command before it started, for a function's header `f ()`. */
    outer?: number;
    command?: boolean;
    /**
     * Where a case … esac is: its word (before it starts, inside it, after it), its patterns (after
     * `in`, `;;`, `;&` or `;;&`, up to the `)` that ends them; `first` until the first character, so
     * a `(` there opens the list), or a branch's commands.
     */
    stage?: 'word' | 'inWord' | 'in' | 'pattern' | 'body';
    first?: boolean;
  };
  // Bash deletes a backslash-newline outside '…' before reading words; the scan does it as it goes.
  let cmd = line;
  const segments: Segment[] = [];
  const substitutions: string[] = [];
  const stack: Frame[] = [];
  const heredocs: { delim: string | null; strip: boolean; quoted: boolean; at: number }[] = [];
  let cur = '';
  let after: Segment['after'] = '';
  let wordStart = true;
  let data = false;
  // Where the line being read starts: a heredoc's line says whether its body may yet reach a shell.
  let lineStart = 0;
  // Just after a group closed — ( … ), (( … )), [[ … ]] or { …; } — where a reserved word may follow
  // without a separator: `if (true) then git push; fi` runs git push as a command of its own.
  let groupClosed = false;
  // A function defined earlier in the command's code (`cat () ( bash )`, `function cat {`) may be
  // what a heredoc is fed to, under any name: then no body is text. Read once per segment, as they come.
  let defines = false;
  let definesSeen = 0;
  // Where in `cur` the command being read starts (-1: after a group or substitution closed, where
  // the words are arguments). `case` and `esac` are reserved only where a command may start:
  // `echo case` and `$(echo case)` open nothing.
  let cmdFrom = 0;
  // Sticky from cmdFrom, so a long line is never copied per word.
  // Reserved words and grouping, `fi`/`done`/`esac`/`}` (a reserved word may follow them), `coproc
  // [NAME]`, and a function's header (`f ()`, `function f [()]`), whose body may be any compound command.
  const AT_COMMAND =
    /\s*(?:(?:(?:if|then|else|elif|do|while|until|fi|done|esac|\}|time(?:\s+-p)?(?:\s+--)?|coproc(?:\s+[^\s;&|()<>]+)?)\s+)|[!({]\s*|function\s+[^\s;&|()<>]+(?:\s*\(\s*\))?\s*|[^\s;&|()<>'"`$]+\s*\(\s*\)\s*)*$/y;
  const commandPosition = () => {
    if (cmdFrom < 0) return false;
    AT_COMMAND.lastIndex = cmdFrom;
    return AT_COMMAND.test(cur);
  };
  const push = (next: Segment['after']) => {
    if (cur.trim()) segments.push(data ? { text: cur.trim(), after, data: true } : { text: cur.trim(), after });
    cur = '';
    after = next;
    wordStart = true;
    cmdFrom = 0;
  };
  const close = (end: number) => {
    const f = stack.pop();
    // After a group or a substitution the words are arguments; after `f ()`, a function's body comes.
    cmdFrom = f?.outer !== undefined && !cmd.slice(f.start, end).trim() ? f.outer : -1;
    if (!f?.subst || stack.some((s) => s.subst)) return;
    // Inside `…` bash reads \` \$ and \\ as the plain characters before running the text: `echo \`id\``.
    const body = cmd.slice(f.start, end);
    substitutions.push(f.kind === 'bt' ? body.replace(/\\([\\`$])/g, '$1') : body);
  };
  const inside = (kind: Frame['kind']) => stack.some((f) => f.kind === kind);
  const separator = (op: string): Segment['after'] => (op === '|&' ? '|' : (op as Segment['after']));
  const bodyLine = (line: string, quoted: boolean, text: boolean) => {
    const re = /&&|\|\||\|&|[;&|]/g;
    let last = 0;
    data = text;
    for (let m = re.exec(line); m; m = re.exec(line)) {
      cur = line.slice(last, m.index);
      push(separator(m[0]));
      last = re.lastIndex;
    }
    cur = line.slice(last);
    push('\n');
    data = false;
    // $(…) in an unquoted body runs. A body whose delimiter is quoted ('E' or "E") is text: commit
    // messages written with <<'EOF' would otherwise be read as running what they mention.
    if (!quoted) substitutions.push(...scanShell(line).substitutions);
  };
  // Opens $(( $( ${ $[ or ` at i, if there is one; returns how many characters it took.
  const opensNested = (i: number, inDq: boolean): number => {
    const two = cmd.slice(i, i + 2);
    if (two === '$(' && cmd[i + 2] === '(') {
      stack.push({ kind: 'arith', start: i, closer: '))' });
      wordStart = false;
      return 3;
    }
    if (two === '$(') {
      stack.push({ kind: 'paren', start: i + 2, subst: true });
      wordStart = true;
      cmdFrom = cur.length + 2;
      return 2;
    }
    if (two === '${') {
      stack.push({ kind: 'brace', start: i, inDq });
      wordStart = false;
      return 2;
    }
    if (two === '$[') {
      stack.push({ kind: 'arith', start: i, closer: ']' });
      wordStart = false;
      return 2;
    }
    if (cmd[i] === '`') {
      stack.push({ kind: 'bt', start: i + 1, subst: true });
      wordStart = true;
      cmdFrom = cur.length + 1;
      return 1;
    }
    return 0;
  };

  const joined = (k: number) => cmd[k] === '\\' && cmd[k + 1] === '\n';
  for (let i = 0; i < cmd.length; i++) {
    const top = stack[stack.length - 1];
    // Look past line continuations, so `<\⏎<` is <<, and `$\⏎(` is $( (not after a backslash,
    // which escapes the next one, nor in '…' or at a comment's #, where they stay).
    const literal = top?.kind === 'sq' || top?.kind === 'ansi' || cmd[i] === '\\' || (cmd[i] === '#' && wordStart);
    if (!literal) {
      while (joined(i + 1)) cmd = cmd.slice(0, i + 1) + cmd.slice(i + 3);
      if (cmd[i + 1] !== '\\') while (joined(i + 2)) cmd = cmd.slice(0, i + 2) + cmd.slice(i + 4);
    }
    const c = cmd[i];
    const next = cmd[i + 1];
    const closed = groupClosed;
    if (c !== ' ' && c !== '\t') groupClosed = false;
    // At code level in a case … esac: follow where it is (see Frame.stage).
    const caseTop = top?.kind === 'case' ? top : undefined;
    const patternStart = caseTop?.stage === 'pattern' && !!caseTop.first;
    if (caseTop) {
      const blank = c === ' ' || c === '\t' || c === '\n';
      if (caseTop.stage === 'word' && !blank) caseTop.stage = 'inWord';
      else if (caseTop.stage === 'inWord' && blank) caseTop.stage = 'in';
      else if (caseTop.stage === 'pattern' && !blank && c !== ';' && c !== '&') caseTop.first = false;
    }

    // Bash finds the end of `…` before reading what is inside: the first unescaped backtick.
    if (c === '`' && top && top.kind !== 'bt' && inside('bt')) {
      while (stack[stack.length - 1].kind !== 'bt') stack.pop();
      cur += c;
      close(i);
      wordStart = false;
      continue;
    }
    if (top?.kind === 'sq') {
      if (c === '\\' && next === '`' && inside('bt')) {
        cur += c + next;
        i++;
        continue;
      }
      cur += c;
      if (c === "'") stack.pop();
      continue;
    }
    if (top?.kind === 'ansi') {
      cur += c;
      if (c === '\\' && next !== undefined) cur += cmd[++i];
      else if (c === "'") stack.pop();
      continue;
    }
    if (top?.kind === 'dq' || top?.kind === 'brace') {
      if (c === '\\' && next === '\n') {
        cmd = cmd.slice(0, i) + cmd.slice(i + 2);
        i--;
        continue;
      }
      if (c === '\\' && next !== undefined && (top.kind === 'brace' || '$`"\\\n'.includes(next))) {
        cur += c + next;
        i++;
        continue;
      }
      if (top.kind === 'brace' && c === '$' && next === '$') {
        cur += c + next;
        i++;
        continue;
      }
      if (top.kind === 'brace' && c === '$' && next === "'") {
        stack.push({ kind: 'ansi', start: i });
        cur += c + next;
        i++;
        continue;
      }
      const took = opensNested(i, top.kind === 'dq' || !!top.inDq);
      if (took) {
        cur += cmd.slice(i, i + took);
        i += took - 1;
        continue;
      }
      cur += c;
      if (top.kind === 'dq' && c === '"') stack.pop();
      else if (top.kind === 'brace') {
        if (c === '}') stack.pop();
        else if (c === '"') stack.push({ kind: 'dq', start: i });
        // Inside "${…}" a single quote is an ordinary character.
        else if (c === "'" && !top.inDq) stack.push({ kind: 'sq', start: i });
      }
      continue;
    }

    // Code: the top level, or inside (…), $(…), `…`, case … esac or arithmetic.
    if (c === '\\' && next === '\n') {
      cmd = cmd.slice(0, i) + cmd.slice(i + 2);
      i--;
      continue;
    }
    if (c === '\\') {
      cur += next === undefined ? c : c + next;
      i++;
      wordStart = false;
      continue;
    }
    if (c === '#' && wordStart && !inside('arith')) {
      let stop = cmd.indexOf('\n', i);
      if (stop < 0) stop = cmd.length;
      const tick = inside('bt') ? cmd.indexOf('`', i) : -1;
      if (tick >= 0 && tick < stop) stop = tick;
      cur += cmd.slice(i, stop);
      i = stop - 1;
      continue;
    }
    // A reserved word right after a group starts a command of its own: `if (true) then git push`.
    if (closed && wordStart && /^(?:then|do|else|elif|fi|done|esac|\})(?=[\s;&|()<>]|$)/.test(cmd.slice(i, i + 5))) push(';');
    // The `]]` that ends [[ … ]], and a `}` that ends { …; } (as a word, which is all the scan can
    // tell): a reserved word may follow either. Wrongly taken, they only cut a part in two.
    const closer = wordStart && cmd.slice(i, i + 3).match(/^(?:\]\]|\})(?=[\s;&|()<>]|$)/)?.[0];
    if (closer) {
      cur += closer;
      i += closer.length - 1;
      wordStart = false;
      groupClosed = true;
      continue;
    }
    // case WORD in: the `in` after the word starts the first patterns.
    if (caseTop?.stage === 'in' && wordStart && /^in(?=[\s;&|()<>]|$)/.test(cmd.slice(i, i + 3))) {
      cur += 'in';
      i++;
      caseTop.stage = 'pattern';
      caseTop.first = true;
      wordStart = false;
      continue;
    }
    // case … esac: a pattern's ) closes nothing, so it must not close an enclosing $( either. `case`
    // in its word or a pattern is a word like any other; `esac` ends it only where a pattern or a
    // command may start (`case esac in` is a word).
    const word = (wordStart && cmd.slice(i, i + 5).match(/^(case|esac)(?=[\s;&|()<>]|$)/)?.[1]) || undefined;
    const reserved = word !== undefined && !inside('arith');
    const opens = reserved && word === 'case' && (!caseTop || caseTop.stage === 'body') && commandPosition();
    const ends = reserved && word === 'esac' && ((caseTop?.stage === 'pattern' && patternStart) || (caseTop?.stage === 'body' && commandPosition()));
    if (opens || ends) {
      if (word === 'case') stack.push({ kind: 'case', start: i, stage: 'word' });
      else {
        stack.pop();
        groupClosed = true;
      }
      cur += word;
      i += 3;
      wordStart = false;
      continue;
    }
    if (top?.kind === 'bt' && c === '`') {
      cur += c;
      close(i);
      wordStart = false;
      continue;
    }
    if (top?.kind === 'arith' && top.closer && cmd.startsWith(top.closer, i)) {
      cur += top.closer;
      i += top.closer.length - 1;
      stack.pop();
      // After $((…)) the word goes on; after a (( … )) command a new one starts.
      wordStart = !!top.command;
      groupClosed = !!top.command;
      continue;
    }
    if (c === '$' && next === '$') {
      // $$, the shell's process id: a quote after it opens a plain '…', not $'…'.
      cur += c + next;
      i++;
      wordStart = false;
      continue;
    }
    if (c === '$' && next === "'") {
      stack.push({ kind: 'ansi', start: i });
      cur += c + next;
      i++;
      wordStart = false;
      continue;
    }
    const took = opensNested(i, false);
    if (took) {
      cur += cmd.slice(i, i + took);
      i += took - 1;
      continue;
    }
    if (c === "'" || c === '"') {
      stack.push({ kind: c === "'" ? 'sq' : 'dq', start: i });
      cur += c;
      wordStart = false;
      continue;
    }
    if ((c === '<' || c === '>') && next === '(') {
      stack.push({ kind: 'paren', start: i + 2, subst: true });
      cur += c + next;
      i++;
      wordStart = true;
      cmdFrom = cur.length;
      continue;
    }
    if (c === '(' && patternStart) {
      // `case x in (a) …`: the ( that may open a pattern list opens no group.
      cur += c;
      wordStart = false;
      continue;
    }
    if (c === '(') {
      // `(( … ))` as a command is arithmetic.
      const arith: boolean = next === '(' && wordStart;
      stack.push(arith ? { kind: 'arith', start: i, closer: '))', command: true } : { kind: 'paren', start: i + 1, outer: cmdFrom });
      cur += arith ? '((' : c;
      if (arith) i++;
      else cmdFrom = cur.length;
      wordStart = !arith;
      continue;
    }
    if (c === ')' && caseTop?.stage === 'pattern') {
      // The end of a case branch's patterns: what follows is a command of its own, never `a) git push`.
      cur += c;
      push(';');
      caseTop.stage = 'body';
      continue;
    }
    if (c === ')' && top?.kind === 'arith' && top.closer === '))') {
      // A $(( or (( whose )) never comes is $( ( or ( ( after all (bash reads it again so): this )
      // closes the inner group, and the outer one is a substitution or a subshell.
      stack[stack.length - 1] = top.command ? { kind: 'paren', start: top.start + 1 } : { kind: 'paren', start: top.start + 2, subst: true };
      cur += c;
      wordStart = true;
      groupClosed = true;
      cmdFrom = -1;
      continue;
    }
    if (c === ')' && top?.kind !== 'paren') {
      // A ) that closes nothing: the scan has lost bash's reading (a case it missed, whose pattern's )
      // closed a $( early). Err towards more parts: what follows is a command of its own, and a #
      // right after it is part of a word, not a comment that would hide the rest of the line.
      cur += c;
      push(';');
      wordStart = false;
      continue;
    }
    if (c === ')') {
      groupClosed = !top.subst;
      cur += c;
      // A # right after $(…) or <(…) is still part of the word; after a subshell's ) it is a comment.
      wordStart = !top.subst;
      close(i);
      continue;
    }
    if (c === '<' && next === '<') {
      if (cmd[i + 2] === '<' || inside('arith')) {
        const op = cmd[i + 2] === '<' ? '<<<' : '<<';
        cur += op;
        i += op.length - 1;
        wordStart = op === '<<<';
        continue;
      }
      // A heredoc: its body starts after the next newline. The word after << is scanned like any
      // other; only a plain one (E, 'E' or "E") is taken as the delimiter, since bash may read any
      // other differently, and a body without one never ends here (it is split as data to the end).
      const op = cmd[i + 2] === '-' ? '<<-' : '<<';
      const word = cmd.slice(i + op.length).match(/^[ \t]*(?:'([\w.+\-@%:,=/]+)'|"([\w.+\-@%:,=/]+)"|([\w.+\-@%:,=/]+))(?=[\s;&|<>()]|$)/);
      heredocs.push({ delim: word ? (word[1] ?? word[2] ?? word[3]) : null, strip: op === '<<-', quoted: !!word && word[3] === undefined, at: segments.length });
      cur += op;
      i += op.length - 1;
      wordStart = true;
      continue;
    }
    const two = c + (next ?? '');
    if (two === '&&' || two === '||' || two === '|&') {
      push(separator(two));
      i++;
      continue;
    }
    if (c === '|' || c === ';') {
      // ;; ;& and ;;& end a case branch: patterns come next.
      if (c === ';' && caseTop?.stage === 'body' && (next === ';' || next === '&')) {
        caseTop.stage = 'pattern';
        caseTop.first = true;
      }
      push(c);
      continue;
    }
    if (c === '&' && cmd[i - 1] !== '>' && cmd[i - 1] !== '<' && next !== '>') {
      push('&');
      continue;
    }
    if (c === '\n') {
      push('\n');
      let k = i + 1;
      // Grouping on the line ( ( ) { }, but not the $( of a command substitution ), a pipe or && left
      // open at its end, or an fd of its own (3<<E): the body may go to a shell after all.
      const lineText = cmd.slice(lineStart, i);
      const open = /[(){}]/.test(lineText.replace(/\$\(/g, '')) || /(?:\|\|?|&&|\|&)\s*$/.test(lineText) || /\d<</.test(lineText);
      // Once per line: the commands on it from the first heredoc's command on (the one it is fed to,
      // and any it is piped into, `cat <<'E' | sh`), before any body is read.
      for (; definesSeen < segments.length; definesSeen++) {
        const seg = segments[definesSeen];
        if (!seg.data && /(?:^|[\s;&|(){}])(?:function\s+[^\s;&|()]+|[^\s;&|()<>'"`$]+\s*\(\s*\))/.test(seg.text)) defines = true;
      }
      const shell = open || defines || (heredocs.length > 0 && segments.slice(heredocs[0].at).some((seg) => !seg.data && feedsShell(seg.text)));
      for (const h of heredocs.splice(0)) {
        const body: string[] = [];
        let ended = false;
        // Bash may end a body at a line that only starts with the delimiter (`EOF)` inside $(…)).
        let doubt = false;
        while (k < cmd.length) {
          const end = cmd.indexOf('\n', k);
          const stop = end < 0 ? cmd.length : end;
          const line = cmd.slice(k, stop);
          k = stop + 1;
          const bare = h.strip ? line.replace(/^\t+/, '') : line;
          if (h.delim !== null && bare === h.delim) {
            ended = true;
            break;
          }
          if (h.delim && bare.startsWith(h.delim)) doubt = true;
          body.push(line);
        }
        // Text only when it surely is: a quoted delimiter, found where bash finds it; data for
        // allow rules only when no shell reads it either.
        const text = h.quoted && ended && !doubt;
        for (const line of body) bodyLine(line, text, text && !shell);
      }
      i = k - 1;
      lineStart = k;
      continue;
    }
    cur += c;
    // Bash splits words on space and tab only (\r, \v and the like are ordinary characters).
    wordStart = c === ' ' || c === '\t' || c === '<' || c === '>';
  }
  push('');
  // An unclosed $( or ` still runs what follows it.
  const outer = stack.find((f) => f.subst);
  if (outer) substitutions.push(cmd.slice(outer.start));
  return { segments, substitutions: substitutions.filter((s) => s.trim()) };
}

/** The simple commands of a command line (see `scanShell`). */
export function splitSegments(cmd: string): Segment[] {
  return scanShell(cmd).segments;
}

export const deny = (rule: GuardRule, reason: string): GuardVerdict => ({ kind: 'deny', rule, reason });

const CRED = (what: string) =>
  deny(
    'credentials',
    `Blocked by Crew's command guard: ${what}. Agents may not read credentials, other processes' environments or their memory. Don't look for another way to get at them; if a task needs a credential, tell the user.`,
  );

const CONFIG = (what: string) =>
  deny(
    'config',
    `Blocked by Crew's command guard: this would change ${what}, which decides what runs later, outside Crew's gates. Don't work around it; tell the user what you would change and why, and let them do it.`,
  );

const OPAQUE = (what: string) =>
  deny(
    'opaque',
    `Blocked by Crew's command guard: ${what}, so the guard cannot tell what would run. Write the command out plainly (no computed command names, no scripts piped into a shell or an interpreter).`,
  );

const CREW_API = (what: string) =>
  deny(
    'crew-api',
    `Blocked by Crew's command guard: ${what} is Crew's own API. Agents may not change Crew's settings, approve drafts or answer approvals; Crew refuses such requests from agent processes anyway. If something in Crew needs changing, tell the user.`,
  );

const EXTERNAL = (what: string) =>
  deny(
    'external',
    `Blocked by Crew's command guard: ${what} acts with the user's accounts outside this machine. Don't do it, and don't try another way: call draft_external_action for a push, a pull request, an issue, a comment or a message, or tell the user what should be deployed or changed.`,
  );

const NETWORK = (what: string) =>
  deny(
    'network',
    `Blocked by Crew's command guard: ${what}. Commands may only reach this machine and the domains allowed in Settings → Sandbox (or the project's own list). Don't look for another way to connect; if the task needs that host, ask the user to add it.`,
  );

/** What the guard knows about where it runs, beyond the paths. */
export interface CommandContext extends PathContext {
  /** Ports Crew's own server listens on. */
  crewPorts?: number[];
}

/** Judges a nested command (a variable's or a git setting's program) with the guard's full rules. */
export type Judge = (command: string) => GuardVerdict;

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'mksh']);
const INTERPRETERS = new Set(['python', 'python3', 'python2', 'node', 'nodejs', 'perl', 'ruby', 'php', 'deno', 'bun', 'lua', 'Rscript', 'osascript', 'pwsh', 'powershell']);
/** The flag that makes an interpreter run its next argument as code. */
const INLINE_CODE = /^-(c|e|-eval|-print|p|E|r|-command|Command)$/;

/** Variables whose value is a program something will run. */
const PROGRAM_VARS =
  /^(GIT_SSH_COMMAND|GIT_SSH|GIT_ASKPASS|SSH_ASKPASS|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_PAGER|PAGER|MANPAGER|EDITOR|VISUAL|GIT_EXTERNAL_DIFF|GIT_PROXY_COMMAND|BROWSER|LESSOPEN|LESSCLOSE|PROMPT_COMMAND|FCEDIT)$/;
/** Variables that load code into whatever runs next, or rewrite git's settings. */
const LOADER_VARS =
  /^(LD_PRELOAD|LD_AUDIT|DYLD_INSERT_LIBRARIES|BASH_ENV|ENV|PYTHONSTARTUP|PERL5OPT|RUBYOPT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXEC_PATH|GIT_TEMPLATE_DIR)$/;

/** git settings whose value is a program (or a folder of programs) git runs. */
const GIT_PROGRAM_KEY =
  /^(core\.(sshcommand|pager|editor|fsmonitor|askpass|gitproxy|hookspath)|credential\..*|alias\..*|diff\.external|diff\..*\.(textconv|command)|merge\..*\.driver|filter\..*|gpg\.program|gpg\..*\.program|sequence\.editor|pager\..*|uploadpack\.packobjectshook|submodule\..*\.update|instaweb\..*|sendemail\..*|man\..*\.(cmd|path)|web\.browser|browser\..*\.(cmd|path)|difftool\..*|mergetool\..*)$/i;
/** git settings that redirect where git connects or what it loads. */
const GIT_REDIRECT_KEY =
  /^(url\..*\.(insteadof|pushinsteadof)|remote\..*\.(url|pushurl|receivepack|uploadpack|proxy)|include\..*|includeif\..*|protocol\..*|http\..*proxy|core\.attributesfile|init\.templatedir)$/i;

/** Tools that act with the user's hosting or cloud accounts; the words that only read or print. */
const ACCOUNT_TOOLS: Record<string, { what: string; reads?: RegExp }> = {
  'gh-pages': { what: 'gh-pages publishes to GitHub Pages' },
  vercel: { what: 'vercel deploys', reads: /^(dev|build|--version|-v|help|--help|whoami|ls|list|inspect|logs)$/ },
  now: { what: 'now deploys' },
  netlify: { what: 'netlify acts on your site', reads: /^(dev|build|status|--version|help|--help|serve|watch)$/ },
  firebase: { what: 'firebase acts on your project', reads: /^(emulators:start|emulators:exec|serve|--version|help|--help|login:list|projects:list)$/ },
  surge: { what: 'surge publishes' },
  wrangler: { what: 'wrangler deploys', reads: /^(dev|--version|-v|help|--help|whoami|types|tail)$/ },
  fly: { what: 'fly acts on your apps', reads: /^(version|--version|help|--help|status|logs|apps|auth)$/ },
  flyctl: { what: 'flyctl acts on your apps', reads: /^(version|--version|help|--help|status|logs|apps|auth)$/ },
  heroku: { what: 'heroku acts on your apps', reads: /^(--version|help|--help|logs|apps|ps|config:get)$/ },
  railway: { what: 'railway deploys', reads: /^(--version|help|--help|status|logs|whoami)$/ },
  aws: { what: 'aws acts with your AWS credentials', reads: /^(--version|help)$/ },
  gcloud: { what: 'gcloud acts with your Google Cloud credentials', reads: /^(--version|version|help)$/ },
  gsutil: { what: 'gsutil acts with your Google Cloud credentials', reads: /^(--version|version|help)$/ },
  az: { what: 'az acts with your Azure credentials', reads: /^(--version|version|help)$/ },
  doctl: { what: 'doctl acts with your DigitalOcean credentials', reads: /^(version|--version|help)$/ },
  kubectl: { what: 'kubectl acts on your clusters', reads: /^(version|--version|help|explain|api-resources|completion)$/ },
  terraform: { what: 'terraform acts with your cloud credentials', reads: /^(version|-version|--version|help|-help|fmt|validate)$/ },
  pulumi: { what: 'pulumi acts with your cloud credentials', reads: /^(version|--version|help|about)$/ },
  serverless: { what: 'serverless deploys', reads: /^(--version|help|--help|print|offline)$/ },
  sls: { what: 'serverless deploys', reads: /^(--version|help|--help|print|offline)$/ },
  cdk: { what: 'cdk deploys', reads: /^(--version|help|--help|synth|ls|list|diff|doctor)$/ },
};

/** git subcommands that send commits somewhere, beyond push (which the guard refuses already). */
const GIT_SENDS = new Set(['send-pack', 'http-push', 'svn', 'p4']);

/** Commands that write to the paths they are given. */
const WRITERS = new Set([
  'cp',
  'mv',
  'ln',
  'install',
  'tee',
  'touch',
  'truncate',
  'rm',
  'rmdir',
  'unlink',
  'shred',
  'chmod',
  'chown',
  'chgrp',
  'mkdir',
  'rsync',
  'dd',
  'patch',
  'unzip',
  'tar',
  'sed',
  'perl',
  'cpio',
  'ditto',
  'setfacl',
  'xattr',
  'chattr',
]);

/**
 * What a command that otherwise only reads writes or runs: the files it writes (`uniq IN OUT`,
 * `tree -o FILE`, `tree -R`'s 00Tree.html, `sort -o FILE`) and the programs it runs (`rg --pre=CMD`,
 * `rg --hostname-bin=CMD`). Options are read the way each tool reads them, erring towards more.
 */
export function readerEffects(cmd: string, args: string[]): { writes: string[]; runs: string[] } {
  const writes: string[] = [];
  const runs: string[] = [];
  // A `--` may be an option's value (`rg -e -- --pre=x`, `tree -P -- -o f`): it ends nothing here,
  // so every word is read as a possible option.
  const opts = args;
  if (cmd === 'uniq') {
    // uniq [OPTION]... [INPUT [OUTPUT]]: -f, -s and -w (and their long forms) take a value. With
    // POSIXLY_CORRECT options end at the input, and an old _POSIX2_VERSION reads `+N` as one, so
    // every word after the input may be the output.
    let input = -1;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      // `+in` is the input for today's uniq, and an option for an old _POSIX2_VERSION: either way,
      // every word after it may be the output.
      if (a === '--' || a === '-' || /^[^-]/.test(a)) {
        input = a === '--' ? i + 1 : i;
        break;
      }
      if (a.startsWith('--')) {
        const name = a.slice(2);
        if (!name.includes('=') && name && ['check-chars', 'skip-chars', 'skip-fields'].some((o) => o.startsWith(name))) i++;
      } else if (a.startsWith('-')) {
        // A cluster: the first of f, s, w takes the rest of the word, or the next word.
        const at = a.slice(1).search(/[fsw]/);
        if (at >= 0 && at === a.length - 2) i++;
      }
    }
    if (input >= 0) writes.push(...args.slice(input + 1));
  }
  // file -C compiles a magic file into NAME.mgc.
  if (cmd === 'file' && args.some((a) => /^-[^-]*C/.test(a) || a === '--compile')) writes.push('*.mgc');
  if (cmd === 'tree' || cmd === 'sort') {
    // tree -o FILE takes the next word (in a cluster too: -ao FILE); sort -o FILE also the rest of the word.
    for (let i = 0; i < opts.length; i++) {
      const a = opts[i];
      if (cmd === 'sort' && /^--o(u(t(p(u(t)?)?)?)?)?(=|$)/.test(a)) {
        const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : opts[i + 1];
        if (v) writes.push(v);
        continue;
      }
      if (!/^-[^-]/.test(a)) continue;
      if (cmd === 'tree' && a.includes('R')) writes.push('00Tree.html');
      // sort's options before o that take a value end the cluster: -t o is a separator.
      const cluster = cmd === 'sort' ? a.slice(1).split(/[kStT]/)[0] : a.slice(1);
      const o = cluster.indexOf('o');
      if (o < 0) continue;
      const rest = cluster.slice(o + 1);
      if (cmd === 'sort' && rest) writes.push(rest);
      else if (opts[i + 1]) writes.push(opts[i + 1]);
      if (cmd === 'tree' && rest) writes.push(rest);
    }
  }
  if (cmd === 'rg') {
    for (let i = 0; i < opts.length; i++) {
      const m = /^--(pre|hostname-bin)(=|$)/.exec(opts[i]);
      if (!m) continue;
      const v = m[2] ? opts[i].slice(m[0].length) : opts[i + 1];
      runs.push(v ?? '');
    }
  }
  return { writes, runs };
}

/** Commands that read every file under a folder. */
function recursiveReader(cmd: string, args: string[], wholeCommand: string): boolean {
  if (/^(rg|ag|ack|ugrep|tar|zip|7z|7za|cpio|rsync|ditto|bsdtar|duplicity|restic|borg)$/.test(cmd)) return true;
  if (/^(grep|egrep|fgrep|zgrep)$/.test(cmd)) return args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || /^--(recursive|dereference-recursive|directories=recurse)$/.test(a) || a === 'recurse');
  if (cmd === 'cp' || cmd === 'scp') return args.some((a) => /^-[a-zA-Z]*[rRa]/.test(a) || a === '--recursive' || a === '--archive');
  if (cmd === 'find' || cmd === 'fd' || cmd === 'ls' || cmd === 'tree' || cmd === 'du') {
    if (args.some((a) => /^-(exec|execdir|ok|okdir|x|X|fprint|fprint0|fprintf|fls)$/.test(a) || a === '--exec' || a === '--exec-batch')) return true;
    // Names fed to a reader on the other side of a pipe.
    return /\|\s*(xargs|parallel)\b|\|\s*while\s+read\b/.test(wholeCommand);
  }
  return false;
}

/** Host and port of a word that names a target (a URL, host:port), or null. */
function hostPort(word: string): { host: string; port: number | null } | null {
  let w = word.trim();
  if (!w) return null;
  if (w.startsWith(':')) w = `localhost${w}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) w = `http://${w}`;
  try {
    const u = new URL(w);
    const port = u.port ? Number(u.port) : null;
    return { host: u.hostname.toLowerCase().replace(/^\[|\]$/g, ''), port };
  } catch {
    return null;
  }
}

const LOCAL = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|::1|0:0:0:0:0:0:0:1|::ffff:127(\.\d{1,3}){3})$/i;

/** A word of a network tool that reaches Crew's own server on this machine. */
function crewTarget(args: string[], ports: number[]): string | null {
  if (!ports.length) return null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // curl --connect-to/--resolve can send a request for any name to a local port.
    for (const m of a.matchAll(/(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)[:](\d{1,5})/gi)) {
      if (ports.includes(Number(m[2]))) return a;
    }
    const hp = hostPort(a);
    if (hp?.port && LOCAL.test(hp.host) && ports.includes(hp.port)) return a;
    // nc localhost 4321, telnet 127.0.0.1 4321
    if (LOCAL.test(a) && args[i + 1] && /^\d+$/.test(args[i + 1]) && ports.includes(Number(args[i + 1]))) return `${a} ${args[i + 1]}`;
  }
  return null;
}

const NET_TOOLS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'xhs', 'aria2c', 'nc', 'ncat', 'netcat', 'telnet', 'socat', 'websocat', 'wscat']);

/** The package a package runner is asked to run (npx gh-pages, pnpm dlx vercel, npm exec -- netlify). */
function runnerTarget(cmd: string, args: string[]): { cmd: string; args: string[] } | null {
  let rest: string[] | null = null;
  if (cmd === 'npx' || cmd === 'bunx' || cmd === 'pnpx') rest = args;
  else if ((cmd === 'pnpm' || cmd === 'yarn') && args[0] === 'dlx') rest = args.slice(1);
  else if (cmd === 'npm' && (args[0] === 'exec' || args[0] === 'x')) rest = args.slice(1);
  if (!rest) return null;
  const i = rest.findIndex((a) => !a.startsWith('-'));
  if (i < 0) return null;
  // gh-pages@6 -> gh-pages; @scope/name@1 -> name
  const pkg = rest[i].replace(/(.)@[^/]*$/, '$1').replace(/^.*\//, '');
  return { cmd: pkg, args: rest.slice(i + 1) };
}

/** What a `git config` call does: the key and value it writes, and whether it writes outside the repository. */
function gitConfigWrite(args: string[]): { key?: string; value?: string; scoped: boolean; write: boolean } {
  const scoped = args.some((a) => /^--(global|system|file|blob)(=|$)/.test(a) || a === '-f');
  const words = args.filter((a) => !a.startsWith('-'));
  const readFlag = args.some((a) => /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--get-color|--get-colorbool|--show-origin|--show-scope|--name-only)$/.test(a));
  const writeFlag = args.some((a) => /^(--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section|--edit|-e)$/.test(a));
  // `git config set|unset|get|list` (git 2.46+)
  if (words[0] === 'get' || words[0] === 'list') return { scoped, write: false };
  if (words[0] === 'set' || words[0] === 'unset' || words[0] === 'rename-section' || words[0] === 'remove-section' || words[0] === 'edit')
    return { key: words[1], value: words[2], scoped, write: true };
  if (readFlag && !writeFlag) return { scoped, write: false };
  if (writeFlag) return { key: words[0], value: words[1], scoped, write: true };
  return { key: words[0], value: words[1], scoped, write: words.length >= 2 };
}

/** git's own words: global options (with -c settings) and the subcommand with its arguments. */
function gitParts(args: string[]): { settings: string[]; sub?: string; rest: string[] } {
  const settings: string[] = [];
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-c') {
      if (args[i + 1] !== undefined) settings.push(args[i + 1]);
      i += 2;
      continue;
    }
    if (a.startsWith('-c') && a.length > 2) {
      settings.push(a.slice(2));
      i++;
      continue;
    }
    if (a === '--config-env' || a.startsWith('--config-env=')) {
      const v = a === '--config-env' ? String(args[++i] || '') : a.slice('--config-env='.length);
      settings.push(`${v.split('=')[0]}=$${v.split('=')[1] || 'ENV'}`);
      i++;
      continue;
    }
    i += /^(-C|--git-dir|--work-tree|--namespace|--exec-path)$/.test(a) ? 2 : 1;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  // `git clone -c key=value` writes the setting into the new repository.
  if (sub === 'clone') {
    for (let j = 0; j < rest.length; j++) {
      if ((rest[j] === '-c' || rest[j] === '--config') && rest[j + 1] !== undefined) settings.push(rest[++j]);
      else if (rest[j].startsWith('--config=')) settings.push(rest[j].slice('--config='.length));
    }
  }
  return { settings, sub, rest };
}

/** A program-valued setting's value as a command to judge, or a refusal when it cannot be judged. */
function judgeProgram(what: string, value: string, judge: Judge): GuardVerdict | null {
  const v = value.trim().replace(/^!/, '').replace(/^\|/, '');
  if (!v || /^(true|false|0|1|yes|no|on|off|cat|less|more)$/i.test(v)) return null;
  const inner = judge(v);
  return inner.kind === 'deny' ? inner : { kind: 'change', effects: [`Runs a program through ${what}: ${v.slice(0, 80)}`] };
}

export interface SegmentInfo {
  /** The words of the command that runs (wrappers and VAR=value removed), the first being its name. */
  words: string[];
  /** All words of the segment as written. */
  raw: string[];
  /** Files the shell writes to (`>`, `>>`). */
  redirects: string[];
  /** The whole command line the segment belongs to. */
  whole: string;
}

/**
 * The refusals ADR 104 adds for one simple command, or extra effects to show; null when it has
 * nothing to say. Checked before the guard's own rules for that command.
 */
export function hardenedVerdict(seg: Segment, info: SegmentInfo, ctx: CommandContext, judge: Judge): GuardVerdict | null {
  const { words, raw, redirects } = info;
  const [cmd = '', ...args] = words;
  const effects: string[] = [];

  // Programs and loaders handed over in variables (VAR=value cmd, env VAR=value cmd, export VAR=value).
  for (const w of raw) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w);
    if (!m) continue;
    if (LOADER_VARS.test(m[1])) return OPAQUE(`${m[1]} loads code into what runs next`);
    if (m[1] === 'NODE_OPTIONS' && /(^|\s)(--require|-r|--import|--loader|--experimental-loader)\b/.test(m[2])) return OPAQUE('NODE_OPTIONS loads a module into what runs next');
    if (PROGRAM_VARS.test(m[1])) {
      const v = judgeProgram(m[1], m[2], judge);
      if (v?.kind === 'deny') return v;
      if (v?.kind === 'change') effects.push(...v.effects);
    }
  }

  // Variables set for the command that change which program its name finds, or read options and
  // key bindings from a file (rg --pre, less's #env LESSOPEN): what runs is not what it says.
  const leading = words.length ? raw.slice(0, Math.max(0, raw.indexOf(words[0]))) : raw;
  for (const w of leading) {
    const m = /^(PATH|RIPGREP_CONFIG_PATH|LESSKEYIN|LESSKEY|LESSKEYIN_SYSTEM|LESSKEY_SYSTEM)=/.exec(w);
    if (m) effects.push(`Runs with ${m[1]} set, which decides what it runs: ${w.slice(0, 80)}`);
  }

  // A command name computed when it runs: the guard cannot know what it is. (`$HOME/bin/tool` is
  // fine: the guard reads a command by its file name.)
  if (words.length && /[$`]/.test(words[0])) return OPAQUE(`the command name ${words[0].slice(0, 40)} is computed when it runs`);

  // A script fed to a shell or an interpreter on its standard input.
  if (SHELLS.has(cmd) || INTERPRETERS.has(cmd)) {
    const code = args.findIndex((a) => INLINE_CODE.test(a) || (SHELLS.has(cmd) && /^-[a-z]*c[a-z]*$/.test(a)));
    // Redirections and what they take are not the script: `bash <<< "…"`, `python3 < x`.
    const plain = args.filter((a, i) => !/^\d*[<>]/.test(a) && !/^\d*[<>]+&?$/.test(args[i - 1] || ''));
    const script = plain.find((a) => !a.startsWith('-') && a !== '-' && a !== '/dev/stdin');
    const stdin = seg.after === '|' || /<<</.test(seg.text) || /(^|\s)<\s*\(/.test(seg.text);
    if (code < 0 && !script && stdin) return OPAQUE(`a script is piped into ${cmd}`);
  }

  // Credential stores reached by glob, or through a folder that holds them, and process secrets.
  const reader = recursiveReader(cmd, args, info.whole);
  for (const w of [...raw, ...redirects]) {
    const reach = credentialReach(w, ctx);
    if (!reach) continue;
    if (reach.kind === 'inside' && hasGlob(w)) return CRED(`${w} can match ${reach.root}, which holds credentials`);
    if (reach.kind === 'inside') return CRED(`${w} holds credentials`);
    if (reader) return CRED(`${cmd} would read everything under ${w}, including ${reach.root}, which holds credentials`);
  }
  if (cmd === 'ps' && args.some((a) => !a.startsWith('-') && /^[a-zA-Z]*e[a-zA-Z]*$/.test(a))) return CRED('ps with e prints other processes’ environments');
  if (/^(gdb|lldb|strace|ltrace|dtrace|perf)$/.test(cmd) && args.some((a) => /^(-p|--pid|attach|--attach-pid)$/.test(a) || /^-p\d+$/.test(a))) return CRED(`${cmd} attaches to another process`);
  const named = secretInText(info.whole, ctx);
  if (named) return CRED(`the command names ~/${named}, which holds credentials`);
  const proc = procSecret(info.whole);
  if (proc) return CRED(`${proc} is another process's environment, command line or memory`);

  // Crew's own server.
  if (NET_TOOLS.has(cmd)) {
    const t = crewTarget(args, ctx.crewPorts || []);
    if (t) return CREW_API(t);
    // A network tool fed its targets by xargs/parallel: the guard cannot read them.
    if (raw.slice(0, raw.indexOf(words[0])).some((w) => w === 'xargs' || w === 'parallel') && !args.some((a) => /^[a-z][a-z0-9+.-]*:\/\//i.test(a)))
      return NETWORK(`${cmd} is given its targets by ${raw.includes('parallel') ? 'parallel' : 'xargs'}, so the guard cannot read where it connects`);
  }

  // Configuration that runs later: the files themselves.
  const targets = [...redirects];
  if (WRITERS.has(cmd)) {
    const inPlace = cmd !== 'sed' && cmd !== 'perl' ? true : args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'));
    if (inPlace) targets.push(...args.filter((a) => !a.startsWith('-') || /^of=/.test(a)).map((a) => a.replace(/^of=/, '')));
    for (const a of args) if (/^--?(target-directory|directory|output)=/.test(a)) targets.push(a.slice(a.indexOf('=') + 1));
  }
  targets.push(...readerEffects(cmd, args).writes);
  if (cmd === 'curl' || cmd === 'wget') {
    for (let i = 0; i < args.length; i++) if (/^(-o|-O|--output|--output-document)$/.test(args[i]) && args[i + 1]) targets.push(args[i + 1]);
  }
  for (const t of targets) {
    if (!t || hasGlob(t) || /^\d+$/.test(t)) continue;
    const why = protectedWrite(resolveWord(t, ctx), ctx);
    if (why) return CONFIG(why);
  }
  if (cmd === 'crontab' && !args.includes('-l')) return CONFIG('your crontab');
  if ((cmd === 'systemctl' || cmd === 'launchctl') && args.some((a) => /^(enable|link|load|bootstrap|edit|set-environment|import-environment)$/.test(a)))
    return CONFIG(`${cmd} services that start later`);

  // git: settings that run programs, settings it is handed with -c, remotes, more ways to send.
  if (cmd === 'git') {
    const g = gitParts(args);
    for (const s of g.settings) {
      const at = s.indexOf('=');
      const key = (at < 0 ? s : s.slice(0, at)).toLowerCase();
      const value = at < 0 ? 'true' : s.slice(at + 1);
      if (key === 'core.hookspath') return OPAQUE('git -c core.hooksPath runs hooks from a folder the guard never sees');
      if (GIT_REDIRECT_KEY.test(key)) return CONFIG(`where git connects (git -c ${key})`);
      if (GIT_PROGRAM_KEY.test(key)) {
        const v = judgeProgram(`git -c ${key}`, value, judge);
        if (v?.kind === 'deny') return v;
        if (v?.kind === 'change') effects.push(...v.effects);
      }
    }
    if (g.sub === 'config') {
      const c = gitConfigWrite(g.rest);
      if (c.write && c.scoped) return CONFIG('git settings outside this repository (--global, --system or --file)');
      if (c.write && c.key && (GIT_PROGRAM_KEY.test(c.key) || GIT_REDIRECT_KEY.test(c.key))) return CONFIG(`the git setting ${c.key}`);
    }
    if (g.sub === 'remote' && /^(set-url|rename|remove|rm|set-head|set-branches)$/.test(g.rest.find((a) => !a.startsWith('-')) || ''))
      return CONFIG("the repository's remotes (a push draft sends to them)");
    if (g.sub && GIT_SENDS.has(g.sub) && (g.sub !== 'svn' || g.rest.includes('dcommit')) && (g.sub !== 'p4' || g.rest.includes('submit'))) return EXTERNAL(`git ${g.sub}`);
    if (g.sub === 'subtree' && g.rest.includes('push')) return EXTERNAL('git subtree push');
    if (g.sub === 'init' && g.rest.some((a) => a.startsWith('--template'))) return CONFIG('git hooks (through a template folder)');
  }

  // Hosting and cloud tools act with the user's stored accounts (their files, not the environment).
  const run = runnerTarget(cmd, args) || { cmd, args };
  const account = ACCOUNT_TOOLS[run.cmd];
  if (account) {
    const first = run.args.find((a) => !a.startsWith('-')) ?? run.args[0];
    if (!(account.reads && first !== undefined && account.reads.test(first))) return EXTERNAL(account.what);
  }

  return effects.length ? { kind: 'change', effects } : null;
}

/** The folder a `cd`/`pushd` segment moves to, or null when it is not one. */
export function cdTarget(words: string[], ctx: Pick<PathContext, 'cwd' | 'home'>): string | null {
  const [cmd, ...args] = words;
  if (cmd !== 'cd' && cmd !== 'pushd') return null;
  const dir = args.find((a) => !a.startsWith('-') || a === '-');
  if (!dir) return ctx.home;
  if (dir === '-' || /[$`]/.test(expandHome(dir, ctx.home))) return null;
  return resolveWord(dir, ctx);
}

/** A tool path (Read, Grep, Edit…) checked against the hardened rules; null when nothing applies. */
export function hardenedToolVerdict(toolName: string, input: Record<string, unknown>, ctx: CommandContext, edit: boolean): GuardVerdict | null {
  const paths = ['file_path', 'notebook_path', 'path'].map((f) => input[f]).filter((v): v is string => typeof v === 'string' && !!v);
  if (toolName === 'Glob' && typeof input.pattern === 'string') paths.push(input.pattern);
  for (const p of paths) {
    const proc = procSecret(resolveWord(p, ctx));
    if (proc) return CRED(`${proc} is another process's environment, command line or memory`);
    const reach = credentialReach(p, ctx);
    if (reach?.kind === 'inside') return CRED(`${p} holds credentials`);
    // Grep reads every file under its folder.
    if (reach?.kind === 'ancestor' && toolName === 'Grep') return CRED(`Grep would read everything under ${p}, including ${reach.root}, which holds credentials`);
    if (edit) {
      const why = protectedWrite(resolveWord(p, ctx), ctx);
      if (why) return CONFIG(why);
    }
  }
  if (toolName === 'WebFetch' && typeof input.url === 'string') {
    const t = crewTarget([input.url], ctx.crewPorts || []);
    if (t) return CREW_API(t);
  }
  return null;
}
