// Where the user's own Codex keeps its sign-in (CODEX_HOME, else ~/.codex): read by Crew for bots on
// Codex (ADR 111), and a credential to Crew's guard and jail wherever it is.
import os from 'node:os';
import path from 'node:path';

type Env = Record<string, string | undefined>;

export const codexHome = (env: Env = process.env) => env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');

/** The user's Codex sign-in file. */
export const codexAuthFile = (env: Env = process.env) => path.join(codexHome(env), 'auth.json');
