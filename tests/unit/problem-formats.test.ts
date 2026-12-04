import { describe, expect, it } from 'vitest';
import { mergeReports, parseEslintJson, parseSarif, parseTscOutput } from '../../server/problemFormats';

// What checkers report, read for the Problems tab (server/problemFormats): SARIF (Ruff, Semgrep,
// CodeQL, a project's own command), ESLint's JSON, and the TypeScript compiler's plain output.

const ROOT = '/home/u/app';
const files = new Set(['pkg/a.py', 'src/a.js', 'src/b.ts', 'src/c d.ts']);
const exists = (rel: string) => files.has(rel);

// Ruff 0.17 --output-format sarif: absolute file URIs, rules with help links.
const RUFF = {
  version: '2.1.0',
  runs: [
    {
      tool: {
        driver: {
          name: 'ruff',
          rules: [
            { id: 'F401', helpUri: 'https://docs.astral.sh/ruff/rules/unused-import' },
            { id: 'F821', helpUri: 'javascript:alert(1)' },
          ],
        },
      },
      results: [
        {
          level: 'error',
          message: { text: '`os` imported but unused' },
          ruleId: 'F401',
          locations: [{ physicalLocation: { artifactLocation: { uri: `file://${ROOT}/pkg/a.py` }, region: { startLine: 1, startColumn: 8, endLine: 1, endColumn: 10 } } }],
        },
        {
          level: 'error',
          message: { text: 'Undefined name `undefined_name`' },
          ruleId: 'F821',
          locations: [{ physicalLocation: { artifactLocation: { uri: `file://${ROOT}/pkg/a.py` }, region: { startLine: 4, startColumn: 12 } } }],
        },
      ],
    },
  ],
};

