#!/usr/bin/env node
// Shared PreToolUse hook for delegated tasks (Claude Code, Codex, and Antigravity).
// Denies irreversible commands by default (destructive git commands, force pushes, package
// publishes, and PR merges unless AGENT_ORCH_ALLOW_MERGE=1) and secret-file reads when opted in
// (AGENT_ORCH_DENY_ENV=1). Main sessions (AGENT_ORCH_TASK unset) always pass through.
//
// Claude Code / Codex: exit 2 + reason on stderr (allow: exit 0, empty output).
// Antigravity: exit 0 + {"decision":"deny","reason":"..."} on stdout (allow: empty output).
// With --wrapper (used by integrations/claude/hooks/block-destructive.sh), reads fd 3 and prints
// "refuse <reason>" or "json <payload>" on stdout so the shell wrapper fails open on any crash.
// Any malformed input or internal error fails open.

import fs from "node:fs";
import { evaluateHookPayload } from "../lib/deny-guard.mjs";

function main() {
  process.on("uncaughtException", () => process.exit(0));
  process.stdout.on("error", () => {});
  if (!process.env.AGENT_ORCH_TASK) return;

  const wrapper = process.argv.includes("--wrapper");
  let raw = "";
  try {
    raw = fs.readFileSync(wrapper ? 3 : 0, "utf8");
  } catch {
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  const verdict = evaluateHookPayload(payload, process.env);
  if (verdict.decision !== "deny") {
    if (!wrapper && verdict.format === "legacy") process.stdout.write("{}\n");
    return;
  }

  if (verdict.format === "agy") {
    const out = JSON.stringify({ decision: "deny", reason: verdict.reason });
    process.stdout.write(wrapper ? `json ${out}\n` : `${out}\n`);
    return;
  }
  if (verdict.format === "legacy") {
    const out = JSON.stringify({ permission: "deny", user_message: verdict.reason, agent_message: verdict.reason });
    process.stdout.write(wrapper ? `json ${out}\n` : `${out}\n`);
    return;
  }
  if (wrapper) {
    process.stdout.write(`refuse ${verdict.reason}\n`);
    return;
  }
  process.stderr.write(`${verdict.reason}\n`);
  process.exitCode = 2;
}

try {
  main();
} catch {
  process.exitCode = 0;
}
