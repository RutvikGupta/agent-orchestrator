#!/usr/bin/env node
// Claude Code / Codex PostToolUse hook and Antigravity (agy) PreInvocation hook: hands an
// orchestrated agent the messages its orchestrator sent with `orch.mjs send`, as context, and marks
// them read. Registered as `node <skill>/scripts/hooks/orch-inbox.mjs` (or with `PostToolUseFailure`
// or `PreInvocation` as argv[2]). A session that `start` did not launch has no AGENT_ORCH_RUN and
// AGENT_ORCH_TASK, and the hook exits before loading anything else. When unread messages exist and
// argv[2] is omitted, it also checks stdin for Antigravity's `hookEventName: "PreInvocation"`. The
// hook never fails the tool call or model call: it always exits 0.

const runId = process.env.AGENT_ORCH_RUN;
const taskId = process.env.AGENT_ORCH_TASK;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // a run or task id, never a path

async function readEventName() {
  if (process.stdin.isTTY) return "";
  const text = await new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      process.stdin.destroy();
      resolve(data);
    };
    const timer = setTimeout(done, 200);
    process.stdin.setEncoding("utf8").on("data", (chunk) => { data += chunk; }).on("end", done).on("error", done);
  });
  try {
    const input = JSON.parse(text);
    return input && typeof input === "object" && !Array.isArray(input) && typeof input.hookEventName === "string"
      ? input.hookEventName
      : "";
  } catch {
    return "";
  }
}

async function deliver() {
  process.on("uncaughtException", () => process.exit(0));
  process.stdout.on("error", () => {});
  const { default: path } = await import("node:path");
  const { RUNS_DIR } = await import("../lib/config.mjs");
  const { USER_FIRST, childHint, fromAgent, isShared, markRead, readInbox, replyHint, senderLabel, steeredNote, syncInboxAcked } = await import("../lib/inbox.mjs");
  const dir = path.join(RUNS_DIR, runId, "tasks", taskId);
  const unread = readInbox(dir).filter((m) => !m.read);
  if (!unread.length) {
    syncInboxAcked(dir);
    return;
  }
  // A message from an agent this one started (a finish notice or a question) is labelled with that
  // agent's run and task, never as from the user; so is a note another worker of the run shared.
  const additionalContext = unread.map((m) => `${senderLabel(m)} (${m.time}): ${m.text}${m.steered ? `\n${steeredNote(m.steered)}` : ""}${m.from === "user" ? `\n${USER_FIRST} ${replyHint(runId, taskId)}` : fromAgent(m) && !isShared(m) ? `\n${childHint(m)}` : ""}`).join("\n");
  const mode = process.argv[2] || (await readEventName());
  if (mode === "PreInvocation") {
    process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: additionalContext } }] })}\n`);
  } else {
    // Registered for PostToolUse and, so that a stopped command delivers too, PostToolUseFailure.
    const hookEventName = mode === "PostToolUseFailure" ? "PostToolUseFailure" : "PostToolUse";
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } })}\n`);
  }
  markRead(dir, unread.map((m) => m.id), { attempt: Math.max(...unread.map((m) => m.attempt || 1)) });
}

if (runId && taskId && NAME.test(runId) && NAME.test(taskId)) {
  try {
    await deliver();
  } catch {}
}
process.exitCode = 0;
