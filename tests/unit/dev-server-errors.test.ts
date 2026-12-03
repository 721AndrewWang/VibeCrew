import { describe, expect, it } from 'vitest';
import { devServer } from '../../server/devserver';

// The errors a browser call reports (crewTools serverErrorsDuring): what the dev server printed
// from a mark on, read once its output goes quiet (server/devserver).

const ROOT = '/home/u/app';
type Inner = { newCollector(p: { path: string }): void; append(s: string): void };

function server(id: string) {
  const ds = devServer(id);
  const inner = ds as unknown as Inner;
  inner.newCollector({ path: ROOT });
  return { ds, print: (s: string) => inner.append(s) };
}

describe('errors printed during a call', () => {
  it('are only those after the mark, counted as often as they came then', async () => {
    const { ds, print } = server('p_mark');
    print('Error: before\n    at a (/home/u/app/a.js:1:1)\n');
    const mark = ds.mark();
    print('TypeError: during\n    at b (/home/u/app/b.js:2:2)\nGET / 500\nTypeError: during\n    at b (/home/u/app/b.js:2:2)\n');
    const list = await ds.errorsAfter(mark);
    expect(list.map((e) => [e.title, e.count])).toEqual([['TypeError: during', 2]]);
  });

  it('wait for an error still printing, so its stack comes with it', async () => {
    const { ds, print } = server('p_wait');
    const mark = ds.mark();
    print('Error: slow\n');
    setTimeout(() => print('    at c (/home/u/app/c.js:3:3)\n'), 150);
    const [e] = await ds.errorsAfter(mark);
    expect(e.frames).toEqual([{ file: 'c.js', line: 3, column: 3 }]);
  });

  it('are none when Crew did not start the dev server', async () => {
    const ds = devServer('p_never');
    expect(ds.started()).toBe(false);
    expect(await ds.errorsAfter(0)).toEqual([]);
  });
});
