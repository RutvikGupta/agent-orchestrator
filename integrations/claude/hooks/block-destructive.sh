#!/usr/bin/env bash
# Shared PreToolUse hook (Claude Code and Codex) — denies irreversible commands in delegated tasks
# (git reset --hard, whole-tree git checkout/restore, git clean -f, git stash drop/clear, force
# pushes, package/image publishes, and PR merges unless started with --allow-merge), plus reading
# .env* and similar secret files when opted in per repository ("denyEnv": true).
#
# Main sessions (AGENT_ORCH_TASK unset) exit 0 immediately without starting Node.
# Claude Code and Codex use exit 2 and stderr on refusal. Any error or missing Node fails open.

IFS= read -r -d '' input || :
legacy_event='"hook_event_name"[[:space:]]*:[[:space:]]*"(beforeShellExecution|preToolUse)"'
allow() {
  if [[ $input =~ $legacy_event ]]; then printf '{}\n'; fi
  exit 0
}
[[ -n "${AGENT_ORCH_TASK:-}" ]] && command -v node >/dev/null 2>&1 || allow

# Resolve through symlinks (install.sh links ~/.claude/hooks/block-destructive.sh -> repo) so the
# checkout's own orch-deny.mjs runs, falling back to the installed skill directory.
src="${BASH_SOURCE[0]}"
while [[ -L "$src" ]]; do
  dir=$(cd -P "$(dirname "$src")" && pwd)
  target=$(readlink "$src")
  [[ "$target" == /* ]] && src="$target" || src="$dir/$target"
done
repo=$(cd -P "$(dirname "$src")/../../.." && pwd)
hook="$repo/skills/agent-orchestrator/scripts/hooks/orch-deny.mjs"
[[ -f "$hook" ]] || hook="$HOME/.agents/skills/agent-orchestrator/scripts/hooks/orch-deny.mjs"
[[ -f "$hook" ]] || allow

# Only relay an explicit refusal after Node finishes successfully.
reply=$(node "$hook" --wrapper 3<<< "$input" 2>/dev/null) || allow
case "$reply" in
  "json "*) printf '%s\n' "${reply#json }" ;;
  "refuse "*) printf '%s\n' "${reply#refuse }" >&2; exit 2 ;;
  *) allow ;;
esac
