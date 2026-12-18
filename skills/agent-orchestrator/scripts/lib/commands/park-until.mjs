// `park-until`: an agent that would otherwise wait in its session (for CI, a DAG run, a deploy, a
// command task) records a wake condition for its current attempt, then ends its turn parked
// (`PARKED:`). The park watcher (park.mjs) runs the condition with no model, every --every, and
// resumes the same session once it exits 0, once it cannot run, once --for has passed, when a
// message arrives, or when a task the agent started finishes. The condition is park-until.json in
// the attempt's folder; a later `park-until` in the same attempt replaces it.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CLI_PATH } from "../config.mjs";
import { callerTask, ensureFinishWatcher, runById } from "../finish-notice.mjs";
import { CONDITION_LOG, conditionTimeout, watchedProcessInfo } from "../park.mjs";
import { COMMAND_AGENT } from "../policy.mjs";
import { PARK_UNTIL_FILE, attemptAgent, commandText, loadTask } from "../runs.mjs";
import { isSandboxedOrUntrusted } from "../sandbox.mjs";
import { die, emit, parseDuration, which, writeJson } from "../util.mjs";
import { durationText } from "../format.mjs";

const MIN_EVERY = 30 * 1000;
const MAX_FOR = 24 * 3600 * 1000;

// Whether `program` can be started from `cwd`: a path that exists, or a name on PATH.
function runnable(program, cwd) {
  if (program.includes("/")) return fs.existsSync(path.resolve(cwd, program));
  return Boolean(which(program));
}

export function cmdParkUntil(args) {
  const usage = "park-until [--every DUR] [--for DUR] [--why TEXT] [--pid PID]... -- COMMAND [ARG...]";
  const caller = callerTask();
  if (!caller) die(`park-until runs inside a task, whose agent then parks: AGENT_ORCH_RUN and AGENT_ORCH_TASK are not set here. Outside a task, wait with \`node ${CLI_PATH} wait\` or run the command yourself`, 2);
  const run = runById(caller.run) || die(`run ${caller.run} (from AGENT_ORCH_RUN) does not exist`, 2);
  const task = loadTask(run, caller.task) || die(`task ${caller.task} (from AGENT_ORCH_TASK) does not exist in run ${run.id}`, 2);
  if (!task.attempt || !task.outDir) die(`task ${task.id} has not started`, 2);
  if (attemptAgent(task, task.attempt) === COMMAND_AGENT) die("a command task never parks: it has no session to resume. Run the wait inside the command itself", 2);
  if (isSandboxedOrUntrusted(task)) die("cannot record an external wake command for a sandboxed or untrusted task: the park watcher runs outside the sandbox", 2);
  const argv = args.passthrough;
  if (!argv.length || !argv[0]) die(`give the command to check after --: ${usage}`, 2);
  const every = parseDuration(args.every ?? "2m");
  if (!(every >= MIN_EVERY)) die(`--every must be at least 30s (got ${args.every}): the watcher runs the command that often`, 2);
  const longest = parseDuration(args.for ?? "6h");
  if (!(longest > 0) || longest > MAX_FOR) die(`--for must be more than 0 and at most 24h (got ${args.for}): the longest the task waits`, 2);
  const cwd = process.cwd();
  if (!runnable(argv[0], cwd)) die(`cannot run \`${argv[0]}\`: it is not a file here or a program on PATH. Give a command the watcher can run`, 2);
  const pidList = [];
  const seenPids = new Set();
  for (const raw of Array.isArray(args.pid) ? args.pid : []) {
    const text = String(raw ?? "").trim();
    const pid = /^[1-9]\d*$/.test(text) ? Number(text) : NaN;
    if (!Number.isSafeInteger(pid) || pid <= 0) die(`bad --pid "${raw}": give a positive integer process id`, 2);
    if (seenPids.has(pid)) continue;
    seenPids.add(pid);
    pidList.push(pid);
  }
  const pids = [];
  const gone = [];
  const unreadable = [];
  for (const pid of pidList) {
    const info = watchedProcessInfo(pid);
    if (info === null) gone.push(pid);
    else if (!info?.started) unreadable.push(pid);
    pids.push({ pid, started: info?.started ?? null });
  }
  if (unreadable.length) {
    const who = unreadable.length === 1 ? `PID ${unreadable[0]}` : `PIDs ${unreadable.join(", ")}`;
    die(`cannot park: could not read the start time for ${who}, so PID reuse cannot be detected`, 2);
  }
  let met = null;
  if (gone.length) {
    const ranAt = new Date().toISOString();
    const tmp = path.join(task.outDir, `.${CONDITION_LOG}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    const timeoutMs = Math.max(1, Math.round(Math.min(conditionTimeout(every), longest)));
    let probe;
    const fd = fs.openSync(tmp, "w");
    try {
      probe = spawnSync(argv[0], argv.slice(1), {
        cwd,
        env: process.env,
        stdio: ["ignore", fd, fd],
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      });
    } finally {
      fs.closeSync(fd);
    }
    if (probe.error || probe.status !== 0) {
      fs.rmSync(tmp, { force: true });
      const who = gone.length === 1 ? `PID ${gone[0]} is` : `PIDs ${gone.join(", ")} are`;
      die(`cannot park: ${who} already gone and the wake condition does not hold yet; check its log before parking`, 2);
    }
    fs.renameSync(tmp, path.join(task.outDir, CONDITION_LOG));
    met = { ranAt, code: 0, signal: null };
  }
  const why = String(args.why ?? "").replace(/\s+/g, " ").trim() || null;
  const at = new Date();
  const record = {
    attempt: task.attempt, command: argv, cwd, path: process.env.PATH || null, every, for: longest,
    ...(pids.length ? { pids } : {}),
    ...(met ? { met } : {}),
    why, at: at.toISOString(), until: new Date(at.getTime() + longest).toISOString(),
  };
  const file = path.join(task.outDir, PARK_UNTIL_FILE);
  const replaced = fs.existsSync(file);
  try {
    writeJson(file, record);
  } catch (error) {
    die(`could not record the wake condition (${error.message}): this task cannot park here; wait another way and say so in your report`);
  }
  // A task that no agent started has no finish watcher yet: the watcher that starts the park
  // watcher once this relay ends.
  ensureFinishWatcher(run, task);
  const line = `\`${commandText(argv)}\``;
  const pidNote = pids.length ? `, watching ${pids.length === 1 ? `PID ${pids[0].pid}` : `PIDs ${pids.map((p) => p.pid).join(", ")}`}` : "";
  const pidWake = pids.length ? `when ${pids.length === 1 ? `PID ${pids[0].pid} ends` : `PIDs ${pids.map((p) => p.pid).join(", ")} end`} without satisfying it, ` : "";
  emit(args, { run: run.id, task: task.id, ...record, replaced }, [
    `${replaced ? "replaced the" : "recorded a"} wake condition for attempt ${task.attempt} of ${task.id}: ${line} in ${cwd}${pidNote}, every ${durationText(every)}, for at most ${durationText(longest)} (until ${record.until}).`,
    `next: end your turn now, with a final message whose first line is \`PARKED: waits for ${why || "<what>"}\` and an \`orch-result\` block with outcome \`parked\`. Do not run the command yourself, and do not sleep, nap or poll: a watcher with no model runs it every ${durationText(every)} and resumes this session when it exits 0, when it cannot run, ${pidWake}after ${durationText(longest)}, when a message arrives, or when a task you started finishes.`,
  ].join("\n"));
}
