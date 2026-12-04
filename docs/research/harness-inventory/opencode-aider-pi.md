# Coding-agent harness inventory, part B: OpenCode, Aider, Pi

Evidence date: 2026-12-04. All facts come from shallow clones read as data (no code was run), plus `gh api`. Paths are relative to each repo root.

| Harness | Repo | Snapshot | Stars | Open issues | Last push | License |
|---|---|---|---|---|---|---|
| OpenCode | anomalyco/opencode | `e6f9d20e` (2026-12-04), CLI `@opencode/cli` 2.4.4 | 231,006 | 4,173 | 2026-12-04 | MIT |
| Aider | Aider-AI/aider | `5dc9490` (2026-05-22), `0.86.3.dev` | 50,367 | 2,021 | 2026-05-22 | Apache-2.0 |
| Pi | earendil-works/pi (`badlogic/pi-mono` now redirects here, confirmed with `gh api repos/badlogic/pi-mono`) | `35690c6` (2026-12-04), coding-agent 1.8.0 | 125,591 | 329 | 2026-12-04 | MIT |

Caveats that change how to read the rest:
- **OpenCode is mid-rewrite.** The current `dev` branch is **V2** (CHANGELOG starts at v2.0.26, 2026-10-08). V2 has a new plugin API, server API and permission format, and it **dropped LSP** (see dimension 10). Docs used here are the V2 docs in `services/site/src/docs/content/*.mdx`. Claims about V1 behavior are from the migration guide only.
- **Pi's open-issue count is artificially low.** `CONTRIBUTING.md` says issues and PRs from new contributors are auto-closed by default and reviewed daily. So most-reacted *open* issues understate demand; I also list all-time most-reacted issues.
- **Aider has been dormant since 2026-05-22** (last commit is a model-list PR merge). Everything below describes a frozen codebase.

---

## 1. OpenCode (V2)

### 1. Agent loop and planning
- **What/how:** Session runner in `packages/core/src/session/` (`runner/`, `run-coordinator.ts`, `execution.ts`). Built-in primary agents `build` (default) and `plan` (denies edits except under `~/.opencode/plan`), subagents `general` and `explore`; custom agents in `opencode.json` `agents` or `.opencode/` markdown files. `question` tool for structured user questions.
- **Todos:** `todowrite` tool exists but is **off by default** in V2 (`experimental.todo: true`).
- **Where:** `services/site/src/docs/content/agents.mdx`, `permissions.mdx` (Defaults table), `config.mdx` (Experimental), `packages/core/src/tool/plugin/todo.ts`.
- **Maturity:** agents/plan stable; todos experimental.

### 2. Edit tool format
- **What/how:** Per-model tool selection. GPT-5+ models (id contains `gpt-`, excluding `gpt-4` and `oss`) get `patch` (Codex-style `*** Add/Update/Delete File` envelope); all other models get `edit` (`oldString`/`newString`, unique match unless `replaceAll`) and `write` (whole file). `edit` falls back to matching ignoring typographic quote/dash/space variants, then trailing whitespace, and has a whitespace-insensitive line-voting tier.
- **Where:** `packages/core/src/tool/model-policy.ts` (`usesPatch`), `packages/core/src/tool/plugin/edit.ts`, `packages/core/src/tool/patch-grammar.txt`, `tools.mdx`.
- **Maturity:** stable.

### 3. Context management
- **Compaction:** auto on by default; summarizes the whole conversation while keeping ~15k recent tokens verbatim (`compaction.keep.tokens`, `buffer` can be a % of window); iterative "checkpoint" summaries; sends the full conversation so the summary request reuses prompt cache. Manual via API `POST /api/session/<id>/compact` (idempotent with `id`). `compaction.md`, `packages/core/src/session/compaction.ts`.
- **Memory files:** global `~/.config/opencode/AGENTS.md` + every `AGENTS.md` from cwd up to project root; `CLAUDE.md` fallback per directory (and `~/.claude/CLAUDE.md`); nested `AGENTS.md` below cwd load lazily when the agent reads/lists into that dir. `instructions.mdx`, `packages/core/src/instruction-discovery.ts`.
- **Retrieval:** no repo map; grep/glob/read tools, Code Mode (`execute`) to filter large results before they hit context; session search tools (`session-search.ts`), `references` to name outside directories.
- **LSP:** **not in V2** ("V2 accepts and preserves `lsp` configuration, but it does not run language servers", `migrate-v1.mdx`). Requested: #38528 (58 reactions).
- **Maturity:** compaction/AGENTS.md stable; LSP regressed to requested-not-built.

