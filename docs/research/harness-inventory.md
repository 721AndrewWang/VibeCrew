# Harness inventory: what to take from the popular coding agents

Status: research, 2026-12-04. Input to the multi-engine runtime ADR (Crew as the outer harness;
Claude Code now, Codex next, as inner loops behind one engine interface).

The question: take what is best in the popular coding-agent harnesses and leave what is bad. The
answer has a boundary. The **inner loop** (how a model edits files, calls tools, plans) is co-tuned
with each vendor's model, so Crew keeps the vendor's own loop and never stitches loops together.
What Crew can take is **design and mechanism at its outer layer**: permissions, isolation,
verification, undo, session records, context it supplies, the protocol it speaks to engines. Those
then hold for every engine at once.

## Method and evidence

Nine harnesses, 13 dimensions each (loop and planning, edit format, context, extensibility,
permissions, sandbox, checkpoints/undo, headless/embedding, providers, verification, multi-agent,
cost/privacy, user feedback). Three read-only research passes on shallow clones (nothing run), the
GitHub API (stars, most-reacted open issues) and official docs. Raw notes, with file paths and
issue numbers for each claim, are in `harness-inventory/`:

- `claude-code-codex-gemini.md`: Claude Code (closed source: CHANGELOG, docs, `mods/`), Codex
  (`ec70888`), Gemini CLI (`d2d10b9`).
- `opencode-aider-pi.md`: OpenCode V2 (CLI 2.4.4), Aider (last push 2026-05-22), Pi
  (`earendil-works/pi`, formerly `badlogic/pi-mono`, 1.8.0).
- `openhands-goose-dsh.md`: OpenHands software-agent-sdk (`6295d70`), Goose (`52b3d71`), DeepSeek
  Harness (docs only, at `841f76d3c`: its clone failed, so its code was not read).

Spot-checked against the source here: Aider's `--git-commit-verify` defaults to False (commits skip
pre-commit hooks, `aider/args.py:492`); Gemini CLI's checkpointing defaults to off
(`settingsSchema.ts:318`). **Corrected:** the research note says Codex's sandbox defaults to
workspace-write; the source's `SandboxMode` default is `ReadOnly`
(`codex-rs/protocol/src/config_types.rs:116`). Either way it is on by default. Claims marked
"unverified" or "(doc)" in the raw notes were not checked against code. Issue and reaction counts
are distorted by bot triage (Gemini CLI, Pi) and auto-closing (Claude Code): compare them within a
repo, not across.

## At a glance

| | Edit format | Sandbox by default | File undo | Verification it runs itself | Embedding | Providers |
|---|---|---|---|---|---|---|
| Claude Code | exact string replace + write | off, Bash only, fails open | per-prompt snapshots, edit tools only | none built in (Stop hook can gate) | stream-json, Agent SDK, `capabilities` | Claude |
| Codex | `apply_patch`, grammar-constrained | **on** (read-only default; bwrap/Seatbelt/Windows) | none (`/undo` removed) | none | app-server JSON-RPC, typed | Responses API |
| Gemini CLI | replace + fuzzy + LLM-repair cascade | off | shadow-git checkpoints, opt-in | none | stream-json, ACP, A2A | Gemini |
| OpenCode V2 | `patch` for GPT-5+, replace for others | none | per-step git snapshots, undo/redo | formatters only (LSP removed in V2) | server + clients, ACP | any |
| Aider | per-model formats, chosen by benchmark | none | commit per edit, guarded `/undo` | lint on by default, tests optional, 3 retries | scripting only | any |
| Pi | minimal; extensions | none | conversation only | none | print, JSONL, RPC, SDK | any |
| OpenHands SDK | `str_replace` tool, per-file undo | off (Docker opt-in) | per-file undo | none by default | REST, WebSocket, ACP | any |
| Goose | MCP extensions | none | none | recipe retry loops (shell checks) | ACP, CLI | any |
| DeepSeek Harness | (doc) | (doc) on: workspace-write + ask | (doc) checkpoints; restore unverified | (doc) | HTTP API, ACP | any |

