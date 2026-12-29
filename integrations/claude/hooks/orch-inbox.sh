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

# When inbox-acked matches the exact byte lengths of both inbox.jsonl and inbox-read.jsonl and
# the last line of inbox.jsonl still carries the acked id, nothing has changed.
acked="$dir/inbox-acked"
read_file="$dir/inbox-read.jsonl"
if [[ -f "$acked" && -f "$read_file" && -s "$read_file" ]]; then
  LC_ALL=C
  IFS=' ' read -r ack_in ack_rd ack_id < "$acked" || :
  IFS= read -r -d '' in_data < "$inbox" || :
  IFS= read -r -d '' rd_data < "$read_file" || :
  tail_in="${in_data%$'\n'}"
  last_line="${tail_in##*$'\n'}"
  if [[ -n "$ack_in" && -n "$ack_rd" && -n "$ack_id" \
     && "$ack_in" == "${#in_data}" && "$ack_rd" == "${#rd_data}" \
     && "$last_line" == *"\"id\":\"$ack_id\""* ]]; then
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

node_bin="${AGENT_ORCH_NODE:-}"
if [[ -z "$node_bin" || ! -x "$node_bin" ]]; then
  node_bin=$(command -v node 2>/dev/null || :)
fi
[[ -f "$hook" && -n "$node_bin" && -x "$node_bin" ]] || exit 0
exec "$node_bin" "$hook" "$@"
