import { describe, expect, it } from 'vitest';
import { askRuleFor, decide, harmless, matchingRule, permissionModeFor, planRefusal, rulesAllow, rulesTouch, ruleText, splitCommand, suggestRules } from '../../server/agents/permissions';
import { DEFAULT_ASK_RULES } from '../../server/data/catalog';

const cwd = '/home/u/site';
const bot = (over: Record<string, unknown> = {}) => ({ askRules: ['Bash(git push:*)'], allowRules: [], ...over }) as any;
const bash = (command: string) => ({ command });

describe('splitCommand', () => {
  it('splits on ; && || | and newlines, not inside quotes', () => {
    expect(splitCommand(`cd a && git log | head; echo 'x;y' || true`).map((s) => s.trim())).toEqual(['cd a', 'git log', 'head', "echo 'x;y'", 'true']);
  });

  // Each of these runs `rm -rf ~` in bash (checked with bash -c); an allow rule for the first
  // command must not cover it.
  const hidden: [string, string][] = [
    ['backslash inside single quotes is literal', `CI='\\' npm test ; rm -rf ~ ; echo 'x'`],
    ['an escaped backslash ends a double-quoted string', `npm test "a\\\\" ; rm -rf ~ ; echo "x"`],
    ['a single & sends a command to the background', 'npm test & rm -rf ~'],
    ['an escaped quote outside quotes opens nothing', `npm test \\' ; rm -rf ~ ; echo "'"`],
    ['a quote in a comment opens nothing', `npm test # it's\nrm -rf ~`],
    [`$'…' strings take backslash escapes`, `npm test $'\\'' ; rm -rf ~ ; echo "'"`],
    ['quotes inside $(…) in a double-quoted string are their own', `npm test "$(echo "'")" ; rm -rf ~ ; echo "'"`],
    ['quotes inside `…` in a double-quoted string are their own', 'npm test "`echo "\'"`" ; rm -rf ~ ; echo "\'"'],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell payload, not a template
    ['quotes inside ${…} in a double-quoted string are their own', `npm test "\${y:-"'"}" ; rm -rf ~ ; echo "'"`],
    ['a single quote inside a double-quoted string is literal', `npm test "\${x}'" ; rm -rf ~ ; echo "'"`],
    ['a quote in a heredoc body opens nothing', `npm test <<'EOF'\n'\nEOF\nrm -rf ~`],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell payload, not a template
    ['a # right after ${…} is not a comment', 'npm test ${x}#; rm -rf ~'],
    ['a # right after $(…) is not a comment', 'npm test $(true)#; rm -rf ~'],
    ['a # right after <(…) is not a comment', 'npm test <(true)#; rm -rf ~'],
    ['a # right after $((…)) is not a comment', 'npm test $((1))#; rm -rf ~'],
    ['a # after a subshell is a comment', `(npm test)#'\nrm -rf ~`],
    ['a comment inside `…` ends at the backtick', 'npm test `# `; rm -rf ~'],
    [`$'…' inside \${…} takes backslash escapes`, `npm test \${x:-$'\\''}; rm -rf ~`],
    ['the first backtick ends `…` even inside quotes', `npm test "\`echo '\`'"; rm -rf ~; echo '"'`],
    ['a heredoc delimiter bash reads differently does not end the body early', `npm test <<$'E'\nE\nrm -rf ~`],
    ['quotes in a heredoc delimiter are read like any others', 'npm test <<E"\\"" & rm -rf ~'],
    [`$'…' in a heredoc delimiter is read like any other`, `npm test <<E$'\\'' & rm -rf ~`],
    ['only space and tab end a word before a #, not a carriage return', 'npm test a\r#; rm -rf ~'],
    ['only space and tab end a word before a #, not a vertical tab', 'npm test a\v#; rm -rf ~'],
    ['a line continuation leaves the next # starting a word', `npm test \\\n#'\nrm -rf ~\n#'`],
    ['a line continuation can join << into a heredoc', `npm test <\\\n<E\necho '\nE\nrm -rf ~\n#'`],
    ['a # after a ((…)) command is a comment', `((1))#'\nrm -rf ~\n#'`],
    ["a case pattern's ) does not close $(…)", 'npm test $(case x in x) true;; esac)# & rm -rf ~'],
    ["a # after a case pattern's ) is a comment", `case x in x)#'\nrm -rf ~;; esac`],
  ];

  it('finds $( joined by a line continuation', () => {
    for (const cmd of ['echo $\\\n(rm -rf ~)', 'echo "$\\\n(rm -rf ~)"']) expect(rulesAllow(['Bash(git status)'], 'Bash', bash(cmd), cwd), cmd).toBe(false);
  });

  it('reads << in arithmetic as a shift, not a heredoc', () => {
    for (const cmd of [`npm test $((1<<2))\necho 'a;b'; rm -rf ~`, `npm test $[1<<2]\necho 'a;b'; rm -rf ~`, `(( x = 1<<2 ))\necho 'a;b'; rm -rf ~`]) {
      expect(splitCommand(cmd), cmd).toEqual(expect.arrayContaining(["echo 'a;b'", 'rm -rf ~']));
    }
  });
  for (const [why, cmd] of hidden) {
    it(`finds the hidden command: ${why}`, () => {
      expect(splitCommand(cmd)).toContain('rm -rf ~');
      expect(rulesAllow(['Bash(npm test:*)'], 'Bash', bash(cmd), cwd)).toBe(false);
    });
  }

  it('keeps quoted separators, escapes and redirections inside one part', () => {
    expect(splitCommand(`echo "a \\" ; b" 'c ; d' e\\;f`)).toEqual([`echo "a \\" ; b" 'c ; d' e\\;f`]);
    expect(splitCommand('npm test 2>&1 &> log >&2 <&0')).toEqual(['npm test 2>&1 &> log >&2 <&0']);
    expect(splitCommand('a |& b & c')).toEqual(['a', 'b', 'c']);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell payload, not a template
    expect(splitCommand('echo $# ${#x} a#b')).toEqual(['echo $# ${#x} a#b']);
    expect(splitCommand('cat <<< "x ; y"')).toEqual(['cat <<< "x ; y"']);
  });
});