None of the nine has a sandbox that is on by default, covers every tool, and fails closed. Crew's
jail and gates already go further than any of them; that is the part to keep.

## What to borrow, ranked

Ranked by value to Crew over effort. Each would live in Crew's outer layer, so it works for every
engine. "Crew now" says honestly where Crew already stands.

1. **A verification gate at the end of a turn.** Aider runs lint (on by default) and tests after
   its edits and feeds failures back, at most 3 rounds (`aider/coders/base_coder.py`). Claude Code's
   Stop hook with exit 2 means "keep working", which makes a hook a gate. *Crew now:* the Tests and
   Problems runs exist and bots can call `run_tests` / `check_code`, but nothing requires them
   before a Worker reports done. *Take:* after a Worker's turn, run the checkers (and the tests that
   cover the changed files, when known) on its changes; feed failures back as a new turn, capped,
   then report with the result attached. *Size:* medium. Highest value: it turns "the bot says it is
   done" into evidence.
2. **Checkpoints that cover what commands change.** OpenCode snapshots the worktree with git around
   every model step and offers staged undo/redo that also restores the prompt
   (`snapshots.mdx`); Gemini CLI keeps a shadow git repository outside the user's and re-proposes the
   pending tool call on restore. *Crew now:* per-turn diffs and one-click revert, but a file changed
   by a command has "no snapshot from before, so no diff or automatic revert"
   (`ChangesTab.tsx:67`), the same gap as Claude Code's `/rewind` and Codex's removed `/undo`.
   *Take:* a shadow-git snapshot of the workspace before each turn (outside the project's own git,
   so its history is untouched), so every change, edit or command, can be diffed and reverted.
   *Size:* medium. Engine-independent, and no engine does it fully.
3. **Layered permission decisions with a reviewer and a circuit breaker.** Claude Code's auto mode
   goes rules → local auto-approve → classifier, and falls back to asking the human after 3 blocks
   in a row or 20 in all; OpenCode's `permission.evaluate` lets a plugin (an LLM reviewer) adjust a
   decision while configured denies stay final; Codex has its Guardian model. *Crew now:* allow/ask/
   deny rules with a bash-accurate scanner, hard gates, and "ask" goes to the user. *Take:* for
   "ask" cases only, a cheap-model reviewer that may approve what clearly fits the task, never
   overrides a deny, and hands back to the user after N refusals. *Size:* medium. Needs its own
   adversarial review (it is a new way to say yes).
4. **A session record that is an append-only event tree.** Pi stores sessions as JSONL trees with
   branches and forks, and compaction summaries are entries (originals never deleted); OpenHands
   compacts by summarizing the first half of an append-only event log with tombstones. *Crew now:*
   each engine keeps its own transcript (Claude Code's session files); Crew keeps chats, turns and
   recall. *Take:* a Crew-owned, engine-neutral event log per session (messages, tool calls,
   approvals, sandbox and permission settings, as DeepSeek Harness records them so they replay on
   resume and fork). It is what lets a session move between engines, be forked to try two
   approaches, and be audited. *Size:* large. Foundation for multi-engine; design it in the ADR.
5. **A capability-negotiated engine protocol.** Claude Code's headless `system/init` carries a
   `capabilities` array (feature detection, not version comparison) and reports plugin and MCP
   errors so a caller can fail fast; Codex's app-server is one typed JSON-RPC protocol for every
   surface, approvals included (`item/*/requestApproval`). *Take:* Crew's engine interface states
   each engine's capabilities (mid-turn input, wrap-up at context size, structured output, approval
   requests, fork) and degrades features per capability instead of per engine name. *Size:* small;
   part of the ADR.
6. **Policy rules that carry their own test cases.** Codex's execpolicy rules list `match` and
   `not_match` example commands that are checked when the rules load, and a `justification` shown
   to the user. *Crew now:* allow/ask/deny rules in settings, tested by Crew's own unit tests.
   *Take:* let each user or project rule carry examples, checked on save, so a rule that doesn't do
   what its author meant is caught at once. *Size:* small.
