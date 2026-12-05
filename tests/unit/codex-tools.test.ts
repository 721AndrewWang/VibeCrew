import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { codexToolsFrom } from '../../server/engines/codex/tools';
import { createSdkMcpServer, tool } from '../../server/engines/tools';

// ADR 111 phase 4: a bot on Codex gets the same Crew tools as on Claude Code. They are defined once
// (createSdkMcpServer/tool, which keep their definitions), Claude Code mounts them in-process, and
// Codex gets each as a dynamic tool named <server>__<tool>, whose calls run the same handler in Crew.

describe("Crew's tools as Codex's dynamic tools", () => {
  it('turns each tool of each server into a dynamic tool with a JSON schema, running its handler', async () => {
    const crew = createSdkMcpServer({
      name: 'crew',
      version: '1.0.0',
      tools: [tool('greet', 'Says hello.', { who: z.string().describe('Whom') }, async ({ who }) => ({ content: [{ type: 'text' as const, text: `hello ${who}` }] }))],
    });
    const router = createSdkMcpServer({
      name: 'crew_router',
      version: '1.0.0',
      tools: [tool('fail', 'Always fails.', {}, async () => ({ content: [{ type: 'text' as const, text: 'nope' }], isError: true }))],
    });
    const tools = codexToolsFrom({ crew, crew_router: router, other: { type: 'stdio', command: 'x' } as never });
    expect(tools.map((t) => t.name)).toEqual(['crew__greet', 'crew_router__fail']);
    expect(tools[0].description).toBe('Says hello.');
    expect(tools[0].inputSchema).toMatchObject({ type: 'object', properties: { who: { type: 'string', description: 'Whom' } }, required: ['who'] });
    expect(await tools[0].run({ who: 'Andrew' })).toEqual({ text: 'hello Andrew' });
    expect(await tools[1].run({})).toEqual({ text: 'nope', isError: true });
  });

  it('says so when a tool is called with input its schema refuses, without running it', async () => {
    let ran = false;
    const crew = createSdkMcpServer({
      name: 'crew',
      version: '1.0.0',
      tools: [
        tool('count', 'Counts.', { n: z.number().int() }, async () => {
          ran = true;
          return { content: [{ type: 'text' as const, text: 'ok' }] };
        }),
      ],
    });
    const [count] = codexToolsFrom({ crew });
    expect(await count.run({ n: 'many' })).toMatchObject({ isError: true });
    expect(ran).toBe(false);
  });

  it("refuses a tool the user blocked, as Claude Code's gate does, without running it", async () => {
    let ran = false;
    const crew = createSdkMcpServer({
      name: 'crew',
      version: '1.0.0',
      tools: [
        tool('draft_external_action', 'Drafts.', { what: z.string() }, async () => {
          ran = true;
          return { content: [{ type: 'text' as const, text: 'drafted' }] };
        }),
      ],
    });
    const asked: [string, unknown][] = [];
    const [t] = codexToolsFrom({ crew }, (name, input) => {
      asked.push([name, input]);
      return 'Blocked by the user.';
    });
    expect(await t.run({ what: 'x' })).toEqual({ text: 'Blocked by the user.', isError: true });
    expect(asked).toEqual([['mcp__crew__draft_external_action', { what: 'x' }]]);
    expect(ran).toBe(false);
  });

  it('hands back the images a tool returns (a screenshot, a chart) as images', async () => {
    const crew = createSdkMcpServer({
      name: 'crew',
      version: '1.0.0',
      tools: [
        tool('preview_screenshot', 'Shoots.', {}, async () => ({
          content: [
            { type: 'text' as const, text: 'The page:' },
            { type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
        })),
      ],
    });
    const [t] = codexToolsFrom({ crew });
    expect(await t.run({})).toEqual({ text: 'The page:', images: ['data:image/png;base64,iVBORw0KGgo='] });
  });
});
