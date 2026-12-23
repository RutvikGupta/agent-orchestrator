#!/usr/bin/env node
// Antigravity (agy) SessionStart hook: tells a new main session to read the agent-orchestrator
// skill before its first reply. Delegated tasks (AGENT_ORCH_DEPTH or AGENT_ORCH_TASK) print
// nothing: their brief already covers how to delegate. Always exits 0.

import fs from "node:fs";
import { fileURLToPath } from "node:url";

try {
  process.on("uncaughtException", () => process.exit(0));
  process.stdout.on("error", () => {});
  if (!process.env.AGENT_ORCH_DEPTH && !process.env.AGENT_ORCH_TASK) {
    const skillFile = fileURLToPath(new URL("../../SKILL.md", import.meta.url));
    if (fs.existsSync(skillFile)) {
      const systemMessage =
        `This session uses the agent-orchestrator skill by default. Before your first reply, if its instructions are not already in your context, read ${skillFile} and work as it says: delegate by default, plan as data, keep up to 10 agents busy, and review, accept and integrate their results. For a quick question or a few-minute edit, answer directly without starting a run.`;
      process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage } }] })}\n`);
    }
  }
} catch {}
process.exitCode = 0;
