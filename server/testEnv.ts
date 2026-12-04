// A test run's environment. Tests connect to whatever the environment names, and a project's
// .env usually names the database it runs against: run as they are, the tests of a backend can
// write to it. The project's test settings (testEnv: KEY=value lines) go into every test run,
// the user's and a bot's, ahead of the .env (dotenv, pydantic-settings, Vite and Node's dotenv all
// keep a variable the environment already has). A run that would still inherit a database or
// service connection, from the .env files of the project or its parts or from Crew's own
// environment, is refused until the settings say what the tests should use, or that the .env is
// fine (testEnvFromDotenv). Values never leave this module: messages name variables and files.

import path from 'node:path';
import type { Project } from '../shared/types';
import { cleanEnv } from './config';
import { readSmallText } from './confinedRead';
import { findParts, subfolders } from './projectParts';
import { configOf, HttpError } from './projects';
import { agentEnvOptions } from './safety';

/** The env files a project's code reads for a test run (dotenv's, and Vite's for the test mode). */
const ENV_FILES = ['.env', '.env.local', '.env.test', '.env.test.local', '.env.development', '.env.development.local'];

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Variables a test setting can't change: how programs are found and loaded, and whose home it is. */
// …nor what the bots' Claude Code process loads: the settings go into their environment too (the model's own variables never do, MODEL_ONLY).
const FIXED = /^(PATH|HOME|SHELL|USER|LOGNAME|LD_\w+|DYLD_\w+|NODE_OPTIONS|CLAUDE_\w+|CREW_\w+)$/i;
/** Settings for the tests only, never a bot's environment: the model connection its Claude Code runs on (a test run may blank a key; the bot must keep its own). */
const MODEL_ONLY = /^(ANTHROPIC_\w+|CLAUDE_\w+|CREW_\w+|NODE_OPTIONS)$/i;

/** KEY=value lines as a shell or dotenv reads them: `export`, quotes, comments and blank lines. */
export function parseEnvText(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let v = m[2].trim();
    const q = v[0];
    if ((q === '"' || q === "'" || q === '`') && v.indexOf(q, 1) > 0) v = v.slice(1, v.indexOf(q, 1));
    else v = v.replace(/\s+#.*$/, '');
    out.set(m[1], v);
  }
  return out;
}

/** The project's test settings, checked: an error for the first line that isn't a variable Crew lets a test setting change. */
export function checkTestEnv(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([^=\s]+)\s*=/.exec(line);
    if (!m || !NAME.test(m[1])) return `"${line.slice(0, 40)}" is not a variable (NAME=value)`;
    if (FIXED.test(m[1])) return `${m[1]} can't be set for the tests`;
  }
  return null;
}

// A database or service connection: by its name, or by its value's scheme.
// A connection by its name: a database or service's name, then what reaches it (DATABASE_URL, DB_HOST, SMTP_HOST,
// CELERY_BROKER_URL, SPRING_DATASOURCE_URL); not a switch, a name or a password alone (USE_REDIS,
// POSTGRES_DB, POSTGRES_PASSWORD: a compose file's, which connect nowhere by themselves); or a model's key or
// endpoint (ANTHROPIC_API_KEY, DEEPSEEK_API_KEY, OPENAI_BASE_URL): a run would pay for its calls.
const CONNECTION_NAME =
  /(^|_)(DATABASE|DATASOURCE|DB|PG|POSTGRES|POSTGRESQL|MYSQL|MARIADB|MONGO|MONGODB|REDIS|MEMCACHED|CLICKHOUSE|ELASTICSEARCH|OPENSEARCH|AMQP|RABBITMQ|KAFKA|NATS|NEO4J|CASSANDRA|SUPABASE|ORACLE|SNOWFLAKE|DUCKDB|JDBC|BROKER|SMTP|SSH)(_[A-Z0-9]+)*_(URL|URI|DSN|HOST|HOSTNAME|ADDR|ADDRESS|SERVER|SERVERS|CONNECTION|CONN|CONNECTION_STRING|ENDPOINT|BROKERS)$|^PG(HOST|HOSTADDR|PORT|DATABASE|USER|PASSWORD|SERVICE|PASSFILE)$|(^|_)(ANTHROPIC|OPENAI|AZURE_OPENAI|DEEPSEEK|DASHSCOPE|QWEN|GEMINI|GOOGLE|GOOGLE_AI|MISTRAL|COHERE|GROQ|XAI|MOONSHOT|KIMI|ZHIPU|GLM|OPENROUTER|TOGETHER|FIREWORKS|VOYAGE|PERPLEXITY|SILICONFLOW|HF|HUGGINGFACE|HUGGINGFACEHUB|REPLICATE|LLM|AI21|NVIDIA|MINIMAX|BAICHUAN|VOLC|ARK|HUNYUAN|ERNIE|QIANFAN)_(API_KEY|API_TOKEN|ACCESS_TOKEN|KEY|AUTH_TOKEN|TOKEN|BASE_URL|API_BASE|BASE|ENDPOINT)$|^HF_TOKEN$/i;
