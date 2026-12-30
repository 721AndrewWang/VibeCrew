# Contributing

Start by reading [ARCHITECTURE.md](ARCHITECTURE.md) to see how the parts fit together.

## Setup

- Node 24 (see `.nvmrc`; minimum 22.12). On Linux you also need a C/C++ toolchain, because node-pty is compiled on install.
- Google Chrome installed: browser tests use it directly instead of downloading a browser. Point to Chrome in another location with `CREW_CHROME_PATH`.
- Optional: install the Claude Code CLI (`claude`). Without it, the few integration tests that drive the real CLI are skipped automatically.

```bash
npm install
npm run dev        # server + Vite, open http://localhost:5173
```

When working on the UI you can add `CREW_FAKE_AGENT=1` to have a script simulate the agents, with no model calls.

## Common commands

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Type check: server, UI, tests |
| `npm run lint` | Biome: check formatting and lint, without changing files |
| `npm run format` | Biome: format, and apply safe automatic fixes |
| `npm test` | Unit and integration tests (Vitest) |
| `npm run test:e2e` | Browser end-to-end tests (Playwright; builds the UI first) |
| `npm run test:desktop` | Package the desktop app, then test it (slow; only run when you changed `desktop/`) |
| `npm run check` | Type check + lint + `npm test`; run this before committing |
| `npm run ci` | `check` plus the end-to-end tests, the same as CI |

## Tests

```
tests/
  unit/         Pure functions: permission rules, logos, UI helpers, logging
  integration/  Start a real server (demo mode, or real claude + a local fake model API) and test over HTTP
  e2e/          Drive the UI in Chrome
  desktop/      Launch the packaged desktop app
  helpers/      startServer, fake model API, fake gh, test clock, git helpers
```

- **Never touch real data.** `startServer()` gives each server a temporary `CREW_HOME` and clears the `CLAUDE*`, `ANTHROPIC_*` and `CREW_*` environment variables. Any new test you write must do the same.
- When you need model replies, use `tests/helpers/mockProvider.ts` to start a local Anthropic-compatible API and connect the real `claude` CLI to it. No account or key is needed, and it costs nothing.
- To test something that depends on elapsed time (the Watchdog's "stuck" rule, cooldowns, the 4 s after a turn in which file changes count as the bots' own), start the server with `startServer({ clock: true })` and move its clock with `await crew.shiftClock(ms)`, which returns once the server has taken the new time; only `Date.now()` moves, timers still run in real time. To kill and restart a server mid-run, start it with `{ dir }` and call `kill()`, then `startServer({ dir })` again.
- Wait for what you mean, never a fixed time: poll the API with `waitFor` for the state you expect, or for the event that comes before it. A sleep is only for checking that something does *not* happen, and should say what it waits out. `stop()` ends every process the server started (Claude Code sessions, background commands, dev servers) and waits for them before removing its folder, so no test needs to sleep or retry in `afterAll`.
- Against the real Claude Code, assert on Crew's own tools (`mcpTools`, `actingTools`, `fromCrewSession` in `tests/helpers/mockProvider.ts`), not on the CLI's whole tool list: newer versions add tools of their own.
- Test files run in parallel, two per CPU and at most one per 1.5 GB of memory (`vitest.config.ts`); `npx vitest run --maxWorkers=<n>` overrides it. See [ADR 106](docs/adr/106-deterministic-tests.md) and [ADR 110](docs/adr/110-finish-deferred.md).
- Where bubblewrap starts but cannot nest the user namespace Claude Code's sandbox needs (Ubuntu 24.04's AppArmor restriction), Crew reports the sandbox as unavailable and the sandbox tests skip; CI lifts the restriction first (`scripts/ci-sandbox.sh`) so they run there.
- e2e tests use the `crew` fixture from `tests/e2e/fixtures.ts`, one separate server per test. Any error on the page fails the test. Use `openChat(page, crew, id)` to open a chat by URL, and `.chat-item[data-chat="<id>"]` to click a chat in the sidebar; don't match by title text (titles can contain each other).
- When fixing a bug, first write a test that reproduces it.

## Code style

- Formatting and lint are left to Biome (`biome.jsonc`): single quotes, two-space indentation, line width 200. Don't use Prettier; it reflows whole files to 80 columns.
- Disabling a rule needs a reason: rules disabled globally are documented in `biome.jsonc`; for a single spot use `// biome-ignore lint/<rule>: <reason>`.
- Few, precise comments: write "why", not "what".
- Server diagnostics go through `server/log.ts`: `const log = logger('module-name')`; don't use `console.*` directly. Verbosity is controlled by `CREW_LOG_LEVEL`.
- Code, comments, commit messages, prompts and logs are in English. The interface is in English and Chinese: write the English where it is shown, inside `tr('…')` (`trn` for a count, `trx` for a text with elements in it; `web/src/i18n/index.ts`), as one whole sentence rather than pieces put together, and add its Chinese under the same English in `web/src/i18n/zh/`. The rules and the vocabulary are at the top of `web/src/i18n/zh/index.ts`.
- Texts the server writes for people (errors, notes in chats, notices) stay English in the server; their Chinese goes in `web/src/i18n/zh/server.ts`, and the UI shows them through `fromServer()`. The desktop shell's are in `desktop/texts.cjs`.
- `npm run i18n` lists what lacks Chinese or is shown without `tr()`; a unit test fails on the same list. Never compare, save or send what `tr()` gives.
- The UI is black, white and gray: use line icons (lucide), not color emoji.

## Changing the storage format

The JSON stored under `~/.crew` is versioned (`schemaVersion` in `settings.json`). When you change the format:

1. Add an entry to `MIGRATIONS` in `server/migrations.ts`, with a `version` one higher than the previous entry; `run(home)` edits the files directly (at startup the stores have not read their files yet).
2. Write a unit test for it: prepare a directory in the old format, run `migrate`, and assert the new format.
3. Compatibility code that reads old fields can be deleted; the migration already guarantees the format.

JSON files are backed up to `~/.crew/backups/` automatically before migrating.

## Commits

- One commit does one thing. Commit messages are imperative English, with a subject of at most 72 characters; if needed, add a body after a blank line explaining why.
- Run `npm run check` before committing.
- Record user-visible changes under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).

## Releasing

1. Move the "Unreleased" content in the CHANGELOG under the new version number, with the date.
2. `npm version <patch|minor|major> --no-git-tag-version`, commit, then create a `v<version>` tag and push it.
3. After the tag is pushed, the Release workflow in GitHub Actions builds the AppImage and attaches it to a GitHub Release, with the release notes taken from the matching CHANGELOG section (the tag must match the version in package.json).
4. To use the new version locally, run `npm run desktop:install`.
5. After release you can verify the package GitHub built: download `Crew-<version>.AppImage`, unpack it with `--appimage-extract`, then run `CREW_DESKTOP_EXE=<unpack dir>/squashfs-root/crew npx playwright test -c tests/desktop/playwright.config.ts`.
