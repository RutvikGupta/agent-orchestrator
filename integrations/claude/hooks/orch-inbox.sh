#!/usr/bin/env bash
# Fast wrapper for orch-inbox.mjs (Claude Code / Codex PostToolUse & PostToolUseFailure,
# Antigravity PreInvocation). Exits 0 without starting Node when the task has no unread messages;
# otherwise execs orch-inbox.mjs with the same arguments and stdin. Never fails a tool call.

run_id="${AGENT_ORCH_RUN:-}"
task_id="${AGENT_ORCH_TASK:-}"
[[ -n "$run_id" && -n "$task_id" ]] || exit 0
name_re='^[A-Za-z0-9][A-Za-z0-9._-]*$'
[[ $run_id =~ $name_re && $task_id =~ $name_re ]] || exit 0

if [[ -n "${AGENT_ORCH_HOME:-}" ]]; then
  state_root="$AGENT_ORCH_HOME"
elif [[ -n "${XDG_STATE_HOME:-}" ]]; then
  state_root="$XDG_STATE_HOME/agent-orchestrator"
else
  state_root="${HOME}/.local/state/agent-orchestrator"
fi

dir="$state_root/runs/$run_id/tasks/$task_id"
inbox="$dir/inbox.jsonl"
[[ -f "$inbox" && -s "$inbox" ]] || exit 0

# When inbox-acked records the exact byte length and last message id of inbox.jsonl after all
# messages were marked read (and inbox-read.jsonl is still present), nothing new has arrived.
acked="$dir/inbox-acked"
if [[ -f "$acked" && -f "$dir/inbox-read.jsonl" && -s "$dir/inbox-read.jsonl" ]]; then
  LC_ALL=C
  IFS=' ' read -r ack_len ack_id < "$acked" || :
  IFS= read -r -d '' data < "$inbox" || :
  if [[ -n "$ack_len" && "$ack_len" == "${#data}" && ( -z "$ack_id" || "$data" == *"$ack_id"* ) ]]; then
    exit 0
  fi
fi

hook=""
if [[ -n "${AGENT_ORCH_INBOX_HOOK:-}" && "${AGENT_ORCH_INBOX_HOOK}" == *.mjs && -f "${AGENT_ORCH_INBOX_HOOK}" ]]; then
  hook="$AGENT_ORCH_INBOX_HOOK"
else
  src="${BASH_SOURCE[0]}"
  while [[ -L "$src" ]]; do
    sdir=$(cd -P "$(dirname "$src")" && pwd)
    target=$(readlink "$src")
    [[ "$target" == /* ]] && src="$target" || src="$sdir/$target"
  done
  repo=$(cd -P "$(dirname "$src")/../../.." && pwd)
  hook="$repo/skills/agent-orchestrator/scripts/hooks/orch-inbox.mjs"
  [[ -f "$hook" ]] || hook="$HOME/.agents/skills/agent-orchestrator/scripts/hooks/orch-inbox.mjs"
fi

[[ -f "$hook" ]] && command -v node >/dev/null 2>&1 || exit 0
exec node "$hook" "$@"
