// One prompt, one answer, for small side jobs (commit messages, proposals): through the engine
// (ADR 111), today Claude Code's single call (engines/claude-code/oneShot.ts).
import { claudeCode } from './engines/claude-code';

export type { OneShotResult } from './engines/claude-code/oneShot';
export const oneShot: typeof claudeCode.oneShot = (prompt, opts) => claudeCode.oneShot(prompt, opts);
