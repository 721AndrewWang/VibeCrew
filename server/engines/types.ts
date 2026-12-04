// The types Crew uses to run a bot's engine (ADR 111). For now they are Claude Code's, passed through
// its adapter so that only server/engines/claude-code/ imports the Claude Agent SDK; phase 1's later
// steps replace them with Crew's own.
export type { CanUseTool, McpServerConfig, Options, SDKMessage, SDKResultMessage, SDKUserMessage } from './claude-code/sdk';
