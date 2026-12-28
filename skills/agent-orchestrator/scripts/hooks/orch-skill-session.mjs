#!/usr/bin/env node
// Antigravity (agy) hook that keeps a main session on the agent-orchestrator skill. Three events:
//
// - SessionStart: tells a new session to read the skill before its first reply.
// - PreInvocation (named as argv[2] or by the event): says the same again once after each context cut,
//   a CHECKPOINT step in the transcript, since agy has no event for one.
// - PreToolUse with matcher `invoke_subagent`: denies the calls of the first response that uses it in a
//   conversation, and of the first one after each cut, and says how to start agents instead. The next
//   call goes through.
//
// A sub-agent that a session starts with `invoke_subagent` gets nothing: the hooks run for it too, and
// the event names the session above it as `rootConversationId`. A delegated task (AGENT_ORCH_DEPTH or
// AGENT_ORCH_TASK) gets no reminder, since its brief covers how to delegate, and every
// `invoke_subagent` there is denied, since that brief rules it out.
//
// PreInvocation runs before every model call, so it reads only what the transcript gained since the
// last one, and lists no processes. STATE_ROOT/session-hook/<conversation>.json keeps how far it read
// and what it answered; a record unused for 30 days is removed. Only PreInvocation creates it, so
// without that hook no call is denied. Any error prints nothing. Always exits 0.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // a conversation id, never a path
const CUT = '"type":"CHECKPOINT"'; // only a step's own type matches: quotes inside its text are escaped
const SAME_RESPONSE_MS = 30_000; // the calls of one response come together
const MAX_READ = 8 * 1024 * 1024; // of a long transcript seen for the first time, only the end

const skillFile = fileURLToPath(new URL("../../SKILL.md", import.meta.url));
const cli = `node ${fileURLToPath(new URL("../orch.mjs", import.meta.url))}`;
const REMINDER = `This session uses the agent-orchestrator skill by default. Before your first reply, if its instructions are not already in your context, read ${skillFile} and work as it says: delegate by default, plan as data, keep up to 10 agents busy, and review, accept and integrate their results. For a quick question or a few-minute edit, answer directly without starting a run.`;
const MAIN_REASON = `Start agents with the agent-orchestrator skill, not with \`invoke_subagent\`: an agent started with it skips the model policy and the agent limits, and \`wait\` does not report its end. If the skill's instructions are not in your context, read ${skillFile} first. Then create a run with \`${cli} new --repo <path> --name <name> --goal "<one line>"\`, write the brief to a file, start the agent with \`${cli} start <run> <task> --unplanned --agent claude|codex|gemini --tier <tier> --why "<reason>" --brief <file>\`, and keep \`${cli} wait <run> --timeout 0\` running in the background. If this tool is really what you need, for instance because the user asked for it, repeat the call: it goes through.`;
const TASK_REASON = `A delegated task never uses \`invoke_subagent\`: it bypasses the board and the tier limits. Do your task yourself, and ask your lead with \`${cli} ask\` to start work that splits off. If your brief asks you to start agents, use \`${cli} start\`.`;

const print = (answer) => process.stdout.write(`${JSON.stringify(answer)}\n`);
const remind = () => print({ injectSteps: [{ systemMessage: { systemMessage: REMINDER } }] });
const deny = (reason) => print({ decision: "deny", reason });

// Moves `record.offset` to the end of the transcript's last whole line, and `record.cut` to the
// position of the newest checkpoint, if there is one in between.
function readNew(record, file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  if (stat.size < record.offset) record.offset = 0; // the file was cut short: read it again
  const start = record.offset || Math.max(0, stat.size - MAX_READ);
  const added = Buffer.alloc(stat.size - start);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, added, 0, added.length, start);
  } finally {
    fs.closeSync(fd);
  }
  const cut = added.lastIndexOf(CUT);
  if (cut >= 0) record.cut = start + cut;
  record.offset = start + added.lastIndexOf("\n") + 1;
}

async function readEvent() {
  if (process.stdin.isTTY) return {};
  const timer = setTimeout(() => process.stdin.destroy(), 1000); // a host that leaves the pipe open
  let text = "";
  try {
    for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
  } catch {}
  clearTimeout(timer);
  try {
    return JSON.parse(text) || {};
  } catch {
    return {}; // no event to read: that of a main session's start
  }
}

async function main() {
  const event = await readEvent();
  const { conversationId: id, rootConversationId: root, toolCall, transcriptPath } = event;
  if (root && root !== id) return; // a sub-agent
  if (toolCall && toolCall.name !== "invoke_subagent") return;
  if (process.env.AGENT_ORCH_DEPTH || process.env.AGENT_ORCH_TASK) return void (toolCall && deny(TASK_REASON));
  if (!fs.existsSync(skillFile)) return;
  if (!toolCall && (process.argv[2] || event.hookEventName) !== "PreInvocation") return remind();
  if (typeof id !== "string" || !NAME.test(id)) return;

  const { STATE_ROOT } = await import("../lib/config.mjs");
  const { pruneRecords, readJson, writeJson } = await import("../lib/util.mjs");
  const dir = path.join(STATE_ROOT, "session-hook");
  const file = path.join(dir, `${id}.json`);
  const saved = readJson(file);
  if (toolCall && !saved) return;
  // `reminded` and `denied` are the cut that each was last given for (0: the start of the
  // conversation). `deniedAt` is when the response denied last made its first call: its other calls
  // are denied too, until the next model call, or for SAME_RESPONSE_MS if no hook reports that one.
  const record = { offset: 0, cut: 0, reminded: 0, denied: null, deniedAt: 0, ...saved };
  try {
    readNew(record, transcriptPath);
  } catch {} // no transcript to read: no new cut

  // The record is written before the answer, so an answer that cannot be recorded is never repeated.
  if (toolCall) {
    const again = record.denied === record.cut;
    if (again && Date.now() - record.deniedAt > SAME_RESPONSE_MS) return;
    writeJson(file, { ...record, denied: record.cut, deniedAt: again ? record.deniedAt : Date.now() });
    return deny(MAIN_REASON);
  }
  fs.mkdirSync(dir, { recursive: true });
  writeJson(file, { ...record, reminded: record.cut, deniedAt: 0 });
  if (record.cut !== record.reminded) remind();
  if (!saved) pruneRecords(dir);
}

process.on("uncaughtException", () => process.exit(0));
process.stdout.on("error", () => {});
try {
  await main();
} catch {}
process.exitCode = 0;