const CONNECTION_URL =
  /^(jdbc:|(postgres(ql)?|mysql|mariadb|mongodb(\+srv)?|rediss?|memcached|clickhouse|amqps?|mssql|sqlserver|oracle|snowflake|duckdb|cockroachdb|neo4j(\+s)?|bolt|couchbases?|cassandra|libsql|kafka|nats|sqlite)(\+[\w-]+)?:\/\/)/i;

/** Whether a variable names a database or service connection (an empty one connects to nothing). */
export const isConnection = (name: string, value: string) => value.trim() !== '' && (CONNECTION_NAME.test(name) || CONNECTION_URL.test(value.trim()));

export interface Inherited {
  name: string;
  /** The env file, named from the project's root, or "Crew's environment". */
  from: string;
}

/**
 * The connections a run in these folders (the root '' and parts) would inherit and the test
 * settings don't set: from each folder's env files, and from Crew's own environment.
 */
export function inheritedConnections(root: string, dirs: string[], settings: Map<string, string>, env: NodeJS.ProcessEnv): Inherited[] {
  const out: Inherited[] = [];
  const seen = new Set<string>();
  const add = (name: string, from: string) => {
    if (settings.has(name) || seen.has(name)) return;
    seen.add(name);
    out.push({ name, from });
  };
  const files = [...new Set(dirs)].flatMap((dir) => ENV_FILES.map((f) => (dir ? `${dir}/${f}` : f)));
  // And the .env of each folder just below the root: a backend/ that loads its own, run from the root.
  for (const dir of subfolders(root)) if (!dirs.includes(dir)) files.push(`${dir}/.env`);
  for (const rel of files) for (const [name, value] of parseEnvText(readSmallText(path.join(root, rel)))) if (isConnection(name, value)) add(name, rel);
  // Crew's own model connection never reaches project code (server/jail crewModelVars): not inherited.
  for (const [name, value] of Object.entries(env)) if (value !== undefined && !/^(ANTHROPIC_|CLAUDE_CODE_)/.test(name) && isConnection(name, value)) add(name, "Crew's environment");
  return out;
}

/** The refusal for a run that would inherit these connections. */
export function testEnvProblem(found: Inherited[]): string {
  const list = found.slice(0, 6).map((f) => `${f.name} (${f.from})`);
  const names = list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0];
  const more = found.length > 6 ? ` and ${found.length - 6} more` : '';
  return `The tests would connect to what ${names}${more} name${found.length === 1 ? 's' : ''}, which may be a real database, model or service. Set what the tests should use in the project's settings (Test environment), or allow the tests these connections there.`;
}

/** The project's test settings as variables for a run. */
export const testEnvOf = (project: Project): Record<string, string> => Object.fromEntries(parseEnvText(configOf(project).testEnv ?? ''));

/** Why a run in these folders would inherit a connection the test settings don't set, or null. `env` is the environment the run starts from. */
export function testEnvRefusal(project: Project, dirs: string[], env: NodeJS.ProcessEnv): string | null {
  const conf = configOf(project);
  if (conf.testEnvFromDotenv) return null;
  const found = inheritedConnections(project.path, dirs, parseEnvText(conf.testEnv ?? ''), env);
  return found.length ? testEnvProblem(found) : null;
}

/** The environment Crew's runs start from: its own, without what it strips for the project's code. */
const runEnv = (project: Project) => cleanEnv({}, agentEnvOptions(project));

/** Refuses a run in these folders that would inherit a connection the test settings don't set. */
export function guardTestEnv(project: Project, dirs: string[]): void {
  const why = testEnvRefusal(project, dirs, runEnv(project));
  if (why) throw new HttpError(400, why);
}

