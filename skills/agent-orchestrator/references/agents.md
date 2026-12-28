# Agents: how each implementer behaves

Read this before you brief or start an agent whose abilities, modes, flags or model ceiling matter,
and before your first command task. Facts come from each delegate skill's relay
(`~/.agents/skills/<agent>-delegate/`; Gemini's relay is `antigravity-delegate`, which runs
Antigravity's `agy` CLI). Its `SKILL.md` and `references/dispatch-and-poll.md` remain
the authority on flags; check `relay.mjs --help` for the installed version. Which agent and tier to
use is decided in `SKILL.md` ("Choose the agent and model"); the models live in `../policy.json`.

## What each agent can do

These are hard limits of the relays on this machine:

- **Run commands without editing** (reproduce a bug, confirm a finding with a short focused test, take
  screenshots, read `git log`): `--no-edit` on any agent (keeps shell, network, and writes outside
  any git checkout; denies repository edits and publish commands — see `--no-edit` below). For
  offline read-only commands on Codex, `--read-only` also works.
- **Live web research** is open to Claude, Codex and Gemini (`pick --type research --tier <tier>`).
  What each agent has by mode:
  - **Claude:** Firecrawl `firecrawl_search` / `firecrawl_scrape` (when an HTTP/SSE server is
    configured in `~/.claude.json`) plus built-in `WebSearch` and `WebFetch` in networked write and
    `--no-edit` modes (including `start --sandbox` without `--offline`, which passes
    `--allow-domain *`); **no web tools or MCP** in `--read-only`, `--offline`, or domain-restricted
    runs without `--allow-domain *` (`--read-only` is `plan` mode with no shell either, while
    `--offline` and domain-restricted write/`--no-edit` modes keep the shell).
    `--dangerously-skip-permissions` omits Firecrawl MCP.
    The relay hides the server's other tools once a first run has listed them, to save context.
  - **Codex:** `-- --web-search live` works under **every** sandbox (`--read-only` included) and
    is re-passed on resume. With Firecrawl preferred, `start` defaults to live search unless
    `--offline` applies. An explicit search mode wins. Otherwise, when no mode is passed,
    Codex uses its configured mode (usually `cached`).
    `--offline` adds a brief instruction to stay offline and keeps shell networking off, but does not
    disable `-c web_search=live` or suppress Codex's user config (pass `-- --ignore-user-config` to
    drop user MCP servers). Shell networking (`curl`, `gh`) works in write, `--no-edit`, and
    `--sandbox`, and is enforced offline in `--read-only` and `--offline`.
  - **Gemini (`agy`):** Firecrawl `firecrawl_search` / `firecrawl_scrape` when `firecrawl.server` is
    configured and allowed by the user's `~/.gemini/antigravity-cli/settings.json` / `--deny` rules,
    plus built-in `search_web`, `read_url_content` where available (permission `read_url`), and
    host-networked shell commands in write,
    `--no-edit`, and `--read-only` (without `--sandbox`) — even when `firecrawl.server` is empty;
    under `--sandbox`, denies `mcp(*)` and `unsandboxed(*)`, strips `mcp(...)` and saved
    `read_url`/`command` allows, and blocks terminal network (explicit `--allow 'WebFetch(...)'`
    or `--allow 'execute_url(*)'` flags and Project/Shared rules still apply; `--offline` is
    refused). `execute_url(*)` is denied by default.
  If a report mentions a Firecrawl failure, tell the user once that credits may be exhausted and include the reported error.
- **Review a diff on its own:** Codex can run `git diff`; any agent can with `--no-edit` (including
  `review --no-edit`). A read-only Claude or Gemini reviewer gets the diff in its brief.
- **Network access** (GitHub, package installs, APIs): write and `--no-edit` tasks have it by
  default. Codex `--read-only` keeps the shell offline (hosted `-- --web-search live` and configured
  MCP servers can still run). Use `--no-edit` for shell network access. Invoke no web tools with
  `--offline`. Gemini's `--sandbox` blocks MCP and terminal network access.

## Modes and flags

