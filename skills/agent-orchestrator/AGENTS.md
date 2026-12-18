# Working on the agent-orchestrator skill

This folder is installed live via symlink at `~/.agents/skills/agent-orchestrator`, so edits affect
every running Claude Code, Codex, and Antigravity session at once. See `../../AGENTS.md` for
public-repository, commit, and push rules.

## Rules

- Run tests with `../../tools/test.sh` (`--quick` or `<file>...`), or `bash tools/test.sh` from the
  repository root (override worker concurrency with `AGENT_ORCH_TEST_CONCURRENCY`).
- Drive tests through the CLI against temporary folders and fake relays (`tests/helpers.mjs`,
  `tests/fixtures/`); import internal modules only for pure functions fixtures cannot reach, so
  tests catch CLI wiring regressions.
- Tests synchronize with the helpers' handshakes rather than sleeps: `f.finished` waits for a
  finished result, `f.ready` and `f.release` (with the fake relay's `hold`) decide when a relay
  ends, and `f.waitAfterPoll` changes a fixture after `wait`'s first poll. A relay can publish its
  result and exit between two reads, so a guessed delay is flaky. `tests/README.md` has the details.
- Do not use the live state root (`~/.local/state/agent-orchestrator`) or live dashboard port (4777)
  in tests or experiments, because live sessions on this machine share them. Use temporary folders
  through `AGENT_ORCH_HOME`, `AGENT_ORCH_SKILLS_DIR`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME`, plus a
  free port.
- Run the copy of `scripts/orch.mjs` in your own working directory rather than the live symlinked
  copy, so tests exercise your edits instead of installed code.
- Do not run `pkill`, `killall`, or `kill $(pgrep ...)`, because pattern kills reach other sessions
  and host apps (hooks block them on Claude Code and Codex). Stop only processes you started, by PID.
- Keep CLI output, exit codes, file formats, and HTTP endpoints stable unless the task changes them,
  because other sessions and agents parse them.
- Write `SKILL.md` and `references/*.md` in plain English with short sentences and terms defined on
  first use, and update them when behavior changes, because agents read them directly to steer runs.
- Keep `SKILL.md` at most 300 lines (`tests/skill-doc.test.mjs` checks it), so every session pays a
  bounded startup cost; put step detail under `references/` and point to it from the step.
