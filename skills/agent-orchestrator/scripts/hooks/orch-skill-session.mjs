#!/usr/bin/env node
// Antigravity (agy) SessionStart hook: tells a new main session to read the agent-orchestrator
// skill before its first reply. Delegated tasks (AGENT_ORCH_DEPTH or AGENT_ORCH_TASK) print
// nothing: their brief already covers how to delegate. Neither does a sub-agent that a session starts
// with `invoke_subagent`: the hook runs for it too, and its event names the session above it as
// `rootConversationId`. Always exits 0.

import fs from "node:fs";
import { fileURLToPath } from "node:url";

async function isSubAgent() {
  if (process.stdin.isTTY) return false;
  const timer = setTimeout(() => process.stdin.destroy(), 1000); // a host that leaves the pipe open
  let text = "";
  try {
    for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  } catch {}
  clearTimeout(timer);
  try {
    const { conversationId, rootConversationId } = JSON.parse(text);
    return Boolean(rootConversationId) && rootConversationId !== conversationId;
  } catch {
    return false; // no event to read
  }
}

try {
  process.on("uncaughtException", () => process.exit(0));
  process.stdout.on("error", () => {});
  if (!process.env.AGENT_ORCH_DEPTH && !process.env.AGENT_ORCH_TASK && !(await isSubAgent())) {
    const skillFile = fileURLToPath(new URL("../../SKILL.md", import.meta.url));
    if (fs.existsSync(skillFile)) {
      const systemMessage =
        `This session uses the agent-orchestrator skill by default. Before your first reply, if its instructions are not already in your context, read ${skillFile} and work as it says: delegate by default, plan as data, keep up to 10 agents busy, and review, accept and integrate their results. For a quick question or a few-minute edit, answer directly without starting a run.`;
      process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage } }] })}\n`);
    }
  }
} catch {}
process.exitCode = 0;