### 4. Extensibility
- **MCP:** local (stdio) and remote with OAuth; MCP tools routed through Code Mode by default (`codemode: false` to expose directly). `mcp-servers.mdx`, `packages/core/src/mcp/`.
- **Plugins:** one npm/local package with server, TUI, GUI and typed RPC parts (`@opencode/plugin`); server part adds tools, agents, commands, providers, integrations, worktree strategies. `build/plugins/index.mdx`, `build/plugins/server.mdx`.
- **Hooks (server plugins):** session `fork`, prompt admission (transform only, no typed reject), model request / provider options / model resolve / native HTTP / WebSocket / retry policy, `permission.evaluate` (**can change effect to allow/ask/deny**, but a configured `deny` is final and skips the hook), `shell.create.before` (mutate command/cwd/env/timeout), `tool.execute.before` (inspect/replace input) and `execute.after` (rewrite result). Blocking of a tool call is done through `permission.evaluate`, not the tool hook. `build/plugins/server.mdx` lines ~1403-1963.
- **Skills:** `.opencode/skills/` auto-discovery, URLs allowed; `skill` tool loads on demand. `skills.mdx`.
- **Commands:** markdown/JSON commands, can run as background subagent. `commands.mdx`.
- **Maturity:** stable, but V1 plugins do not run in V2 (breaking).

### 5. Permission and approval model
- **What/how:** Ordered `permissions` array of `{action, resource, effect}`; last match wins; unmatched = `ask`. Multi-resource ops: any deny denies, else any ask asks. Shell commands are parsed by a built-in scanner (bash/zsh/sh/PowerShell) into subcommands, each checked; unanalyzable commands (`eval`) fail if any shell deny exists, else need whole-command approval. Admin `policies` outrank user settings (system/MDM config).
- **Defaults (important):** base policy is `* → allow`, with only `.env`/`.env.*` reads set to `ask`. `external_directory` is **allowed by default in V2** (V1 asked). So the default `build` agent runs shell and edits without prompting.
- **Headless:** `opencode run --auto` auto-approves anything not explicitly denied.
- **Where:** `permissions.mdx`, `policies.mdx`, `packages/core/src/permission/`, `packages/core/src/plugin/agent.ts:90`.
- **Requested:** LLM classifier "auto mode" #37564 (56); the `permission.evaluate` hook docs show exactly that pattern as a plugin.
- **Maturity:** stable.

### 6. Sandbox and isolation
- **None at OS level.** Docs: "`shell` runs with the host user's filesystem, process, and network authority" (`permissions.mdx`, `tools.mdx`). Code Mode's JS runtime has no FS/imports/timers but **does have `fetch`** (`tools.mdx`, Execute). Git worktrees (`worktree_create`/`list`/`remove` tools) give file-level separation, not isolation. Network: proxy/CA config only (`network.mdx`).
- **Maturity:** not built (no sandbox found in docs or `packages/core/src`; grep for "sandbox" hits only `policies.mdx` wording).

### 7. Checkpoint, undo, rewind, git
- **What/how:** Per model step, a git-based snapshot before and after; `/undo` stages rollback of conversation + files attributed to later steps and puts the prompt back in the composer; `/redo` cancels; "Revert" on an earlier message. Scope: tracked + non-ignored untracked files ≤2 MiB under the session's directory; no git side effects reverted; requires a git repo for file restore. Best-effort capture. Session fork exists (plugin `fork` hook). No auto-commit.
- **Where:** `snapshots.mdx`, `packages/core/src/snapshot.ts`, `packages/core/src/session/revert.ts`.
- **Requested:** revert/fork from an AI message, not only user message #8689 (27).
- **Maturity:** stable.

