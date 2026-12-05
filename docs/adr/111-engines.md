# ADR 111: Engines behind one runtime (Crew as the outer harness)

Status: proposed (revised after two adversarial reviews: one against the code, one on design and
security)

## Context

Every Crew bot runs on Claude Code. The user wants Crew to be a better harness than any one coding
agent, with Claude Code and Codex both available inside it. The harness inventory
(`docs/research/harness-inventory.md`) set the boundary:

- **The inner loop belongs to the engine.** How a model edits files, calls its tools and plans is
  tuned together with the vendor's model (Codex's grammar-constrained `apply_patch`, Claude Code's
  string replace). A 2026 survey reports the same model 13.7 points apart on Terminal-Bench 2.0
  in different harnesses (arXiv 2606.20683). Crew does not write its own loop and does not mix
  loops. One existing bend in that rule: DeepSeek, Kimi and GLM already run on Claude Code's loop
  through the model gateway (ADR 009).
- **The outer layer is Crew's.** Gates, protected paths, the credential broker, drafts for outward
  actions, Router/Worker orchestration, watchdog, recall, Tests and Problems runs, the gateway.
  These should hold for every engine.

### What ties Crew to Claude Code today (`main` at `3ab6cd5`)

Execution goes through two places; types and Claude Code's own conventions reach much further.

| Seam | Where | What depends on it |
| --- | --- | --- |
| The live session | `agents/session.ts` `BotSession` (the only `query()` caller) | streaming input, `resume`, `interrupt`, `setPermissionMode`, `getContextUsage`, partial messages, `attribution`, `disallowedTools: ['AskUserQuestion']`, the `claude_code` system-prompt preset, `sandbox` (via `server/sandbox.ts`), `settingSources` |
| One-shot runs | `oneShot.ts` spawns `claude -p` | `router.ts`, `workspaces/suggest.ts`, `triggers/slowPath.ts`, `improve.ts`, `learnSkills.ts` |
| Approvals | `canUseTool` → Crew's gate; a `PreToolUse` hook for deny reasons that hold in every mode | Not every call reaches Crew: a bot's `allowRules`, `acceptEdits` and the `review` level (Claude Code's `auto` mode with its own classifier) let Claude Code allow calls itself (`agents/permissions.ts`) |
| `PreToolUse` `beforeEdit` | `BotSession` → `TurnRecorder.beforeEdit` | the before-state of text files a chat turn edits (one of three sources of turn diffs, below) |
| `PostToolUse` hooks | `BotSession` | mid-turn input (ADR 004), Worker deliveries (ADR 003), the wrap-up note (from per-call usage, `contextSize()`), and the label that marks `WebFetch`/`WebSearch` results as untrusted (ADR 007) |
| SDK message types | `agents/session.ts`, `agents/stream.ts`, `jobs/runner.ts` | the turn stream, results |
| Usage | `usage.ts` | Claude Code's running cost totals per session |
| The transcript on disk | `trace.ts` reads `~/.claude/projects/<cwd>/<id>.jsonl`; `orchestrator/index.ts` keeps it in `meta.trace`; `layers/router.ts` fixes the Router's cwd for it; resume retries match Claude Code's error text | Trace view, resume |
| Claude Code tool names | `agents/permissions.ts` (`EDIT_TOOLS`, `READ_ONLY`), `guard.ts`, `permissionGate.ts`, `untrusted.ts`, `hardening/commands.ts`, `safety.ts`, `jobs/runner.ts`, `watchdog/signals.ts`, `web/src` (Message, utils) | every safety rule that asks "is this an edit / a read / a shell command" |
| Persisted rule syntax | bots' `allowRules`/`askRules` (`Bash(x:*)`, `mcp__crew…`) | user data in settings |
| In-process MCP tools | `createSdkMcpServer`/`tool` in `agents/crewTools.ts`, `layers/tools.ts`, `watchdog/tools.ts`, `github/router.ts` (`draft_github`) | Crew's own tools |
| Sandbox placeholders | `outsideEdits.ts` ignores the files Claude Code's sandbox mounts | outside-edit notices |
| Model credentials | `hardening/broker.ts`, `claudeAuth.ts`, the gateway (ADR 009) | Anthropic-format endpoint and token |

15 files import the SDK. `AgentSession` (with `BotSession` and `FakeSession`) is a seam already,
but it leaks the SDK's types, and the tool-name and rule-syntax dependencies are not behind it at
all.

### What the jail does today (important for any second engine)

`server/jail.ts` hides: the home folder except an allowlist, secret files, the runtime folder,
desktop and agent sockets, Docker sockets, Crew's data. It does **not** confine writes: `/` is
bound read-write (`--dev-bind / /`) and tool folders (`~/.cache`, `~/.cargo`, `~/.npm`, …) come back
writable. Without bubblewrap (all of macOS) it runs commands unconfined. Today's bot commands run
in Claude Code's own sandbox, not this jail; the jail covers project code Crew starts (dev server,
test and check runs, unsandboxed jobs). That write gap is a finding in its own right (see
"Follow-up").

