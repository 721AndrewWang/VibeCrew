// Defining Crew's own tools for a bot's session (ADR 111). Claude Code mounts them in-process; for
// now the definitions are its SDK's, passed through its adapter.
export { createSdkMcpServer, tool } from './claude-code/sdk';