/** Words that run a program before the program itself: env assignments, npx, uv run, poetry run… */
const LAUNCHERS = new Set(['npx', 'bunx', 'pnpx', 'env', 'time', 'nice', 'sudo']);
const RUN_WITH = new Set(['uv', 'poetry', 'pipenv', 'pdm', 'rye', 'hatch', 'pnpm', 'yarn', 'conda']);
const TEST_RUNNERS = new Set(['pytest', 'py.test', 'vitest', 'jest', 'mocha', 'ava', 'rspec', 'phpunit', 'tox', 'nox']);
const TEST_SUBCOMMANDS = new Set(['go', 'cargo', 'deno', 'dotnet', 'mvn', 'gradle', 'gradlew', 'make', 'just', 'hatch', 'bun', 'playwright', 'mix', 'swift', 'flutter', 'dart']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INFO = /^(--version|-V|--help|-h)$/;

/** Whether one simple command (no ;, && or |) starts a test runner. */
function runsTestsSimple(segment: string): boolean {
  let w = segment.trim().split(/\s+/).filter(Boolean);
  while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) w = w.slice(1);
  for (let i = 0; i < 4 && w.length; i++) {
    if (LAUNCHERS.has(w[0])) w = w.slice(1);
    // `uv run pytest`, `pnpm exec vitest`; but `pnpm run test` runs the project's script, read below.
    else if (RUN_WITH.has(w[0]) && (w[1] === 'exec' || w[1] === 'dlx' || (w[1] === 'run' && !PACKAGE_MANAGERS.has(w[0])))) w = w.slice(2);
    else break;
  }
  if (!w.length) return false;
  const prog = w[0].split('/').pop() ?? '';
  const rest = w.slice(1);
  if (rest.some((a) => INFO.test(a))) return false;
  if (/^python[\d.]*$/.test(prog) && rest[0] === '-m') return ['pytest', 'unittest'].includes(rest[1] ?? '');
  // `uv run -m pytest`: the module, run by the project's Python.
  if (prog === '-m') return ['pytest', 'unittest'].includes(rest[0] ?? '');
  if (/^python[\d.]*$/.test(prog) || prog === 'manage.py') return rest.includes('test') && (prog === 'manage.py' || /manage\.py$/.test(rest[0] ?? ''));
  if (prog === 'node') return rest.includes('--test');
  if (TEST_RUNNERS.has(prog)) return true;
  if (PACKAGE_MANAGERS.has(prog)) {
    // The first word that isn't an option, or an option's value (--prefix web), is what it does: test, t, run test…
    const words = rest.filter((a, i) => !a.startsWith('-') && !(i > 0 && /^--(prefix|dir|filter|cwd|workspace)$/.test(rest[i - 1])));
    const verb = words[0] === 'run' || words[0] === 'run-script' ? words[1] : words[0];
    return !!verb && (verb === 'test' || verb === 't' || verb.startsWith('test:'));
  }
  // go test, cargo test or nextest, make test or test-unit, just test…
  if (TEST_SUBCOMMANDS.has(prog)) return /^(test|nextest|tests?[-:_]\w+)$/.test(rest.find((a) => !a.startsWith('-')) ?? '');
  return false;
}

/** A command that starts a test runner (as a bot might run one itself, in a shell): any of its simple commands. */
export const runsTests = (command: string) => command.split(/&&|\|\||[;|&\n]/).some(runsTestsSimple);

/**
 * Why a bot may not run this command itself: it starts a test runner, and the run would inherit a
 * connection the test settings don't set. Null for any other command, or when the settings cover it.
 */
export function testRunRefusal(project: Project, command: string, env: NodeJS.ProcessEnv = runEnv(project)): string | null {
  if (!runsTests(command)) return null;
  const why = testEnvRefusal(project, ['', ...findParts(project.path)], env);
  return why ? `${why} Until then, run no tests yourself; run_tests says the same until the user has set them.` : null;
}

/** A bot's environment with the project's test settings on top: what its commands connect to (server/orchestrator agentEnv). */
export const testEnvFor = (project: Project | null): Record<string, string> => (project ? Object.fromEntries(Object.entries(testEnvOf(project)).filter(([k]) => !MODEL_ONLY.test(k))) : {});