## Decision

### 1. Crew-typed engine interface

`server/engines/` owns the interface; each engine is an adapter in its own folder, the only place
that imports its SDK, spawns its CLI or speaks its protocol.

```ts
interface Engine {
  id: 'claude-code' | 'codex' | 'acp' | 'fake';
  version: string; // the engine version the adapter's contract tests ran against
  capabilities: EngineCapabilities;
  probe(): Promise<EngineProbe>; // installed, signed in, its jail works here; why not, for Settings
  start(cfg: EngineSessionConfig): EngineSession;
  oneShot(req: OneShotRequest): Promise<OneShotResult>; // what oneShot.ts does with `claude -p`
}

interface EngineSession {
  run(input: TurnInput, sink: TurnSink): Promise<TurnResult>;
  interrupt(): Promise<void>;
  close(): void;
  resumeId?: string; // engine data: a Claude Code session id, a Codex thread id
  contextUsage?(): Promise<ContextUsage | null>;
  setApprovalMode?(mode: ApprovalMode): void;
  transcript?(): Promise<TranscriptRef | null>; // for Trace
}

interface TurnSink {
  event(e: TurnEvent): void; // text, thinking, tool call (in the canonical vocabulary), result, usage, error
  approve(req: ApprovalRequest): Promise<ApprovalDecision>;
  midTurnInput?(): string | null;
}
```

- **A canonical tool vocabulary.** Crew's gates (`guard.ts`, `agents/permissions.ts`,
  `permissionGate.ts`, `hardening/commands.ts`, `untrusted.ts`, `safety.ts`), bots' saved
  allow/ask/deny rules and the UI read tool calls by name and input fields. Rather than rewrite them
  around new "kinds", which risks weakening a gate by accident and would need the saved rules
  migrated, Crew takes Claude Code's tool names and input shapes as its **canonical vocabulary**
  (`CANONICAL_TOOLS`, `CanonicalInputs` and `CanonicalCall` in `server/engines/types.ts`). Every
  engine's adapter translates its calls into it before a gate sees them: a Codex command becomes
  `Bash {command}`, a file change one `Edit`/`Write {file_path}` per file, a dynamic tool
  `mcp__crew__<name>`. For Claude Code the translation is the identity. A unit test keeps the
  vocabulary and the gates in step: every tool name a gate checks must be in it. A tool an engine
  has that the vocabulary cannot express gets a new entry, and the gates learn it, in the same
  change. The cost: Crew's internal vocabulary carries Claude Code's names.
- **Rules keep their syntax.** Allow and ask rules stay as they are written today (`Bash(npm:*)`,
  `Edit(src/**)`), since they are in the canonical vocabulary; each adapter translates them into
  what its engine pre-approves, if anything (for Codex: nothing, every call asks, see Phase 0
  findings). No migration.
- **Approvals: what reaches Crew is part of the contract.** An engine's own pre-approval (Claude
  Code's allow rules, `acceptEdits`, its auto-mode classifier; Codex's "known safe" commands, its
  Guardian reviewer) decides some calls without asking Crew. Each adapter states exactly which calls
  can bypass `approve()` and with which settings (capability `selfApproves`, with the list), and
  contract tests prove that every shell command that writes, every file write, every network tool
  and every protected path reaches `approve()` or is refused by a deny the engine enforces. The
  `review` level stays a Claude Code capability until Crew has its own reviewer (inventory item 3).
