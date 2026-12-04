// The Claude Code engine (ADR 111): what it can do, and its single-call path. Its sessions are
// BotSession (./session.ts); its turns' trajectories are read from its transcript (./trace.ts).
import type { Engine } from '../types';
import { oneShot } from './oneShot';

export const claudeCode: Engine = {
  id: 'claude-code',
  capabilities: {
    midTurnInput: true,
    perCallUsage: true,
    contextUsage: true,
    approvalModeSwitch: true,
    customSystemPrompt: true,
    editPreview: true,
    // Calls Claude Code can allow without asking Crew's gate (canUseTool). Its PreToolUse deny hook
    // still holds in every mode, so these widen what is allowed, never what a deny refuses.
    selfApproves: [
      "a bot's allow rules (Crew passes them as allowedTools)",
      "the project's .claude/settings.json and settings.local.json allow rules and hooks (always loaded)",
      "the user's ~/.claude settings (when the bot loads user settings)",
      'read-only tools Claude Code allows by itself',
      'edits in acceptEdits mode',
      "calls its auto mode's classifier approves (the review level)",
    ],
    transcript: true,
  },
  oneShot,
};
