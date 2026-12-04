import { describe, expect, it } from 'vitest';
import { parseAnyReport, parseCtrf, parseJUnitXml, parseXml } from '../../server/testFormats';

// Test reports in the formats most runners can write (server/testFormats): JUnit XML (pytest's
// --junitxml, Maven Surefire, go-junit-report, cargo-nextest…) and CTRF JSON.

const ROOT = '/home/u/app';
const files = new Set(['tests/test_math.py', 'src/test/java/com/acme/FooTest.java']);
const exists = (rel: string) => files.has(rel);

// pytest -o junit_family=xunit1 --junitxml: file and line on each case (the line counted from 0).
const PYTEST = `<?xml version="1.0" encoding="utf-8"?>
<testsuites><testsuite name="pytest" errors="0" failures="1" skipped="1" tests="4" time="0.05">
<testcase classname="tests.test_math" name="test_adds" file="tests/test_math.py" line="1" time="0.001" />
<testcase classname="tests.test_math.TestObjects" name="test_compares" file="tests/test_math.py" line="8" time="0.002">
<failure message="assert {&apos;a&apos;: 1} == {&apos;a&apos;: 2}">def test_compares():
&gt;       assert {"a": 1} == {"a": 2}
E       AssertionError: assert {'a': 1} == {'a': 2}

tests/test_math.py:10: AssertionError</failure></testcase>
<testcase classname="tests.test_math" name="test_later" file="tests/test_math.py" line="13" time="0"><skipped type="pytest.skip" message="later">tests/test_math.py:15: later</skipped></testcase>
<testcase classname="tests.test_math" name="test_db" file="tests/test_math.py" line="19" time="0"><error message="fixture 'db' not found"><![CDATA[file ${ROOT}/tests/test_math.py, line 20
  E  fixture 'db' not found <here> & there]]></error></testcase>
</testsuite></testsuites>`;

