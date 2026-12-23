// The finish notice: when a delegated task's attempt ends, the orch task whose environment started
// it (the task record's `startedBy`) gets one inbox message saying how it ended, so a parent that
// is busy with its own work learns it at its next tool call instead of at its next `wait`.
//
// `start` runs a small detached watcher beside the relay: it records the relay's identity (its PID
// and start time), checks every second whether that process still exists, then runs this file to
// send the notice. It is a sibling, not a wrapper, so the task's PID stays the relay's
// (relayAlive, stop, close and steering rely on that), and a stop that signals the relay's process
// group never reaches the watcher. Everything is kept per attempt: the parent that started it
// (`attemptStartedBy` in the task record), its relay, its result, and a claim file in its folder
// (parent-notice.json) that makes its notice go out exactly once and records what happened to it.
// A later attempt that starts first never cancels an earlier attempt's notice. A top-level run's
// parent is the user's own session, which has no inbox and whose `wait` already wakes, so `start`
// starts no watcher there, except beside a task that started tasks or recorded a wake condition
// (ensureFinishWatcher): an attempt that ends parked sends no notice (it still runs, as far as its
// parent can tell), and its watcher starts the park watcher that resumes it (park.mjs).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decisionsIn } from "./briefs.mjs";
import { CLI_PATH, NODE_FALLBACK, NOTICE_POLL_MS, RUNS_DIR, agentName, nodeBin } from "./config.mjs";
import { startDetached } from "./detach.mjs";
import { firstLine } from "./format.mjs";
import { limitNext, untrustedTask } from "./api-billing.mjs";
import { effectiveAgentEnv } from "./readiness.mjs";
import { acceptedNow } from "./lifecycle.mjs";
import { spawnParkWatcher } from "./park.mjs";
import { NOTICE_FILE, attemptAgent, coordinatorLive, describe, endedByStop, listTaskRecords, liveHandoverCoordinator, loadTask, parkBasis, parkedSignal, processStarted, relayAlive, resumeFile, retiredParkedNotice, taskDir } from "./runs.mjs";
import { readJson, writeJson } from "./util.mjs";
import { SendError, deliverMessage } from "./commands/inbox.mjs";

export { NOTICE_FILE };
const NOTICE_LOG = "parent-notice.log";
// Created by whoever starts an attempt's finish watcher, so that it starts once (ensureFinishWatcher).
export const FINISH_WATCHER_FILE = "finish-watcher.json";
// Created once by the process that sends a notice an interrupt left taken (sendFinishNotice).
const RECOVERY_FILE = "parent-notice-recovery.json";
const SCRIPT = fileURLToPath(import.meta.url);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // a run or task id, never a path

// The orch task whose environment runs this process, { run, task }, or null in a session that
// `start` did not launch (the user's own).
export function callerTask(env = process.env) {
  const run = env.AGENT_ORCH_RUN, task = env.AGENT_ORCH_TASK;
  return run && task && NAME.test(run) && NAME.test(task) ? { run, task } : null;
}

// A run by its id, or null; unlike loadRun() it never exits the process.
export function runById(id) {
  if (!id || !NAME.test(id)) return null;
  const dir = path.join(RUNS_DIR, id);
  const run = readJson(path.join(dir, "run.json"));
  return run ? { ...run, dir } : null;
}

// Who a task reports to: the orch task that started its current attempt, recorded by `start`. A
// task started before `startedBy` existed falls back to the task that created its run. Null means
// the user's own session. A live handover coordinator (`--handover`) comes first (underCoordinator).
export function parentOf(run, task) {
  if (task && "startedBy" in task) return underCoordinator(run, task, handedBack(run, task.startedBy || null));
  const o = run.orchestrator || {};
  return underCoordinator(run, task, handedBack(run, o.parentRun && o.parentTask ? { run: o.parentRun, task: o.parentTask } : null));
}