### 8. Headless and embedding API
- Client/server by design: CLI talks to a background **service** over local HTTP (`opencode service ...`), `opencode serve` exposes API + web (HTTP Basic auth), `opencode pair` makes one-time links, optionally via OpenTunnel to the internet. `opencode run` (`--format json` NDJSON, `--continue`, `--session`, `--standalone` for CI, `--auto`). `opencode api` raw calls. ACP agent (`opencode acp`, for Zed). Typed client `@opencode/client`; SDK and Effect SDK. Event stream (`session.compaction.*` etc.).
- **Where:** `cli/commands.mdx`, `cli/acp.mdx`, `cli/web.mdx`, `build/sdk/`, `build/client/`, `packages/server`, `packages/sdk`, `specs/v2/event-stream-architecture.md`.
- **Maturity:** stable, but V2 server API broke V1 integrations.

### 9. Model and provider flexibility
- Any AI SDK provider package (`aisdk:@ai-sdk/...`) plus models.dev catalog (bundled + fetched), custom OpenAI-compatible providers, model variants (`model#variant`) carrying provider body params, own "Zen"/"Go" gateway via OpenCode Console, GitHub Copilot, and a "Claude Agent" provider that drives a locally installed Claude Code with the user's Claude login (`claude-agent.mdx`, `noindex: true`, so likely experimental). `providers.mdx`, `models.mdx`, `packages/core/src/models-dev.ts`.
- **Maturity:** stable (Claude Agent: unverified maturity, appears hidden).

