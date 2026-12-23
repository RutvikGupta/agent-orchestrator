# Dispatch and poll

Check that `agy login --status` exits successfully. Keep the account details private.
Use `agy models` to find the model ID. Pick a fresh absolute output directory per attempt.
Reusing a directory replaces the previous artifacts.

```sh
node /path/to/antigravity-delegate/scripts/relay.mjs \
  --brief /path/to/brief.md --cd /path/to/worktree --out-dir /path/to/attempt-1 \
  --model gemini-helium --effort low --sandbox disabled --timeout 20m
```

Omit `--brief` to read standard input. The relay sends the whole brief to `agy` as one JSON
message on standard input. It disables slash commands so a leading slash reaches the model
as text. Keep secrets out of the brief and permission rules.
Add `--session ID` to resume with `--conversation`. The ID is `sessionId` in the previous result.

## Inspect a run

Follow `events.jsonl` for progress in the Claude stream-json format. Each line is a JSON
object. The original stream is in `agy-events.jsonl`. Read `stderr.txt` for diagnostics and
`final.txt` for the answer. The relay writes `result.json` last, including the run status,
changed paths, session ID and usage. Check the tool results too. A denied action can leave
the conversation successful.

Antigravity can hold back later events until a background command finishes. After 15 minutes
without an event, the relay checks for a live child of `agy`. If it finds one, it waits another
15 minutes. Otherwise it stops `agy` and writes a `timeout` result. An explicit `--timeout`
still bounds the whole turn, including time spent running commands.

The result records the requested `model` and `effort`. The combined ID is `agyModel`.
When no model is specified, the relay reads that ID from the first event.
Each response step supplies actual token counts. `inputTokens` excludes `cacheReadTokens`.
`outputTokens` already includes thinking. A resumed conversation's final totals include
earlier turns, so the relay sums only the new steps for that attempt. On resume,
`duration_ms` measures elapsed time for the current attempt.

## Set permissions

The relay reads `~/.gemini/antigravity-cli/settings.json`. It keeps saved denies and
review requests and passes the combined rules through `--settings` for one run.
An unreadable or invalid settings file stops dispatch. Nothing is written to that file.

Repeat `--allow` and `--deny` with quoted rules. Unsupported patterns fail at startup.

| Rule | Effect |
| --- | --- |
| `Shell(git push * --force*)` | Matches the command with wildcard words and a flag prefix. |
| `Read(/path/to/private/**)` | Covers the folder and its contents. |
| `Write(file.txt)` | Covers file tools at that path, relative to the workspace. |
| `WebFetch(example.org)` | Controls reads from the domain and its subdomains. |
| `Mcp(example/tool)` | Controls one Model Context Protocol tool. Use `example/*` for the server. |

Browser navigation has its own rule. Only an explicit `--allow 'execute_url(*)'` removes
the relay's default deny. Saved denies still apply. See the
[Antigravity permissions guide](https://antigravity.google/docs/permissions).

The relay selects `accept-edits` and lets plans proceed without waiting for artifact review.
With the sandbox disabled (including `--read-only` and `--no-edit` without `--sandbox`),
commands, workspace edits, built-in `search_web`, and MCP calls run without prompts unless a rule
intervenes; when `firecrawl.server` is configured, the relay adds `mcp(<server>/<tool>)` to
`allow` (subject to saved `deny` and `ask` rules). File restrictions alone do not limit MCP calls.

With `--sandbox enabled`, the relay selects `proceed-in-sandbox` and denies `unsandboxed(*)` and
`mcp(*)`. It removes `mcp(*)` and saved global command, sandbox escape and `read_url` grants from
the sandbox profile, leaving no Firecrawl or terminal network access; explicit `--allow` flags
(such as `WebFetch(example.org)` or `execute_url(*)`) and Antigravity Project and Shared rules
still apply. Check those scopes for grants before relying on isolation.

In a macOS test, a command could read a sibling directory under the system temporary
folder. It could not read a separate folder
under the home directory or resolve an external domain. Keep sensitive data out of shared
temporary folders. See the [sandbox guide](https://antigravity.google/docs/sandbox).

`--read-only` and `--no-edit` are mutually exclusive. Both compare the git tree, status,
dirty and ignored files, and index entries before and after the run. A proven change sets
`readOnlyViolation` to `true` and fails an otherwise successful run. An incomplete check
returns `null` unless another check proves a change. The check cannot undo changes.
The tripwire skips gitignored tool caches
(`__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `node_modules/.cache`,
`.DS_Store` and `.spannercg/*.db-wal`/`.db-shm`).