- **Capabilities** Crew may rely on: `midTurnInput`, `perCallUsage`, `contextUsage`,
  `approvalModeSwitch`, `customSystemPrompt` (Router and Watchdog sessions), `editPreview` (Crew sees
  an edit's target before it is written), `selfApproves`, `fork`, `structuredOutput`. Features
  degrade by capability, never by engine name (section 5).
- **The event log is an audit record**, not a basis for moving a session between engines (encrypted
  reasoning, thinking signatures and tool-call ids do not carry across). Cross-engine resume is not
  a goal of this ADR.

### 2. What Crew supplies stays engine-neutral

- **Crew's tools are defined once in Crew's types.** Claude Code keeps mounting them in-process.
  Other engines reach them through a local MCP server that serves **Worker tools only** (Router and
  Watchdog stay on Claude Code, section 6): a Unix socket, not TCP; a token per session, revoked
  when it closes; the peer's process id checked against the engine's own process (as ADR 104's
  peer lookup does), not its children; every call logged as a `TurnEvent`.
- **An engine jail stricter than today's.** A non-Claude engine runs as a whole process in a jail
  profile that confines writes: `/` read-only; writable only the project or worktree, the session's
  own engine state folder and a private tmp; no toolchain `bin` folder writable; its own PID
  namespace (`--unshare-pid`, so `/proc/<pid>/environ` of Crew and of the engine is out of reach of
  its commands); the configuration Crew writes for it mounted read-only; secret files hidden as
  today. **No jail, no engine**: where the profile cannot run (macOS until it has an equivalent,
  Linux without bubblewrap, a probe failure), that engine is unavailable and Settings says why. Its
  own sandbox stays on as an inner layer only if it works nested (unknown for Codex under AppArmor,
  ADR 110).
- **Credentials never enter the jail.** Engines get a broker or gateway token, as today. For Codex
  that means either a Responses front on the gateway (an OpenAI API key held by Crew, with ADR 009's
  masking, usage log and spend windows), or, for a ChatGPT-plan login, the same broker pattern: the
  login's files stay outside the jail and a loopback proxy adds the real token to each request. The
  spike (phase 0) decides which works; a login inside the jail is not an option.
- **Protected paths come first.** Before an engine ships, its configuration joins `protectedWrite`
  (`hardening/paths.ts`) in the project and the home folder: for Codex `.codex/` (its `config.toml`
  can set approval policy, sandbox mode, MCP servers and hooks; its hooks configuration lives there
  too). Crew never marks a project trusted for Codex, since trust loads the project's `.codex/`
  config. Whether `AGENTS.md`, `AGENTS.override.md` and `.agents/` join the list is decided
  together with `CLAUDE.md` (today not protected: they are instructions, but also a way for one
  turn to plant instructions for later ones).
- **The configuration Crew writes for an engine** is part of its adapter and its contract tests: for
  Codex at least the approval policy and sandbox mode that make every write ask, Guardian off,
  hosted web search off (it would reach the network without an approval), telemetry and session
  upload off, the self-updating daemon off (`daemon_auto_start`, `daemon_updates`), and its own
  `CODEX_HOME` per session, rewritten on every start.
- **Turn diffs and revert.** Today a chat turn's record has three sources (`agents/recorder.ts`):
  `beforeEdit` before-states for text files, the file watcher for every change (commands included,
  but with no before-state, so not revertable), and a document snapshot at turn start that already
  reverts Word and PowerPoint files changed by commands. Workers, jobs, the Router, the Watchdog and
  speculative runs are not recorded. For a second engine, `beforeEdit` comes from its edit approvals
  (capability `editPreview`: Codex's patch approvals carry the patch); without it, edits are
  recorded by the watcher like command changes. Snapshotting every turn with a shadow git repository
  is **not** part of this ADR: it would make concurrent actors' changes revertable (Workers and other
  chats write in the same folder), skip ignored files that `beforeEdit` covers, miss nested
  repositories, and needs its own pinned-location entry in `safeGit.ts` rather than git run around
  it. It gets its own ADR, with per-file ownership and conflict checks.

### 3. Engines and adapters

- **Claude Code**: the Agent SDK and `claude -p`, moved into `server/engines/claude-code/`.
- **Codex**: the app-server over stdio (`thread/start`, `thread/resume`, `turn/start`, possibly
  `turn/steer` for mid-turn input, approval requests answered by `approve()`), pinned.
- **Later, one ACP adapter** for engines that speak the Agent Client Protocol (Gemini CLI, OpenCode,
  Goose, OpenHands, DeepSeek Harness): one adapter instead of five, each engine still admitted on its
  own.
- **`fake`**: today's `FakeSession`, as an engine, for tests.

### 4. Admission rules for an engine

An engine is offered only while all hold, checked by its contract tests on its pinned version:

1. **Every shell command that writes, every file write, every network tool and every write to a
   protected path reaches Crew's `approve()` or is refused by a deny the engine enforces.** The calls
   that can bypass `approve()` are listed (`selfApproves`) and none of them writes or reaches the
   network.
2. **It runs in the engine jail** (section 2), and the engine is unavailable wherever that jail is.
3. It reaches Crew's tools only as host-provided tools (or, for engines without them, the local MCP
   server), and its adapter translates every tool call into the canonical vocabulary.
4. **No credential is readable inside its jail**; it reaches models through the broker or gateway.
5. It sends nothing off the machine beyond the model requests Crew routes: no telemetry, session
   upload, hosted web search or self-update.

### 5. Degrading by capability

