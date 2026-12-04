import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkTestEnv, inheritedConnections, isConnection, parseEnvText, runsTests, testEnvProblem, testRunRefusal } from '../../server/testEnv';

// What a test run's environment is (server/testEnv): the project's test settings, and the
// connections it would otherwise inherit from .env files or Crew's own environment.

describe('an env file', () => {
  it('is read as a shell or dotenv would: export, quotes, comments, blank lines', () => {
    const env = parseEnvText('# a comment\nexport A=1\nB = "two words" # note\nC=\'x=y\'\n\nD=\nnot a line\nE=postgres://u:p@h/db\n');
    expect(env).toEqual(
      new Map([
        ['A', '1'],
        ['B', 'two words'],
        ['C', 'x=y'],
        ['D', ''],
        ['E', 'postgres://u:p@h/db'],
      ]),
    );
  });
});

describe('an env file value', () => {
  it('loses its backticks as its quotes', () => {
    expect(parseEnvText('CACHE=`redis://x:6379`').get('CACHE')).toBe('redis://x:6379');
  });
});

describe('a connection', () => {
  it('is named like one, or its value is a database or service URL', () => {
    for (const [name, value] of [
      ['DATABASE_URL', 'x'],
      ['TEST_DATABASE_URL', 'x'],
      ['PGHOST', 'db.internal'],
      ['REDIS_URL', 'x'],
      ['MONGODB_URI', 'x'],
      ['DB_HOST', 'x'],
      ['MY_STORE', 'postgresql://u:p@prod/app'],
      ['CACHE', 'rediss://h:6380'],
      ['LOCAL', 'sqlite:////srv/app.db'],
      ['SPRING_DATASOURCE_URL', 'x'],
      ['JAVA_THING', 'jdbc:postgresql://prod/app'],
      ['PG_URL', 'host=db.prod user=a'],
      // A model a run would pay for, mail it would send, a server it would reach.
      ['ANTHROPIC_API_KEY', 'sk-ant-x'],
      ['DEEPSEEK_API_KEY', 'sk-x'],
      ['OPENAI_BASE_URL', 'https://gateway.internal/v1'],
      ['DASHSCOPE_API_KEY', 'x'],
      ['BIOBUDDY_SMTP_HOST', 'smtp.example.com'],
      ['BIOBUDDY_DOCKER_SSH_HOST', 'zero1'],
      ['VITE_OPENAI_API_KEY', 'sk-x'],
      ['NEXT_PUBLIC_OPENAI_API_KEY', 'sk-x'],
      ['GOOGLE_API_KEY', 'x'],
      ['HF_TOKEN', 'hf_x'],
      ['REPLICATE_API_TOKEN', 'r8_x'],
      ['LLM_API_KEY', 'x'],
    ])
      expect(isConnection(name, value), name).toBe(true);
    for (const [name, value] of [
      ['API_URL', 'https://api.example.com'],
      ['DEBUG', '1'],
      ['DBG', 'x'],
      ['VITE_TITLE', 'Dashboard'],
      ['DATABASE_URL', ''],
      // A switch, a name or a title is no connection; nor another tool's home.
      ['USE_REDIS', 'false'],
      ['KAFKA_ENABLED', '0'],
      ['DB_DEBUG', '1'],
      ['PG_TITLE', 'Admin'],
      ['NEXT_PUBLIC_DB_NAME', 'app'],
      ['ORACLE_HOME', '/opt/oracle'],
      // A compose file's database credentials connect nowhere by themselves.
      ['POSTGRES_PASSWORD', 'postgres'],
      ['POSTGRES_DB', 'app'],
      // A web framework's mail settings send nothing in its tests (Django's test runner keeps mail in memory).
      ['EMAIL_HOST', 'smtp.example.com'],
      ['MAIL_SERVER', 'smtp.example.com'],
      // A frontend's map, analytics or captcha key is no model a test would pay for.
      ['VITE_GOOGLE_MAPS_KEY', 'x'],
      ['NEXT_PUBLIC_GOOGLE_ANALYTICS_KEY', 'x'],
      ['GOOGLE_RECAPTCHA_SITE_KEY', 'x'],
      // An error reporter's DSN is no database.
      ['SENTRY_DSN', 'https://k@o1.ingest.sentry.io/1'],
      ['VITE_SENTRY_DSN', 'https://k@o1.ingest.sentry.io/1'],
    ])
      expect(isConnection(name, value), name).toBe(false);
  });
});

const tree = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-env-'));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return dir;
};