### 10. Verification loop
- **Formatters** after `edit`/`write`/`patch`: built-ins (Prettier, Biome, gofmt, Ruff...) **disabled by default** (`formatter: true`). `formatters.mdx`.
- **LSP diagnostics: removed in V2.** V1 fed LSP diagnostics back after edits; V2 docs say to "replace workflows that depend on those capabilities with the project's lint, typecheck, or compiler commands" (`migrate-v1.mdx`). No automatic test/lint loop; the model must call `shell` itself.
- **Maturity:** formatters stable/opt-in; diagnostics requested-not-built in V2 (#38528).

### 11. Multi-agent, parallel, background
- `subagent` tool: children **always run in the background**, parent gets `<subagent>` messages when the child idles; follow-ups by `sessionID`; depth 1 by default (`experimental.subagent_depth`). Background shell (`background: true`), background image generation, scheduled **automations** (`packages/core/src/automation.ts`, `tool/plugin/automation.ts`), "push" (experimental), worktree tools to move a session into a worktree.
- **Requested:** cap on parallel subagents #27110 (45).
- **Maturity:** subagents stable; automations/push experimental (unverified exact flag status for automations).

### 12. Cost, usage, telemetry, privacy
- `opencode stats` (usage statistics); Console workspace **budgets** cap monthly spend for Zen/Console usage only (`console/budgets.mdx`, `packages/core/src/usage-limits.ts`). No per-session local spend cap found (unverified).
- Telemetry: OTLP export of logs/traces **only if `OTEL_EXPORTER_OTLP_ENDPOINT` is set** (`troubleshooting.mdx`, `packages/cli/src/index.ts:166`). No product analytics SDK found by grep (posthog/analytics: none in `packages/core/src`, `packages/cli/src`) — absence verified only by grep.
- Outbound: models.dev catalog, `opencode.ai/console`, MCP OAuth client metadata hosted on opencode.ai.
- Share links: V1 had `/share`; V2 docs do not document it (status unverified).

### 13. User feedback (most-reacted open issues, 2026-12-04)
| # | Reactions | Theme |
|---|---|---|
| #11176 | 182 | Official VS Code extension |
| #10884 | 64 | MCP Apps in desktop |
| #38528 | 58 | V2: port LSP and formatter services |
| #37564 | 56 | "Auto mode" LLM-classifier permission approval |
| #48882 | 47 (46 comments) | Restore legacy UI with persistent sidebar |
| #27110 | 45 | Limit max parallel subagents |
| #10448 | 45 | Zen balance API |
| #13626 | 44 | Auto-sync projects in web UI |
| #43039 | 43 | `opencode2 serve` no-password flag |
| #59387 | 43 (437 comments) | Free-tier problems megathread |
| #45278 | 37 | Payment declined |
| #15988 | 29 | "Retry now" to skip rate-limit countdown |
| #8689 | 27 | Revert/fork from AI message |

Recurring complaints: **V2 regressions and churn** (LSP gone, UI changes, breaking plugin/server API), **billing/free-tier friction** on the hosted Zen/Go service (#59387, #45278, #10448), IDE integration gap, and runaway parallelism of subagents.

### Essence (worth borrowing)
1. **Ordered allow/ask/deny rules on (action, resource) with a shell parser** that checks each extracted subcommand and fails closed on unanalyzable commands when a deny exists (`permissions.mdx` Scanner). Plus admin `policies` that user config cannot override.
2. **Per-step git snapshots with attributed paths and staged undo/redo** that restores files and puts the prompt back for editing (`snapshots.mdx`). Undo is cheap, precise and reversible itself.
3. **Server-first architecture**: one background service, many clients (TUI, web, desktop, ACP, typed client), with a **`permission.evaluate` hook** that lets a plugin escalate or downgrade decisions (e.g. an LLM reviewer), while configured denies stay final.

### Dross (weak or dangerous)
1. **Permissive defaults**: base policy `* → allow`, and V2 silently flipped `external_directory` from ask to allow (`migrate-v1.mdx` warning). With no sandbox, the default agent can run any shell command and edit outside the project without a prompt.
2. **Rewrite that removed a core verification feature**: LSP diagnostics and LSP tools are gone in V2 while the config is "accepted and preserved" (silently inert), see #38528.
3. **Breaking churn**: V1 plugins and server integrations do not run in V2; network exposure via `serve --hostname 0.0.0.0` / `pair` through OpenTunnel relies on HTTP Basic auth, and users are asking for a no-password flag (#43039) — an easy foot-gun.

---

## 2. Aider (dormant since 2026-05-22)

### 1. Agent loop and planning
- **What/how:** Not a tool-calling agent loop. Each user turn sends chat files + repo map; the model replies with edit blocks in text; Aider parses/applies them, then auto-lints/tests and "reflects" errors back, up to `max_reflections = 3` (`aider/coders/base_coder.py:101, 933-944`). Chat modes: `code`, `ask`, `architect` (planner model → editor model), `context` (find relevant files), `help` (`aider/coders/*_coder.py`, `commands.py: cmd_ask, cmd_architect, cmd_context`).
- No todo list, no subagents. Planning = architect mode.
- **Maturity:** stable. Agentic tool loop requested: #3362 "Inspiration from Claude Code" (58), #2672 function calls (45).

### 2. Edit tool format
- **Richest per-model edit-format system of the three.** Formats: `whole`, `diff` (SEARCH/REPLACE blocks), `diff-fenced`, `udiff`, `udiff-simple`, `patch` (Codex-style), function-call variants, and `editor-*` formats for architect's editor model. Per-model defaults in `aider/resources/model-settings.yml` (471 `edit_format` lines). `--edit-format`, `--editor-edit-format` override.
- **Where:** `aider/coders/` (`editblock_coder.py`, `udiff_coder.py`, `patch_coder.py`, `wholefile_coder.py`, `search_replace.py`), `aider/website/docs/unified-diffs.md`, `aider/args.py:164,200`.
- **Maturity:** stable.

### 3. Context management
- **Repo map:** tree-sitter tag extraction (`aider/queries/`) → symbol reference graph → personalized PageRank, rendered to fit `--map-tokens` (`aider/repomap.py:365-529`). Strong, cheap retrieval with no embeddings.
- **History:** older messages summarized by a weak model when over `--max-chat-history-tokens` (`aider/history.py: ChatSummary`, wired in `aider/main.py:949`).
- **Explicit file set:** user `/add`s editable files and `--read` read-only files; Aider asks to add files the model mentions.
- **Memory files:** no automatic AGENTS.md/CLAUDE.md loading (grep found none); conventions via `--read CONVENTIONS.md` or config. Cursor-rules equivalent requested #3303 (37).
- **LSP:** none.
- **Maturity:** stable.

### 4. Extensibility
- **No MCP** (grep: none in `aider/*.py`). Top requests: #3314 (244), #2525 (139), #4506 (27).
- No plugin system, no skills, no hooks. Extension points: `--lint-cmd`, `--test-cmd`, YAML config, `.aider.model.settings.yml`, `/run`, and **watch mode** (`--watch-files`: `AI!`/`AI?` comments in any editor trigger edits/answers, `aider/watch.py:275-277`).
- **Maturity:** extensibility not built.

### 5. Permission and approval model
- No permission rules. Edits to files in the chat are **applied without per-edit confirmation** (requested: #649 "confirm each change", 41). Adding files, creating files, running suggested shell commands and adding output to chat are `confirm_ask` prompts.
- `--yes-always` auto-answers yes, **except** prompts marked `explicit_yes_required` (shell commands suggested by the model), which are auto-answered **no** (`aider/io.py` confirm_ask: `res = "n" if explicit_yes_required else "y"`; `base_coder.py:2459`).
- **Maturity:** stable, minimal.

### 6. Sandbox and isolation
- None. Shell commands run on host after explicit yes (`aider/run_cmd.py`). A Docker image is provided (`docker/`), user-managed. Network unrestricted.
- **Maturity:** not built.

### 7. Checkpoint, undo, git
- **Git-native:** every LLM edit is auto-committed with a generated message (`--auto-commits`, default True); dirty files are committed first (`--dirty-commits`, default True); attribution/co-authored-by trailers configurable. `/undo` reverts the last commit **only if Aider made it in this session**, refuses if files are dirty, if it is a merge, or if already pushed to origin (`aider/commands.py: raw_cmd_undo`). `/diff`, `/commit`, `/git`.
- **Dangerous default:** `--git-commit-verify` default **False**, so commits use `--no-verify` and **skip pre-commit hooks** (`aider/args.py:492-495`, `aider/repo.py:279`).
- **Maturity:** stable.

### 8. Headless and embedding API
- `--message`/`--message-file` one-shot, `--yes-always`, `--test` (run tests, fix, exit), `--lint`. Python scripting via `Coder.create(...)` but "not officially supported or documented" (`aider/website/docs/scripting.md:99`). No server, protocol, event stream, or session fork; chat history restore via `--restore-chat-history` from markdown file; `/save` `/load` command sets.
- **Maturity:** CLI stable; API unofficial.

### 9. Model and provider flexibility
- Any LiteLLM provider (`requirements.txt`), per-model settings and metadata (`aider/resources/model-settings.yml`, `model-metadata.json`), OpenRouter, local models, `--copy-paste` mode for web-chat UIs, reasoning effort / thinking tokens commands. Weakness: model list is now stale (open #4063 "Add claude 4"; last commit adds Opus 4.5). Copilot provider request #2227 (119, 215 comments).
- **Maturity:** stable but unmaintained.

### 10. Verification loop
- **Best built-in loop of the three:** after edits, `--auto-lint` (default **on**) runs per-language `--lint-cmd` or built-in lint (Python compile + flake8 fatal subset, tree-sitter syntax check with context, `aider/linter.py`); `--auto-test` (default off) runs `--test-cmd`; failures become `reflected_message` and loop up to 3 times (`base_coder.py:1599-1622`).
- **Maturity:** stable.

### 11. Multi-agent, parallel, background
- None beyond architect→editor two-model pipeline. No parallel or background tasks.
- **Maturity:** not built.

### 12. Cost, usage, telemetry, privacy
- Token/cost report per message and session (`/tokens`). No spend cap (unverified via grep; none found in args).
- **Analytics:** PostHog; `--analytics` default None → only ~10% of users (UUID bucket, `PERCENT = 10`) are **asked** to opt in (`aider/analytics.py:15, 119-135`); `--analytics-disable` permanent; custom PostHog host/key; local `--analytics-log`.
- **Maturity:** stable.

### 13. User feedback (most-reacted open issues)
| # | Reactions | Theme |
|---|---|---|
| #3314 | 244 | MCP support |
| #2525 | 139 | MCP support (dup) |
| #2227 | 119 (215 comments) | GitHub Copilot as provider |
| #216 | 80 | XDG config location |
| #4063 | 62 | Add Claude 4 |
| #1913 | 62 | Emacs integration |
| #3362 | 58 | "Inspiration from Claude Code" (agentic loop) |
| #68 | 56 | VS Code extension |
| #2672 | 45 | Tool/function calling |
| #649 | 41 | Confirm each change before applying |
| #483 | 40 | PyCharm |

Recurring complaints: **no MCP / no tool-calling agent loop** (≈ 500 reactions combined), **IDE integration**, **stale models and maintenance** (2,021 open issues, no push for 6+ months).

### Essence
1. **Repo map via tree-sitter + PageRank** (`aider/repomap.py`): cheap, deterministic, token-budgeted whole-repo awareness without embeddings.
2. **Per-model edit formats chosen by benchmark** (`model-settings.yml`, `benchmark/`, leaderboards docs): the harness adapts the edit grammar to the model rather than forcing one.
3. **Built-in lint/test reflection loop with a hard cap** (auto-lint on by default, tree-sitter syntax checks for any language, 3 reflections max), and **commit-per-edit with safe `/undo`** that refuses when dirty/pushed.

### Dross
1. **`--no-verify` by default** (`--git-commit-verify` False): auto-commits bypass the repo's pre-commit hooks, silently skipping project checks and secret scanners.
2. **Auto-commit + dirty-commit by default**: Aider commits the user's pre-existing uncommitted work under its own commit, polluting history; `/undo` only works for Aider's own last commit.
3. **Edits applied with no approval step and no sandbox**, and the project is unmaintained: no MCP, no tool-calling, stale model list; 10% sampled opt-in analytics is fine but the code base is frozen.

---

## 3. Pi (earendil-works/pi, formerly badlogic/pi-mono)

### 1. Agent loop and planning
- **What/how:** Minimal tool-calling loop: request → stream → run tool calls (parallel by default, preflighted sequentially) → next turn until no tools. Steering messages enter after the current turn; follow-ups after the run (`docs/how-pi-works.md`, `packages/agent/src/agent-loop.ts`).
- **No built-in plan mode, todos or subagents, by design** ("skips features like sub-agents and plan mode", `README.md`). Provided as **example extensions**: `examples/extensions/plan-mode/`, `todo.ts`, `subagent/`. A separate experimental `packages/durable` has child tasks/subagents/task graph.
- **Maturity:** loop stable; plan/todo/subagent = examples only (not core); durable experimental ("API changes without notice", `packages/durable/README.md`).

### 2. Edit tool format
- `edit` tool: `{path, edits: [{oldText, newText}]}`; multiple disjoint replacements per call, each matched against the **original** file (not incrementally), unique and non-overlapping; tolerant input repair for models that send `edits` as a JSON string or a single object (comment names Opus 4.6, GLM-5.1); LF/CRLF normalization and fuzzy match via NFKC normalization (`packages/coding-agent/src/core/tools/edit.ts`, `edit-diff.ts:71-80`). `write` for whole files. One format for all models.
- **Maturity:** stable.

### 3. Context management
- **Sessions are JSONL trees**; context = active branch. **Compaction** when `contextTokens > window − reserveTokens` (16,384 default), keeps ~20k recent tokens, iterative structured summary with cumulative file-operation tracking, tool results truncated to 2,000 chars in the summary request; compact-and-retry on overflow; **branch summarization** when navigating `/tree`. Originals stay in the file (`docs/compaction.md`, `src/core/compaction/`).
- Memory files: `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md` (load even without project trust; `--no-context-files` style flag disables, `docs/cli.md:219`), `.pi/SYSTEM.md` / `APPEND_SYSTEM.md`.
- Skills loaded on demand; `codemode` and `tool-search` built-in extensions keep tool catalogs out of context (`docs/codemode.md`).
- No repo map, no LSP (grep for LSP in docs: none).
- **Maturity:** stable. Requested: configurable compaction model/thinking #7553; past bugs #6879, #6768.

### 4. Extensibility
- **Extensions** (TypeScript, in-process) are the core design: ~40 events including `project_trust`, `session_before_compact/fork/switch/tree`, `before_agent_start`, `turn_*`, `message_*`, `context` / `context_with_system` (rewrite context), `before_provider_request/headers`, `after_provider_response`, `tool_call` (**can block**: `{block, reason, terminate}`, and can mutate input in place, no re-validation), `tool_result`, `user_bash`, `input`. Extensions register tools, commands, shortcuts, providers, renderers and TUI (`docs/extensions.md`, ~3,400 lines; `examples/extensions/` ~70 examples incl. `permission-gate.ts`, `protected-paths.ts`, `git-checkpoint.ts`).
- **Pi packages** via npm/git bundle extensions, skills, prompts, themes (`docs/packages.md`).
- **MCP:** built-in extension `builtin:mcp` (stdio + streamable HTTP, OAuth, per-server `exposure` = direct / codemode / deferred), first in CHANGELOG 0.99.0 (2026-09-29) (`docs/mcp.md`). Stateless MCP spec requested #10416.
- **Skills** (`docs/skills.md`), prompt templates, `.agents/skills`.
- **Maturity:** extensions stable; MCP recent.

### 5. Permission and approval model
- **None built in.** "Pi does not include a built-in permission system" and "does not ask for approval before every tool call" (`README.md`, `docs/security.md`). Users add gates through `tool_call` extensions (examples: `permission-gate.ts`, `confirm-destructive.ts`, `protected-paths.ts`).
- **Project trust** (default `ask`) gates loading of project `.pi/` settings, MCP, extensions, skills; but context files still load and trust does not limit tools. Known gap documented: `sessionDir` is read before trust resolves (`docs/security.md`). Saved in `~/.pi/agent/trust.json`; `--approve/--no-approve` for headless.
- **Maturity:** trust stable; permissions deliberately not built.

### 6. Sandbox and isolation
- None built in; documented patterns (`docs/containerization.md`): plain Docker (whole process), Docker Sandboxes (credential proxy), NVIDIA OpenShell (policy sandbox), **Gondolin** extension that routes built-in tools and `!` commands into a local QEMU micro-VM while Pi and credentials stay on host (other extension tools still run on host). `codemode` scripts run in a QuickJS sandbox with no FS/network/timers (only via tools) (`docs/codemode.md`).
- **Maturity:** external/opt-in; Gondolin route is an example extension.

### 7. Checkpoint, undo, git
- **Conversation** rewind/branching is first class: `/tree` (branch in same file), `/fork` (new session from earlier user message), `/clone`; `--fork` on CLI (`docs/sessions.md`).
- **Files are not restored** by the core; `examples/extensions/git-checkpoint.ts` creates git-stash checkpoints per turn so `/fork` can restore code; `auto-commit-on-exit.ts`, `dirty-repo-guard.ts` likewise examples.
- **Maturity:** conversation tree stable; file checkpoints example-only.

### 8. Headless and embedding API
- Modes: interactive, `--print`, `--mode json` (JSONL event stream), `--mode rpc` (JSONL commands/responses/events on stdin/stdout, with extension-UI forwarding), TypeScript **SDK** `createAgentSession()` in process; `RpcClient` (`docs/rpc.md`, `docs/rpc-commands.md`, `docs/json.md`, `docs/sdk.md`). Resume `--continue`/`--resume`/`--session`, fork, ephemeral `--no-session`. Layered libraries `pi-ai` (unified LLM API) and `pi-agent-core` usable standalone; OpenClaw cited as real integration.
- **Maturity:** stable.

### 9. Model and provider flexibility
- `packages/ai` supports ~30+ providers (Anthropic, OpenAI, Google, Vertex, Bedrock, Azure, Copilot, DeepSeek, Groq, Mistral, Kimi, MiniMax, Cloudflare, HF, Fireworks...; `packages/ai/src/providers/`), subscriptions via `/login` (ChatGPT/Codex, Anthropic, etc., `docs/subscriptions.md`), custom providers by extension, llama.cpp built-in, "virtual models", mid-session model switching with cross-provider context handoff; remote model catalog from pi.dev.
- Open feedback is dominated by provider reliability (#4945 openai-codex, #10019 Anthropic subscription hangs, #8643 Bedrock, #11021 context size).
- **Maturity:** stable.

### 10. Verification loop
- **None built in**: no linter/test runner/diagnostics after edits (no LSP found). `diagnostics.ts` is resource-loading diagnostics, not code. Users rely on the model calling `bash`, or write an extension on `tool_result`/`agent_before_settle`.
- **Maturity:** not built (by design).

### 11. Multi-agent, parallel, background
- Core: parallel tool execution within a turn; no subagents (example extension `subagent/` spawns separate `pi` processes). `packages/durable` (experimental) adds child tasks, task graph, crash-safe resume. Slack/chat automation in separate repo `earendil-works/pi-chat`.
- **Maturity:** example/experimental.

### 12. Cost, usage, telemetry, privacy
- Footer shows context usage and accumulated cost; `/session` shows tokens and cost; codemode sub-model costs counted (`docs/usage.md`, CHANGELOG 0.99.0). No spend cap found (unverified).
- `enableAnalytics` default **false** (opt-in, only used by experimental first-run, `docs/settings.md:174`); `pi-telemetry` package is a vendor-neutral contract with no exporter (`packages/telemetry/README.md`). Startup calls to pi.dev for version check and model catalog; `PI_OFFLINE` disables both (`docs/environment-variables.md:84`).
- Privacy note: README actively encourages publishing OSS sessions to Hugging Face (`pi-share-hf`); `security.md` warns sessions can contain credentials.
- **Maturity:** stable.

### 13. User feedback
Most-reacted **open** (biased by auto-close):
| # | Reactions | Theme |
|---|---|---|
| #4945 | 35 (87 comments) | openai-codex connection reliability |
| #7730 | 16 | High CPU on macOS in long sessions |
| #11021 | 16 | ChatGPT sign-in context size wrong |
| #5363 | 16 | Bedrock Mantle provider |
| #8643 | 11 | Bedrock image in tool results |
| #6665 | 9 | TUI pins a core while streaming |
| #10416 | 9 | Stateless MCP |
| #7553 | 7 | Configurable compaction model |

All-time (incl. closed): #2870 XDG dirs (102), #534 config folder on Linux (52), #3357 official local-LLM provider (47), #6879 auto-compaction never triggering (21), #4609 "Rewrite pi in Rust" (19).

Recurring complaints: **provider/subscription reliability**, **TUI performance** (CPU), **compaction edge cases**, config location; plus the gatekeeping itself (auto-close policy, "Issues submitted Friday through Sunday are not guaranteed to be reviewed", `CONTRIBUTING.md`).

### Essence
1. **Session as an append-only JSONL tree** with branch navigation, fork/clone, and compaction/branch summaries stored as entries (originals never deleted) — gives rewind, A/B exploration and auditability for free (`docs/session-format.md`, `docs/compaction.md`).
2. **Minimal core + a very large, blocking event API** (`tool_call` block/mutate, `context` rewrite, provider request hooks), so plan mode, permissions, subagents, checkpoints are user-replaceable extensions rather than hardcoded policy.
3. **Layered, reusable stack and four integration surfaces** (pi-ai → agent-core → coding-agent; interactive / print / JSONL events / RPC / SDK) plus **codemode** in a QuickJS sandbox to keep large tool catalogs and intermediate results out of the context window.

### Dross
1. **No permission system and no sandbox by default**: tools run immediately with the user's authority; `tool_call` mutations are not re-validated; safety is entirely the user's job (`docs/security.md`). Context files load even in untrusted folders.
2. **No verification and no file checkpoints in core**: no lint/test/diagnostics loop and conversation rewind does not restore files unless the user installs an example extension.
3. **In-process extensions with full privileges** from npm/git packages (supply chain), combined with an auto-close contribution gate that hides demand signals.

---

## Cross-harness notes
- Verification: Aider (lint/test reflection, default lint on) > OpenCode V2 (formatter only, LSP removed) > Pi (none).
- Undo: OpenCode (per-step git snapshot, staged undo/redo) and Aider (commit per edit, guarded `/undo`) restore files; Pi only rewinds conversation.
- Permissions: OpenCode has the only real rule engine (but default allow-all); Aider has prompts; Pi has none.
- Sandbox: none of the three ships OS-level sandboxing on by default; Pi documents the most isolation options (Gondolin micro-VM, Docker Sandboxes, OpenShell).

## Unverified items
- OpenCode V2 share-link feature status; local per-session spend caps in any of the three; maturity flags of OpenCode automations/push and the hidden Claude Agent provider; exact date Pi's MCP became default (first CHANGELOG mention 0.99.0).
- No official websites were fetched; all doc claims come from docs inside the repos.