// Who attempt `n` reports to: the orch task that started that attempt.
function attemptParent(run, task, n) {
  const map = task.attemptStartedBy;
  return map && Object.hasOwn(map, n) ? underCoordinator(run, task, handedBack(run, map[n] || null)) : parentOf(run, task);
}

// While a handover coordinator (`start --coordinator --handover`) runs in the run (runs.mjs,
// liveHandoverCoordinator), it takes the reports of the run's tasks that would otherwise go to the
// launching session, or to a coordinator of the same run that has ended: from the tasks the launcher
// started before it or beside it, and from the tasks it started itself. Without `--handover`, a
// task's parent is whoever started it: launcher-started tasks (`!parent`) stay with the launching
// session, and tasks a coordinator started in its own run report to that coordinator while it runs
// and revert to the launching session once it ends, is stopped or is taken over. A coordinator's
// own reports always go to its launcher, and a task another orch task started keeps reporting to
// that task. This covers the coordinator's own run only: a task in another run reports to whoever
// started it, a coordinator that has ended included.
function underCoordinator(run, task, parent) {
  if (!task || task.coordinator || !run?.dir) return parent;
  if (parent && !(parent.run === run.id && loadTask(run, parent.task)?.coordinator)) return parent;
  const handover = liveHandoverCoordinator(run, { except: task.id });
  if (handover) return { run: run.id, task: handover.id };
  if (parent) {
    const starter = loadTask(run, parent.task);
    return starter && coordinatorLive(run, starter) ? parent : null;
  }
  return null;
}

// A coordinator that starts an attempt takes the reports of the run's other tasks (parentOf). Each
// of them whose relay runs gets a finish watcher if it has none: in a top-level run, `start` starts
// none beside a task the launching session started. Each that has ended with its result unread, and
// now reports to the coordinator, gets its finish notice delivered to it (once: deliverOnce), so
// that a coordinator that parks still wakes for that result.
export function watchHandedOver(run, coordinatorId) {
  for (const task of listTaskRecords(run)) {
    if (task.id === coordinatorId || task.closedAt || !task.pid || !task.outDir) continue;
    const parent = attemptParent(run, task, task.attempt);
    if (parent?.run !== run.id || parent.task !== coordinatorId) continue;
    if (relayAlive(task.pid, task.startedAt, task.outDir)) ensureFinishWatcher(run, task);
    else handOverResult(run, task, coordinatorId);
  }
}

// Deliver to coordinator `coordinatorId` the finish notice of `task`'s ended attempt, unless its
// result was read, accepted or resolved. One that a `wait` only announced still counts as unread.
function handOverResult(run, task, coordinatorId) {
  const parent = attemptParent(run, task, task.attempt);
  if (parent?.run !== run.id || parent.task !== coordinatorId) return;
  const row = describe(run, task);
  if (["running", "prepared", "stopped"].includes(row.state) || row.resultRead || acceptedNow(task, row)) return;
  if (task.decisionResolvedAttempt === task.attempt || (row.state === "needs-decision" && task.decisionSeenAttempt === task.attempt)) return;
  try {
    deliverOnce(run, task.id, task.attempt, parent, run, noticeText(run, row, task.attempt));
  } catch (error) {
    if (!(error instanceof SendError)) throw error;
  }
}

// Send task `to` (of `toRun`) the finish notice of an attempt, once: the attempt's finish watcher
// and the hand-over to a coordinator may both try, and only the one that creates the claim file in
// the attempt's folder sends it. Returns what deliverMessage returns, or null when another sender
// holds the claim. A delivery that fails gives the claim back.
function deliverOnce(run, id, attempt, to, toRun, text) {
  const claim = path.join(taskDir(run, id), `attempt-${attempt}`, "notice-to", to.run, `${to.task}.json`);
  try {
    fs.mkdirSync(path.dirname(claim), { recursive: true });
    fs.writeFileSync(claim, `${JSON.stringify({ at: new Date().toISOString() })}\n`, { flag: "wx" });
  } catch {
    return null;
  }
  try {
    return deliverMessage(toRun, to.task, text, { from: `agent:${run.id}/${id}`, kind: "finished", about: { run: run.id, task: id, attempt } });
  } catch (error) {
    fs.rmSync(claim, { force: true });
    throw error;
  }
}