describe('the connections a run would inherit', () => {
  it("are those of the root's and its parts' env files, and Crew's own environment, that the test settings don't set", () => {
    const root = tree({ '.env': 'DATABASE_URL=postgres://prod/app\nAPI_URL=https://x\n', 'web/.env.local': 'REDIS_URL=redis://prod:6379\n', 'other/.env': 'MONGO_URL=mongodb://x\n' });
    const found = inheritedConnections(root, ['', 'web'], new Map(), { PGHOST: 'db.internal', HOME: '/home/u' });
    expect(found).toEqual([
      { name: 'DATABASE_URL', from: '.env' },
      { name: 'REDIS_URL', from: 'web/.env.local' },
      { name: 'MONGO_URL', from: 'other/.env' },
      { name: 'PGHOST', from: "Crew's environment" },
    ]);
    expect(inheritedConnections(root, [''], new Map([['DATABASE_URL', 'postgres://localhost/scratch']]), {})).toEqual([{ name: 'MONGO_URL', from: 'other/.env' }]);
  });

  it('include the env files a development run reads, and those of the folders just below the root (backend/.env)', () => {
    const root = tree({ '.env.development': 'REDIS_URL=redis://prod\n', 'backend/.env': 'DATABASE_URL=postgres://prod/app\n', 'backend/deep/.env': 'MONGO_URL=mongodb://x\n' });
    expect(inheritedConnections(root, [''], new Map(), {})).toEqual([
      { name: 'REDIS_URL', from: '.env.development' },
      { name: 'DATABASE_URL', from: 'backend/.env' },
    ]);
  });

  it('make a refusal that names each one and where, never its value', () => {
    const msg = testEnvProblem([
      { name: 'DATABASE_URL', from: '.env' },
      { name: 'PGHOST', from: "Crew's environment" },
    ]);
    expect(msg).toMatch(/DATABASE_URL \(\.env\) and PGHOST \(Crew's environment\)/);
    expect(msg).toMatch(/Test environment/);
    expect(msg).toMatch(/allow the tests these connections/);
    expect(msg).not.toMatch(/postgres|prod/);
  });
});

describe('a command that runs tests', () => {
  it('is told from others by the runner it starts', () => {
    for (const c of [
      'pytest -q',
      'uv run pytest tests',
      'python -m pytest',
      'npx vitest run',
      'npm test',
      'pnpm run test',
      'bun test src',
      'go test ./...',
      'cargo test',
      'cd backend && python manage.py test',
      'CI= npx jest',
    ])
      expect(runsTests(c), c).toBe(true);
    for (const c of [
      'make test',
      'just test',
      'hatch test',
      'npm t',
      'node --test',
      'pnpm -r test',
      'npm --prefix web test',
      'npm run test:unit',
      'python3 -m pytest -q',
      './manage.py test',
      'poetry run pytest',
      'uv run -m pytest',
    ])
      expect(runsTests(c), c).toBe(true);
    for (const c of [
      'ls tests',
      'cat pytest.ini',
      'git log',
      'npm install',
      'echo test',
      'pip install pytest',
      'uv add --dev pytest',
      'npm i -D vitest',
      'npm install jest',
      'grep -r pytest .',
      'rg pytest',
      'which pytest',
      'pytest --version',
      'ls node_modules/.bin/vitest',
      'echo go test',
      'git commit -m "fix vitest config"',
      'cat jest.config.js',
    ])
      expect(runsTests(c), c).toBe(false);
  });

  it("is refused a bot when the test settings don't cover a connection, with what to do instead; never otherwise", () => {
    const root = tree({ '.env': 'DATABASE_URL=postgres://prod/app\n' });
    const project = { id: 'p_e', name: 'e', path: root } as never;
    expect(testRunRefusal(project, 'ls', {})).toBeNull();
    const why = testRunRefusal(project, 'pytest -q', {});
    expect(why).toMatch(/DATABASE_URL \(\.env\)/);
    expect(why).toMatch(/run_tests/);
    expect(testRunRefusal({ id: 'p_e', name: 'e', path: root, testEnv: 'DATABASE_URL=postgres://localhost/t' } as never, 'pytest -q', {})).toBeNull();
    expect(testRunRefusal({ id: 'p_e', name: 'e', path: root, testEnvFromDotenv: true } as never, 'pytest -q', {})).toBeNull();
  });
});

describe("a speculative run's check", () => {
  it("doesn't run when the run would inherit a connection: it fails, saying why", async () => {
    const { runCheck } = await import('../../server/speculative/verify');
    const marker = path.join(tree({}), 'ran');
    const ce = { denyRules: [], deniedReason: () => null, env: {}, envOptions: {}, agentEnv: {}, refused: 'The tests would connect to what DATABASE_URL (.env) names.' };
    const r = await runCheck(`touch '${marker}'`, os.tmpdir(), ce);
    expect(r.ok).toBe(false);
    expect(r.tail).toMatch(/DATABASE_URL/);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('test settings', () => {
  it("can't change what the bots' Claude Code process loads", () => {
    for (const line of ['CLAUDE_CODE_USE_BEDROCK=1', 'CREW_DATA=/tmp', 'NODE_OPTIONS=--require ./x.js']) expect(checkTestEnv(line), line).toMatch(/can't be set/);
    expect(checkTestEnv('DATABASE_URL=postgres://localhost/t\nDB_PASSWORD=x')).toBeNull();
  });

  it("can blank a model's key for the tests (a run that would call a paid model), without touching the bots' own model connection", async () => {
    const { testEnvFor } = await import('../../server/testEnv');
    expect(checkTestEnv('ANTHROPIC_API_KEY=\nOPENAI_BASE_URL=http://localhost:1')).toBeNull();
    const project = { id: 'p_m', name: 'm', path: '/x', testEnv: 'ANTHROPIC_API_KEY=\nANTHROPIC_BASE_URL=http://localhost:1\nDATABASE_URL=postgres://localhost/t' } as never;
    expect(testEnvFor(project)).toEqual({ DATABASE_URL: 'postgres://localhost/t' });
  });
});

describe("Crew's own model connection", () => {
  it("isn't a connection the tests inherit: project code never gets it", () => {
    const root = tree({});
    expect(inheritedConnections(root, [''], new Map(), { ANTHROPIC_BASE_URL: 'http://gw', ANTHROPIC_API_KEY: 'sk', CLAUDE_CODE_OAUTH_TOKEN: 't' })).toEqual([]);
  });
});
