# Antigravity CLI (`agy`) hooks

`hooks.example.json` registers the orchestrator's four Antigravity lifecycle hooks as named entries:

- `agent-orchestrator-session` (`SessionStart`): injects a short system message telling a new main session to read `agent-orchestrator/SKILL.md`. Skips delegated tasks.
- `agent-orchestrator-inbox` (`PreInvocation`): delivers unread `orch.mjs send` messages into a delegated Gemini task before the next model call and marks them read. Skips main sessions.
- `agent-orchestrator-ask` (`PreToolUse`, matcher `ask_question`): denies the `ask_question` dialog in any delegated task, and in a main session while its runs have work in flight.
- `agent-orchestrator-stop` (`Stop`): keeps a main session (or coordinator) from ending its turn while items wait on it or a running task has no live `wait`, once per set of items.

## Where the file goes

Copy or merge `hooks.example.json` into `.agents/hooks.json` in your workspace. Each top-level key is a hook name, so you can merge these four entries alongside your own hooks without replacing them.

Workspace placement (`.agents/hooks.json`) is verified on `agy` 1.5.30. Global hook placement (under `~/.gemini/`) was not verified, and `install.sh` does not write to `~/.gemini/`.

## Permissions

Running `orch.mjs` from `agy` needs its commands outside Antigravity's terminal sandbox (the sandbox blocks process inspection and cross-directory git operations). Add a scoped allow rule for the script path — for example `command(node /absolute/path/to/orch.mjs)` — rather than a blanket shell or `node` allow. See `skills/agent-orchestrator/references/monitor.md` ("Waiting from Antigravity") for the full waiting and permission setup.