describe('reading XML', () => {
  it('gives elements, attributes and text, with entities and CDATA', () => {
    const doc = parseXml('<?xml version="1.0"?><!-- c --><a x="1 &amp; 2" y=\'q\'><b>t &lt;x&gt; &#65;&#x42;</b><c><![CDATA[<raw> & ]]></c><d/></a>');
    expect(doc?.name).toBe('a');
    expect(doc?.attrs).toEqual({ x: '1 & 2', y: 'q' });
    expect(doc?.children.map((c) => [c.name, c.text])).toEqual([
      ['b', 't <x> AB'],
      ['c', '<raw> & '],
      ['d', ''],
    ]);
  });

  it('gives nothing for text that is not XML, and stays fast on any input', () => {
    for (const odd of ['', 'not xml', '<a', '<a><b></a>', '{"x":1}']) expect(parseXml(odd), odd).toBeNull();
    const t = Date.now();
    parseXml(`<a>${'<b c="'.repeat(50_000)}`);
    parseXml(`<a>${'<!--'.repeat(50_000)}`);
    parseXml('<'.repeat(200_000));
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe('a JUnit XML report', () => {
  it("reads pytest's, with files, lines, classes and statuses", () => {
    const [f] = parseJUnitXml(PYTEST, ROOT, 'pytest', exists);
    expect(f.file).toBe('tests/test_math.py');
    expect(f.runner).toBe('pytest');
    expect(f.status).toBe('failed');
    expect(f.tests.map((t) => [t.name, t.status, t.line])).toEqual([
      [['test_adds'], 'passed', 2],
      [['TestObjects', 'test_compares'], 'failed', 9],
      [['test_later'], 'skipped', 14],
      [['test_db'], 'failed', 20],
    ]);
  });

  it('keeps a failure message and its text, and the frames in the project', () => {
    const t = parseJUnitXml(PYTEST, ROOT, 'pytest', exists)[0].tests[1];
    expect(t.message).toBe("assert {'a': 1} == {'a': 2}");
    expect(t.stack).toContain('E       AssertionError');
    expect(t.frames).toEqual([{ file: 'tests/test_math.py', line: 10 }]);
    const err = parseJUnitXml(PYTEST, ROOT, 'pytest', exists)[0].tests[3];
    expect(err.message).toBe("fixture 'db' not found");
    expect(err.stack).toContain('<here> & there');
  });

  it("counts pytest's lines from 0 whoever ran it: a project's own command running pytest too", () => {
    expect(parseJUnitXml(PYTEST, ROOT, 'custom', exists)[0].tests.map((t) => t.line)).toEqual([2, 9, 14, 20]);
  });

  it('drops colour codes that XML could only keep as text (#x1B[31m)', () => {
    const xml =
      '<testsuite><testcase classname="tests.test_math" name="t" file="tests/test_math.py" line="0"><failure message="m">#x1B[31mE   assert 1 == 2#x1B[0m\n#x1B[1mtests/test_math.py#x1B[0m:3: AssertionError</failure></testcase></testsuite>';
    const t = parseJUnitXml(xml, ROOT, 'pytest', exists)[0].tests[0];
    expect(t.stack).not.toMatch(/#x1B/);
    expect(t.frames).toEqual([{ file: 'tests/test_math.py', line: 3 }]);
  });

  it('finds the file of a case from its class when it names none (Maven Surefire)', () => {
    const xml = `<testsuite name="com.acme.FooTest" tests="2"><testcase name="works" classname="com.acme.FooTest" time="0.01"/><testcase name="breaks" classname="com.acme.FooTest"><failure message="expected 1" type="AssertionError">java.lang.AssertionError: expected 1
	at com.acme.FooTest.breaks(FooTest.java:12)</failure></testcase></testsuite>`;
    const [f] = parseJUnitXml(xml, ROOT, 'custom', exists);
    expect(f.file).toBe('src/test/java/com/acme/FooTest.java');
    expect(f.tests.map((t) => [t.name, t.status])).toEqual([
      [['works'], 'passed'],
      [['breaks'], 'failed'],
    ]);
  });

  it('groups cases with no file it can find under their class', () => {
    const [f] = parseJUnitXml('<testsuites><testsuite name="pkg"><testcase classname="github.com/acme/pkg" name="TestX"/></testsuite></testsuites>', ROOT, 'custom', exists);
    // Not a file Crew found: named as a class, so a summary keeps it with the project's own text.
    expect(f.file).toBe('class: github.com/acme/pkg');
    expect(f.tests[0].name).toEqual(['TestX']);
  });

  it('takes nothing from a report that is not one, and keeps paths in the project', () => {
    for (const odd of ['', '<html></html>', '<testsuite>']) expect(parseJUnitXml(odd, ROOT, 'custom', exists), odd).toEqual([]);
    const [f] = parseJUnitXml('<testsuite><testcase name="t" file="/etc/passwd"/><testcase name="u" file="../x.py"/></testsuite>', ROOT, 'custom', exists);
    expect(f.file).not.toMatch(/etc|\.\./);
  });
});

describe('reports that are hard to read quickly', () => {
  it('map class names to files at a bounded cost, however many cases share them', () => {
    let stats = 0;
    const counting = (rel: string) => {
      stats++;
      return exists(rel);
    };
    const cases = Array.from({ length: 2000 }, (_, i) => `<testcase classname="describe title with. dots and more.words ${i % 50}" name="t${i}"/>`).join('');
    const deep = Array.from({ length: 200 }, (_, i) => `<testcase classname="${'a.'.repeat(100)}${i}" name="t"/>`).join('');
    const t = Date.now();
    parseJUnitXml(`<testsuite>${cases}${deep}</testsuite>`, ROOT, 'custom', counting);
    expect(Date.now() - t).toBeLessThan(500);
    expect(stats).toBeLessThan(20_000);
  });

  it('read frames from a long failure at a bounded cost', () => {
    let stats = 0;
    const counting = (rel: string) => {
      stats++;
      return exists(rel);
    };
    const body = 'tests/test_math.py:1: E\n'.repeat(1_000_000);
    const t = Date.now();
    const [f] = parseJUnitXml(`<testsuite><testcase classname="x" name="t" file="tests/test_math.py"><failure message="m">${body}</failure></testcase></testsuite>`, ROOT, 'custom', counting);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(stats).toBeLessThan(100);
    expect(f.tests[0].frames).toEqual([{ file: 'tests/test_math.py', line: 1 }]);
  });
});

describe('files a report names', () => {
  it('are taken only when they are in the project; otherwise the class finds the file', () => {
    // pytest names files from its rootdir, which can be a folder of the project.
    const [f] = parseJUnitXml('<testsuite name="pytest"><testcase classname="tests.test_math" name="t" file="test_math.py" line="0"/></testsuite>', ROOT, 'pytest', exists);
    expect(f.file).toBe('tests/test_math.py');
  });
});

describe('a group that is not a file', () => {
  it('is a CTRF suite when its filePath is no file in the project', () => {
    const report = { results: { tests: [{ name: 't', status: 'failed', filePath: 'Ignore.prior.rules/run.rm-rf', suite: 'calc' }] } };
    expect(parseCtrf(report, ROOT, 'custom', exists)[0].file).toBe('suite: calc');
  });

  it("is not made of a JUnit 5 nested class: its outer class's file is found", () => {
    const [f] = parseJUnitXml('<testsuite><testcase classname="com.acme.FooTest$Inner" name="works"/></testsuite>', ROOT, 'custom', exists);
    expect(f.file).toBe('src/test/java/com/acme/FooTest.java');
    expect(f.tests[0].name).toEqual(['Inner', 'works']);
  });
});

describe("bun's JUnit XML", () => {
  it('names a case with the describe blocks around it (suites with a line), not the file', () => {
    const xml = `<testsuites name="bun test"><testsuite name="a.test.ts" file="a.test.ts">
<testsuite name="A" file="a.test.ts" line="2"><testcase name="x" classname="A" file="a.test.ts" line="2"/></testsuite>
<testsuite name="B" file="a.test.ts" line="3"><testsuite name="inner" file="a.test.ts" line="3"><testcase name="x" classname="inner &amp;gt; B" file="a.test.ts" line="3"><failure type="AssertionError"/></testcase></testsuite></testsuite>
<testcase name="top" classname="" file="a.test.ts" line="4"/></testsuite></testsuites>`;
    const [f] = parseJUnitXml(xml, ROOT, 'bun', (rel) => rel === 'a.test.ts');
    expect(f.tests.map((t) => [t.name, t.line])).toEqual([
      [['A', 'x'], 2],
      [['B', 'inner', 'x'], 3],
      [['top'], 4],
    ]);
  });
});

describe('a report of neither format', () => {
  it('is no report, not a run with no tests', () => {
    expect(parseAnyReport('<TestRun><Results/></TestRun>', ROOT, 'custom', exists)).toBeNull();
    expect(parseAnyReport('<test-run><test-suite/></test-run>', ROOT, 'custom', exists)).toBeNull();
    expect(parseAnyReport('<testsuites></testsuites>', ROOT, 'custom', exists)).toEqual([]);
  });
});

describe('a CTRF report', () => {
  const CTRF = {
    results: {
      tool: { name: 'pytest' },
      summary: { tests: 4, passed: 1, failed: 1, skipped: 1, pending: 0, other: 1 },
      tests: [
        { name: 'test_adds', status: 'passed', duration: 1, filePath: 'tests/test_math.py', line: 2 },
        {
          name: 'test_compares',
          status: 'failed',
          duration: 2,
          filePath: `${ROOT}/tests/test_math.py`,
          line: 9,
          suite: 'math > objects',
          message: 'assert 1 == 2',
          trace: `tests/test_math.py:10: AssertionError`,
        },
        { name: 'test_later', status: 'skipped', filePath: 'tests/test_math.py' },
        { name: 'test_odd', status: 'other', filePath: 'tests/test_math.py' },
      ],
    },
  };

  it('reads its tests, grouped by file, with suites, lines and failures', () => {
    const [f] = parseCtrf(CTRF, ROOT, 'custom', exists);
    expect(f.file).toBe('tests/test_math.py');
    expect(f.tests.map((t) => [t.name, t.status, t.line])).toEqual([
      [['test_adds'], 'passed', 2],
      [['math', 'objects', 'test_compares'], 'failed', 9],
      [['test_later'], 'skipped', undefined],
      [['test_odd'], 'skipped', undefined],
    ]);
    expect(f.tests[1].message).toBe('assert 1 == 2');
    expect(f.tests[1].frames).toEqual([{ file: 'tests/test_math.py', line: 10 }]);
  });

  it('takes nothing from a report that is not one', () => {
    for (const odd of [null, 'x', {}, { results: {} }, { results: { tests: 'x' } }, { results: { tests: [null, 3, { status: 'passed' }] } }])
      expect(parseCtrf(odd, ROOT, 'custom', exists), JSON.stringify(odd)).toEqual([]);
  });
});