// Whether a task reports to a handover coordinator running in its run (underCoordinator) rather
// than to the task that started it: its new attempt then needs a finish watcher, as a delegated
// task's does.
export const underLiveCoordinator = (run, task) => Boolean(!task.coordinator && liveHandoverCoordinator(run, { except: task.id }));

// A coordinator whose job its launcher took back (`takeover`, or a run re-parented from it, which
// records `takenOverFrom`) takes no more reports: they go to the launching session, as a task the
// session started itself reports. Only a main session starts a coordinator, so that is null. In a
// deeper run another task created, the report goes to that task instead, so the chain stays whole.
function handedBack(run, parent) {
  if (!parent) return null;
  const from = run.takenOverFrom;
  if (from?.parentRun === parent.run && from?.parentTask === parent.task) return null;
  const parentRun = runById(parent.run);
  if (!(parentRun && loadTask(parentRun, parent.task)?.takenOver)) return parent;
  const o = run.orchestrator || {};
  const creator = o.parentRun && o.parentTask ? { run: o.parentRun, task: o.parentTask } : null;
  return creator && (creator.run !== parent.run || creator.task !== parent.task) ? handedBack(run, creator) : null;
}

// The `startedBy` that `start` records: the calling orch task, when it exists and is not the task
// itself.
export function startedByCaller(run, id) {
  const caller = callerTask();
  if (!caller || (caller.run === run.id && caller.task === id)) return null;
  return fs.existsSync(path.join(RUNS_DIR, caller.run, "tasks", caller.task, "task.json")) ? caller : null;
}

// The watcher waits in a shell, which costs far less memory than an idle Node process, and runs
// this file only once the relay is gone. `$1` is the relay's PID; `$2` its start time (`ps -o
// lstart=`), read here when empty, which tells the relay apart from a later process that reuses
// its PID; the rest is the command to run, which gets the start time as its last argument. A PID
// that has gone, or that now belongs to a process started at another time (checked at once and
// every 10 seconds), means the relay ended. An unreadable start time proves nothing either way.
export const WAIT_SCRIPT = `id=$2; [ -n "$id" ] || id=$(ps -o lstart= -p "$1" 2>/dev/null); n=0; while kill -0 "$1" 2>/dev/null; do if [ $((n % 10)) -eq 0 ]; then now=$(ps -o lstart= -p "$1" 2>/dev/null); [ -n "$id" ] || id=$now; if [ -n "$now" ] && [ "$now" != "$id" ]; then break; fi; fi; sleep ${NOTICE_POLL_MS / 1000}; n=$((n+1)); done; shift 2; ${NODE_FALLBACK} exec "$@" "$id"`;

// Start the watcher for a task's new attempt, detached (on macOS through launchd, outside the
// terminal application; detach.mjs); called by `start` once the task record is saved. The relay
// already runs, so a watcher that cannot start never fails the start: it returns null.
export function watchForFinish(run, task) {
  try {
    const send = [nodeBin(), SCRIPT, run.dir, task.id, String(task.attempt), String(task.pid)];
    const pid = startDetached({
      command: "/bin/sh",
      args: ["-c", WAIT_SCRIPT, "finish-notice", String(task.pid), "", ...send],
      cwd: run.dir,
      near: [run.repo, task.cd],
      env: process.env,
      stdout: path.join(task.outDir, NOTICE_LOG),
    }).pid;
    try {
      writeJson(path.join(task.outDir, FINISH_WATCHER_FILE), { pid: pid ?? null, at: new Date().toISOString() });
    } catch {}
    return pid;
  } catch {
    return null;
  }
}

