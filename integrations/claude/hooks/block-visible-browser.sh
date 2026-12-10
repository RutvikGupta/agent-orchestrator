#!/usr/bin/env bash
# PreToolUse: protect the user's desktop from delegated browser automation.
[[ -n "${AGENT_ORCH_TASK:-}" ]] || exit 0

node - 3<&0 <<'NODE'
const fs = require('node:fs');
let payload;
try {
  payload = JSON.parse(fs.readFileSync(3, 'utf8'));
} catch {
  process.exit(0);
}

const command = payload?.tool_input?.command;
if (payload?.tool_name === 'Bash' && typeof command === 'string' &&
    /^\s*(?:\/usr\/bin\/)?open\s+https?:\/\//i.test(command)) {
  console.error("Delegated tasks must use a hidden browser. Use chromium.launch({channel: 'chrome', headless: true}) or the equivalent in your host.\nCreate your own context and close the browser in a finally block.");
  process.exitCode = 2;
}
NODE
