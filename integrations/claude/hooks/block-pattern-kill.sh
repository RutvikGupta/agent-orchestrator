#!/usr/bin/env bash
# PreToolUse hook (Claude Code and Codex) / beforeShellExecution hook (legacy) — refuses shell commands that kill processes by
# pattern: `pkill`, `killall`, `kill $(pgrep ...)`, and `pgrep ... | xargs kill`. A pattern
# reaches processes the agent did not start; on macOS `pkill -f "<pattern>" -n` also treats `-n`
# as a second pattern, which once killed Docker Desktop, caffeinate and other sessions.
# Agents must stop what they started the way they started it, or kill one confirmed PID.
#
# Claude Code and Codex use exit 2 and stderr. beforeShellExecution uses a JSON permission decision.
# Anything unparsable is allowed.

IFS= read -r -d '' INPUT || :
legacy_event='"hook_event_name"[[:space:]]*:[[:space:]]*"beforeShellExecution"'
allow() {
  if [[ $INPUT =~ $legacy_event ]]; then printf '{}\n'; fi
  exit 0
}
# Fast path: only run jq/grep when the raw JSON can decode to pkill, killall, or pgrep.
# \u and non-ASCII bytes go through jq so unicode escapes and non-ASCII text are never missed.
LC_ALL=C
case "$INPUT" in
  *pkill*|*killall*|*pgrep*|*'\u'*|*[![:ascii:]]*) ;;
  *) allow ;;
esac

BEFORE_SHELL_EXECUTION=$(printf '%s' "$INPUT" | jq -r 'select(.hook_event_name == "beforeShellExecution") | "yes"' 2>/dev/null)
CMD=$(printf '%s' "$INPUT" | jq -r '
  if .hook_event_name == "beforeShellExecution" then .command
  else .tool_input.command // .tool_input.cmd end
  | if type == "array" then join(" ") elif type == "string" then . else empty end
' 2>/dev/null)

allow() {
  if [[ "$BEFORE_SHELL_EXECUTION" == yes ]]; then printf '{}\n'; fi
  exit 0
}
[[ -z "$CMD" ]] && allow

# A word in command position: line start, after ; & | ( ` $( or a quote, after a wrapper such as
# sudo/xargs/env, or as the script of `bash -c` / `sh -lc`.
Q="[\"']"
ASSIGN="[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*"
WRAP="(sudo|xargs|env|exec|command|nohup|time)([[:space:]]+(-[^[:space:]]+|${ASSIGN}))*[[:space:]]"
SHC="(ba|z)?sh[[:space:]]+-[a-z]*c[[:space:]]+${Q}?"
LEAD="(^|[;&|(\`]|${Q}|\\\$\(|(^|[[:space:];&|(\`])${WRAP}|(^|[[:space:]/])${SHC}|(^|[;&|][[:space:]]*)(${ASSIGN}[[:space:]]+)+)[[:space:]]*"
reason=""
if printf '%s\n' "$CMD" | grep -Eq "${LEAD}(/usr/bin/|/bin/)?(pkill|killall)([[:space:]]|$)"; then
  reason="pkill/killall"
elif printf '%s\n' "$CMD" | grep -Eq "${LEAD}kill([[:space:]][^;&|]*)?(\\\$\(|\`)[[:space:]]*(/usr/bin/)?pgrep"; then
  reason="kill \$(pgrep ...)"
elif printf '%s\n' "$CMD" | grep -Eq "pgrep[^;]*\|[[:space:]]*xargs([[:space:]]+-[^[:space:]]+)*[[:space:]]+kill"; then
  reason="pgrep | xargs kill"
fi
[[ -z "$reason" ]] && allow

MSG="Blocked: $reason kills processes by pattern, which can reach processes you did not start. Stop what you started the way you started it (the host's task-stop tool for a background command, orch.mjs stop or close for an orchestrated task), or kill one PID after confirming it with: ps -p <pid> -o command="
if [[ "$BEFORE_SHELL_EXECUTION" == yes ]]; then
  jq -cn --arg message "$MSG" '{permission: "deny", user_message: $message, agent_message: $message}'
else
  printf '%s\n' "$MSG" >&2
  exit 2
fi