// Start the finish watcher of a task's current attempt unless one was started for it: a task that
// will park needs one to start its park watcher, also in a top-level run (where `start` starts none
// otherwise). Only while the attempt's relay still runs. Returns the watcher's PID, or null.
export function ensureFinishWatcher(run, task) {
  if (!task?.outDir || !task.pid) return null;
  try {
    fs.writeFileSync(path.join(task.outDir, FINISH_WATCHER_FILE), `${JSON.stringify({ by: "ensure", at: new Date().toISOString() })}\n`, { flag: "wx" });
  } catch {
    return null; // one was started already, or the folder cannot be written
  }
  return watchForFinish(run, task);
}

const question = (d) => {
  if (typeof d === "string") return d;
  const options = Array.isArray(d?.options) && d.options.length ? ` (options: ${d.options.join(" | ")})` : "";
  return `${d?.question || JSON.stringify(d)}${options}${d?.recommendation ? `; recommended: ${d.recommendation}` : ""}`;
};

// The notice text for a finished attempt's row from describe(). `current` is the task's latest
// attempt, which may have started since this one ended.
export function noticeText(run, row, current = row.attempt) {
  // A named task (`rename`) is named, and addressed in each command, by its name; commands take either.
  const ref = row.name || row.id;
  const name = `${run.id}/${ref}`;
  const read = `node ${CLI_PATH} result ${run.id} ${ref}`;
  const head = `Agent ${name} (attempt ${row.attempt})`;
  const later = current > row.attempt
    ? `\nAttempt ${current} has started since, so \`result\` shows that one; this attempt's report is in ${path.join(row.outDir || "", "result.json")}.`
    : "";
  if (row.state === "needs-decision" || row.phase === "needs-decision") {
    const asked = row.decisions?.length ? row.decisions : (row.report?.decisions || []).map(question);
    const resume = `node ${CLI_PATH} start ${run.id} ${ref} ${row.coordinator ? "--coordinator" : `--agent ${row.agent}`} --brief <answer-file>${row.session ? ` -- --session ${row.session}` : ""}`;
    return [
      `${head} needs a decision and is waiting on you:`,
      ...(asked.length ? asked : ["(read its final message)"]).map((q) => `- ${q}`),
      `Read it with \`${read}\`. Decide what your brief covers and resume it with \`${resume}\`; pass a decision beyond your brief up at once with \`node ${CLI_PATH} ask "<question>"\`.${later}`,
    ].join("\n");
  }
  if (row.state === "completed") {
    const outcome = row.report?.outcome && !row.report.invalid ? ` It reported ${row.report.outcome}.` : "";
    return `${head} completed and is ready for your review.${outcome}\nRead it with \`${read}\`, review it, and record \`accept\` or \`verdict\`.${later}`;
  }
  // A stop ended it on purpose (runs.mjs, endedByStop): it did not fail.
  if (row.state === "stopped") {
    const how = /^stopped by /.test(row.now || "") ? row.now : "stopped";
    return `${head} was ${how}; it did not fail.\nResume it with \`start\` if its work is still needed, or close it.${later}`;
  }
  const error = firstLine(row.result?.error, 200) || firstLine(row.result?.finalMessage, 200) || (row.result ? "no error given" : "the relay exited without a result");
  const next = row.limitHit ? limitNext(row, taskDir(run, row.id), { untrusted: untrustedTask(loadTask(run, row.id)), env: effectiveAgentEnv() }) : null;
  const why = !row.limitHit ? `failed (${row.state})` : next === "api-failed" ? "stopped on API billing too (the API key's quota or billing)" : "stopped on a usage limit";
  const retry = next === "continue" ? ` It was ${agentName(row.agent)}'s plan allowance: your next \`wait\` on its run continues it on API billing, with no need to ask the user.`
    : row.health === "transient-error" ? " It was a transient error: your next `wait` on its run resumes it once." : "";
  return `${head} ${why}: ${error}\nRead it with \`${read}\`.${retry} Then fix and resume it, or close it.${later}`;
}