describe('a SARIF report', () => {
  it("reads Ruff's: files, places, severities, rules and their links", () => {
    const { files: got, counts } = parseSarif(RUFF, ROOT, 'ruff', exists);
    expect(counts).toEqual({ errors: 2, warnings: 0, notes: 0 });
    expect(got.map((f) => [f.tool, f.file])).toEqual([['ruff', 'pkg/a.py']]);
    expect(got[0].problems.map((p) => [p.line, p.column, p.endColumn, p.severity, p.rule, p.message])).toEqual([
      [1, 8, 10, 'error', 'F401', '`os` imported but unused'],
      [4, 12, undefined, 'error', 'F821', 'Undefined name `undefined_name`'],
    ]);
    expect(got[0].problems[0].ruleUrl).toBe('https://docs.astral.sh/ruff/rules/unused-import');
    // Only a web link is kept: the report is the project's.
    expect(got[0].problems[1].ruleUrl).toBeUndefined();
    expect(new Set(got[0].problems.map((p) => p.id)).size).toBe(2);
  });

  it('resolves relative URIs from their base, with escapes, and takes the level from the rule when the result has none', () => {
    const report = {
      runs: [
        {
          tool: { driver: { name: 'semgrep', rules: [{ id: 'r1', defaultConfiguration: { level: 'note' } }] } },
          originalUriBaseIds: { SRCROOT: { uri: `file://${ROOT}/` } },
          results: [
            { ruleIndex: 0, message: { text: 'a' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/c%20d.ts', uriBaseId: 'SRCROOT' }, region: { startLine: 3 } } }] },
            { ruleId: 'r2', message: { text: 'b' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' } } }] },
          ],
        },
      ],
    };
    const { files: got, counts } = parseSarif(report, ROOT, 'custom', exists);
    expect(got.map((f) => f.file)).toEqual(['src/c d.ts', 'src/b.ts']);
    expect(got[0].problems[0]).toMatchObject({ severity: 'note', rule: 'r1', line: 3, source: 'semgrep' });
    // SARIF's default level is a warning.
    expect(got[1].problems[0]).toMatchObject({ severity: 'warning', rule: 'r2' });
    expect(counts).toEqual({ errors: 0, warnings: 1, notes: 1 });
  });

  it("fills a message's arguments, and falls back to the rule's text", () => {
    const report = {
      runs: [
        {
          tool: { driver: { name: 't', rules: [{ id: 'r', messageStrings: { m: { text: 'Name {0} is {1}' } }, shortDescription: { text: 'short' } }] } },
          results: [
            { ruleId: 'r', message: { text: 'Value {0} at {1}', arguments: ['x', 'y'] } },
            { ruleId: 'r', message: { id: 'm', arguments: ['n', 'bad'] } },
            { ruleId: 'r', message: {} },
          ],
        },
      ],
    };
    const msgs = parseSarif(report, ROOT, 'custom', exists).files.flatMap((f) => f.problems.map((p) => p.message));
    expect(msgs).toEqual(['Value x at y', 'Name n is bad', 'short']);
  });

  it('leaves out results that are not problems: passes, suppressed ones, ones fixed since the baseline', () => {
    const at = { locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' } } }] };
    const report = {
      runs: [
        {
          tool: { driver: { name: 't' } },
          results: [
            { ...at, kind: 'pass', message: { text: 'ok' } },
            { ...at, level: 'none', message: { text: 'none' } },
            { ...at, suppressions: [{ kind: 'inSource' }], message: { text: 'hidden' } },
            { ...at, baselineState: 'absent', message: { text: 'gone' } },
            { ...at, level: 'error', message: { text: 'real' } },
          ],
        },
      ],
    };
    const { files: got, counts } = parseSarif(report, ROOT, 'custom', exists);
    expect(got.flatMap((f) => f.problems.map((p) => p.message))).toEqual(['real']);
    expect(counts.errors).toBe(1);
  });

  it('groups a problem with no file in the project under its tool, keeping where it said', () => {
    const report = {
      runs: [
        {
          tool: { driver: { name: 'x' } },
          results: [
            { level: 'error', message: { text: 'outside' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'file:///etc/passwd' } } }] },
            { level: 'error', message: { text: 'gone' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/missing.ts' }, region: { startLine: 2 } } }] },
            { level: 'error', message: { text: 'nowhere' } },
          ],
        },
      ],
    };
    const { files: got } = parseSarif(report, ROOT, 'custom', exists);
    expect(got.map((f) => f.file)).toEqual(['tool: custom']);
    expect(got[0].problems.map((p) => [p.message, p.line])).toEqual([
      ['/etc/passwd: outside', undefined],
      ['src/missing.ts:2: gone', undefined],
      ['nowhere', undefined],
    ]);
  });

  it('takes nothing from a report that is not one', () => {
    for (const odd of [null, 'x', [], {}, { runs: 'x' }, { runs: [null, { results: 'x' }, { results: [null, 3, {}] }] }])
      expect(parseSarif(odd, ROOT, 'custom', exists).files, JSON.stringify(odd)).toEqual([]);
  });

  it('keeps at most so many problems, but counts them all', () => {
    const results = Array.from({ length: 1200 }, (_, i) => ({
      level: 'warning',
      message: { text: `m${i}` },
      locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' }, region: { startLine: i + 1 } } }],
    }));
    const { files: got, counts } = parseSarif({ runs: [{ tool: { driver: { name: 't' } }, results }] }, ROOT, 'custom', exists);
    expect(counts.warnings).toBe(1200);
    expect(got[0].problems.length).toBe(500);
  });

  it('cuts long messages and drops colour codes and odd characters from one-line fields', () => {
    const report = {
      runs: [
        {
          tool: { driver: { name: 't' } },
          results: [{ ruleId: 'a\nb', level: 'error', message: { text: `\u001b[31m${'x'.repeat(5000)}` }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' } } }] }],
        },
      ],
    };
    const p = parseSarif(report, ROOT, 'custom', exists).files[0].problems[0];
    expect(p.message.startsWith('xxx')).toBe(true);
    expect(p.message.length).toBeLessThanOrEqual(2001);
    expect(p.rule).toBe('a b');
  });
});

describe("ESLint's JSON", () => {
  const REPORT = {
    results: [
      { filePath: `${ROOT}/eslint.config.js`, messages: [] },
      {
        filePath: `${ROOT}/src/a.js`,
        messages: [
          { ruleId: 'no-unused-vars', severity: 2, message: "'a' is assigned a value but never used.", line: 1, column: 7, endLine: 1, endColumn: 8 },
          { ruleId: 'no-undef', severity: 1, message: "'foo' is not defined.", line: 2, column: 1 },
          { ruleId: null, fatal: true, severity: 2, message: 'Parsing error: Unexpected token ;', line: 3, column: 11 },
        ],
      },
    ],
    metadata: { rulesMeta: { 'no-unused-vars': { docs: { url: 'https://eslint.org/docs/latest/rules/no-unused-vars' } } } },
  };

  it('reads files with their problems, severities and rule links (json-with-metadata)', () => {
    const { files: got, counts } = parseEslintJson(REPORT, ROOT, exists);
    expect(counts).toEqual({ errors: 2, warnings: 1, notes: 0 });
    expect(got.map((f) => [f.tool, f.file])).toEqual([['eslint', 'src/a.js']]);
    expect(got[0].problems.map((p) => [p.severity, p.rule, p.line, p.column])).toEqual([
      ['error', 'no-unused-vars', 1, 7],
      ['warning', 'no-undef', 2, 1],
      ['error', undefined, 3, 11],
    ]);
    expect(got[0].problems[0].ruleUrl).toBe('https://eslint.org/docs/latest/rules/no-unused-vars');
  });

  it('reads the plain json format too, and nothing from what is not one', () => {
    expect(parseEslintJson(REPORT.results, ROOT, exists).counts.errors).toBe(2);
    for (const odd of [null, {}, 'x', [null, { filePath: 3 }, { filePath: `${ROOT}/src/a.js`, messages: 'x' }]]) expect(parseEslintJson(odd, ROOT, exists).files).toEqual([]);
  });
});

describe("the TypeScript compiler's output", () => {
  const OUT = [
    "src/b.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts(4,3): error TS2345: Argument of type '{ a: number; }' is not assignable to parameter of type 'P'.",
    "  Property 'b' is missing in type '{ a: number; }' but required in type 'P'.",
    "error TS18003: No inputs were found in config file 'tsconfig.json'.",
    '../outside.ts(1,1): error TS1005: x',
    '',
    'Found 3 errors.',
  ].join('\n');

  it('reads each error with its place, code and the lines that go on from it', () => {
    const { files: got, counts } = parseTscOutput(OUT, ROOT, exists);
    expect(counts).toEqual({ errors: 4, warnings: 0, notes: 0 });
    expect(got.map((f) => f.file)).toEqual(['src/b.ts', 'tool: tsc']);
    expect(got[0].problems.map((p) => [p.line, p.column, p.rule])).toEqual([
      [1, 7, 'TS2322'],
      [4, 3, 'TS2345'],
    ]);
    expect(got[0].problems[1].message).toContain("\nProperty 'b' is missing");
    expect(got[1].problems.map((p) => p.message)).toEqual(["No inputs were found in config file 'tsconfig.json'.", '../outside.ts:1: x']);
  });

  it('reads colour-coded output, and nothing from output with no errors', () => {
    expect(parseTscOutput('\u001b[96msrc/b.ts\u001b[0m(1,7): \u001b[91merror\u001b[0m TS2322: bad', ROOT, exists).files[0].problems[0].rule).toBe('TS2322');
    expect(parseTscOutput('', ROOT, exists).files).toEqual([]);
  });

  it('stays fast on long or odd output', () => {
    const t = Date.now();
    parseTscOutput(`${'('.repeat(200_000)}\n${'src/b.ts(1,1): error TS1: x\n'.repeat(50_000)}`, ROOT, exists);
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe('two runs of one checker together', () => {
  it('count a problem both found once (two tsconfigs that include the same file)', () => {
    const out = 'src/b.ts(1,7): error TS2322: x\nsrc/b.ts(2,1): warning TS1: y';
    const both = mergeReports(parseTscOutput(out, ROOT, exists), parseTscOutput(out, ROOT, exists));
    expect(both.files[0].problems).toHaveLength(2);
    expect(both.counts).toEqual({ errors: 1, warnings: 1, notes: 0 });
  });
});

describe('reports made to cost Crew a lot', () => {
  it('are read at a bounded cost: long paths, a long base, and a message that repeats its arguments', () => {
    const t = Date.now();
    parseEslintJson([{ filePath: `/${'a/'.repeat(500_000)}`, messages: Array(2000).fill({ severity: 2, message: 'm' }) }], ROOT, exists);
    const results = Array.from({ length: 2000 }, () => ({
      level: 'error',
      message: { id: 'm', arguments: ['x'.repeat(1000)] },
      ruleId: 'r',
      locations: [{ physicalLocation: { artifactLocation: { uri: 'a.ts', uriBaseId: 'B' } } }],
    }));
    const { files: got, counts } = parseSarif(
      {
        runs: [
          {
            tool: { driver: { name: 't', rules: [{ id: 'r', messageStrings: { m: { text: '{0}'.repeat(100_000) } } }] } },
            originalUriBaseIds: { B: { uri: `file:///${'b/'.repeat(500_000)}` } },
            results,
          },
        ],
      },
      ROOT,
      'custom',
      exists,
    );
    expect(Date.now() - t).toBeLessThan(2000);
    expect(counts.errors).toBe(2000);
    expect(got[0].problems[0].message.length).toBeLessThanOrEqual(2001 + 400);
  });

  it('stop at the cap and only count past it', () => {
    let asked = 0;
    const results = Array.from({ length: 30_000 }, (_, i) => ({ level: 'note', message: { text: 'm' }, locations: [{ physicalLocation: { artifactLocation: { uri: `f${i}.ts` } } }] }));
    const { counts } = parseSarif({ runs: [{ tool: { driver: { name: 't' } }, results }] }, ROOT, 'custom', (rel) => {
      asked++;
      return exists(rel);
    });
    expect(counts.notes).toBe(30_000);
    expect(asked).toBeLessThanOrEqual(20_000);
  });
});

describe('odd values in a report', () => {
  it('keep the rest of it: a path that cannot be a file is no file', () => {
    const throwing = (rel: string) => {
      if (rel.includes('\0') || rel.length > 255) throw new Error('bad path');
      return exists(rel);
    };
    const at = (uri: string) => ({ level: 'error', message: { text: uri.slice(0, 5) }, locations: [{ physicalLocation: { artifactLocation: { uri } } }] });
    const { files: got } = parseSarif({ runs: [{ tool: { driver: { name: 't' } }, results: [at('a%00b'), at('a'.repeat(300)), at('src/b.ts')] }] }, ROOT, 'custom', throwing);
    expect(got.map((f) => f.file).sort()).toEqual(['src/b.ts', 'tool: custom']);
  });

  it('give only the three severities, whatever the level says', () => {
    const results = ['toString', '__proto__', 'constructor'].map((level) => ({ level, message: { text: level }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/b.ts' } } }] }));
    const { files: got } = parseSarif({ runs: [{ tool: { driver: { name: 't' } }, results }] }, ROOT, 'custom', exists);
    expect(got[0].problems.map((p) => p.severity)).toEqual(['warning', 'warning', 'warning']);
  });
});

describe('three runs of one checker together', () => {
  it('give every problem its own id', () => {
    const one = (msg: string) => parseTscOutput(`src/b.ts(1,7): error TS2322: ${msg}`, ROOT, exists);
    const all = mergeReports(mergeReports(one('a'), one('b')), one('c'));
    const ids = all.files[0].problems.map((p) => p.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  });
});

describe("a part's tsc output", () => {
  it('names files from the part it ran in, including ones outside it, from the project root', () => {
    const shared = (rel: string) => rel === 'shared/t.ts' || rel === 'frontend/src/a.ts';
    const { files: got } = parseTscOutput('../shared/t.ts(2,3): error TS2322: x\nsrc/a.ts(1,1): error TS1: y', ROOT, shared, `${ROOT}/frontend`);
    expect(got.map((f) => [f.file, f.problems[0].line])).toEqual([
      ['shared/t.ts', 2],
      ['frontend/src/a.ts', 1],
    ]);
  });
});