| | Claude Code (`claude`) | Codex (`codex`) | Gemini (Antigravity `agy`) |
| --- | --- | --- | --- |
| Model and effort | `--tier` picks them (`SKILL.md`, "Choose the agent and model") | `--tier` picks them (`SKILL.md`, "Choose the agent and model") | `--tier` picks them (`--variant` picks a tier's second model, `references/tiers.md`, "Tier variants"), with no `--model` or `--effort` override |
| Loads project instructions | `CLAUDE.md` (not `AGENTS.md`) | `AGENTS.md` (not `CLAUDE.md`) | Not checked |
| Write mode (default) | `acceptEdits`; file tools can read and write home and the agent's `$TMPDIR`; Read, Glob, Grep, Edit, Write, shell and web tools; no shell sandbox, shell pre-approved; publishes as `SKILL.md` ("Guardrails") allows, and nested `claude` is denied; irreversible git/publish/merge commands denied by default (`--allow-merge` lifts non-admin PR merges); `--no-publish` denies `git commit`, `git push` and `gh` writes | `danger-full-access`: no sandbox, full network; irreversible git/publish/merge commands denied via shared `PreToolUse` hook (`block-destructive.sh`) when registered in `~/.codex/hooks.json` | Antigravity terminal sandbox off. Credential and irreversible/dangerous shell rules apply (below; `--allow-merge` lifts non-admin PR merges). `--no-publish` also denies commits, pushes and GitHub writes |
| `--read-only` | `plan` mode with Read, Glob, and Grep across home and the agent's `$TMPDIR` (no shell, web tools, or MCP), including with `--offline` or `--sandbox`; reports `readOnlyViolation` | `read-only` sandbox, enforced by Codex; shell commands such as `git diff` and tests still run (shell offline; `-- --web-search live` still works) | Antigravity with file-tool writes denied and shell commands allowed (Firecrawl/built-in web active unless `--sandbox`). Commits, pushes and GitHub writes are denied. The relay reports checkout changes as `readOnlyViolation` |
| `--no-edit` (not supported on Windows yet) | Shell and network as in write mode, with writes allowed under the attempt output folder, `$TMPDIR`, and paths outside a git checkout; `Edit`, `Write`, `NotebookEdit` denied on the repository checkout; `git commit`, `git push`, `gh pr create`, and `gh pr merge` denied (`gh pr edit`, `gh pr comment`, and `gh` reads stay allowed unless `--no-publish` is also passed); shell commands can still write files, so a git tripwire reports `readOnlyViolation` | Codex permission profile (`default_permissions="noedit"`) with network on, writes allowed outside the checkout, and the repository checkout + `.git` read-only (enforced by Codex for tools and shell, blocking file edits and `git commit`); Codex has no CLI deny rules for `git push` or `gh` writes, so those rely on the brief note, and a git tripwire reports `readOnlyViolation` | Shell and network as in write mode. File tools cannot write to the checkout. Rules deny commits, pushes, `gh pr create` and `gh pr merge`. PR comments and edits stay allowed unless held by `--no-publish` or `--sandbox` |
| Session id (for `-- --session`; a follow-up's tier: `references/review.md`, "Escalate a tier") | `sessionId` | `threadId` | `sessionId`. Use `-- --session ID` for an Antigravity conversation. Start a fresh task for sessions from the previous relay |
| Messages from the orchestrator | Context after its next tool call, through the user's `PostToolUse` hook | `$ORCH inbox <run> <task> --ack` at each gate | Context before its next model call when the workspace registers `orch-inbox.mjs PreInvocation` (`integrations/agy/hooks.example.json`), otherwise `$ORCH inbox <run> <task> --ack` at each gate |
| Token usage | Per message while running; exact totals at the end (also an estimated cost, which the views do not show) | Totals per completed turn; no cost | Step counts when available. Final totals replace them. Cost is estimated from the counts |
| Useful relay flags | `--max-turns N`, `--max-budget-usd N`, `--autocompact 400k` (network flags are set by `start`) | `--network-access`, `--web-search live`, `--ignore-user-config` | `--deny RULE` and `--allow RULE`, such as `Shell(git push *)` and `Read(/abs/path/**)` |
| `--confine` | File tools stay in the working directory; shell access is unchanged | Unchanged | Refused |
| Credential file tools | Read, Edit and Write deny `CREDENTIAL_PATHS` (`scripts/lib/permissions.mjs`: SSH, cloud, git, CLI auth, and dashboard token files) plus configured Claude/Codex credential paths. An unsandboxed shell can still read these files | Unchanged | File tools cannot read or write the same `CREDENTIAL_PATHS` and configured credential paths as Claude. These rules do not restrict shell access |
| `--sandbox` | Write-task file tools stay in the working directory. Shell sandbox: writes only in the working directory and tool caches; network to every host; GitHub over HTTPS | `workspace-write` sandbox with network access | Antigravity terminal sandbox on. Network off by default. Publishing denied |
| Unavailable in the child | MCP servers other than the configured web server, skill invocation (it reads a skill's `SKILL.md` instead, as briefs ask for testing skills), slash commands, subagents | Unconfigured MCP servers and, with `--read-only`, shell networking | Not checked |
| Login | `claude auth status` / `claude auth login`. Optional API-billing fallback for when a `claude.ai` plan's allowance runs out: a mode-0600 key file in `~/.claude-api/api-key` (see below; `agents` shows it, or `not needed: Claude is on API billing` while on API billing) | `codex login status` / `codex login`. Optional API-billing fallback for when a ChatGPT plan's allowance runs out: a second login in `~/.codex-api` (see below; `agents` shows it) | `agy login --status` and `agy models` (for policy models; a model it does not list leaves out only the tiers and variants that run it, and `start` refuses it; discard output) / `agy login` or set ADC quota project (`gcloud auth application-default set-quota-project <project>`) |

## Codex API-billing fallback

When Codex signs in with a ChatGPT plan, a task that the plan's usage limit stops can continue on
API billing (`references/monitor.md`, "Codex and Claude: continue on API billing"). Set it up once, in your own
terminal, with an API key:

```sh
mkdir -p ~/.codex-api && printenv OPENAI_API_KEY | CODEX_HOME=~/.codex-api codex login --with-api-key
```

`codex login --with-api-key` takes the key only through a pipe, never typed: pipe it from a variable
as above, or from the clipboard (`pbpaste |` on macOS). Codex
saves it in `~/.codex-api/auth.json`; nothing else is needed. Set `AGENT_ORCH_CODEX_API_HOME` to use
another folder, and `AGENT_ORCH_CODEX_API_FALLBACK=0` to turn the fallback off. `agents` shows
`configured`, `absent` or `off`, never the key.

How the key is used:

- That folder only holds the key. Tasks keep running in your own Codex home, so a stopped session
  resumes, and your config, hooks and MCP servers stay the same. A second Codex home cannot resume
  a session from the first, which is why the key is not used by switching `CODEX_HOME`.
- The codex-delegate relay reads the key and passes it to Codex as `CODEX_API_KEY` in its
  environment only. It never goes into arguments, briefs, logs, events or state files. Codex keeps
  it out of the shell commands it runs.
- An untrusted task never gets the key, so code from an untrusted repository cannot reach a
  credential it would not otherwise have; its stop is handled as before. That covers
  `start --untrusted` and `--untrusted` passed to the relay after `--`. `--sandbox` and
  `--scrub-env` tasks do get the fallback, because the key reaches only the Codex process, not
  their shells.
- Sandboxed, offline and untrusted tasks of every agent are denied reading the login's
  `auth.json`, at `~/.codex-api` and wherever `AGENT_ORCH_CODEX_API_HOME` puts it, as they are
  denied Codex's own.
- The orchestrator never writes your `~/.codex` files.

## Claude API-billing fallback

When Claude Code signs in with a `claude.ai` plan (Pro, Max, Ultra, Team, or Enterprise), a
delegated Claude task that the plan's usage limit stops can continue on API billing
(`references/monitor.md`, "Codex and Claude: continue on API billing"). While Claude is already
signed in on API billing (Console profile, API key, `apiKeyHelper`, or a cloud provider), the
fallback does nothing at all; it switches on automatically as soon as `claude auth status` shows a
plan sign-in. Set it up once, in your own terminal, with an Anthropic API key piped in (never in
argv or shell history):

```sh
printenv ANTHROPIC_API_KEY | (umask 077 && mkdir -p ~/.claude-api && chmod 700 ~/.claude-api && cat > ~/.claude-api/api-key && chmod 600 ~/.claude-api/api-key)
```

On macOS you can pipe from the clipboard (`pbpaste | ...`) instead of `printenv ANTHROPIC_API_KEY`.
The file must be a regular file readable only by you (mode `0600` or `0400`): any group- or
world-readable key file is refused. Set `AGENT_ORCH_CLAUDE_API_HOME` to use another folder, and
`AGENT_ORCH_CLAUDE_API_FALLBACK=0` to turn the fallback off. `agents` shows `configured`, `absent`,
`off`, or `not needed: Claude is on API billing`, never the key.

How the key is used:

- The claude-delegate relay (`--api-key-home`) never puts `ANTHROPIC_API_KEY` in the child
  environment (where unsandboxed Bash commands would inherit it). Instead it sets `apiKeyHelper` in
  the run's per-run `profile.json` (`--settings`) to `api-key-helper.mjs`, which re-checks the
  file's mode and prints the key directly to Claude Code. The key never enters arguments, briefs,
  environment variables, logs, events or state files, and never reaches task shell environments.
- Tasks keep running in your own `~/.claude` configuration directory, so the stopped session
  resumes. On Claude Code 2.1.341+, the relay passes `--allow-account-switch` when resuming across
  plan and API-key credentials.
- Coordinators and main sessions are out of scope (only delegated Claude tasks use the fallback).
- An untrusted task never gets the key, whether `start --untrusted` or `--untrusted` passed to the
  relay after `--`. `--sandbox` and `--scrub-env` tasks do get the fallback, because `apiKeyHelper`
  runs outside Claude's Bash sandbox while the sandbox denies reading the key file.
- Sandboxed, offline and untrusted tasks of every agent are denied reading the key file, at
  `~/.claude-api/api-key` and wherever `AGENT_ORCH_CLAUDE_API_HOME` puts it.
- The orchestrator never writes your `~/.claude` files or the key file.

## Practical notes

- See [Briefing Codex (Astra)](briefing.md#briefing-codex-astra) for prompt and board guidance.
- **Implementation is ordinary work for Codex.** Its write mode has the network and the user's tools
  (`danger-full-access`), so it runs focused tests and pushes as a Claude task does. Like every implementer, it
  reports the pull request it opens and is done (`SKILL.md`, step 8). Which agent implements a task is chosen by the agents' records
  (`SKILL.md`, "Choose the agent and model").
- **Gemini through Antigravity.** Start with `--agent gemini`. The `antigravity-delegate` relay
  combines the tier's model and effort into one name for `agy`, such as `gemini-4-neon-high`.
  It writes events in Claude's format and saves the conversation id in `result.json`.
  The relay translates the rules for each run. Shell rules deny force pushes, admin merges,
  GitHub secret commands, repository creation and deletion, and GitHub token reads.
  A shell command can still write to a folder that file tools cannot change. For `--read-only`
  and `--no-edit`, a git check after the run catches checkout changes. A denied action can
  leave the process exit code at zero. Check the result and the work itself.
  Antigravity supports lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `Stop`) in
  workspace `.agents/hooks.json`; see `integrations/agy/hooks.example.json`. Without the
  `PreInvocation` hook, read messages with `inbox`. Antigravity denies `execute_url(*)` by default
  but does not register `block-visible-browser.sh`, so keep browser use headless so visible windows
  do not steal the user's focus.
  `agy usage` gives no quota summary for this account type, so the board shows unknown.
  Readiness also runs `agy models` so a signed-in account whose model list fails or omits a policy model shows `no-models` (`gcloud auth application-default set-quota-project <project>` for ADC, or `agy login`).
- **Who reviews.** `review` starts another agent as the read-only reviewer: Codex for Claude's work,
  Claude for Codex's, and Codex for Gemini's. `review --agent <agent>` picks a different one. A
  Gemini reviewer gets the diff in its brief, as a Claude reviewer does.
- **Sandboxing a task:** outside the sandbox, a task reaches SSH, the keychain and tool state as the
  user does. `--sandbox` confines a task again; `--offline` confines it and blocks the network.
  On Gemini, `--sandbox` confines terminal commands and `--offline` is refused, so a task that needs
  `--offline` does not go to Gemini.
  In Claude's sandbox the relay's own sandbox settings replace any in the user's or the project's
  Claude settings, and its proxy refuses SSH, so `start` rewrites GitHub SSH remotes to HTTPS
  (environment `GIT_CONFIG_*`) for sandboxed Claude tasks.
- **Local relay patch:** `--no-sandbox`, `--allow-domain`, `--allow-go-tls`, `--deny`, `--allow-write`,
  and `--allow-publish` are a local addition to the upstream `claude-delegate` relay, saved as
  `claude-delegate-network.patch` beside this file. `npx skills update` would remove it.
  `$ORCH agents` and `start` report when it is missing.
- **Tool directories (`--sandbox` only):** a sandboxed Claude write task may also write `~/.cache`,
  `~/Library/Caches`, and `~/.local/share/uv`, so that uv, pre-commit, and similar gates can run.
- **Same-CLI delegation** is fine when you want parallel hands rather than a different
  perspective, for example Claude orchestrating three Claude implementers.

## Codex Persistent mode

- **Opt-in flag:** pass `--persistent` to `start` (or `"persistent": true` on a plan entry for
  `plan` and `dispatch`). It is never a default.
- **Where it is accepted:** only on the tier marked `"persistent"` in `../policy.json` (Codex
  `complex`), and only when the installed `codex` CLI meets its `minCli` (`0.177.1` or newer).
  `start` and `plan` refuse `--persistent` on every other agent, tier, command task, coordinator,
  or older Codex CLI.
- **What it passes to Codex:** `start` passes `--effort persistent` to `codex-delegate`'s relay,
  which passes `-c model_reasoning_effort=persistent` to `codex exec`. Later attempts of the same
  task (resume, `rework`, automatic retry, park wake) stay persistent automatically.
- **How it shows:** `status`, `result`, `cost` and the dashboard mark the task `persistent` (its
  model label ends in `persistent`, and its running `NOW` line reads `persistent · ...`, e.g.
  `persistent · quiet 3h12m · <activity>`). While its process is alive, a persistent attempt is
  never ended for silence, never marked `silent` or `held`, keeps health `ok`, and does not wake
  `wait` with exit 5. An explicit `--timeout` still applies, and a dead process with no result
  still flags `dead`. When to use it and what it costs: `references/tiers.md`, "Codex Persistent mode".

## Claude auto mode (--auto)

Opt-in trial for delegated Claude write (and `--no-edit` / `--coordinator`) tasks; the default stays `acceptEdits`. Pass `--auto` on `start`, set `"auto": true` on a plan task (validated by `plan --check`, passed by `dispatch`), or export `AGENT_ORCH_CLAUDE_AUTO=1` for a shell session (`--no-auto` overrides the variable). Refused for Codex, Gemini, command tasks, `--read-only`, and `--dangerously-skip-permissions`.

| Setting | Default write mode | `--auto` |
| --- | --- | --- |
| Permission mode | `--permission-mode acceptEdits` | `--permission-mode auto --permission-prompts none` |
| Shell pre-approval | Bare `Bash` in `--allowedTools` | Not pre-approved; `autoMode.classifyAllShell: true` and `permissions.denyInsteadOfPrompting: true` |
| Working directories (`--add-dir`) | `$HOME` and `$TMPDIR` | `$TMPDIR` only (plus `outDir` under `--no-edit`); no `$HOME` |
| Sandbox auto-allow | Enabled under `--sandbox` | `sandbox.autoAllowBashIfSandboxed: false` under `--sandbox` |
| Deny rules & orchestrator CLI | Existing `permissions.deny` rules | Same `permissions.deny` rules; per-run `autoMode.allow` adds `orch.mjs` subcommands only (including `"$defaults"` only when effective user settings keep them) |
| Refusal reporting | None | Recorded from `permission_denied` / `permission_denials`; shown in `result`, marked in `status`, tallied per tier in `stats` |

After a permission denial, a successful relay exit counts as `completed` only if the final `orch-result` block says `"outcome": "done"`. Otherwise the attempt fails. `status` and `result` show refusals in either case. A `blocking_limit` error still fails the relay.

## Sandbox hardening and protection

Default runs stay unsandboxed. Every option below is opt-in (per-run profiles only; user settings under `~/.claude`, `~/.codex`, and `~/.gemini` are never modified).

| Option | Claude Code (`claude 2.1.352`) | Codex (`codex-cli 0.177.4`) | Gemini / Antigravity (`agy 1.5.30`) |
| --- | --- | --- | --- |
| `--sandbox` | OS shell sandbox (`enabled: true`, `failIfUnavailable: true`, `allowUnsandboxedCommands: false`), `--confine`, credential denies, secret-looking env vars scrubbed (process + `sandbox.credentials.envVars`). Without `--allow-domain`/`--strict-allowlist`, network allows `*`. | Custom seatbelt profile (`default_permissions="sandbox"`) with workspace + temp writable, `CREDENTIAL_PATHS` read-denied (`"deny"`), secret-looking env vars scrubbed (process + `shell_environment_policy`). Without `--allow-domain`/`--strict-allowlist`, network is open (`--network-access`). | Terminal sandbox on (`enableTerminalSandbox: true`, `toolPermission: "proceed-in-sandbox"`), `mcp(*)` and `unsandboxed(*)` denied, saved `command`/`unsandboxed`/`read_url` allows stripped, terminal network off by default, secret-looking env vars scrubbed before launch. |
| `--allow-domain HOST` + `--strict-allowlist` (requires `--sandbox` or `--untrusted`) | `sandbox.network.allowedDomains` + `strictAllowlist: true` (OS proxy blocks all unlisted hosts, ignores repo allowlists and auto-mode per-command domains; omits `--allow-go-tls`, `WebSearch`, `WebFetch`, MCP). With 0 domains + `--strict-allowlist`, outbound network is off. | With listed domains: `--enable network_proxy` + `permissions.sandbox.network.domains` (proxy returns 403 for unlisted hosts). With 0 domains + `--strict-allowlist`: `network.enabled=false`. Disables `web_search` in strict/untrusted mode. **Not enforced:** proxy does not restrict user MCP servers unless `--untrusted` passes `--ignore-user-config`. | Each domain adds `read_url(domain)` to `allow` (`*.example.com` translates to `read_url(example.com)`, which matches the base domain and subdomains). With 0 domains + `--strict-allowlist`: denies `read_url(*)`. **Not enforced:** saved Project/Shared rules outside `settings.json` cannot be suppressed via `--settings`. |
| `--scrub-env` / `--no-scrub-env` | On by default under `--sandbox`/`--offline`/`--untrusted` (`--no-scrub-env` opts out except under `--untrusted`). Removes secret-looking vars from child env; keeps Claude's own API auth vars only for the outer CLI and strips them from sandboxed Bash via `sandbox.credentials.envVars`. | On by default under `--sandbox`/`--offline`/`--untrusted`. Removes secret-looking vars from child env; keeps `OPENAI_API_KEY` only for outer CLI and strips `*KEY*`/`*SECRET*`/`*TOKEN*` + secret patterns from shell subprocesses via `shell_environment_policy`. | On by default under `--sandbox`/`--offline`. Removes secret-looking vars from `agy`'s child env. **Not enforced:** `agy` has no subprocess env filter, so `GEMINI_API_KEY`/`GOOGLE_API_KEY` (if used instead of `agy login`/ADC) stay visible to `agy` subprocesses. |
| `--untrusted` | Shorthand for `--sandbox --strict-allowlist --scrub-env --no-publish` plus `--setting-sources user` (skips repo `.claude/settings*.json` and repo hooks even in `--read-only`; omits host cache `--allow-write` dirs). Refused with `--no-scrub-env`, `--allow-domain '*'`, or contradicting passthrough flags. | Same four flags plus `--ignore-user-config`, `--ignore-rules`, `-c projects.<cd>.trust_level="untrusted"` (skips project `.codex/` config, rules, and hooks), and `web_search=disabled`. | Same four flags plus drops all inherited user `allow` rules from `~/.gemini/antigravity-cli/settings.json`. **Not enforced:** `agy --settings` cannot disable workspace `.agents/hooks.json` or saved Project/Shared rules. |
| `--protect GLOB` / `plan.protect` | Per-run `Edit`/`Write`/`NotebookEdit` deny rules on both resolved and realpath roots; when sandboxed, also `sandbox.filesystem.denyWrite`. **Always checked post-run** across `report.changed`, `touchedFiles`, `git status`, and committed diff (`result`/`accept` report as scope violation; `accept` checks the exact accepted commit against task base and refuses exit 1 without `--unverified`). | OS-level `"read"` rules under `permissions.<profile>.filesystem[":workspace_roots"]` for exact paths, trailing `/**` subtrees, and existing files matching other globs (works sandboxed and unsandboxed). Newly created files matching non-trailing globs are caught by the post-run check. | Per-run `Write(...)` deny rules for exact paths, trailing `/**`, and existing files matching other globs (covers file tools unsandboxed, and terminal sandbox when `--sandbox` is on). Shell writes unsandboxed and newly created glob matches are caught by the post-run check. |
| `--verify-on-stop CMD` | Registers per-run `hooks.Stop` in `profile.json` (`orch-verify-stop.mjs`), running `CMD` on turn end and sending failures back up to 3 times (`<outDir>/verify-stop-tries.json`). **Skipped under `--sandbox`** (with a note in `start`/`result` and brief) because Claude hooks run outside the sandbox. | **Refused outside `--sandbox` (exit 2):** `codex exec` requires `--dangerously-bypass-hook-trust` to run unapproved inline hooks, which would also bypass trust for repository hooks. **Skipped under `--sandbox`** with a note. | Registers a per-run `Stop` hook (`orch-verify-stop.mjs`) in the relay's `--add-dir` folder (`.agy-hooks/.agents/hooks.json`), running `CMD` on turn end and sending failures back up to 3 times (`<outDir>/verify-stop-tries.json`). **Skipped under `--sandbox`** (with a note in `start`/`result` and brief) because Antigravity Stop hooks run outside the sandbox. |

Cross-cutting guarantees:
- **External wake commands (`park-until`):** refused (exit 2) and ignored by the park watcher for sandboxed, offline, or untrusted tasks, because the park watcher executes commands outside the sandbox.
- **Untrusted worktree prep:** `dispatch` and `worktree` skip worktree recipe `setup`/`copy`/`symlink`/`teardown` for `untrusted: true` tasks (printing a note) so repository scripts never run unsandboxed before launch.
- **Carry-over & passthrough enforcement:** `--sandbox`, `--offline`, `--untrusted`, `--strict-allowlist`, `--allow-domain`, `--scrub-env`, `--protect`, and `--no-publish` carry over across later attempts and agent changes unless explicitly changed; contradicting relay passthrough flags after `--` are refused before launch and enforced in each relay.

## Irreversible command denies and secret files

Delegated tasks deny commands that cannot be undone by default, and repositories can opt in to denying `.env*` and similar secret files:

- **Denied by default on delegated tasks**
  - **Uncommitted-work destruction:** `git reset --hard`, whole-tree `git checkout -- .` / `git checkout .` / `git checkout -f`, whole-tree working-tree `git restore .` (`git restore --staged` and single-file restores stay allowed), `git clean -f` (`git clean -n` / `--dry-run` stay allowed), `git stash drop` and `git stash clear`, and force pushes (`--force`, `-f`, `--force-with-lease`, `+refspec`).
  - **Package and image publishes:** `npm`/`pnpm`/`yarn` (`yarn npm`)/`bun`/`cargo`/`uv`/`poetry`/`flit`/`hatch` `publish`, `twine upload` (`python -m twine upload`), `gem push`, `dotnet nuget push`, `docker`/`podman`/`helm` `push` (plus `gh release`, already denied).
  - **Pull request merges:** `gh pr merge` and merge API calls through `gh api` (`/pulls/<n>/merge`, `/merges`, GraphQL `mergePullRequest` and `enablePullRequestAutoMerge`).
- **Opting into PR merge (`--allow-merge`):** pass `start --allow-merge` or set `"allowMerge": true` on a write task in `plan.json` (`plan` validates, `dispatch` passes it). It lifts **only** non-admin PR merges (`gh pr merge` and `gh api` merge) for that task and never passes to child tasks. `gh pr merge --admin`, force pushes, uncommitted-work commands, and package publishes stay denied. Refused (exit 2) with `--read-only`, `--no-edit`, `--no-publish`, `--sandbox`, `--offline`, or `--agent command`. Recorded on the task and shown in `status` (`write+allow-merge`) and `result` (`merge: allowed`).
- **Opting into secret-file denies (`denyEnv`, off by default):** turn on per repository by adding `"denyEnv": true` to the repository's recipe (`~/.agents/orch-recipes/<repo>.json`, `references/worktrees.md`) or to `plan.json` (top-level `"denyEnv": true` for all tasks in the run, or per-task `"denyEnv": true`). Denies reading/editing `.env*` (`.env`, `.env.local`, `.env.production`, `.envrc`, etc.) and similar secret files (`.npmrc`, `.pypirc`, `.netrc`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_ed25519`, `.secrets`, `.secrets.*`, `secrets.{json,yml,yaml}`, `credentials.json`). If `.worktreeinclude` copies `.env`, switch tests to a non-secret fake env fixture before enabling `denyEnv`.
- **How the checks run**
  - **Codex** needs the shared Bash hook in `integrations/codex/hooks.example.json` registered in
    `~/.codex/hooks.json`. Without it, neither command denies nor `denyEnv` apply. `--clean-env`
    preserves the task identity and policy flags.
  - **Claude** uses per-run shell and file rules. The relay also adds the shared `orch-deny.mjs`
    hook to the delegated Bash profile. Claude's `*` can match spaces, so the hook handles commands
    with variable arguments such as `npm --workspace pkg publish` and `git -C repo checkout -f main`.
  - **Gemini** matches command prefixes one word at a time. The relay also adds the shared
    `orch-deny.mjs` hook as a per-run `PreToolUse` hook on `run_command` for delegated tasks,
    covering chained commands, option variations and shell secret reads under `denyEnv`. Its file
    rules cover repository-root secret names and matching files found during the startup scan; they
    do not cover new nested files.
- **Known gaps** — Static rules cover common spellings. Multiple global options, attached global
  values such as `npm --workspace=pkg publish`, unusual flag orders and API field layouts can
  require the hook. A matching prefix can still block a later override such as `git clean -f -n`.
  The hook checks literal arguments and known options. It cannot resolve aliases, variable expansion,
  commands inside other programs or GraphQL loaded from a file. File-tool rules alone do not prevent
  an unsandboxed child process from reading secrets.

## Stopping a task

`stop <run> <task>` ends a task on purpose, for example to free memory.

- **What it stops.** It stops the named task first and waits for its relay to exit, so that the
  agent cannot start more sub-agents or react to theirs ending. Then it stops the tasks below it:
  every running task of each run that the task created (a nested run), then every running task of
  the runs those tasks created, and so on down, one level at a time, however deep. A run records
  the task that created it, and `status` lists it under "nested runs". Each run is visited once, so
  records that loop back end the walk.
- **Tasks that were starting.** A task whose `start` was still under way when the walk read its run
  may be missed by that read. So `stop` reads the runs below again, up to five more times, until a
  read finds nothing running, and stops what it finds.
- **How each is stopped.** Each task is stopped as `stop` stops the named one: it is marked stopped
  (`stoppedAt`, `stoppedBy`), its relay's process group gets SIGTERM, a parked task's park
  ends, and what a command task left running in its process group is ended. A relay that exits just
  as it is signalled counts as stopped. When a resume saves a new attempt while the task is being
  stopped, the stop is recorded on that attempt, and its relay is stopped too.
- **Output.** After the line about the named task, one line lists what else was stopped, by run and
  task: `also stopped 3 tasks below it: <run>/a, <run>/b, <run>/c`. When the last read still found
  tasks running, another line says so: run `stop` again. When the named task is not running, `stop`
  still stops the tasks below it; with nothing to stop, it fails as before.
- **Errors.** A task that cannot be stopped does not keep the others from being stopped. Each such
  task is named on stderr after the rest (`orch: could not stop <run>/<task>: <error>`), and `stop`
  exits 1.
- **Ownership.** Owning the named task's run is enough: the runs below it exist only through it.
- **`close`.** Closing a task that still runs stops it, then stops the tasks below it the same way.
  It closes only the tasks you named; the ones below are stopped, not closed. Closing a task that
  has already finished stops nothing below it.
- **What does not reach below.** An interrupt's resume (`send --steer`, `steer`), a park and a retry
  stop only the task's own relay. Its sub-agents keep running.
- **How a stopped task reads.** A task whose current attempt a stop ended reads `stopped`, not
  `aborted` (the state the relay records on SIGTERM), in `status`, `result`, `wait` and the
  dashboard. It did not fail: it raises no attention item, counts as no failure, and is not a
  result waiting to be read (`references/monitor.md`, "States, phases and health"). `start` resumes
  it as before and clears the stop.

## Agents outlive the terminal

On macOS, quitting the terminal application kills every process started under it, even detached
ones. `orch.mjs` therefore starts detached relays, watchers, interrupt resume helpers, and
`dashboard --detach` via one-off `launchd` jobs (see `scripts/lib/detach.mjs` and
`scripts/detach-helper.mjs`). On Linux, every start is direct.

- **Fallback and status:** if `launchctl` is missing or a launchd job times out, `orch.mjs` starts
  the process directly and records `launch: direct` (`result` notes it on macOS; `$ORCH agents`
  reports whether detached starts work here), meaning quitting the terminal will end it. If `start`
  cannot determine whether the job started, it fails without launching a second copy — check
  `status` before retrying.
- **Folders macOS guards (TCC):** macOS prompts per app before reading Desktop, Documents,
  Downloads, iCloud Drive, cloud storage, or another volume, and launchd-started `node` has no
  terminal permission grant. Tasks rooted in a guarded folder therefore start directly (ending on
  terminal quit); tasks elsewhere that read a guarded folder meet the prompt once (allow `node`
  under Privacy & Security -> Files and Folders).
- **Settings:** `AGENT_ORCH_LAUNCHD=off` forces direct starts; `AGENT_ORCH_LAUNCHD=on` uses launchd
  even in guarded folders (once `node` is allowed); `AGENT_ORCH_LAUNCHD_WAIT` (default `10s`, max
  `30s`) sets the launch handshake wait.
- **Interactive session:** the terminal session that launched the agents still ends on terminal
  quit; resume it and run `$ORCH recover` to follow running agents again.

## Command tasks

`start <run> <task> --agent command --why "<reason>" [--max-tier TIER] [--done "<marker>"]
[--timeout DUR] [--cd DIR] -- <command> [args...]` runs a command as a task, with no model and no
brief. Work that only runs a command and waits belongs here, not in an agent's session.
`scripts/command-relay.mjs` runs it in place of a delegate relay.

- **How it runs.** The words after `--` run as an argument vector, with no shell. Put variables in
  with `-- env VAR=value <command> ...`, and shell syntax with `-- sh -c '...'`. It runs detached, in
  `--cd`, in its own process group, with the environment a relay's agent gets (`AGENT_ORCH_RUN`,
  `AGENT_ORCH_TASK`, `AGENT_ORCH_DEPTH`, and `agent-env.json`). So an agent it starts, such as a
  review script's `claude -p`, `codex exec` or `agy -p`, is linked to the task, and the board shows it in the
  task's own row (`references/dashboard.md`, "Agents it finds on its own").
- **Wait, then act.** A wait followed by fixed commands is one command task, never an agent of any
  tier: an agent spends tokens on every check while it waits. The script waits, then runs the
  commands; give it a `--timeout`:

  ```bash
  $ORCH start <run> trigger-e2e --agent command --timeout 20m \
    --why "waits for the sync, then triggers the run; nothing to judge" \
    -- sh -c 'until sh tmp/synced.sh <namespace> <commit>; do sleep 30; done; <trigger command>'
  ```

  When the step after the wait needs judgment (read the result, then decide), the agent that must
  judge parks with `park-until -- <check>` and acts when its watcher wakes it ("Cost and limits").
- **When it succeeds.** It exits 0 and, with `--done`, a line of its output contains the marker.
  Otherwise it fails. `--timeout` stops it after DUR, with the status `timeout`.
- **What it records.** `relay.log` holds its full stdout and stderr together. `events.jsonl` holds
  a `command.started` event, then the output in events of at most 200 lines or 64 KB, which the
  dashboard's event log shows. A line over 4 KB is cut there and marked truncated. `result.json`
  holds `status`, `exitCode`, `error`, the last 40 lines of output as `finalMessage`, and
  `leftover`. The activity column shows the latest output line, `steps` counts output lines, and
  the model column shows `-`, until the board finds an agent that the command runs or the command
  prints a remote marker.
- **Remote agent markers.** A command that follows an agent on another machine can print lines of
  the form `orch-remote: <JSON>` on stdout. Fields: `where` (required, 1–12 letters, digits or
  dashes, such as `VM`), `agent` (`claude`, `codex` or `gemini`), `model`, `effort`, `tier`,
  `state` (`running`, `completed`, `failed`, `stopped` or `timeout`), `steps`, `tokensIn`,
  `tokensOut`, `cachedIn`, `elapsedMs`, `activity` (one line), `run` and `task`. Unknown fields
  are ignored. A malformed line stays ordinary output and never fails the task. The relay saves
  the newest marker atomically as `remote.json` in the attempt folder and keeps marker lines out
  of output steps, events and `finalMessage`. The row (`status`, `wait`, `result`, `cost` and the
  dashboard) shows the remote model label followed by ` (<where>)`, remote steps, tokens, elapsed
  time, priced cost (counted once in totals) and `<where> · <activity>`. JSON views add a `remote`
  object. The task keeps `agent: "command"` and its own exit-based state, and is not counted in
  local `stats` or `pick`. `$ORCH remote-follow --where <label> [--task <id>] [--every 30s] --
  <status cmd...> [--events <events cmd...>] --then <final cmd...>` polls a remote `status --json`
  command and prints these markers (`references/vm.md`). With `--events`, each poll also runs an
  events command (replacing `{offset}` with 0-based copied lines or `{line}` with 1-based line
  number, or appending the offset; on an orchestrator host, `$ORCH log RUN TASK --events-after
  {offset}`) and prints `orch-remote-event:` lines, capped at 500 lines or 1 MB per poll. The relay
  writes each mirrored event once into the local attempt's `events.jsonl` in relay format (never
  counted twice in steps, tokens or cost), holding back any truncated last line until complete and
  persisting the offset across restarts, so `log` and the dashboard's event log show the remote
  agent's thinking, text and tool calls marked with `<where>`.
- **Its agents are recorded.** `scripts/command-relay.mjs` tracks headless Claude (`claude -p` /
  `--print`), Codex (`codex exec`) and Gemini (`agy -p`) children started by the command with or without
  a dashboard running (via process-group tracking plus, for Claude and Codex, session-file checks under
  `--cd`; a Gemini child that ends between two checks is missed). It skips interactive sessions, other CLIs, and still-running processes that left the process group; folder-and-time
  matching for exited children is heuristic, and recording failures log `command-relay:` in
  `relay.log` without failing the task.
- **Its process group.** The command leads its own process group, recorded in the attempt's
  `command-group.json`. When the command exits, the relay ends whatever is left in that group:
  SIGTERM, then SIGKILL after 5 seconds, checking each process's PID and start time just before it
  signals it. `leftover` counts those processes.
- **Its lifecycle** is an agent task's: `status`, `wait`, `result`, `log`, `close`, the finish
  notice to the parent, and the ownership guard work the same way. `stop` sends SIGTERM to the
  relay, which ends the command's process group and records `aborted`; the task reads `stopped`
  ("Stopping a task"). When the relay has gone
  without ending the group (it was killed), `stop` and `close` end the recorded group themselves,
  even after the command that led it has exited.
- **No session.** `start` again runs the command again, as a new attempt: the same command, with
  its `--done` and `--timeout`, unless a new command follows `--`.
- **Read-only for review.** Its work is never committed, so `accept` takes it as a read-only task,
  and it does not hold its folder as a writer. It is not sandboxed, though. It refuses `--brief`,
  `--tier`, `--model`, `--effort`, `--sandbox`, `--confine`, `--offline`, `--no-publish` and `--allow-merge`.
- **Never silent.** A script often prints nothing while the agent it started works, so a command
  task is never flagged silent. Give one that may hang a `--timeout`.
- **Model ceiling.** `--max-tier <tier>` caps the agents the command starts ("Model ceilings").

## Model ceilings

A ceiling limits the model and effort of the agents that a command task's command starts. Only a
command task has one.

- **Set it** with `--max-tier <tier>`, a Claude tier (`light`, `standard`, `strong`,
  `complex` or `frontier`). `start` refuses any other name, and refuses `--max-tier` on an agent task. For Codex,
  the cap is the strongest Codex tier whose `rank` in `policy.json` is at or below that tier's.
- **Default.** A command that a delegated task starts is capped at that task's own tier, rounded
  down to a Claude tier by `rank`. One that a main session starts has no cap, so the ceiling sets
  none of the variables below.
- **The lowest cap wins.** The ceiling is the lowest of `--max-tier`, the default, and the one that
  the command inherited in `AGENT_ORCH_MAX_TIER` from a parent command. `--max-tier` can lower the
  others, never raise them. A new attempt keeps the earlier attempt's ceiling unless `--max-tier`
  names another.
- **What the command gets.** `scripts/lib/policy.mjs` exports `AGENT_ORCH_MAX_TIER`,
  `AGENT_ORCH_MAX_MODEL_*`, `AGENT_ORCH_MAX_EFFORT`, and capped Claude default model/effort env
  vars (lowering any user-set value above the ceiling while keeping values at or below it).
- **`$ORCH start` inside the command** obeys the ceiling too: it refuses a tier stronger than the
  ceiling, and caps its effort at `AGENT_ORCH_MAX_EFFORT`.
- **For a script's own agent,** `$ORCH model --agent <agent> [--tier TIER]` prints the model/effort
  CLI flags capped by `AGENT_ORCH_MAX_TIER` and `AGENT_ORCH_MAX_EFFORT` (defaulting to the ceiling
  tier or `standard`; exits 2 on unknown agent/tier). Codex has no model/effort env var, so scripts
  running `codex exec` must pass what `$ORCH model` prints.
- **Advisory defaults, not a lock.** Env vars cap aliases, not explicit `--model`/`--effort` flags
  or scripts that overwrite their env; the board warns on models above the ceiling
  (`references/dashboard.md`, "Model ceiling warnings").

## Native sub-agents

`orch.mjs` discovers host sub-agents (`scripts/lib/native.mjs`) so views show everything a session
launched: Claude Agent-tool sub-agents (approximate tokens; skips `subagents/workflows/`), Codex
sub-agents (`spawn_agent` and `guardian_review`, shown `idle` between turns because their parent can
message them again), and Gemini sub-agents (`invoke_subagent`, named by their role).

## Agents started outside the orchestrator

Headless `claude -p`, `codex exec` and `agy -p` processes launched outside `orch.mjs` (such as review scripts)
are tracked by the dashboard server while running and by command tasks' relays (`scripts/lib/external.mjs`),
attributed via inherited `AGENT_ORCH_*` or host session env vars (interactive sessions skipped).
Non-command headless agents that start and exit while no dashboard runs are missed. Display rules
are in `references/dashboard.md`, "Agents it finds on its own".

## Cost and limits

- **`$ORCH agents`** lists each CLI, its version, its login state, whether its delegate relay is
  installed, and the model policy. Beside each tier it shows that tier's results on this machine
  over the last 30 days; `references/tiers.md` says what the figures mean.
- **Usage limits.** The Claude and Codex subscriptions meter use in a 5-hour window and a weekly
  window. `$ORCH agents` shows the share of each window that is used, and the dashboard header shows
  the same. The reading is for information only, even a window at 100% or a limit status (`SKILL.md`,
  "Usage limits"). Gemini quota is unknown. A task that a limit stops resumes on
  another ready agent, any of the other two.
  - Claude reports its limits in every headless session's stream (`rate_limit_event`). `orch.mjs`
    caches the newest reading it sees, and `agents --refresh` takes a fresh one with a minimal turn.
  - Codex writes its limits into its session logs (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`),
    so the reading reflects the most recent Codex session on this machine, interactive or
    delegated. A window whose reset time has passed is shown as reset.
- Every task is a full agent session on the user's subscription or API key. Give every write task
  a `--timeout` (`1h` to `2h` for implementation, `20m` for a review).
- **Every task has a cost and a budget.** `start` writes the model's price and the task's budget into
  its brief; `$ORCH cost` shows what a task and the tasks it started have spent against it, and, with
  no task, what each tier costs here per accepted task (`references/tiers.md`, "Return on cost").
- **Waiting needs no model.** A task that waits for something outside it parks (`SKILL.md`, "Delegate
  well"): `$ORCH park-until [--every 2m] [--for 6h] [--why TEXT] -- <command>`. A watcher with no
  model checks the command, and resumes the same session when it exits 0, when `--for` passes, when a
  message arrives, or when one of the task's child tasks finishes (`references/messages.md`). A task
  never sleeps, naps or polls in its session for more than a few minutes: `nap` refuses once its
  naps in one attempt pass 10 minutes.
- Claude's `--max-budget-usd` and `--max-turns` cap a runaway session. Codex has no budget flag, and
  Gemini's CLI budget flag is not checked; use `--timeout`, and the tier that the task's complexity calls for.
  Gemini can report tokens while a task runs. The orchestrator prices those step counts until
  final totals arrive. Without final totals, the count stays approximate. Without any counts,
  usage and cost are unknown (`references/tiers.md`, "Prices").
- A resumed Codex thread re-reads its whole history on every turn, so long rework loops on Codex
  grow its input tokens quickly.