// The row of attempt `n` once its relay (PID `pid`) has ended, from that attempt's own folder and
// result, even when a later attempt has started since. describe() decides "running" from the PID
// alone, so when the PID now belongs to another relay, the attempt's result says how it ended.
function endedRow(run, task, n, pid) {
  const outDir = path.join(taskDir(run, task.id), `attempt-${n}`);
  // An earlier attempt's stop is in attemptStops, since `start` clears the task's own.
  const own = n === task.attempt && (!pid || pid === task.pid)
    ? task
    : { ...task, attempt: n, agent: attemptAgent(task, n), outDir, pid: pid || task.pid, startedAt: null, ...(n === task.attempt ? {} : { stoppedAt: task.attemptStops?.[n] ?? null }) };
  const row = describe(run, own);
  if (row.state !== "running") return row;
  const result = readJson(path.join(outDir, "result.json"));
  const decisions = result?.status === "completed" ? decisionsIn(result.finalMessage) : null;
  // A stop of this attempt is recorded as the task's stop while it is the current attempt, and in
  // attemptStops once a later one has started.
  const state = endedByStop(own, result) ? "stopped" : !result ? "aborted" : decisions ? "needs-decision" : result.status || "unknown";
  return { ...row, state, phase: null, health: null, report: null, limitHit: false, decisions, result, session: result?.sessionId || result?.threadId || row.session };
}

// An interrupt's helper (steer.mjs, runInterrupt) takes an attempt's notice before it stops the
// relay, since the session goes on in the next attempt, and names itself and its resume claim in the
// claim file (`interrupt`). A helper that ended before it started that attempt, because it died or
// failed between its steps, leaves the notice taken with no one to send it. Such a claim is stranded:
// its helper is gone, and its resume claim records no relay and no saved attempt. A relay that the
// resume started means the session goes on, even when the helper died before saving it
// (steer.mjs, adoptResume).
function stranded(dir, record) {
  const by = record?.interrupt;
  if (!by?.generation || helperAlive(by)) return false;
  const resume = readJson(resumeFile(dir, by.generation));
  return !resume?.attempt && !resume?.relay;
}

