# Dispatch and poll

`scripts/relay.mjs` wraps Claude Code's non-interactive `claude -p` mode, sends a brief on stdin,
captures the structured stream, and writes `delegate-relay.result.v1`.

## Before the first run

```bash
command -v claude
claude --version
claude auth status
```

The relay performs its own `claude --version` preflight and records the answer as `claudeVersion`.
When an orchestrator is itself Claude Code, the relay removes only inherited `CLAUDECODE` from the
child environment so a separate CLI process can start. It preserves credentials,
`CLAUDE_CODE_CHILD_SESSION`, and every other environment entry. Version preflight uses that same
environment.

## Dispatch

```bash
node "<skill-dir>/scripts/relay.mjs" --brief brief.txt --cd /path/to/repo
```

`<skill-dir>` is the installed folder containing this skill's `SKILL.md`.

| Flag | Effect |
| --- | --- |
| `--brief <file>` | Brief path. Omit it to read stdin. The exact text is then sent to Claude on stdin, never argv. |
| `--cd <dir>` | Child process cwd and target working root (default: current directory). |
| `--lane <name>` | Fleet lane from `delegate-setup` config. Applies that lane's dials; fails if the lane's `implementer` is not this relay. Explicit dial flags win. |
| `--out-dir <dir>` | Artifact directory (default: a fresh directory under the system temp directory). |
| `--timeout <dur>` | Relay watchdog, such as `30m`, `90s`, or `2h` (default: off). |
| `--model <name>` | Claude model alias or full name (default: Claude's configured choice). The relay does not pin a model version. |
| `--effort <level>` | Claude effort: `low`, `medium`, `high`, `xhigh`, `max`, or `ultracode`; availability depends on the model. |
| `--max-turns <n>` | Positive agentic-turn cap. |
| `--max-budget-usd <amount>` | Positive decimal spend cap for print mode. |
| `--autocompact <auto\|tokens>` | Set Claude Code's auto-compact window on Claude Code `2.1.221` or newer. The relay validates a shell-safe shape; the installed Claude CLI owns the supported range. |
| `--resume-last` | Resume the latest session for this cwd with Claude's `--continue`; send a delta brief. |
| `--session <id>` | Resume a specific session with Claude's `--resume <id>`; mutually exclusive with `--resume-last`. |
| `--read-only` | Plan mode with only Read, Glob, and Grep, plus a Git-visible change tripwire. |
| `--dangerously-skip-permissions` | Opt into Claude's `bypassPermissions`; mutually exclusive with `--read-only`. |
| `--api-key-home <dir>` | Bill this run to the API key stored in `<dir>/api-key` via `apiKeyHelper` in per-run `profile.json`. Works for fresh and resumed runs. Refused with `--untrusted`, when `<dir>/api-key` is missing or not a regular file, or when others can read it on POSIX. See [API billing](#api-billing). |
| `--allow-account-switch` | Pass `--allow-account-switch` to `claude -p` when resuming (`claude` 2.1.341+). Added automatically when resuming with `--api-key-home`. |
| `-h`, `--help` | Print the relay header and option reference. |

Values that can reach an npm `claude.cmd` launch on Windows are token- or number-validated. The brief
never reaches a shell command line.

## What the relay launches

`scripts/relay.mjs` wraps `claude -p --output-format stream-json --verbose` with the brief on stdin
(never `--bg`, which is incompatible with `-p`, and never `--bare`, which skips `CLAUDE.md` and
OAuth/keychain auth). Non-obvious behaviors (run `relay.mjs --help` for full argv details):

- The tool/permission profile and `--autocompact` (requiring Claude Code `2.1.221+`, which owns the
  accepted range) are re-passed on every fresh and resumed invocation.
- Networked runs (`--no-sandbox` or `--allow-domain '*'`) enable `WebSearch`/`WebFetch` and load
  only the configured Firecrawl MCP server (a `PreToolUse` hook blocks unlisted MCP tools);
  read-only, offline, and domain-restricted runs omit web tools and MCP. Skills, slash commands,
  connectors, and the Agent tool remain disabled while `CLAUDE.md` and local hooks still load.

## Permission reach

### Normal write-capable profile

The normal profile pairs `acceptEdits` with sandbox auto-approval on supported platforms.
`acceptEdits` accepts file edits but does not, by itself, approve ordinary shell gates in a headless
run. `autoAllowBashIfSandboxed: true` approves commands that stay inside Claude's sandbox. A command
that cannot stay sandboxed fails instead of being retried outside it. Native Windows is the explicit
exception: the relay pre-approves PowerShell because no Claude shell sandbox is available there.

The generated `profile.json`:

- uses string rules to deny common direct shell forms of `git commit`, `git push`, and nested
  `claude`, plus any command containing `claude-delegate`; aliases, scripts, and wrappers can bypass
  these speed bumps, so the brief's no-commit instruction and orchestrator review remain the boundary;
- on macOS, Linux, and WSL2, enables Claude's Bash sandbox with `failIfUnavailable: true`,
  `autoAllowBashIfSandboxed: true`, `allowUnsandboxedCommands: false`, and filesystem isolation
  explicitly enabled;
- on native Windows, leaves the unsupported sandbox unconfigured and enables Claude's PowerShell
  tool through its documented settings environment switch;
- disables Claude.ai connectors for every profile.

On supported platforms, the strict settings prevent a shell command from silently falling back to an
unsandboxed retry. Claude's sandbox covers **Bash and its child processes only**. Edit/Write remain
Claude Code tools governed by its permission system; the Claude process, local hooks, inherited
configuration, and unrelated host processes are not enclosed in a universal workspace sandbox.

Claude merges some sandbox arrays across settings scopes. Existing managed, user, project, or local
allowlists and `excludedCommands` can therefore affect the effective shell boundary, while managed
policy can further restrict or reject the run. Existing `ask` and `deny` permission rules take
precedence over sandbox auto-approval, so they can still stop a headless gate. Inspect both
`profile.json` and the effective local Claude configuration when the precise boundary matters. Use a
container or VM when only a host-level boundary is acceptable.

### Read-only profile

`--read-only` removes Edit, Write, Bash/PowerShell, Agent, MCP, skills, and commands from the child and
uses `plan` mode. Local hooks still load outside that tool surface and can write. The relay compares
parsed `git status --porcelain -z -uall` and fingerprints working-tree identity and index entries for
paths that were already dirty on every outcome, including aborts:

- `readOnlyViolation: true` — either signal proves a Git-visible change.
- `readOnlyViolation: false` — coverage was complete and neither signal detected a change.
- `readOnlyViolation: null` — coverage was incomplete, for example because git could not report or a
  dirty submodule or unreadable path could not be fingerprinted.

This detects new dirt and changes to readable, already-dirty Git-visible paths, but cannot attribute a
concurrent change. Ignored paths, submodule internals, and writes perfectly restored before the final
snapshot remain outside coverage. Inspect the diff whenever read-only integrity matters.

### Permission bypass

`--dangerously-skip-permissions` passes Claude's flag and records
`permissionMode: "bypassPermissions"` unless the init event reports another value. The explicit tool
surface, commit/push deny rules, MCP/skill restrictions, and supported-platform shell sandbox remain.
However, direct file tools can cross ordinary Claude permission boundaries. This mode requires the
human's explicit acceptance.

## Artifacts

The default artifact directory is outside the repository so relay output does not pollute
`touchedFiles`. A caller-selected `--out-dir` inside the worktree will appear in git status. For a
meaningful `--read-only` review, keep artifacts outside the worktree. The fingerprint signal excludes
only the relay-owned artifact paths, so their later writes do not prove a violation.

- `brief.txt` — exact stdin brief.
- `events.jsonl` — raw stdout bytes from `--output-format stream-json`.
- `final.txt` — final `result` event's `result` text; present even when empty.
- `stderr.txt` — complete stderr.
- `profile.json` — exact inline settings passed to Claude.
- `result.json` — stable result contract, written atomically.

## `result.json`

`result.json` is written atomically and printed as a concise summary plus final report to stdout
before exiting with `exitCode`. Core fields:

- `schema` — `"delegate-relay.result.v1"`.
- `tool` — `"claude"`.
- `status` — `completed` | `failed` | `timeout` | `aborted` | `claude_unavailable`.
- `exitCode` — Claude's exit code (`127` when missing, signal-derived when killed, or forced
  non-zero on timeout or terminal error result).
- `signal` — terminating child/relay signal when reported, otherwise `null`.
- `claudeVersion` — version preflight text, `"unknown"` on abnormal output, or `null` when missing.
- `permissionMode` — selected profile, updated from `system/init` when present.
- `sessionId` — parsed from init/result events; pass to `--session` for rework.
- `resultSubtype` — final result subtype (e.g. `success` or an error subtype).
- `finalMessage` — final result text.
- `numTurns`, `usage`, `totalCostUsd` — terminal result metadata when present.
- `touchedFiles` — final `git status --porcelain` lines for `--cd` (`[]` = clean tree, `null` = git
  unavailable; covers the whole final tree, not attribution).
- `readOnlyViolation` — present on `--read-only` and `--no-edit` (`true` / `false` / `null`, see above).

Run metadata includes `lane`, `laneSource`, `workdir`, `model`, `effort`, `maxTurns`,
`maxBudgetUsd`, optional `autocompact` (present only when requested), `timeout`, `readOnly`,
`noEdit`, `allowedDomains`, `allowGoTls`, `allowWrite`, `allowPublish`, `resumed`, `resumeLast`,
optional `billing` (`"api"`) and `apiKeyHome` (when `--api-key-home` is used),
`toolSurface`, `shellSandbox`, `dangerouslySkipPermissions`, `startedAt`, `finishedAt`, and artifact
paths (`briefPath`, `eventsPath`, `finalPath`, `stderrPath`, `settingsPath`). Failed, timed-out, and
aborted runs include `stderrTail` when available; launch, watchdog, and signal failures include
`error`.

## Wait for completion

The relay blocks. Use the orchestrator's background-command facility or foreground it for short work.
If using a shell's own background feature, completion requires both:

1. the relay process has exited; and
2. `result.json` contains a terminal `status`.

A usage error exits 2 before creating `result.json`, so also observe process exit. A missing CLI is
different: it exits 127 **with** `status: "claude_unavailable"`.

## Failure recovery

- **`claude_unavailable`:** install Claude Code, authenticate with `claude auth login`, and verify the
  same PATH the orchestrator uses.
- **`failed`:** inspect `resultSubtype`, `error`, `stderrTail`, `stderr.txt`, and the tail of
  `events.jsonl`. Common causes are authentication, a model/effort mismatch, managed policy, a missing
  sandbox dependency, or a gate that needs access outside the strict shell boundary.
- **`timeout`:** the relay sent termination to the whole process group/tree and escalated. The working
  tree may contain partial edits; inspect it before resuming or re-dispatching.
- **`aborted`:** the relay caught SIGTERM, SIGINT, or SIGHUP, terminated the implementer tree, wrote an
  outcome, then refreshed `touchedFiles` after a grace window. Native Windows cannot deliver every
  termination as a catchable Node signal; a vanished relay with no result still requires direct
  artifact/tree inspection.
- **Host `SIGKILL`:** the relay cannot catch its own SIGKILL. If the child reports SIGKILL, investigate
  host memory or supervisor deadlines.
- **Empty `finalMessage`:** inspect the raw events and diff. Require a closing report in the next brief.

Do not clean, reset, or switch branches before inspecting partial work, staged changes, and untracked
files, because the uncommitted tree is the only copy of what the run produced.

## Windows launch

Native Windows has no Claude shell sandbox: the relay pre-approves PowerShell and uses `taskkill`
for process-tree cleanup. The npm `claude.cmd` launch path is verified; direct `claude.exe` launch
is implemented but not yet verified.

## API billing

`--api-key-home <dir>` bills a Claude run to an Anthropic API key stored in `<dir>/api-key`
instead of a `claude.ai` subscription login. Create the file once through a pipe with mode `0600`:

```sh
printenv ANTHROPIC_API_KEY | (umask 077 && mkdir -p ~/.claude-api && chmod 700 ~/.claude-api && cat > ~/.claude-api/api-key && chmod 600 ~/.claude-api/api-key)
```

The relay validates that `<dir>/api-key` is a regular file readable only by the user (`0600`/`0400`
on POSIX) and registers `scripts/api-key-helper.mjs` as `apiKeyHelper` in the run's `profile.json`
(`--settings`), while clearing `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from the child
environment. The key never appears in argv, the child environment, task shell environments,
`profile.json`, logs, or `result.json`, and `profile.json` denies Read/Edit/Write (and sandbox
`denyRead`) on `<dir>/api-key`. On `claude` 2.1.341+, resuming with `--api-key-home` (or
`--allow-account-switch`) passes `--allow-account-switch` so a session started on a plan can
continue on the key (and back again once the plan resets).

## Commit boundary

The relay never commits. Claude edits; the orchestrator reviews, re-runs gates, and lands. See
[review-and-land.md](review-and-land.md).