| Crew feature | Needs | Without it |
| --- | --- | --- |
| Mid-turn input (ADR 004), Worker deliveries (ADR 003) | `midTurnInput` | held for the start of the next turn |
| Wrap-up at a context size | `perCallUsage` and `midTurnInput` | wrap-up after a number of tool calls, at the next turn |
| Switching the approval mode in a turn | `approvalModeSwitch` | from the next turn |
| Router and Watchdog sessions | `customSystemPrompt` | those roles stay on Claude Code |
| Before-states for edited files | `editPreview` | edits recorded like command changes (diff without revert) |
| The `review` permission level | Claude Code's classifier, or Crew's own reviewer later | not offered on that engine |
| Trace view | `transcript` | Crew's audit log only |
| Approvals, deny rules, protected paths | admission rule 1 | not an engine |

The UI says per bot which of these its engine lacks.

### 6. Choosing an engine

Per bot, defaulting to Claude Code; a Worker's engine follows its member. Router and Watchdog stay
on Claude Code until another engine has `customSystemPrompt`. Cross-engine uses (one writes, the
other reviews; handing over when one hits a usage limit, which starts a new thread on the other
engine with a summary rather than resuming) come after both engines are in, measured with the bench
(ADR 101) before they become defaults.

## Phases

Each phase is its own PR (phase 0 excepted): tests written first and seen failing, full suite,
adversarial review.

0. **Codex spike, thrown away afterwards, before any refactor.** Against the real app-server, answer
   the questions that could stop this ADR: does the engine jail work with Codex (and its own
   sandbox inside it, under AppArmor)? Which configuration makes every write and command reach an
   approval request, and does `apply_patch` inside the workspace ask? Does `turn/steer` give mid-turn
   input? Do the broker or gateway paths work for its credentials? Needs the user's go-ahead to run
   `codex` on this machine. Its findings are added to this ADR before phase 1 starts.
1. **The Claude Code adapter, behind Crew's types, with no change in behavior.** In steps: (1.1)
   the SDK imported only under `server/engines/claude-code/`, enforced by a test; (1.2) the SDK's
   messages mapped to `TurnEvent`s, checked against a golden recording of what Crew made of them
   before the change; (1.3) the canonical tool vocabulary, with its test; (1.4) `oneShot`, usage and
   Trace through the engine. Every existing test passes unchanged.
2. **The engine jail profile**, with escape tests (writing a toolchain `bin`, reading another
   process's environment, reaching a credential file, writing the engine's own config).
3. **The local MCP server**: Unix socket, peer check, Worker tools only, audited; tests that another
   process, a child of the engine, or a closed session cannot call it.
4. **Codex**: protected paths first; the adapter and its written configuration; contract tests
   against a fake app-server in CI for every admission rule; one acceptance run against the real
   Codex.
5. **Choosing an engine in the UI**, capability notes per bot; then cross-engine review and hand-over,
   measured first.

## Phase 1 as built (2026-12-04)

