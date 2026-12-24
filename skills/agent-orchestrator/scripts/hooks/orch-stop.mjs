#!/usr/bin/env node
// Claude Code, Codex and Antigravity (agy) Stop hook: keeps a main session from ending its turn
// while items wait on it, or while nothing will wake it. Registered in the user's settings as
// `node <skill>/scripts/hooks/orch-stop.mjs` for every session. Inside an orch task (AGENT_ORCH_TASK)
// it checks only a coordinator (AGENT_ORCH_COORDINATOR=1), for case 1 below with the items that
// address it in its run (session-work.mjs, coordinatorWork); it does nothing inside any other task,
// and nothing when AGENT_ORCH_STOP_HOOK=off. The input on stdin is Claude Code's or Codex's Stop
// event ({session_id, stop_hook_active, transcript_path, cwd}) or Antigravity's camelCase Stop
// event ({hookEventName: "Stop", conversationId, terminationReason, continuationActive, ...}).
//
// It finds the runs this session launched (run.json's orchestrator.sessionId is the session's id) and
// blocks the stop — with {"decision":"block","reason":"..."} for Claude Code and Codex, or
// {"decision":"continue","reason":"..."} for Antigravity — in three cases (read by
// lib/session-work.mjs, which the question-dialog hook, orch-ask.mjs, shares):
//
// 1. Items address the session. Only tasks that report to it count (session-work.mjs): those it
//    started itself (no `startedBy`) or that a coordinator started that has ended, and, while a
//    coordinator runs in the run, that coordinator alone. Items are an open question for it, an
//    unread result, and a decision it read but has not resolved. A closed task never counts,
//    whether or not it was accepted, nor does one whose attempt a stop ended.
// 2. Nothing will wake it: a task of the run runs, or is parked, and no `orch.mjs wait` is live.
// 3. Neither of these, but the last agent of a run has finished while goals of the run are open
//    (lib/goals.mjs) and nothing of it waits for the user. Once per run, for a main session only; a
//    run planned before goals were recorded has none.
//
// It never loops. STATE_ROOT/stop-hook/<session>.json keeps a hash of the last blocked set; the same
// set is allowed through, and an empty set clears the record. It reads files and runs one `ps`, and
// for open goals (3) a second one: no network and no board build. Any error allows the stop, so the
// hook never wedges a session. It exits 0.

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // a session id, never a path (as session-work.mjs checks)
const BUDGET_MS = 1800; // Claude Code gives the hook a few seconds; stop early rather than risk it
const started = Date.now();

async function readInput() {
  if (process.stdin.isTTY) return {};
  const text = await new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      process.stdin.destroy();
      resolve(data);
    };
    const timer = setTimeout(done, 1000);
    process.stdin.setEncoding("utf8").on("data", (chunk) => { data += chunk; }).on("end", done).on("error", done);
  });
  try {
    const input = JSON.parse(text);
    return input && typeof input === "object" && !Array.isArray(input) ? input : {};
  } catch {
    return {};
  }
}

async function stop() {
  process.on("uncaughtException", () => process.exit(0));
  process.stdout.on("error", () => {});
  const input = await readInput();
  // Claude and Codex send session_id; Antigravity sends conversationId; the environment names the
  // session when the input does not.
  const agyId = typeof input.conversationId === "string" ? input.conversationId : "";
  const isAgy = Boolean(agyId)
    || (input.hookEventName === "Stop" && !input.session_id)
    || (!input.session_id && !process.env.CLAUDE_CODE_SESSION_ID && !process.env.CODEX_THREAD_ID && Boolean(process.env.ANTIGRAVITY_CONVERSATION_ID));
  // On Antigravity, only continue after a normal turn end; let errors, cancellations and caps stop.
  if (isAgy && input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return;
  const sessionId = isAgy
    ? String(agyId || process.env.ANTIGRAVITY_CONVERSATION_ID || "")
    : String(input.session_id || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || "");
  if (!NAME.test(sessionId)) return;

  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { CLI_PATH, STATE_ROOT } = await import("../lib/config.mjs");
  const { claimReminder, coordinatorWork, goalsWaiting, sessionWork } = await import("../lib/session-work.mjs");
  const { readJson } = await import("../lib/util.mjs");

  const recordFile = path.join(STATE_ROOT, "stop-hook", isAgy ? "agy" : "", `${sessionId}.json`);
  const allow = () => { fs.rmSync(recordFile, { force: true }); };

  // The items that address this session, and its runs with a running task and no wait.
  const env = process.env;
  const hostAgent = isAgy ? "agy" : (env.CODEX_THREAD_ID && !env.CLAUDE_CODE_SESSION_ID ? "codex" : "claude");
  const work = env.AGENT_ORCH_TASK
    ? coordinatorWork({ run: env.AGENT_ORCH_RUN, task: env.AGENT_ORCH_TASK, attempt: env.AGENT_ORCH_COORDINATOR_ATTEMPT }, { deadline: started + BUDGET_MS })
    : sessionWork(sessionId, { deadline: started + BUDGET_MS, agent: hostAgent });
  if (!work) return;
  const cli = (words) => `node ${CLI_PATH} ${words}`;
  const items = work.items;
  const idle = work.runs.filter((r) => r.running.length && !r.waiting).map((r) => ({ run: r.run, running: r.running.map((t) => t.ref) }));

  const keys = [...items.map((i) => i.key), ...idle.map((i) => `${i.run.id}:no-wait`)].sort();
  const block = (reason) => process.stdout.write(`${JSON.stringify({ decision: isAgy ? "continue" : "block", reason })}\n`);
  if (!keys.length) {
    allow();
    const reminders = (await goalsWaiting(work.runs)).filter(claimReminder);
    if (!reminders.length) return;
    const { goalsLeftText } = await import("../lib/goals.mjs");
    return void block([...reminders.map(({ run, left }) => `Run ${run.id}: ${goalsLeftText(left)}.`),
      "\nIf you need the user for this, ask now. This reminder comes once for each run."].join("\n"));
  }
  const hash = createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 16);
  // The same set was blocked before (a Stop that follows our own block has stop_hook_active set):
  // let the turn end. A different set blocks once more.
  if (readJson(recordFile)?.hash === hash) return;

  const lines = [];
  if (items.length) {
    lines.push("These items wait on this session. Handle them now, before ending the turn:");
    for (const item of items) lines.push(`- ${item.text}`);
  }
  for (const { run, running } of idle) {
    const how = isAgy
      ? "in the background with `run_command` (a short `WaitMsBeforeAsync`)"
      : "with the Bash tool's `run_in_background: true`";
    lines.push(`${items.length ? "\n" : ""}Nothing will wake this session: run ${run.id} has ${running.join(", ")} running, and no \`wait\` is live on it. Before ending the turn, start \`${cli(`wait ${run.id} --timeout 0`)}\` ${how}.`);
  }
  lines.push("\nThis hook blocks once for each set of items. If you end the turn again without a change, it lets you.");
  const reason = lines.join("\n");
  fs.mkdirSync(path.dirname(recordFile), { recursive: true });
  fs.writeFileSync(recordFile, `${JSON.stringify({ hash, at: new Date().toISOString(), keys })}\n`);
  block(reason);
}

if ((!process.env.AGENT_ORCH_TASK || process.env.AGENT_ORCH_COORDINATOR === "1") && process.env.AGENT_ORCH_STOP_HOOK !== "off") {
  setTimeout(() => process.exit(0), 1900).unref(); // a hook must never wedge a session
  try {
    await stop();
  } catch {}
}
process.exitCode = 0;
