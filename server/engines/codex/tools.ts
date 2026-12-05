// Crew's tools for a bot on Codex (ADR 111 phase 4): each tool of each of the bot's in-process tool
// servers becomes a Codex dynamic tool named <server>__<tool>, with its zod input shape as a JSON
// schema. A call runs the same handler as on Claude Code, in Crew, after the same input validation.
// Servers that aren't Crew's own (stdio, http) are left out: Codex gets no MCP servers yet. A tool
// the user blocked (`deny`, Crew's blocked actions, by its Claude Code name) is refused unrun, as
// Claude Code's PreToolUse hook refuses it; images it returns go back as images.
import { z } from 'zod';
import { toolDefinitions } from '../tools';
import type { CodexTool } from './session';

type Content = { type: string; text?: string; data?: string; mimeType?: string };

export function codexToolsFrom(servers: Record<string, unknown>, deny?: (toolName: string, input: unknown) => string | null): CodexTool[] {
  const out: CodexTool[] = [];
  for (const [key, server] of Object.entries(servers)) {
    const defs = toolDefinitions(server);
    if (!defs) continue;
    for (const def of defs.tools) {
      const schema = z.object(def.inputSchema as z.ZodRawShape);
      const { $schema: _s, ...inputSchema } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
      out.push({
        name: `${key}__${def.name}`,
        description: def.description,
        inputSchema,
        run: async (args) => {
          const refused = deny?.(`mcp__${key}__${def.name}`, args ?? {});
          if (refused) return { text: refused, isError: true };
          const parsed = schema.safeParse(args ?? {});
          if (!parsed.success) return { text: `The input doesn't fit ${def.name}: ${z.prettifyError(parsed.error)}`, isError: true };
          const r = await def.handler(parsed.data as never, {});
          const content = (r.content ?? []) as Content[];
          const text = content
            .filter((c) => c.type !== 'image' || !c.data)
            .map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`))
            .join('\n');
          const images = content.filter((c) => c.type === 'image' && c.data).map((c) => `data:${c.mimeType ?? 'image/png'};base64,${c.data}`);
          return { text, ...(images.length ? { images } : {}), ...(r.isError ? { isError: true } : {}) };
        },
      });
    }
  }
  return out;
}
