# Working on this repository

This repository holds the Agent Orchestrator skill and CLI (which runs Claude Code, Codex, and
Gemini sessions as background agents), its live dashboard, its delegate skills, and the host
integrations for Claude Code, Codex, and Antigravity.

It is installed live: `~/.agents/skills/<skill>` and the hook files under `~/.claude/` are
symlinks into this checkout (`~/agent-orchestrator`), so a change here reaches every session at once.

## Rules

- Commit coherent units of work on `main`, or on a branch merged into `main` with `--no-ff`, and
  push `main` to `origin` right after each commit or merge, because this checkout is installed live
  and other sessions pull `main`. Do not leave changes uncommitted or unpushed at the end of a task,
  and do not force-push, because history rewrites break other checkouts on a public repository.
- Use the repository's own git identity (set in `.git/config`) rather than a work email, because
  commits are published on a public repository.
- This repository is public: run `bash tools/check-public.sh` before every push and push only after
  it passes. It checks tracked files and unpushed commit messages against a private denylist kept
  outside the repository; do not commit that denylist.
- Keep the repository free of anything internal to an employer or customer (no company, customer, or
  internal system names, hostnames, IP addresses, repository URLs, emails, or Slack IDs), because
  everything pushed here is public; use neutral examples such as `example-org/example-repo`.
- Keep secrets and tokens out of files and commit messages, because the repository is public.
- Test the orchestrator from the repository root before each push that changes it:
  `bash tools/test.sh` for the full suite, `bash tools/test.sh --quick` for the quick lane, or
  `bash tools/test.sh <file>...` for selected files. Override worker concurrency with
  `AGENT_ORCH_TEST_CONCURRENCY`.
- Before you land a change to `skills/agent-orchestrator/SKILL.md` that is meant to change what agents
  do, compare agents with and without it: `node tools/skill-eval/run.mjs compare --old origin/main
  --max-cost <usd>` (`tools/skill-eval/README.md`), because the test suite checks only its length and
  links. All jobs cost about $20, so tell the user the cost and ask first, and pass `--case` for the jobs
  the edit touches. Skip it for typos, links and moved text.
- Use only Node's standard library (no third-party dependencies), so the skills and relays run
  anywhere Node 18+ is installed without `npm install`.