7. **A repo map supplied as context.** Aider builds a token-budgeted map of the repository with
   tree-sitter and PageRank (`aider/repomap.py`): deterministic, no embeddings. *Take:* offer it to
   Router and Worker prompts as Crew-supplied context. *Size:* medium. Value unproven for engines
   that explore on their own: measure with the bench before keeping it.
8. **A structured "needs you" from a Worker.** DeepSeek's superagent prototype has a Worker report
   one concrete question while it keeps doing the unambiguous part (see the dsh-superagent
   comparison). *Size:* medium. Listed here for completeness; it is already on the plan.

Not to take, though good in its own place: per-model edit formats (Aider) and grammar-constrained
patches (Codex), and Gemini CLI's edit-repair cascade. They are inner-loop choices each engine
makes for its own model; Crew gets them by keeping the vendor's loop.

## What not to take

Seen across several harnesses, and the reason Crew's own rules exist:

- **Safety that is off by default, opt-in, or fails open.** Claude Code's sandbox is off and covers
  only Bash, and runs unsandboxed if setup fails; Gemini CLI's sandbox and checkpoints are off (an
  issue reports about 10k files deleted, #26856); OpenCode, Pi, Goose and OpenHands' quickstart run
  with no sandbox; OpenCode V2 quietly moved access outside the project from ask to allow.
- **Repository content that runs code.** `claude -p` without `--bare` runs a project's hooks and
  `.mcp.json` servers in folders never trusted. Crew already refuses bot writes to `.claude/`,
  `.mcp.json`, `.git/` hooks and config, and editor settings (`server/hardening/paths.ts`).
  **Before another engine is added, its own config folders must join that list:** `.codex/`
  (config.toml and hooks.json can define hooks and MCP servers), and likewise `.gemini/`,
  `.opencode/` if those engines come later, plus their home-directory equivalents.
- **Changing the user's git behind their back.** Aider commits with `--no-verify` by default
  (skipping pre-commit hooks and secret scanners) and commits the user's own uncommitted work.
- **Data leaving the machine by default.** DeepSeek Harness (doc) sends session logs to its API and
  has Desktop analytics with no user control; its feedback uploads the full context.
- **Background machinery the user didn't ask for.** Codex starts a self-updating daemon on every
  launch (#48195). When Crew embeds Codex it must turn `daemon_auto_start` and `daemon_updates` off.
- **Rules that live only in prompts, and models that can rewrite their own configuration.** Seen
  in DeepSeek's superagent prototype; Crew keeps rules as gates in code and has its Watchdog only
  propose changes.
- **Breaking rewrites.** OpenCode V2 changed its plugin, server and permission formats and removed
  LSP while still accepting the config. Any engine Crew embeds gets a pinned version and a contract
  test.

## What this changes in the plan

- **The engine interface (ADR) should include, from the start:** capability flags (item 5); an
  engine-neutral session event log, at least as a design (item 4); approval requests as a first-
  class event, which both Claude Code (`canUseTool`) and Codex (app-server approval requests)
  provide; and the protected-path rule for each engine's config folders.
- **Items 1 and 2 don't wait for the engine work.** The verification gate and shadow-git
  checkpoints help with Claude Code today and carry over to every engine.
- **The second engine.** Codex stays the next one: open source, sandbox on by default, a typed
  protocol built for embedding, and it is what the user asked for. OpenCode is a weaker candidate
  than it looked (V2 churn, LSP gone, allow-all defaults). DeepSeek Harness looks better on
  defaults than earlier thought, but only from its docs, it is alpha, and it sends data out by
  default; revisit at 1.0.

## Open questions

- Codex's effective sandbox in a trusted project (read-only vs workspace-write), and whether its
  bwrap sandbox runs inside Crew's bwrap jail: test before relying on either.
- Whether Codex has an equivalent of Claude Code's per-tool-call hooks that Crew uses for mid-turn
  input, Worker deliveries and wrap-up (ADR 003, 004); if not, those degrade by capability.
- DeepSeek Harness: everything above about it is from its docs.