// Send the notice for attempt `attempt` of task `id` in the run at `runDir`, once, after its relay
// (PID `pid`, started at `started`) has ended. Returns what was recorded in the claim file, or null
// when another process already claimed it. A stranded interrupt's claim is taken over by one process
// only, the one that creates the attempt's recovery file.
export function sendFinishNotice(runDir, id, attempt, { pid = null, started = null } = {}) {
  const run = { ...readJson(path.join(runDir, "run.json")), dir: runDir };
  const task = loadTask(run, id);
  if (!task) return null;
  const claim = path.join(taskDir(run, id), `attempt-${attempt}`, NOTICE_FILE);
  const record = { attempt, claimedAt: new Date().toISOString(), ...(started ? { relayStarted: started } : {}) };
  try {
    fs.writeFileSync(claim, `${JSON.stringify(record)}\n`, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const taken = readJson(claim);
    const isStranded = stranded(path.dirname(claim), taken);
    const own = !isStranded ? readJson(path.join(path.dirname(claim), "result.json")) : null;
    const isRetiredPark = !isStranded && retiredParkedNotice(run, task, own, taken, attempt);
    if (!isStranded && !isRetiredPark) return null;
    // Several processes may find the claim recoverable at once: the one that creates the recovery
    // file takes it over, and the others leave it.
    const recovery = isStranded
      ? { generation: taken.interrupt.generation, pid: process.pid, at: new Date().toISOString() }
      : { retiredPark: true, pid: process.pid, at: new Date().toISOString() };
    try {
      fs.writeFileSync(path.join(path.dirname(claim), RECOVERY_FILE), `${JSON.stringify(recovery)}\n`, { flag: "wx" });
    } catch (other) {
      if (other.code === "EEXIST") return null;
      throw other;
    }
    record.recovered = isStranded
      ? `the interrupt that took this notice (resume claim ${taken.interrupt.generation}) ended before it resumed the session`
      : "the earlier parked notice came from a retired park; delivering its finish notice now";
    writeJson(claim, record);
  }
  const parent = attemptParent(run, task, attempt);
  try {
    // Whether this attempt parked comes from its own final message and what could wake it, even
    // when a later attempt has started since; only a park that is still the task's current one gets
    // a watcher.
    const own = readJson(path.join(taskDir(run, id), `attempt-${attempt}`, "result.json"));
    const parked = own?.status === "completed" && Boolean(parkedSignal(own.finalMessage)) && attemptAgent(task, attempt) !== "command" && Boolean(parkBasis(run, task, own, attempt));
    const current = attempt === task.attempt && (!pid || pid === task.pid);
    if (parked) {
      const parkedNow = current && describe(run, task).phase === "parked";
      const watcher = parkedNow ? spawnParkWatcher(run, task, { by: "park" }) : null;
      Object.assign(record, {
        parked: true,
        watcher: watcher?.pid ?? null,
        skipped: parkedNow
          ? "the task parked: it still runs as far as its parent can tell, and its watcher resumes it on the next event"
          : "the task parked this attempt, and a later attempt has started or its park has ended since",
      });
    } else if (!parent) record.skipped = "a top-level run: the user's own session is the parent";
    else {
      const row = endedRow(run, task, attempt, pid);
      const parentRun = runById(parent.run);
      record.to = `${parent.run}/${parent.task}`;
      record.state = row.state;
      if (task.attempt > attempt) record.later = task.attempt;
      if (!parentRun) record.skipped = `the parent's run ${parent.run} is gone`;
      else {
        const sent = deliverOnce(run, id, attempt, parent, parentRun, noticeText(run, row, task.attempt || attempt));
        if (sent) Object.assign(record, { sentAt: sent.message.time, message: sent.message.id, reaches: sent.reaches });
        else record.skipped = "this attempt's notice already went to that task";
      }
    }
  } catch (error) {
    if (!(error instanceof SendError)) throw error;
    record.skipped = error.message;
  } finally {
    writeJson(claim, record);
  }
  return record;
}

const exists = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
// A process's start time, which tells it apart from a later process with the same PID; null when
// `ps` cannot read it.
const startTime = (pid) => spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim() || null;
// Whether the interrupt's helper a notice claim names ({ pid, started }, as processStarted() writes
// the start time) still runs. An unreadable start time proves nothing.
function helperAlive(helper) {
  if (!helper?.pid || !exists(helper.pid)) return false;
  const now = processStarted(helper.pid);
  return !helper.started || !now || now === helper.started;
}

// The watcher's shell runs this once the relay is gone; run directly, it waits itself, with the
// same checks as WAIT_SCRIPT. STARTED is the relay's start time, read now when not given.
async function main([runDir, id, attempt, pid, started]) {
  const n = Number(attempt), relay = Number(pid);
  if (!runDir || !id || !(n > 0) || !(relay > 0)) throw new Error("usage: finish-notice.mjs RUN_DIR TASK ATTEMPT PID [STARTED]");
  let identity = String(started || "").trim() || startTime(relay);
  for (let i = 0; exists(relay); i++) {
    if (i % 10 === 0) {
      const now = startTime(relay);
      identity ||= now;
      if (now && now !== identity) break; // the PID now belongs to another process
    }
    await new Promise((resolve) => setTimeout(resolve, NOTICE_POLL_MS));
  }
  // An interrupt's helper that took the notice either resumes the session, and the notice stays
  // taken, or ends without doing so, and the notice goes out (stranded). Wait for it to end.
  const claim = path.join(runDir, "tasks", id, `attempt-${n}`, NOTICE_FILE);
  while (helperAlive(readJson(claim)?.interrupt)) await new Promise((resolve) => setTimeout(resolve, NOTICE_POLL_MS));
  // The claim file records what happened; its final write is the watcher's last.
  sendFinishNotice(runDir, id, n, { pid: relay, started: identity });
}

const real = (file) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(SCRIPT)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${new Date().toISOString()} finish notice: ${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
