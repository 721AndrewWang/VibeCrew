// Defining Crew's own tools for a bot's session (ADR 111). They are defined once, in the Claude Agent
// SDK's shapes: Claude Code mounts the server in-process, and the definitions are kept on it so that
// another engine (Codex, as dynamic tools) runs the same tools through the same handlers.
import { createSdkMcpServer as sdkServer, tool } from './claude-code/sdk';

export { tool };

export type ToolDefinition = ReturnType<typeof tool>;
type ServerOptions = Parameters<typeof sdkServer>[0];
export type CrewToolServer = ReturnType<typeof sdkServer> & { [TOOL_DEFS]?: { name: string; tools: ToolDefinition[] } };

const TOOL_DEFS = Symbol.for('crew.toolDefs');

export function createSdkMcpServer(options: ServerOptions): CrewToolServer {
  const server: CrewToolServer = sdkServer(options);
  Object.defineProperty(server, TOOL_DEFS, { value: { name: options.name, tools: options.tools ?? [] }, enumerable: false });
  return server;
}

/** The tool definitions a server made by createSdkMcpServer keeps, or none (another kind of server). */
export function toolDefinitions(server: unknown): { name: string; tools: ToolDefinition[] } | null {
  if (!server || typeof server !== 'object') return null;
  return (server as CrewToolServer)[TOOL_DEFS] ?? null;
}
