# Dispatch and poll

Check that `agy login --status` exits successfully. Keep the account details private.
Use `agy models` to find the model ID. Pick a fresh absolute output directory per attempt.
Reusing a directory replaces the previous artifacts.

```sh
node /path/to/antigravity-delegate/scripts/relay.mjs \
  --brief /path/to/brief.md --cd /path/to/worktree --out-dir /path/to/attempt-1 \
  --model gemini-4-hydrogen --effort low --sandbox disabled --timeout 20m
```

Omit `--brief` to read standard input. The relay passes the brief as the argument to
`agy -p` and closes standard input. Keep secrets out of the brief and permission rules.
Add `--session ID` to resume with `--conversation`. The ID is `sessionId` in the previous result.

## Inspect a run

Follow `events.jsonl` for progress in the Claude stream-json format. Each line is a JSON
object. The original stream is in `agy-events.jsonl`. Read `stderr.txt` for diagnostics and
`final.txt` for the answer. The relay writes `result.json` last, including the run status,
changed paths, session ID and usage. Check the tool results too. A denied action can leave
the conversation successful.

The result records the requested `model` and `effort`. The combined ID is `agyModel`.
When no model is specified, the relay reads that ID from the first event.
Each response step supplies actual token counts. `inputTokens` excludes `cacheReadTokens`.
`outputTokens` already includes thinking. A resumed conversation's final totals include
earlier turns, so the relay sums only the new steps for that attempt.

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

The relay selects `accept-edits`. With the sandbox disabled, commands and workspace edits
run without prompts unless a rule intervenes. With `--sandbox enabled`, it selects
`proceed-in-sandbox` and denies `unsandboxed(*)`. It leaves inherited command, sandbox
escape and network grants out of the sandbox profile. In a macOS test, a command could read
a sibling directory under the system temporary folder. It could not read a separate folder
under the home directory or resolve an external domain. Keep sensitive data out of shared
temporary folders. See the [sandbox guide](https://antigravity.google/docs/sandbox).

`--read-only` and `--no-edit` are mutually exclusive. Both compare the git tree, status,
dirty and ignored files, and index entries before and after the run. A proven change sets
`readOnlyViolation` to `true` and fails an otherwise successful run. An incomplete check
returns `null` unless another check proves a change. The check cannot undo changes.