describe('harmless', () => {
  it('includes searching and listing, which cannot write', () => {
    expect(['grep -n x a.css', 'ls -la', 'ls | grep x'].every((c) => splitCommand(c).every(harmless))).toBe(true);
    expect(harmless('grep x a > out.txt')).toBe(false);
  });
  it('accepts commands that only read or print', () => {
    for (const c of ['cd /tmp', 'head -20', 'tail -2', "echo 'done'", 'cat README.md', 'wc -l x', 'pwd']) expect(harmless(c), c).toBe(true);
  });
  it('allows 2>&1 and /dev/null', () => {
    expect(harmless('cat x 2>&1')).toBe(true);
    expect(harmless('head x 2>/dev/null')).toBe(true);
  });
  it('rejects writing files and command substitution', () => {
    for (const c of ['echo hi > notes.txt', 'cat a >> b', 'echo $(rm -rf /)', 'echo `id`', 'sort -o x y', 'rm -rf build']) expect(harmless(c), c).toBe(false);
  });
});

describe('suggestRules', () => {
  // The compound command from a real approval card.
  const cmd = `cd /home/u/site; git fetch -q origin 2>&1 | tail -2; git log --oneline main..origin/main | head; find / -path /proc -prune -o -name summary.jsonl -print 2>/dev/null | head; grep -n -E 'matched' docs/x.md | head -20`;

  it('gives one rule per real command and none for helpers', () => {
    expect(suggestRules('Bash', bash(cmd), cwd)).toEqual(['Bash(git fetch*)', 'Bash(git log*)', 'Bash(find*)']);
  });
  it('covers the whole command next time', () => {
    expect(rulesAllow(suggestRules('Bash', bash(cmd), cwd), 'Bash', bash(cmd), cwd)).toBe(true);
  });
  it('a rule for the first command alone never covered it', () => {
    expect(rulesAllow(['Bash(cd*)'], 'Bash', bash(cmd), cwd)).toBe(false);
  });
  it('still asks for a different real command', () => {
    expect(rulesAllow(suggestRules('Bash', bash(cmd), cwd), 'Bash', bash('cd x; rm -rf build'), cwd)).toBe(false);
  });
  it('skips leading VAR=value assignments', () => {
    expect(suggestRules('Bash', bash('NODE_ENV=test npm run build'), cwd)).toEqual(['Bash(npm run build*)']);
  });
  it('looks past shell grouping and control words to the command', () => {
    // From a real card: "always allow" on this added Bash({*) and Bash(}*).
    expect(suggestRules('Bash', bash('{ npm test; npm run lint; } 2>&1 | tail -20'), cwd)).toEqual(['Bash(npm test*)', 'Bash(npm run lint*)']);
    expect(suggestRules('Bash', bash('(cd app && npm run dev)'), cwd)).toEqual(['Bash(npm run dev*)']);
    expect(suggestRules('Bash', bash('if [ -f package.json ]; then make build; fi'), cwd)).toEqual(['Bash(make build*)']);
    expect(suggestRules('Bash', bash('! git diff --quiet'), cwd)).toEqual(['Bash(git diff*)']);
  });
  it('suggests nothing rather than a rule for punctuation or an expansion', () => {
    for (const cmd of ['{ }', '$(cat cmd.txt)', '`cat cmd.txt`', 'for f in *.md; do wc -l $f; done', '[ -n "$X" ]']) {
      const rules = suggestRules('Bash', bash(cmd), cwd);
      expect(
        rules.every((r) => /^Bash\([A-Za-z0-9_.~/]/.test(r)),
        `${cmd} -> ${rules}`,
      ).toBe(true);
    }
    expect(suggestRules('Bash', bash('{ }'), cwd)).toEqual([]);
  });
  it('keeps one rule for other tools', () => {
    expect(suggestRules('WebFetch', { url: 'https://docs.example.com/x' }, cwd)).toEqual(['WebFetch(domain:docs.example.com)']);
  });
});

describe('decide', () => {
  it('runs read-only compounds without asking in Auto-edit files', () => {
    expect(decide(bot(), 'edits', 'Bash', bash('cd src && cat a.ts | head -40'), cwd, {}).behavior).toBe('allow');
  });
  it('asks for real commands in Auto-edit files', () => {
    expect(decide(bot(), 'edits', 'Bash', bash('cd src && npm test'), cwd, {}).behavior).toBe('ask');
  });
  it('asks for everything in Ask every step', () => {
    expect(decide(bot(), 'ask', 'Bash', bash('cat a.ts'), cwd, {}).behavior).toBe('ask');
  });
  it('must-ask rules win over helpers and over Full auto', () => {
    expect(decide(bot(), 'edits', 'Bash', bash('cat a; git push'), cwd, {}).behavior).toBe('ask');
    expect(decide(bot(), 'auto', 'Bash', bash('git push origin main'), cwd, {}).behavior).toBe('ask');
  });
  it('a rule with * anywhere matches inside the command', () => {
    const b = bot({ askRules: ['Bash(*prod-server*)'] });
    expect(decide(b, 'auto', 'Bash', bash("ssh -o BatchMode=yes prod-server 'docker ps'"), cwd, {}).behavior).toBe('ask');
    expect(decide(b, 'auto', 'Bash', bash('cd /tmp && scp report.md prod-server:/tmp/'), cwd, {}).behavior).toBe('ask');
    expect(decide(b, 'auto', 'Bash', bash("ssh test-server 'uptime'"), cwd, {}).behavior).toBe('allow');
  });
  describe('a command that only reads is held only to the rules about files', () => {
    // The bots' default rules and the acme-shop project's rules, as they were on 2026-10-07.
    const defaults = ['Bash(git push*)', 'Bash(sudo *)', 'Bash(rm -rf *)', 'Bash(npm publish*)', 'Bash(*deploy*)'];
    const project = [
      'Bash(bash server/deploy.sh:*)',
      'Bash(ssh:*)',
      'Bash(./server/deploy.sh:*)',
      'Bash(sh server/deploy.sh:*)',
      'Read(**/.env)',
      'Read(**/.env.local)',
      'Edit(**/.env)',
      'Edit(**/.env.local)',
      'Bash(*.env)',
      'Bash(*.env *)',
      'Bash(*.env.local*)',
    ];
    const b = bot({ askRules: defaults });
    const run = (cmd: string, matchedAskRule?: unknown) => decide(b, 'auto', 'Bash', bash(cmd), cwd, { projectRules: project, matchedAskRule });

    it('reading or searching deploy files no longer asks, even when Claude Code matched the rule', () => {
      for (const cmd of [
        'cd /home/u/site && grep -n "ports:" -A3 server/deploy/docker-compose.yml',
        'cat server/deploy.sh | head -40',
        'grep -n NODE_ENV Dockerfile.web server/deploy/docker-compose.yml; ls deploy',
        'grep -rn ssh docs/ | wc -l',
      ]) {
        // Claude Code reports the rule it matched on the raw text, if any.
        expect(run(cmd, cmd.includes('deploy') ? 'Bash(*deploy*)' : undefined).behavior, cmd).toBe('allow');
      }
    });

    it('running a deploy, ssh, a push or rm -rf still asks', () => {
      expect(run('bash server/deploy.sh').because).toContain('Bash(*deploy*)');
      expect(run('cd app && ./server/deploy.sh --prod').behavior).toBe('ask');
      expect(run('ssh andrew@host uptime').because).toContain('Bash(ssh:*)');
      expect(run('git status && git push origin main').behavior).toBe('ask');
      expect(run('rm -rf .tsxtmp && ls').behavior).toBe('ask');
      // Read-only tools, but written to a file: not harmless, so the plain rules apply.
      expect(run('grep deploy README.md > notes.txt').behavior).toBe('ask');
    });

    it('reading a protected file still asks, through the Read rules or the plain rules', () => {
      expect(run('cat app/apps/web/.env.local').because).toContain('Read(**/.env.local)');
      expect(run("grep AUTH 'app/apps/web/.env.local' | head").behavior).toBe('ask');
      expect(run('cd app && head -3 .env').because).toContain('Read(**/.env)');
      // A wildcard argument is not expanded: the plain rules decide, as before.
      expect(run('grep DATABASE_URL apps/web/.env.local*').behavior).toBe('ask');
      // Not protected: the example file.
      expect(run('cat app/.env.example').behavior).toBe('allow');
    });

    it('a rule about the reading command itself still applies', () => {
      const own = (rule: string, cmd: string) => decide(bot({ askRules: [rule] }), 'auto', 'Bash', bash(cmd), cwd, {}).behavior;
      expect(own('Bash(ls*)', 'ls -la')).toBe('ask');
      expect(own('Bash(cat *)', 'cd src && cat a.ts')).toBe('ask');
      expect(own('Bash(grep:*)', 'grep -rn TODO .')).toBe('ask');
      // …but not one whose word only shows up in an argument.
      expect(own('Bash(*ls*)', 'grep -n tools README.md')).toBe('allow');
    });

    it("Claude Code's own match of one of these rules defers to the check above, even with git log in the command", () => {
      // Approval #295 on 2026-10-07, which asked with "ask rule [object Object]".
      const cmd = 'cd /home/dev/acme-shop && grep -n "450fc09\\|orphan" docs/m4-deploy-checklist.md | cut -c1-200; grep -n "47\\|48" docs/m4-pr.md | cut -c1-160; git log --oneline main..HEAD | wc -l';
      expect(run(cmd, { toolName: 'Bash', ruleContent: '*deploy*' } as any).behavior).toBe('allow');
      // In Auto-edit files a command outside the read-only list still asks, for the mode's reason.
      expect(decide(b, 'edits', 'Bash', bash(cmd), cwd, { projectRules: project, matchedAskRule: { toolName: 'Bash', ruleContent: '*deploy*' } }).because).toBe(
        'permission mode is "Auto-edit files", and running commands needs asking first',
      );
    });

    it('a rule Claude Code matched from somewhere else still asks, and is named readably', () => {
      const d = run('make release', { toolName: 'Bash', ruleContent: 'make release*' } as any);
      expect(d.behavior).toBe('ask');
      expect(d.because).toBe('ask rule in Claude Code settings Bash(make release*)');
      expect(ruleText('Bash(x)')).toBe('Bash(x)');
      expect(ruleText({ toolName: 'WebFetch' })).toBe('WebFetch');
    });

    it('askRuleFor keeps matchingRule for other tools', () => {
      expect(askRuleFor(project, 'Read', { file_path: 'app/apps/web/.env.local' }, cwd)).toBe('Read(**/.env.local)');
      expect(askRuleFor(project, 'Read', { file_path: 'app/README.md' }, cwd)).toBeNull();
    });
  });

  it('a read-only bot cannot leave plan mode', () => {
    expect(decide(bot(), 'plan', 'ExitPlanMode', {}, cwd, {}).behavior).toBe('deny');
  });
  it('says what settled it, naming the rule and where it came from', () => {
    const why = (d: ReturnType<typeof decide>) => d.because;
    expect(why(decide(bot(), 'auto', 'Bash', bash('git push origin main'), cwd, {}))).toBe('bot "always ask" rule Bash(git push:*)');
    expect(why(decide(bot({ askRules: [] }), 'auto', 'Bash', bash('git push'), cwd, { projectRules: ['Bash(git push*)'] }))).toBe('project "always ask" rule Bash(git push*)');
    expect(why(decide(bot(), 'auto', 'Bash', bash('git push'), cwd, { matchedAskRule: 'Bash(git push:*)' }))).toContain('bot "always ask" rule');
    expect(why(decide(bot(), 'ask', 'Bash', bash('npm test'), cwd, {}))).toBe('permission mode is "Ask every step"');
    expect(why(decide(bot(), 'edits', 'Bash', bash('npm test'), cwd, {}))).toBe('permission mode is "Auto-edit files", and running commands needs asking first');
    expect(why(decide(bot(), 'edits', 'Bash', bash('cat a | head'), cwd, {}))).toContain('only reads and prints');
    expect(why(decide(bot(), 'edits', 'Write', { file_path: '/etc/hosts' }, cwd, {}))).toContain('outside the project');
    expect(why(decide(bot({ allowRules: ['Bash(npm test*)'] }), 'ask', 'Bash', bash('npm test'), cwd, {}))).toBe('"always allow" rule Bash(npm test*)');
    expect(why(decide(bot({ allowRules: ['Bash(npm test*)'] }), 'ask', 'Bash', bash('npm test && rm -rf dist'), cwd, {}))).toContain('only covers part of the command');
    expect(why(decide(bot(), 'auto', 'Read', { file_path: 'a' }, cwd, {}))).toBe('read-only action');
  });
});

describe("a role's edit scope", () => {
  const probe = bot({ editScope: ['tests/**', '**/*.spec.*'] });
  it('refuses edits outside it, telling the bot to hand the file over', () => {
    const d = decide(probe, 'auto', 'Write', { file_path: 'src/app.ts' }, cwd, {});
    expect(d.behavior).toBe('deny');
    expect(d.because).toBe("the role's area only covers tests/**, **/*.spec.*");
    if (d.behavior === 'deny') expect(d.message).toContain('@');
  });
  it('allows edits inside it, by relative or absolute path', () => {
    expect(decide(probe, 'auto', 'Edit', { file_path: 'tests/unit/a.test.ts' }, cwd, {}).behavior).toBe('allow');
    expect(decide(probe, 'auto', 'Write', { file_path: `${cwd}/web/app.spec.tsx` }, cwd, {}).behavior).toBe('allow');
  });
  it('does not limit reading or commands', () => {
    expect(decide(probe, 'auto', 'Read', { file_path: 'src/app.ts' }, cwd, {}).behavior).toBe('allow');
    expect(decide(probe, 'auto', 'Bash', bash('npm test'), cwd, {}).behavior).toBe('allow');
  });
  it('means nothing when empty', () => {
    expect(decide(bot({ editScope: [] }), 'auto', 'Write', { file_path: 'src/app.ts' }, cwd, {}).behavior).toBe('allow');
  });
});

describe('matchingRule', () => {
  it('names the first rule that touches any part of the command', () => {
    expect(matchingRule(['Bash(*host-a*)', 'Bash(*host-b*)'], 'Bash', bash('cd x && ssh host-b ls'), cwd)).toBe('Bash(*host-b*)');
    expect(matchingRule(['Bash(*host-b*)'], 'Bash', bash('ls'), cwd)).toBeNull();
  });
});

describe('deny-list matching (rulesTouch)', () => {
  const rules = ['Bash(*host-a*)', 'Bash(*10.0.0.5*)'];
  it('catches the host or the address in any part of a compound command', () => {
    expect(rulesTouch(rules, 'Bash', bash('cd x && ssh host-a uptime'), cwd)).toBe(true);
    expect(rulesTouch(rules, 'Bash', bash('rsync -a out/ admin@10.0.0.5:/srv/'), cwd)).toBe(true);
  });
  it('leaves other commands alone', () => {
    expect(rulesTouch(rules, 'Bash', bash('ssh host-b uptime'), cwd)).toBe(false);
  });
});

describe('permissionModeFor', () => {
  it('maps levels to Claude Code permission modes', () => {
    expect(permissionModeFor('edits')).toBe('acceptEdits');
    expect(permissionModeFor('review')).toBe('auto');
    expect(permissionModeFor('plan')).toBe('plan');
    expect(permissionModeFor('ask')).toBe('default');
  });
});

describe('the default must-ask rules', () => {
  const b = bot({ askRules: DEFAULT_ASK_RULES });
  const run = (cmd: string) => decide(b, 'auto', 'Bash', bash(cmd), cwd, {});
  it('ask before deploy commands, wherever they sit in a chain', () => {
    for (const cmd of [
      'npm run deploy',
      'cd web && pnpm deploy --prod',
      'vercel --prod',
      'npm test && fly deploy',
      'wrangler deploy',
      'firebase deploy --only hosting',
      'kubectl apply -f k8s/',
      'terraform apply -auto-approve',
      'git push origin main',
    ]) {
      expect(run(cmd).behavior, cmd).toBe('ask');
    }
  });
  it('do not ask because a command mentions deploying', () => {
    for (const cmd of [
      'grep -n ports: server/deploy/docker-compose.yml',
      `python3 -c "print('Deploy fix and PR docs')"`,
      'git commit -m "docs: deploy checklist"',
      'node scripts/check-deploy-docs.mjs',
    ]) {
      expect(run(cmd).behavior, cmd).toBe('allow');
    }
  });
});

describe('variables set before a command', () => {
  const pw = { command: "PLAYWRIGHT_JSON_OUTPUT_NAME='/home/a b/node_modules/.cache/crew-tests/x.json' npx playwright test --reporter=list,json" };

  it('do not hide the command from a blocked action or an ask rule', () => {
    expect(matchingRule(['Bash(npx playwright*)'], 'Bash', pw, '/p')).toBe('Bash(npx playwright*)');
    expect(matchingRule(['Bash(rm *)'], 'Bash', { command: 'FOO=1 BAR="x y" rm -rf build' }, '/p')).toBe('Bash(rm *)');
    expect(matchingRule(['Bash(rm *)'], 'Bash', { command: 'ls; X=1 rm -rf build' }, '/p')).toBe('Bash(rm *)');
  });

  it('take no time to read, however a value is written', () => {
    const t = Date.now();
    for (const command of [`A=${'x'.repeat(5000)}`, `A=${"'\\''".repeat(2000)}x`, `A=${'"a"b'.repeat(2000)}`]) matchingRule(['Bash(rm *)'], 'Bash', { command }, '/p');
    expect(Date.now() - t).toBeLessThan(200);
  });

  it('do not hide the command from an ask rule either', () => {
    expect(askRuleFor(['Bash(rm -rf*)'], 'Bash', { command: 'X=1 rm -rf build' }, '/p')).toBe('Bash(rm -rf*)');
  });

  it('are read the way the shell reads them', () => {
    // An escaped space keeps "npx" in the value: the shell runs playwright, and no allow rule for npx covers it.
    expect(rulesAllow(['Bash(npx playwright test *)'], 'Bash', { command: 'CI=a\\ npx playwright test x' }, '/p')).toBe(false);
    expect(matchingRule(['Bash(rm *)'], 'Bash', { command: 'X=a\\ b rm -rf /' }, '/p')).toBe('Bash(rm *)');
  });

  it('are not looked past by an allow rule when a value runs a command', () => {
    expect(rulesAllow(['Bash(npx playwright test *)'], 'Bash', { command: 'CI="$(touch /tmp/pwned)" npx playwright test x' }, '/p')).toBe(false);
    expect(rulesAllow(['Bash(npx playwright test *)'], 'Bash', { command: 'CI=`touch /tmp/pwned` npx playwright test x' }, '/p')).toBe(false);
    // The shell ends a value at &, < and >: what follows is another command, or a redirection.
    expect(rulesAllow(['Bash(npm test)'], 'Bash', { command: 'CI=1&touch npm test' }, '/p')).toBe(false);
    expect(rulesAllow(['Bash(npm test)'], 'Bash', { command: 'CI=1>/tmp/clobber npm test' }, '/p')).toBe(false);
    expect(rulesAllow(['Bash(npm test)'], 'Bash', { command: 'CI=1 npm test' }, '/p')).toBe(true);
  });

  it('are let through an allow rule only when they are harmless ones', () => {
    expect(rulesAllow(['Bash(npx playwright test *)'], 'Bash', pw, '/p')).toBe(true);
    expect(rulesAllow(['Bash(npx vitest *)'], 'Bash', { command: 'CI= FORCE_COLOR=1 npx vitest run' }, '/p')).toBe(true);
    expect(rulesAllow(['Bash(npx vitest *)'], 'Bash', { command: 'LD_PRELOAD=/tmp/x.so npx vitest run' }, '/p')).toBe(false);
    expect(rulesAllow(['Bash(npx vitest *)'], 'Bash', { command: 'CI=1 NODE_OPTIONS=--require=/tmp/x.js npx vitest run' }, '/p')).toBe(false);
  });
});

describe('commands inside substitutions', () => {
  const allow = (rules: string[], command: string) => rulesAllow(rules, 'Bash', { command }, cwd);

  it('are not covered by the rule for the command around them', () => {
    expect(allow(['Bash(npm test:*)'], 'npm test $(rm -rf ~)')).toBe(false);
    expect(allow(['Bash(npm test:*)'], 'npm test `rm -rf ~`')).toBe(false);
    expect(allow(['Bash(npm test:*)'], 'npm test <(rm -rf ~)')).toBe(false);
    expect(allow(['Bash(npm test:*)'], 'npm test >(rm -rf ~)')).toBe(false);
    expect(allow(['Bash(npm test:*)'], 'npm test "$(true; rm -rf ~)"')).toBe(false);
    // Nested: the inner command needs a rule of its own too.
    expect(allow(['Bash(npm test:*)', 'Bash(echo:*)'], 'npm test $(echo $(rm -rf ~))')).toBe(false);
  });

  it('are allowed when a rule covers them or they only read', () => {
    expect(allow(['Bash(npm test:*)', 'Bash(git rev-parse:*)'], 'npm test $(git rev-parse HEAD)')).toBe(true);
    expect(allow(['Bash(npm test:*)'], 'npm test $(cat files.txt)')).toBe(true);
    expect(allow(['Bash(npm test:*)'], 'npm test `pwd`')).toBe(true);
    expect(allow(['Bash(diff:*)'], 'diff <(ls a) <(ls b)')).toBe(true);
  });

  it('are matched by ask rules and blocked actions', () => {
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('echo $(git push)'), cwd)).toBe('Bash(git push:*)');
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('npm test `git push`'), cwd)).toBe('Bash(git push:*)');
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('cat <(git push)'), cwd)).toBe('Bash(git push:*)');
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('X="$(git push)" npm test'), cwd)).toBe('Bash(git push:*)');
    expect(matchingRule(['Bash(rm:*)'], 'Bash', bash('npm test $(echo $(rm -rf ~))'), cwd)).toBe('Bash(rm:*)');
  });

  it('take little time to read, however deep they nest', () => {
    const t = Date.now();
    for (const command of [`${'$('.repeat(2000)}rm -rf ~${')'.repeat(2000)}`, `${'echo "$('.repeat(1000)}x${')"'.repeat(1000)}`, '`a` '.repeat(3000)]) {
      rulesAllow(['Bash(echo:*)'], 'Bash', { command }, cwd);
      askRuleFor(['Bash(rm:*)'], 'Bash', { command }, cwd);
    }
    // 2.6 s before the depth limit; about 0.1 s with it. A CI runner shares its CPUs with the whole
    // suite (1.0–1.2 s seen there), so it gets twice the local budget, still under the 2.6 s this catches.
    expect(Date.now() - t).toBeLessThan(process.env.CI ? 2000 : 1000);
    // Past the depth read in full, an allow rule covers nothing and ask rules still see the command.
    const deep = (n: number, inner: string) => `${'echo $('.repeat(n)}${inner}${')'.repeat(n)}`;
    expect(rulesAllow(['Bash(echo:*)'], 'Bash', bash(deep(3, 'pwd')), cwd)).toBe(true);
    expect(rulesAllow(['Bash(echo:*)'], 'Bash', bash(deep(200, 'pwd')), cwd)).toBe(false);
    for (const inner of ['rm -rf ~', 'true; rm -rf ~', '`rm -rf ~`', 'cat <(rm -rf ~)']) expect(askRuleFor(['Bash(rm:*)'], 'Bash', bash(deep(200, inner)), cwd), inner).toBe('Bash(rm:*)');
  });

  it('are read inside backticks the way bash reads them', () => {
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('echo `echo \\`git push\\``'), cwd)).toBe('Bash(git push:*)');
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('echo `echo \\$(git push)`'), cwd)).toBe('Bash(git push:*)');
  });

  it('are not read in a heredoc body bash leaves as text', () => {
    const msg = (body: string) => `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash(msg('Let a bot run `git push` safely')), cwd)).toBe(null);
    expect(matchingRule(['Bash(rm -rf *)'], 'Bash', bash(`gh pr create --body "$(cat <<'EOF'\nNever \`rm -rf build\` here\nEOF\n)"`), cwd)).toBe(null);
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash(`cat <<"EOF" > notes.md\nRun $(git push) to ship\nEOF`), cwd)).toBe(null);
    // Inside $(…) bash ends the body at `EOF)` (checked with bash 5.2); what follows runs.
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash(`x=$(cat <<'EOF'\nhi\nEOF)\necho $(git push)`), cwd)).toBe('Bash(git push:*)');
    // A body that never reaches its delimiter is read as if it could run.
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash(`cat <<'EOF'\nRun $(git push)`), cwd)).toBe('Bash(git push:*)');
    // Unquoted, the body's $(…) runs.
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('cat <<EOF > notes.md\nRun $(git push) to ship\nEOF'), cwd)).toBe('Bash(git push:*)');
  });

  it("leave a heredoc body bash leaves as text to the program it is fed to: allow rules and suggestions don't read it as commands", () => {
    const script = `cd /p && python3 - <<'EOF'\nimport zipfile,re\nz=zipfile.ZipFile('note.docx')\nprint(z.namelist()); print(1) | 2\nEOF`;
    expect(suggestRules('Bash', bash(script), cwd)).toEqual(['Bash(python3*)']);
    expect(rulesAllow(['Bash(python3*)'], 'Bash', bash(script), cwd)).toBe(true);
    expect(splitCommand(script).map((s) => s.trim())).toEqual(['cd /p', "python3 - <<'EOF'"]);
    // A printed body needs no rule at all: cat only prints it.
    expect(decide(bot(), 'edits', 'Bash', bash(`cat <<'EOF'\nrm -rf ~\nEOF`), cwd, {}).behavior).toBe('allow');
    // What follows the body runs, as before.
    expect(rulesAllow(['Bash(python3*)'], 'Bash', bash(`python3 - <<'EOF'\nprint(1)\nEOF\nrm -rf ~`), cwd)).toBe(false);
    // A body a shell reads is commands: they still need rules of their own.
    for (const sh of ['bash', 'sh -s', 'sudo bash', 'xargs -I{} sh -c {}', 'source /dev/stdin', 'env X=1 bash']) {
      const cmd = `${sh} <<'EOF'\nrm -rf ~\nEOF`;
      expect(rulesAllow([`Bash(${sh.split(' ')[0]}*)`], 'Bash', bash(cmd), cwd), cmd).toBe(false);
    }
    // Where the body may yet reach a shell (a pipe or group around it, an fd of its own, a wrapper), it is commands.
    for (const cmd of [
      `cat <<'EOF' |\nrm -rf ~\nEOF\nbash`,
      `( cat <<'EOF'\nrm -rf ~\nEOF\n) | bash`,
      `{ bash <&3; } 3<<'EOF'\nrm -rf ~\nEOF`,
      `unbuffer bash <<'EOF'\nrm -rf ~\nEOF`,
      `coproc bash <<'EOF'\nrm -rf ~\nEOF`,
      `at now <<'EOF'\nrm -rf ~\nEOF`,
      `>/dev/null <<'EOF' bash\nrm -rf ~\nEOF`,
      `2>&1 bash <<'EOF'\nrm -rf ~\nEOF`,
      `<< 'EOF' bash\nrm -rf ~\nEOF`,
      `A+=1 bash <<'EOF'\nrm -rf ~\nEOF`,
      `a[0]=1 bash <<'EOF'\nrm -rf ~\nEOF`,
      `cat <<'EOF' | 2>&1 bash\nrm -rf ~\nEOF`,
      // A function defined in the command may be what the body is fed to.
      `cat () ( bash )\ncat <<'EOF'\nrm -rf ~\nEOF`,
      `function cat { bash; }\ncat <<'EOF'\nrm -rf ~\nEOF`,
    ]) {
      expect(splitCommand(cmd), cmd).toContain('rm -rf ~');
    }
    // A commit message written with $(cat <<'EOF' …) is still text: the $( is no group around it.
    expect(splitCommand(`git commit -m "$(cat <<'EOF'\nStop running rm -rf ~ in tests\nEOF\n)"`)).not.toContain('Stop running rm -rf ~ in tests');
    // Unquoted, or not ended where bash ends it, a body may not be text: read as before.
    expect(rulesAllow(['Bash(python3*)'], 'Bash', bash('python3 - <<EOF\nimport os\nEOF'), cwd)).toBe(false);
    expect(rulesAllow(['Bash(python3*)'], 'Bash', bash(`python3 - <<'EOF'\nimport os`), cwd)).toBe(false);
    // Must-ask rules still see it: a rule the user set to ask stays the safe side.
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash(`python3 - <<'EOF'\ngit push\nEOF`), cwd)).toBe('Bash(git push:*)');
  });

  it('take a function defined on the line for what its body runs, never a helper', () => {
    for (const cmd of ['echo () (rm -rf src) && echo', 'ls () (touch x); ls', 'true && ls () (touch x); ls', '{ cat () { touch x; }; cat; }']) {
      expect(decide(bot(), 'edits', 'Bash', bash(cmd), cwd, {}).behavior, cmd).toBe('ask');
      expect(rulesAllow(['Bash(ls*)', 'Bash(echo*)', 'Bash(cat*)', 'Bash(true*)'], 'Bash', bash(cmd), cwd), cmd).toBe(false);
    }
  });

  it('read many heredocs on one line in time', () => {
    const cmd = `cat ${"<<'E' ".repeat(8000)}\n${'E\n'.repeat(8000)}`;
    const t = Date.now();
    splitCommand(cmd);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('never offers "always allow" for a program that runs whatever it is given', () => {
    for (const cmd of ["/bin/bash -lc 'sed -n 1p x'", "sh -c 'ls'", 'sudo npm test', 'xargs rm', 'env FOO=1 make', 'eval "$X"', 'ssh host ls']) {
      expect(suggestRules('Bash', bash(cmd), cwd), cmd).toEqual([]);
    }
    expect(suggestRules('Bash', bash('npm test'), cwd)).toEqual(['Bash(npm test*)']);
  });

  it('make a part not harmless, process substitution included', () => {
    expect(harmless('cat <(rm -rf ~)')).toBe(false);
    expect(decide(bot(), 'edits', 'Bash', bash('cat <(rm -rf ~)'), cwd, {}).behavior).toBe('ask');
  });
});

describe('shell reserved words and grouping', () => {
  const forms = [
    'if true; then git push; fi',
    'if false; then :; else git push; fi',
    'while git push; do :; done',
    '{ git push; }',
    '! git push',
    '(git push)',
    '(cd a && git push)',
    'time git push',
    'for i in 1; do git push; done',
    'if X=1 git push; then :; fi',
    'case x in a) git push;; esac',
    'case x in a) true;; b|c) git push;; esac',
  ];

  it('do not hide a command from an ask rule', () => {
    for (const cmd of forms) {
      expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash(cmd), cwd), cmd).toBe('Bash(git push:*)');
      expect(matchingRule(['Bash(git push:*)'], 'Bash', bash(cmd), cwd), cmd).toBe('Bash(git push:*)');
      expect(decide(bot(), 'auto', 'Bash', bash(cmd), cwd, {}).behavior, cmd).toBe('ask');
    }
  });

  it('do not hide a command inside a substitution either', () => {
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('echo $(if true; then git push; fi)'), cwd)).toBe('Bash(git push:*)');
  });

  it('let the rules "always allow" suggested cover the command', () => {
    for (const cmd of ['{ npm test; npm run lint; } 2>&1 | tail -20', '(cd app && npm run dev)', 'if [ -f package.json ]; then make build; fi', '! git diff --quiet']) {
      const rules = suggestRules('Bash', bash(cmd), cwd);
      // `[ -f … ]` is a test, not a helper: it needs a rule of its own.
      const extra = cmd.startsWith('if') ? ['Bash([ *)'] : [];
      expect(rulesAllow([...rules, ...extra], 'Bash', bash(cmd), cwd), `${cmd} with ${rules}`).toBe(true);
    }
  });

  it('do not make a name or a variable look like the command that runs', () => {
    // Each runs `touch pwned` in bash (checked with bash -c).
    const hidden: [string, string][] = [
      ['Bash(npm test:*)', 'npm test; coproc cat { touch pwned; }'],
      ['Bash(npm test:*)', 'npm test; coproc cat ( touch pwned )'],
      ['Bash(make:*)', 'coproc make { touch pwned; }'],
      ['Bash(npm test:*)', 'npm test; cat () { touch pwned; }; cat'],
      ['Bash(npm test:*)', 'npm test; cat () ( touch pwned ); cat'],
      ['Bash(make:*)', "make='a[$(touch pwned)]'; (( make ))"],
      ['Bash(npm test:*)', 'case x in (npm test) touch pwned;; esac'],
      ['Bash(npm test:*)', 'if (npm test) then touch pwned; fi'],
      ['Bash(npm test:*)', 'if (npm test)then(touch pwned);fi'],
      ['Bash(npm test:*)', 'while (npm test)do touch pwned;done'],
      ['Bash(npm test:*)', 'case x in x) npm test;; *) touch pwned;; esac'],
      ['Bash(npm test:*)', 'case x in x|y) touch pwned;; esac'],
      ['Bash(npm test:*)', 'time -- npm test; time -p -- touch pwned'],
      ['Bash(echo:*)', 'echo "$(( case ))"; touch pwned'],
      ['Bash(echo:*)', 'echo "$(echo case)"; touch pwned'],
    ];
    for (const [rule, cmd] of hidden) expect(rulesAllow([rule, 'Bash(case:*)', 'Bash(esac:*)'], 'Bash', bash(cmd), cwd), cmd).toBe(false);
    // Quoted and escaped brackets are only text.
    expect(rulesAllow(['Bash(git commit:*)'], 'Bash', bash('git commit -m "fix(ui): x" -m \'a (b\' -m c\\)'), cwd)).toBe(true);
  });

  it('do not hide a command in a coprocess or a function body from an ask rule', () => {
    for (const cmd of [
      'coproc git push',
      'coproc p { git push; }',
      'f() { git push; }; f',
      'f(){ git push; }; f',
      'function f { git push; }; f',
      'function f() (git push); f',
      'f () ( git push ); f',
      'if(git push); then :; fi',
      'if true; then(git push); fi',
      'if (true)then(git push);fi',
      'until(true)do git push;done',
      'time(git push)',
      'time -- git push',
      'time -p -- git push',
      '!(git push)',
      'case x in x) case y in y) git push;; esac;; esac',
      'case x in @(x|y)) git push;; esac',
      '>/dev/null git push',
      '2>&1 git push',
      '</dev/null git push',
    ]) {
      expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash(cmd), cwd), cmd).toBe('Bash(git push:*)');
    }
  });

  it('do not make quoted text that mentions a case look like one', () => {
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('git commit -m "Handle the case where a) git push is rejected"'), cwd)).toBe(null);
    expect(matchingRule(['Bash(rm -rf *)'], 'Bash', bash('git commit -m "Fix case where 1) rm -rf build"'), cwd)).toBe(null);
    expect(askRuleFor(['Bash(git push:*)'], 'Bash', bash('git commit -m "fix (then git push)"'), cwd)).toBe(null);
  });

  it('do not let an allow rule cover a redirection after the group', () => {
    expect(rulesAllow(['Bash(npm test:*)'], 'Bash', bash('{ npm test; } > ~/.bashrc'), cwd)).toBe(false);
    // (`(npm test) > x` is `npm test > x`, which a prefix rule covers like any other arguments.)
    expect(rulesAllow(['Bash(echo:*)', 'Bash(for:*)'], 'Bash', bash('for i in 1; do echo; done > ~/.bashrc'), cwd)).toBe(false);
    expect(rulesAllow(['Bash(echo:*)', 'Bash(for:*)'], 'Bash', bash('for i in 1; do echo; done 2>&1'), cwd)).toBe(true);
  });
});

describe('plan mode on an engine without one of its own (Codex)', () => {
  it('refuses edits and commands that change something, outright: no approval can turn a read-only role into an editor', () => {
    expect(planRefusal('codex', 'plan', 'Edit', false)).toMatch(/plan mode/i);
    expect(planRefusal('codex', 'plan', 'Write', false)).toMatch(/plan mode/i);
    expect(planRefusal('codex', 'plan', 'Bash', false)).toMatch(/plan mode/i);
    expect(planRefusal('codex', 'plan', 'Bash', true)).toBeNull();
    expect(planRefusal('codex', 'plan', 'mcp__crew__chat_history', false)).toBeNull();
    expect(planRefusal('codex', 'edits', 'Edit', false)).toBeNull();
    // Claude Code keeps edits out in its own plan mode, before Crew's gate.
    expect(planRefusal(undefined, 'plan', 'Edit', false)).toBeNull();
  });
});