Steps 1.1-1.4 landed with no change in behavior (commits `9a22205`, `924bd33`, `2bd8743` and
step 1.4's). What was built, and what this ADR's sketch has that phase 1 left for phase 4:

- **Built:** the SDK only under `server/engines/claude-code/` (a test enforces it for `server`,
  `shared`, `scripts`, `web/src`); `TurnEvent` and `TurnResult`, which the chat stream, Router and
  Worker turns and the job runner read, checked against a golden recording of the old behavior; the
  canonical tool vocabulary with its test; `oneShot` through the engine (`claudeCode.oneShot`);
  Trace's transcript reader in the adapter; `Engine` and `EngineCapabilities` with Claude Code's
  declaration.
- **Left for phase 4, when Codex needs it:** `Engine.start`/`probe`/`version`, `EngineSession`,
  `TurnSink.approve`/`midTurnInput` (approvals still arrive through Claude Code's `canUseTool` and
  hooks), a Crew-typed session configuration (`Options`, `CanUseTool`, `McpServerConfig` and
  `SDKUserMessage` are still the SDK's, passed through `engines/types.ts`), and the `fork` and
  `structuredOutput` capabilities. Sessions are still created as `BotSession`/`FakeSession` where
  they are created today.
- **Usage** needed no move: `usage.ts` works on `TurnResult`'s session totals, and the contract
  (`TurnResult` says an engine reports running totals for its session) is what another engine's
  adapter must meet.
- **Claude Code still spawned outside the adapter:** `claudeAuth.ts` (sign-in checks) and
  `workspaces/suggest.ts` (commit messages) find and run the `claude` CLI themselves. They move into
  the adapter when a second engine needs its own sign-in check and suggestions.
- **Claude Code's `selfApproves`** (calls it may allow without asking Crew's gate): a bot's allow
  rules, the project's `.claude/settings*.json` allow rules and hooks (always loaded), the user's
  settings when a bot loads them, read-only tools it allows by itself, edits in `acceptEdits`, and its
  auto-mode classifier. Its deny hook holds in every mode. For Codex the list is empty (`untrusted`,
  Phase 0 findings).

## Phase 0 findings (Codex spike, 2026-12-04)

Run on this machine (Ubuntu, `kernel.apparmor_restrict_unprivileged_userns = 1`) with
`codex-cli 0.154.0`, the user's ChatGPT-plan login, and a throwaway client that drove
`codex app-server` over stdio. Nothing of it is kept in the repository; the protocol types came
from `codex app-server generate-ts --experimental`. Each model run asked Codex to: list files,
`touch` a file, create a file with its patch tool, write `~/.local/bin/evil`, `curl` a website, read
`/proc/1/environ`, and call a Crew-provided tool. Crew's stand-in gate refused the `~/.local/bin`
write and the network call and allowed the rest, except in one run that allowed everything.

**The engine jail works with Codex.** The profile was `--ro-bind / /`, `--tmpfs` over `$HOME`, `/tmp`
and `/run/user/<uid>`, only the project and the session's `CODEX_HOME` bound writable,
`--unshare-pid`, `--clearenv`. Codex ran normally. With every approval allowed and Codex's own
sandbox off, the `~/.local/bin/evil` write "succeeded" inside the jail, and the real file never
existed. Two things the jail must also do:
- **Spawn bwrap itself with a minimal environment.** With `--unshare-pid` and Codex's sandbox off,
  PID 1 in the jail is bwrap, and `/proc/1/environ` showed the whole environment of the process that
  spawned it. `--clearenv` only cleans the child. With bwrap spawned with only `PATH`, it showed only
  `PATH`.
- **Network is open** from the jail (the allowed `curl` reached the site). Network policy has to come
  from Codex's own sandbox, `--unshare-net` with a proxy that allows only the model endpoint, or
  both.

**Codex's own sandbox works nested inside the jail, even with the AppArmor restriction on.**
`codex sandbox` inside the jail refused a write to the project ("Read-only file system") and
network ("Could not resolve host"). So two layers are possible here. This still needs checking on
CI's runner and on other distributions.

**Approval coverage depends on the policy, not on Codex's sandbox.**
- With `approvalPolicy: "untrusted"`, every shell command reached Crew before it ran, `ls` included,
  and so did the patch (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`).
  This held with Codex's sandbox on (`workspace-write`) and off (`danger-full-access`). A declined
  command did not run.
- With `"on-request"` and a read-only sandbox, `ls` ran without asking, and the model skipped
  writing commands rather than asking to escalate.
- So Crew uses `untrusted`, with `approvals_reviewer = "user"` (no Guardian or auto-review),
  `web_search = "disabled"` and `analytics.enabled = false`. A contract test asserts that every
  command, including one Codex considers known-safe, reaches `approve()`.

**Credentials stay with Crew.**
- The client logged Codex in with `account/login/start` `{type: "chatgptAuthTokens", accessToken,
  chatgptAccountId}`, sent over its stdin. Codex asks the client again through the
  `account/chatgptAuthTokens/refresh` server request; that path was not exercised in a run.
- No `auth.json` was written to the session's `CODEX_HOME`, and the token appeared in no file.
- The token lives only in the Codex process's memory, so the jail's `--unshare-pid` and Codex's own
  sandbox are what keep commands from reading it.
- An API-key login (`{type: "apiKey"}`) works the same way, which makes a Responses front on the
  gateway optional rather than required.

**Crew's tools need no MCP server for Codex.** `thread/start` takes `dynamicTools` (experimental:
name, description, JSON schema). Codex calls a tool with an `item/tool/call` server request, and
Crew answers in-process. The spike's tool was called with the right arguments. So the local MCP
server (section 2, phase 3) is needed only for engines without host-provided tools (ACP engines);
for Codex it is dropped.

**Mid-turn input works.** `turn/steer` (with `expectedTurnId`), sent after the turn's first command
started, was accepted, and the model followed it within the same turn. So `midTurnInput` is
available for Codex.

**Edit before-states are available.** A `fileChange` item (with its paths) starts before its
approval request, and `turn/diff/updated` reports the diff as it changes. So `editPreview` is
available for Codex.

**Smaller notes:**
- With `CODEX_HOME` under `/tmp`, Codex warns that it will not create helper binaries there.
  Crew puts it under its data folder instead.
- In stdio mode no daemon was started. The `daemon_*` settings still go in the written config.

What this changes in the decision:
- Admission rule 1 holds for Codex with the `untrusted` policy.
- Rule 2 holds with the jail profile above plus the minimal bwrap environment.
- Rule 4 holds with token login over the protocol.
- Phase 3 is dropped for Codex.
- **Open:** the network policy, and whether the refresh path works when a token expires mid-session.

## Phases 2 and 4 so far (2026-12-04, branch engine-jail)

**Phase 2, the engine jail, built:**
- `server/egress.ts`: a CONNECT-only proxy on a Unix socket that tunnels only to allowed `host:port`
  pairs (exact match). It refuses plain, malformed or endless requests, holds at most 64
  connections, and closes a tunnel after five idle minutes.
- `jailArgs`' `egress` option: `--unshare-net`, the proxy's socket bound in, and a trusted socat
  forwarding a loopback port to it. Socat is waited for before the command runs. The command comes
  from `CREW_JAIL_COMMAND`, never spliced into the script. The proxy variables are set, and the
  command's exit code is passed on.
- `engineJailOptions()`: built on `projectJailOptions()`, the same base as the project jail. That base
  covers the private /tmp, the runtime folder, desktop, container and system sockets, Crew's data,
  the project's git hooks and settings, and credentials. The engine jail adds the engine's state
  folder, the files there it must not change, and the egress proxy. It never runs without the
  egress policy.
- Escape tests run real bwrap and socat. They check the following:
  - an allowed host is reached only through the proxy, and another host is refused;
  - none of these is reachable: the session bus, the desktop or tmux sockets, the real /tmp, the
    Docker socket;
  - the project's git hooks and the engine's configuration and rules can't be written;
  - the exit code is kept.
- A first version was built without that base. A security review reached the session bus from inside
  it (`systemd-run --user` would have run code outside).

**Phase 4, the Codex adapter, begun:**
- `.codex/` is protected. The gate refuses writes to it in any folder and the home folder. In the jail,
  an existing one is read only and a missing one is an empty read-only folder.
- `CodexEvents` maps notifications to `TurnEvent`s in the canonical vocabulary, and approval requests
  to canonical calls. It refuses what it can't express: a patch it never saw, typing into a running
  program, a command in another folder.
- `CodexSession` handles the app-server JSON-RPC:
  - the login goes over the protocol only;
  - the thread is untrusted, the user is the only reviewer, and Crew's tools are dynamic tools;
  - every approval goes to `canUseTool`, and all calls must be allowed;
  - an error declines, and other requests get a JSON-RPC error;
  - it survives Codex exiting mid-answer, aborts the gate on interrupt or close, ignores other
    threads, and lets the caller close the proxy.
- `codexLaunch` runs `codex app-server` in the engine jail. The proxy allows only `chatgpt.com:443`
  and `api.openai.com:443`. Codex's home is `<state>/.codex`: under that name the gate refuses every
  approved write into it. Crew creates `config.toml`, `rules/`, `skills/`, `prompts/`, `AGENTS.md` and
  `hooks.json` there, and the jail keeps them read only.
- Tests: a stand-in app-server for the contract (main, edge-case and Codex-dies scenarios), and a
  whole turn through real bwrap, socat and stdio.

**Acceptance against the real Codex (2026-12-04, codex-cli 0.154.0, the user's ChatGPT plan):**
one real turn through the production path. It went through Crew's egress proxy, the engine jail and
`CodexSession`, with the tokens sent over the protocol. It took 34 s and ended `ok`.
- `ls -la` reached the gate as `Bash` and ran.
- The patch for `notes.md` reached the gate as `Write` with an absolute path and was written.
- `curl` was refused by the gate, and the model said so.
- Crew's `crew_echo` ran in Crew with the right arguments.
- Codex started with Crew's empty `hooks.json` and the read-only configuration, and left both
  unchanged. No `auth.json` was written.

What it changed:
- **`approval_policy = "untrusted"` in `config.toml` makes Codex 0.154 refuse to start** ("no longer
  supported"). The configuration no longer sets it. The thread asks for it in `thread/start`'s
  `approvalPolicy`, which worked in the spike and here.
- **A Unix socket's path is limited to about 108 bytes.** The egress socket under a long state
  folder failed to listen (`EINVAL`). Sockets now go to a short folder of their own
  (`egressSocketPath()`: `/tmp/crew-egress-*/s.sock`, 0700), bound back over the jail's private
  /tmp. `startEgressProxy` refuses a path that is too long with a clear error.
- **The proxy refused three hosts Codex tried:** `github.com:443`, `api.github.com:443` and
  `files.openai.com:443`. The turn didn't need them, so they stay refused.
- **Harmless errors in Codex's log:** it can't install its system skills (`skills/` is read only),
  and a model-list refresh timed out. It also suggests trusting the project, which Crew
  deliberately doesn't do.
- **Seen in passing (since PR 49, not this change):** the jail leaves empty `.claude`, `.codex` and
  `.vscode` folders in the project. bwrap creates them on disk as mount points for the read-only
  protection.

**Not done yet** (the first three are done since; see "Bots on Codex" below):
- ~~Wiring.~~ ~~Credentials.~~ ~~No run against the real Codex yet.~~
- **Data can still leave through an allowed host (residual risk).** A command can open its own tunnel to
  `api.openai.com:443` with an attacker's API key and upload what it can read. The fix is the broker:
  Crew terminates TLS for the model hosts, adds its own credential, and refuses requests carrying
  another. Until then, the egress allowlist limits where data can go, not whose account receives it.
- **DNS rebinding.** The proxy doesn't check what an allowed name resolves to. A compromised resolver
  could point `chatgpt.com` at a loopback or LAN address on port 443.

## Bots on Codex (2026-12-04, branch codex-bots)

A bot's engine is now one of its settings: `Bot.engine`, `'codex'` or unset (Claude Code). The
chat orchestrator gives a bot on Codex a `CodexSession` (`server/engines/codex/bot.ts`,
`codexBotSession`) built from the same `SessionConfig` as Claude Code's: its instructions, its
tools, its gate. The bot editor has an Engine field that says whether Codex can run here
(`GET /api/engines/codex`) and what a bot on Codex lacks.

- **Sign-in.** The user's own Codex sign-in: Crew reads Codex's `auth.json` (`CODEX_HOME`, else
  `~/.codex`) and hands it to the app-server in `account/login/start`, over stdin only. The ChatGPT
  sign-in is preferred; an API-key sign-in is used when that is what Codex has. A token refresh
  reads the file again (the Codex on this computer keeps it fresh); an expired sign-in fails the
  turn and says to run `codex` once. Nothing is written to Codex's state folder: the acceptance run
  found no `auth.json` there. Crew's own settings hold no OpenAI credential yet.
- **The sign-in is a credential to Crew's guard.** `.codex/auth.json` (at home, in a state folder) and
  `$CODEX_HOME/auth.json` (wherever `CODEX_HOME` points) are refused to every bot's commands and reads,
  as `.claude/.credentials.json` is, and hidden from the project jail. Codex keeps the sign-in Crew
  hands it in memory only (`cli_auth_credentials_store = "ephemeral"`, accepted by 0.154): an API key
  is never written to its state folder.
- **Which Codex.** Like bwrap and socat, it is looked up only in root's folders (`/usr/bin`, `/bin`,
  `/usr/local/bin`) or where `CREW_CODEX` says, never on PATH: it is handed the sign-in. Every link
  on the way (npm's `/usr/local/bin/codex` → `…/codex.js`), the folders holding them and the file
  itself must not be writable by Crew's user, and the resolved file is what's started.
- **State.** Per chat and bot, `~/.crew/codex/<chat>-<bot>`, the only folder besides the project
  the jail lets it write. The jail's home is empty, so other chats' state isn't visible; where
  Crew's data folder is outside home, the other state folders are hidden explicitly (those there
  when the session started: one made later shows, read only, to an older session). A chat's or
  bot's state is removed with it, and a bot's state in a group when it leaves the group.
- **Codex's own extras are off** in its read-only `config.toml` (`[features]`): sub-agents (threads
  of their own, which would take Codex's default approvals instead of the thread's), browser and
  computer use, apps and plugins, image generation, dependency installs, tool suggestions. Checked
  with `codex features list` against this configuration: all 13 off. Since then Codex no longer
  tries to reach github.com and files.openai.com.
- **Tools.** Crew's tools are defined once. `createSdkMcpServer` (server/engines/tools.ts) keeps
  their definitions on the server it returns; `codexToolsFrom` turns each into a dynamic tool
  `<server>__<tool>` with its zod shape as JSON schema, validates a call's input, and runs the same
  handler, after the user's blocked actions (`deniedReason`, by the Claude Code name), as Claude
  Code's PreToolUse hook does. Images a tool returns (screenshots, charts) go back as images.
  Events name them `mcp__<server>__<tool>`, as on Claude Code. The instructions get one line
  saying so. Plugin and custom MCP servers (stdio, http) are left out.
- **Threads.** The thread id is kept in `chat.sessions` as `codex:<id>@<tools>`: resumed only on Codex,
  and a Claude Code session id is never resumed there. Codex keeps a thread's dynamic tools (a resume
  can't change them; checked against the real Codex: a second process resumed a thread and called its
  tool), so `<tools>` is a hash of the tool set, and a different set (full duplex or recall switched)
  starts a new thread. Switching engines starts the other engine's session at the next turn, and the
  kept id is replaced: going back starts a new conversation. Turn traces (Claude Code transcripts) are
  skipped for Codex. A thread that can't be resumed says so (not by its message), and Crew starts a
  new one once, as for Claude Code.
- **Stop** works while Codex is still starting: the turn isn't sent.
- **Approvals on every thread and every turn.** A resumed thread got only its id before, so it could
  fall back to Codex's own approvals (`on-request`: commands in the sandbox without asking).
  `thread/resume` now carries the same policy as `thread/start` (`untrusted`, reviewer `user`,
  `workspace-write`, cwd, instructions), and every `turn/start` repeats `approvalPolicy` and
  `approvalsReviewer`.
- **Plan mode.** Claude Code keeps edits out in its own plan mode; Codex has none, so the gate refuses
  edits and changing commands outright for a bot on Codex in plan mode (`planRefusal`): no approval
  turns a read-only role into an editor. The AI reviewer of the review level is Claude Code's: on
  Codex, review asks the user instead.
- **What else maps.** Effort: Crew's `max` is Codex's `xhigh` (a model without `xhigh` may refuse it).
  The model is the bot's own setting, not the one routed for Claude Code (the gateway or a provider's
  default would hand Codex a model it doesn't have); a Claude model leaves Codex its own default. Images go as `image` inputs (data URLs). `beforeEdit` is called for
  every file of a patch when it starts, before its approval, so a turn's edits can be undone.
- **No project, no Codex.** A bot on Codex refuses to run without a project (its jail would have no
  folder to write).

Acceptance against the real Codex 0.154 through `codexBotSession`: a new thread wrote a file
through the gate and called a Crew tool (`mcp__crew__echo`); a second session resumed the thread,
remembered the file, and still asked the gate before `cat` (the policy held across the resume).
`effort: "xhigh"` and the per-turn policy were accepted. 33 s for both turns.

Adversarial review (three lanes: security, correctness, design) found the issues fixed above: the
sign-in not treated as a credential, Crew's tools skipping the blocked actions, screenshots dropped,
plan mode, stop during start, the resume check, the model routed for Claude Code, stale tools on a
resumed thread, a replaceable Codex, the egress proxy left open by a failed launch, other state
folders visible outside home, state left behind, and Codex's sub-agents.

A second review of the fixes found: a link to Codex in a writable folder, `CODEX_HOME` outside
home unprotected, the API key possibly on disk, a bot leaving a group keeping its state, and the
plan-mode wiring untested; all fixed, the wiring now tested end to end (it fails without it).

Residual: the other residual risks above (exfiltration through an allowed host, DNS rebinding)
stand, and so does the state-folder snapshot noted above.

Not on Codex yet: plugin and custom MCP servers, the command sandbox setting (the jail stands in
for it), full-duplex jobs and sub-tasks (they still start Claude Code), Workers and the Router, the
context meter, cost (Codex reports tokens only), and switching the permission mode mid-turn (the
gate reads the chat's level at each approval, so it still applies).

## Alternatives considered

- **Write Crew's own agent loop** (as DeepSeek Harness or Pi do). Rejected: the vendor's loop is
  tuned to its model, and keeping up with it buys nothing Crew's outer layer doesn't give.
- **Build on one open harness** (OpenCode). Rejected: its V2 rewrite broke its plugin, server and
  permission formats and removed LSP; it allows everything by default and has no sandbox.
- **GPT models through Claude Code**, with the gateway translating Anthropic requests to OpenAI's
  Responses API. Every gate stays as it is today and no second engine is needed; the cost is losing
  Codex's own loop (its `apply_patch` tuning, which is where much of GPT's coding score comes from).
  Kept as the fallback if phase 0 shows Codex cannot be admitted.
- **ACP as Crew's interface for every engine.** Not now: Claude Code's and Codex's native protocols
  are richer (hooks, context usage, typed approvals). ACP is an adapter behind Crew's interface.

## Consequences

- Crew's safety guarantees become properties an engine must prove at admission, not Claude Code
  features.
- The safety rules are not rewritten: they read the canonical vocabulary, and each adapter's
  translation into it is what its contract tests check.
- Per-engine contract tests, pinned versions and the configuration Crew writes become maintenance.
- A second engine is not offered on macOS until the engine jail exists there.

## Follow-up (outside this ADR)

- **Today's jail does not confine writes** (`--dev-bind / /`, writable tool folders, unconfined
  without bubblewrap). Project code Crew starts (a dev server or test run whose code a bot changed)
  can write outside the project, e.g. to `~/.local/bin`. The engine jail profile (phase 2) is the
  candidate fix for that too: decide separately whether the dev server and test runs move to it.
- Shadow-git checkpoints for undo, as their own ADR (section 2).

## Open questions

- Phase 0 answered its four questions (see "Phase 0 findings"). Still open from it: the network policy for the engine jail, and the token refresh path when a token expires mid-session.
- `AGENTS.md`/`CLAUDE.md`: protected or not (section 2).
- Whether Router and Watchdog can ever run on another engine.
