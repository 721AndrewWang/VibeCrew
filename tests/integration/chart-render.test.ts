// A chart's SVG drawn as a PNG by Crew's headless Chrome (server/browser renderSvg), for a bot's chart
// tool: scripts off and nothing fetched, so the SVG can only be a picture.
import { afterAll, describe, expect, it } from 'vitest';
import { closeBrowser, hasBrowser, renderSvg } from '../../server/browser';
import { chartData, chartSvg } from '../../shared/chart';

afterAll(() => closeBrowser());

describe.skipIf(!hasBrowser())('a chart as a picture', () => {
  it('is a PNG of the size asked for', async () => {
    const svg = chartSvg(
      chartData(
        [
          ['m', 'v'],
          ['a', '1'],
          ['b', '3'],
        ],
        { type: 'bar', x: 0, ys: [1] },
      ),
      { width: 400, height: 220 },
    );
    const png = await renderSvg(svg, 400, 220);
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(400);
    expect(png.readUInt32BE(20)).toBe(220);
  });

  it('runs no script and fetches nothing, whatever the markup holds', async () => {
    let fetched = false;
    const server = (await import('node:http')).createServer((_req, res) => {
      fetched = true;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="http://127.0.0.1:${port}/x.png" width="10" height="10"/><script>fetch('http://127.0.0.1:${port}/s')</script></svg>`;
    await renderSvg(svg, 10, 10);
    server.close();
    expect(fetched).toBe(false);
  });
});
