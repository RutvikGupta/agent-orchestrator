# Dispatch and poll

Authenticate with Cursor Agent before dispatching. Run the relay with an absolute output directory
for each attempt so a supervisor can identify the process and poll its artifacts.
Reusing an output directory sequentially replaces the artifacts and creates a fresh private
permission profile.

```sh
node /path/to/cursor-delegate/scripts/relay.mjs \
  --brief /path/to/brief.md --cd /path/to/worktree --out-dir /path/to/attempt-1 \
  --model gemini-helium --effort low --sandbox disabled --timeout 20m
```

Omit `--brief` to read stdin. The relay sends the brief to Cursor over stdin in both cases. Add
`--session ID` with a fresh output directory and a new brief to resume the same chat.

While it runs, follow `events.jsonl` for Claude-shaped progress and `cursor-events.jsonl` for
Cursor's original output. The model's thinking is in `events.jsonl` too, so a long think counts as activity. When the relay exits, read `result.json` for status, session ID, changed
paths and token counts, `final.txt` for the report, and `stderr.txt` for diagnostics. Cursor's
`inputTokens` excludes cache reads, and Cursor supplies token counts without dollar cost only in its
final event.

**No attribution.** The per-run config turns off Cursor's commit and pull-request attribution
(`attributeCommitsToAgent`, `attributePRsToAgent`), which Cursor turns on by default: a delegated
commit gets no `Co-authored-by: Cursor` trailer.

**The running estimate.** Until Cursor's final event supplies actual totals, the relay emits running
token estimates on assistant events in `events.jsonl` and replaces them with final totals in
`result.json` (`usage`, keeping `usageEstimate`), calibrating per model in `usage-calibration.json`
(see `scripts/usage-estimate.mjs`).
`result.json` keeps the supplied base ID in `model` and the selected effort in `effort`.
`cursorModel` holds the ID passed to Cursor, including the effort suffix when supplied. If Cursor
selects its default, the relay records the model name from its init event when available.

Repeat `--allow` and `--deny` with quoted Cursor rules. This version matched
`Shell(gh pr merge *)`, `Shell(git push --force*)`, `Read(/abs/dir/**)` and `Write(/abs/file)`.
The relay accepts `Shell`, `Read`, `Write`, `WebFetch` and `Mcp` rules.
[Cursor CLI permission syntax](https://cursor.com/docs/cli/reference/permissions)
The private per-run profile combines those rules with the user's allow and deny lists and the
`.cursor/cli.json` permissions from the git root through the working directory. Cursor's own
project loader replaces arrays, so the relay passes `--disable-project-configs` after merging
the project rules.
`projectConfigPaths` in `result.json` lists the merged files. An unreadable or malformed project
config fails dispatch. The profile shares the chat store with the parent Cursor config.

For `--read-only`, Plan mode can run shell commands like `git diff --stat`, while the relay adds
`Write(**)` and `Write(**/*)` to block file edits (use `Write(**/*)` in custom `--deny` rules).
Shell calls use separate permissions, so the tripwire compares git status and fingerprints dirty and
ignored files and their index entries. A proven change sets `readOnlyViolation: true` and fails an
otherwise successful run. Incomplete coverage, such as an unreadable path, nested repository, or
exceeded fingerprint budget, yields `null` unless another check proves a change.
The tripwire skips gitignored tool caches
(`__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `node_modules/.cache`,
`.DS_Store` and `.spannercg/*.db-wal`/`.db-shm`).
