// The Claude Agent SDK, for the rest of Crew to reach only through server/engines (ADR 111). This is
// the adapter's surface while Crew still speaks the SDK's shapes; later phases replace them with
// Crew's own (TurnEvent, tool kinds, Crew-typed tool definitions).
export type { CanUseTool, McpServerConfig, Options, SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
export { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
