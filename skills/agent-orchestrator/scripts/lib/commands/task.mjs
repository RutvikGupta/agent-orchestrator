import { collectWorktrees, collectionText, dropWorktreeSkips, skipsPath, worktreeSkipKey } from "../worktree-gc.mjs";
// `result`, `log`, `stop`, and `close`: read, stop, and close one run's tasks.

import { processSnapshot, reclaimTask } from "../reclaim.mjs";
import fs from "node:fs";
import path from "node:path";
import { compact, formatElapsed, shortText } from "../format.mjs";
import { goalsLeftText } from "../goals.mjs";
import { goalsLeftFor } from "./goal.mjs";
import { isClosedPreparation, verificationsOf } from "../lifecycle.mjs";
import { computeEvidence, evidenceText, evidenceWarning } from "../report.mjs";
import { endPark, hasActivePark } from "../park.mjs";
import { resumeLock, stopResume } from "../steer.mjs";
import { guard, ownershipOf, ownsTask, recordChange } from "../ownership.mjs";
import { endRecordedGroup } from "../command-group.mjs";
import { COMMAND_AGENT, scoresLabel, tierForScores } from "../policy.mjs";
import { eventLog } from "../event-log.mjs";
import { REMOTE_EVENTS_MAX_BYTES, REMOTE_EVENTS_MAX_LINES, readEventsAfter, stripControlChars } from "../remote.mjs";
import { humanReviewerNotesOf } from "./review.mjs";
import { billingLine, continuedAttempt, limitLine, limitNext, untrustedTask } from "../api-billing.mjs";
import { agentName } from "../config.mjs";
import { effectiveAgentEnv } from "../readiness.mjs";
import { continueOnApi } from "../retry.mjs";
import { attemptAgent, describe, earlierNames, interruptHeld, isCoordinatorCaller, isParked, listRuns, listTaskRecords, listTasks, loadRun, loadTask, markReported, relayAlive, saveTask, shownName, syncDenialFields, taskDir, validTask, waitForExit } from "../runs.mjs";
import { claudeDeclined } from "../safeguards.mjs";
import { die, emit, handOverText, readJson, tail, writeJson } from "../util.mjs";

const short = (sha) => String(sha || "").slice(0, 12);

// A command task's relay ends what its command left running in its process group. When the relay
// has gone without doing that (it was killed), `stop` and `close` end each recorded group that is
// left, even after the command that led it has exited (lib/command-group.mjs). Returns
// { found, killed, groups } over the task's command attempts, or null when nothing was left.
function endCommandGroups(run, task) {
  let found = 0, killed = 0;
  const groups = [];
  for (let n = 1; n <= (task.attempt || 0); n++) {
    if (attemptAgent(task, n) !== COMMAND_AGENT) continue;
    const ended = endRecordedGroup(path.join(taskDir(run, task.id), `attempt-${n}`));
    if (!ended?.found) continue;
    found += ended.found;
    killed += ended.killed;
    groups.push(ended.pgid);
  }
  return found ? { found, killed, groups } : null;
}

const leftText = (left) => `${left.found} process${left.found === 1 ? "" : "es"} its command left running (process group ${left.groups.join(", ")}${left.killed ? `; ${left.killed} needed SIGKILL` : ""})`;

// Send SIGTERM to a relay's process group (`start` runs it detached, so it leads its own), or to the
// relay alone when it has no group. A relay that exited between the check that it runs and the signal
// is no failure: it is gone, as the stop wanted. Returns null, or the error when the signal could not
// be sent for another reason.
function terminate(pid) {
  try {
    process.kill(-pid, "SIGTERM");
    return null;
  } catch {}
  try {
    process.kill(pid, "SIGTERM");
    return null;
  } catch (error) {
    return error.code === "ESRCH" ? null : error;
  }
}

function reportText(row) {
  const report = row.report;
  const lines = ["", "Structured report:"];
  if (!report) lines.push("  no orch-result block");
  else if (report.invalid) lines.push(`  invalid orch-result block: ${report.error}`);
  else {
    lines.push(`  outcome: ${report.outcome || "unknown"}`);
    for (const check of report.checks) {
      const evidence = evidenceText(check?.evidence);
      lines.push(`  check [${check?.result || "unknown"}]: ${check?.cmd || "(no command)"}${check?.note ? ` — ${check.note}` : ""}${evidence ? ` · ${evidence}` : ""}`);
    }
    for (const item of report.choices || []) lines.push(`  choice the agent made (needs no answer): ${item}`);
    for (const item of report.unresolved) lines.push(`  unresolved: ${typeof item === "string" ? item : JSON.stringify(item)}`);
    if (report.readAt) lines.push(`  checkout when the result was read: ${report.commit ? `${short(report.commit)}, ${report.dirty ? "dirty" : "clean"}` : "not a git checkout"}`);
    for (const check of report.checks) {
      const warning = evidenceWarning(check);
      if (warning) lines.push(`  WARNING: ${warning}`);
    }
  }
  if (row.protectedViolations?.length) lines.push(`  protected path violations (scope violation):${row.protectedViolations.map((file) => `\n    ${file}`).join("")}`);
  if (row.scopeViolations.length) lines.push(`  scope violations:${row.scopeViolations.map((file) => `\n    ${file}`).join("")}`);
  return lines.join("\n");
}

// The review rounds (`verdict`) and coordinator reruns (`verify`) on file for a task.
function reviewText(run, row, humanNotes = []) {
  const verifications = verificationsOf(run, row.id);
  const lines = [];
  if (row.reviewRounds?.length) {
    lines.push("", "Review rounds:");
    for (const r of row.reviewRounds) {
      lines.push(`  round ${r.round} (attempt ${r.attempt}): ${r.verdict} by ${r.reviewer}, ${r.at}${r.verifications.length ? ` · verified by ${r.verifications.join(", ")}` : ""}${r.note ? ` — ${r.note}` : ""}`);
    }
  }
  if (humanNotes.length) {
    lines.push("", "## For the human reviewer", ...humanNotes);
  }
  if (verifications.length) {
    lines.push("", "Verifications (coordinator reruns):");
    for (const v of verifications) {
      const tree = v.commit ? `${short(v.commit)}${v.dirty ? " dirty" : ""}` : "no git";
      const end = v.exitCode != null ? `exit ${v.exitCode}` : v.signal ? `killed by ${v.signal}` : "exit unknown";
      const passed = v.passed ?? (v.exitCode === 0 && !v.timedOut);
      lines.push(`  ${v.id} (attempt ${v.attempt ?? "?"}): ${passed ? "pass" : "FAIL"}, ${end}${v.timedOut ? " (timed out)" : ""} · ${formatElapsed(v.durationMs)} · ${tree} · ${shortText(v.cmd, 100)}`);
    }
  }
  const acceptLines = [
    row.acceptNote ? `accepted: ${row.acceptNote}` : null,
    row.unverifiedReason ? `accepted unverified: ${row.unverifiedReason}` : null,
    row.allowScopeReason ? `scope allowed: ${row.allowScopeReason}` : null,
  ].filter(Boolean);
  if (acceptLines.length) lines.push("", ...acceptLines);
  return lines.length ? lines.join("\n") : null;
}

function refusalBlock(row) {
  const denials = row.permissionDenials;
  if (!Array.isArray(denials) || !denials.length) return null;
  const n = denials.length;
  const lead = row.auto || row.result?.permissionMode === "auto" ? "auto mode" : "permissions";
  const lines = [`${lead} refused ${n} action${n === 1 ? "" : "s"}:`];
  for (const d of denials.slice(0, 20)) {
    const tool = d.tool || "unknown";
    const target = d.input ? ` ${shortText(d.input, 100)}` : "";
    const reason = d.reason ? ` (${shortText(d.reason, 80)})` : d.unchecked ? ` (${d.unchecked})` : "";
    lines.push(`  - ${tool}${target}${reason}`);
  }
  if (denials.length > 20) lines.push(`  … and ${denials.length - 20} more`);
  return lines.join("\n");
}

// Saves `fields(latest)` over task `task`'s record as it is now (null saves nothing), only while it
// is still the attempt `task` read, and holding that attempt's resume claim (steer.mjs, resumeLock)
// meanwhile: a resume that saves the next attempt (a `wait` that continues it on API billing, an
// interrupt, a start) is never overwritten with this older record. Returns whether it saved.
function saveCurrent(run, task, fields) {
  const hold = resumeLock(run, task, "result");
  if (hold?.refused) return false;
  try {
    const latest = loadTask(run, task.id);
    if (!latest || (latest.attempt || 0) !== (task.attempt || 0)) return false;
    const update = fields(latest);
    if (!update) return false;
    saveTask(run, { ...latest, ...update });
    return true;
  } finally {
    hold?.release?.();
  }
}

export function cmdResult(args) {
  computeEvidence();
  const run = loadRun(args._[0]);
  const id = validTask(args._[1]);
  const task = loadTask(run, id) || die(`no task ${id} in run ${run.id}`);
  const d = describe(run, task);
  // Collecting a finished task's result closes it; resuming the task opens it again. A task that
  // handed back a decision stays open until it is resumed, resolved or closed, but reading it
  // marks the decision seen, so `wait` stops waking for it. That is the owner's to do: for anyone
  // else `result` only reads, and the owner's `wait` still wakes for the task.
  const mine = ownsTask(run, task);
  // A Codex or Claude plan limit stop continues on API billing at once when its fallback is set up
  // (retry.mjs), here or in a `wait` running meanwhile, so reading it must not close it. The task
  // then runs a new attempt; until one starts, the next `wait` starts it.
  if (mine && d.limitHit) continueOnApi(run, d);
  const continuedIn = d.limitHit ? continuedAttempt(taskDir(run, id), d.attempt) : null;
  const movedOn = Boolean(continuedIn) && (loadTask(run, id)?.attempt || 0) !== (task.attempt || 0);
  const limitAhead = d.limitHit && !movedOn ? limitNext(d, taskDir(run, id), { untrusted: untrustedTask(task), env: effectiveAgentEnv() }) : null;
  const goesOn = movedOn || limitAhead === "continue";
  const handOver = d.limitHit ? handOverText(d.agent, { area: d.area, declined: claudeDeclined(d.attempts) }) : null;
  if (mine && d.reported && !d.reported.read) {
    markReported(d, "read");
    d.reported.read = true;
  }
  // A reported turn can still accumulate refusals before the relay exits.
  const denialFields = !["running", "prepared"].includes(d.state) ? syncDenialFields(run, task, d) : {};
  const needsDenialSave = Boolean(
    Object.keys(denialFields).length &&
    (task.permissionDenials !== denialFields.permissionDenials ||
      JSON.stringify(task.attemptPermissionDenials || {}) !== JSON.stringify(denialFields.attemptPermissionDenials || {})),
  );
  // Every save goes through saveCurrent: a resume that saved a newer attempt meanwhile wins.
  if (mine && !goesOn && !["running", "prepared", "needs-decision"].includes(d.state) && !task.closedAt) {
    if (saveCurrent(run, task, (latest) => (latest.closedAt ? null : { ...denialFields, closedAt: new Date().toISOString() }))) reclaimTask(run, task);
  } else if (mine && d.state === "needs-decision" && (task.decisionSeenAttempt !== d.attempt || needsDenialSave)) {
    saveCurrent(run, task, () => ({ ...denialFields, decisionSeenAttempt: d.attempt }));
  } else if (mine && needsDenialSave) {
    saveCurrent(run, task, () => denialFields);
  }
  const r = d.result;
  const violation = r?.terminalReason?.endsWith("_violation") && r.error;
  const session = d.session;
  // A named task (`rename`) shows its name, then its id and the names it had before.
  const earlier = earlierNames(task);
  const humanNotes = humanReviewerNotesOf(run, id, d.reviewRounds || []);
  const lines = [
    `task ${shownName(d)} → ${d.coordinator ? "coordinator" : d.agent} (${d.mode}${d.persistent ? ", persistent" : ""}), attempt ${d.attempt}: ${d.phase === "parked" ? "parked" : d.state}${r?.exitCode != null ? ` (exit ${r.exitCode})` : ""}${d.takenOver ? `; ${d.now}` : ""}`,
    d.name || earlier.length ? `id: ${id}${d.name ? ` · name: ${d.name}` : ""}${earlier.length ? ` · earlier names: ${earlier.join(", ")}` : ""}` : null,
    `${d.failureCount || 0} counted failures; attempts: ${(d.attempts || []).slice().reverse().map((a) => `${a.n} ${a.agent} ${d.coordinator ? `coordinator${a.model ? ` ${a.model}` : ""}` : a.tier || "no tier"}${a.billing === "api" ? " (API billing)" : ""}`).join(", ") || "none"}`,
    billingLine(d) ? `billing: ${billingLine(d)}` : null,
    d.why ? `why: ${d.why}` : null,
    d.area ? `area: ${d.area}` : null,
    d.safeguard ? `safeguard: ${d.safeguard.text}` : null,
    d.allowMerge ? "merge: allowed (--allow-merge; --admin stays denied)" : null,
    d.denyEnv ? "secret files: denied (.env* and similar files; denyEnv)" : null,
    d.scores ? `scores: ${scoresLabel(d.scores)} (scope ${d.scores.scope}, knowledge ${d.scores.knowledge}, ambiguity ${d.scores.ambiguity}; derived ${tierForScores(d.scores)})` : null,
    `cd: ${d.cd}${d.branch ? `  [branch ${d.branch}]` : ""}`,
    `elapsed ${d.elapsed} · ${d.steps} steps · tokens ${d.tokensExact ? "" : "~"}${compact(d.tokensIn)} in (${compact(d.tokensCached)} cached) / ${compact(d.tokensOut)} out${tokensLater(d)}${d.remote ? ` · model ${d.modelLabel}` : d.model ? ` · model ${d.model}${d.persistent ? " (persistent)" : ""}` : ""}`,
    d.legacyGemini && session ? `session: ${session}  (older Gemini conversation, start a fresh Antigravity task)` :
      session ? `session: ${session}  (resume with: start ... -- --session ${session})` : null,
    d.modeHint ? `hint: ${d.modeHint.line}` : null,
    d.notParked ? `not parked: ${d.notParked}` : null,
    d.compactWindow ? `compact window: ${d.compactWindow.value ? `${d.compactWindow.value} tokens (${d.compactWindow.from === "default" ? "the default of AGENT_ORCH_CLAUDE_COMPACT_WINDOW" : `from ${d.compactWindow.from}`})` : `Claude Code's default (${d.compactWindow.from})`}` : null,
    !d.limitHit ? null
      : movedOn ? `USAGE LIMIT: ${agentName(d.agent)}'s plan allowance ran out, so the task continues on API billing in attempt ${continuedIn}; wait for it, and you need not ask the user`
        : limitLine(d.agent, limitAhead, handOver)
          || `USAGE LIMIT: ${d.agent} reached a usage limit. Ping the user once, and ${handOver} (SKILL.md, "Usage limits")`,
    d.decisions ? `NEEDS DECISION: decide what the user's request covers and ${d.legacyGemini ? "start a fresh task" : "resume this session"} with the answer; ask the user only about scope, security posture, or cost${d.decisions.map((q) => `\n  - ${q}`).join("")}` : null,
    task.verifyOnStopSkipped ? `verify-on-stop: ${task.verifyOnStopSkipped}` : null,
    refusalBlock(d),
    Array.isArray(r?.touchedFiles) ? `touched (${r.touchedFiles.length}):${r.touchedFiles.map((f) => `\n  ${f}`).join("")}` : null,
    r?.readOnlyViolation ? `WARNING: readOnlyViolation=true; ${violation || `the ${task.noEdit ? "no-edit" : "read-only"} run changed files`}` : null,
    `artifacts: ${d.outDir}`,
    task.launch?.how === "direct" && process.platform === "darwin" ? `launch: direct, not through launchd (${task.launch.reason || "no reason recorded"})` : null,
    "",
    d.reported?.message ?? (r ? r.finalMessage || "(empty final message: treat as failed)" : `no result.json yet; log tail:\n${tail(path.join(d.outDir || "", "relay.log"), 30)}`),
    reportText(d),
    d.report?.handoff ? `\nHandoff:\n${d.report.handoff.replace(/^/gm, "  ")}` : null,
    reviewText(run, d, humanNotes),
    r && d.state !== "completed" && r.stderrTail ? `\nstderr tail:\n${r.stderrTail}` : null,
  ].filter((l) => l !== null);
  emit(args, { ...d, ...(humanNotes.length ? { humanReviewerNotes: humanNotes } : {}), ...(movedOn ? { continuedOnApi: continuedIn } : {}) }, lines.join("\n"));
}

export function cmdLog(args) {
  const run = loadRun(args._[0]);
  const id = validTask(args._[1]);
  const task = loadTask(run, id) || die(`no task ${id} in run ${run.id}`);
  if (!task.outDir) die(`task ${id} has not started`);
  if (args["events-after"] !== undefined) {
    const after = Number(args["events-after"]);
    if (!Number.isInteger(after) || after < 0) die("--events-after must be a non-negative integer", 2);
    const maxLines = args.lines !== undefined ? Number(args.lines) : REMOTE_EVENTS_MAX_LINES;
    if (!Number.isInteger(maxLines) || maxLines < 1) die("--lines must be a positive integer", 2);
    process.stdout.write(readEventsAfter(path.join(task.outDir, "events.jsonl"), after, Math.min(maxLines, REMOTE_EVENTS_MAX_LINES), REMOTE_EVENTS_MAX_BYTES));
    return;
  }
  const n = Number(args.lines || 40);
  const parts = [`== relay.log`, tail(path.join(task.outDir, "relay.log"), n)];
  const stderr = path.join(task.outDir, "stderr.txt");
  if (fs.existsSync(stderr)) parts.push(`== stderr.txt`, tail(stderr, n));
  if (attemptAgent(task, task.attempt) === COMMAND_AGENT) {
    const remoteEvents = eventLog(run, task, task.attempt, n).filter((e) => e.remote);
    if (remoteEvents.length) {
      const where = remoteEvents[remoteEvents.length - 1].remote;
      parts.push(`== remote events (${where})`, remoteEvents.map((e) => `[${e.remote} · ${e.kind}] ${stripControlChars(e.text, { keepNewlines: true })}`).join("\n"));
    }
  }
  process.stdout.write(`${parts.join("\n")}\n`);
}

// Stop one task of `run`, as `stop` does: mark it stopped (stoppedAt, stoppedBy), end its park, stop
// a resume that holds it between two relays, and signal its relay's process group. `g` is guard()'s
// answer for its run, and a change by anyone but the run's owner leaves the owner a notice. Returns
// null when nothing of the task runs; otherwise { finish }, where finish() waits for the relay to
// exit, ends what its command left running, and returns { text, exited }: the line `stop` prints, and
// whether everything has gone. Signalling and waiting are apart, so that a caller stopping several
// tasks signals them all before it waits for any. `takeover` stops a coordinator with it alone, so
// the tasks below go on.
export function stopTask(run, task, g) {
  const id = task.id;
  const mark = () => saveTask(run, { ...(loadTask(run, id) || task), stoppedAt: new Date().toISOString(), stoppedBy: g.actor });
  const stopped = () => recordChange(run, g, { task: id, attempt: task.attempt || null, action: "stopped" });
  const ended = (text) => ({ finish: () => ({ text, exited: true }) });
  // A parked task has no relay. Mark it stopped first, so that a resume that has not started
  // its relay yet starts nothing and one that has keeps the stop; then end its park, stopping its
  // watcher and any relay a resume started. Also catches an in-progress park claim or watcher left
  // by a retired park mode.
  if (hasActivePark(run, task)) {
    mark();
    const parked = endPark(run, task, "stop");
    parked?.ended?.();
    const latest = loadTask(run, id) || task;
    if (latest.attempt === task.attempt || !relayAlive(latest.pid, null, latest.outDir)) {
      const what = [parked?.stopped?.length ? `its watcher (pid ${parked.stopped.join(", ")})` : null, parked?.relayStopped ? `the relay a resume had started (pid ${parked.relayStopped})` : null].filter(Boolean);
      stopped();
      return ended(`stopped parked ${shownName(task)}${what.length ? ` and ${what.join(" and ")}` : ""}${parked?.error ? `; ending its park failed: ${parked.error}` : ""}`);
    }
    task = latest; // a resume saved its attempt first: stop that attempt too
  }
  // A resume between the task's two relays, such as an interrupt's (steer.mjs): mark the task
  // stopped first, so that it starts nothing, and stop what it runs.
  const resume = stopResume(run, task, mark);
  if (resume?.text) {
    stopped();
    return ended(resume.text);
  }
  if (resume?.task) task = resume.task;
  // The stop is recorded on the task's current record, whatever its attempt. A resume that saved a
  // newer attempt after the checks above (stopResume found no claim of its yet) gets the mark, so
  // its relay is stopped too: the recorded stop and the stopped processes agree.
  const newer = () => {
    const current = loadTask(run, id);
    return current && current.attempt !== task.attempt && current.pid && current.pid !== task.pid && relayAlive(current.pid, current.startedAt, current.outDir) ? current : null;
  };
  if (!relayAlive(task.pid, null, task.outDir)) {
    const left = endCommandGroups(run, task);
    if (!left) {
      // Nothing of this attempt runs; a resume may have saved a newer one meanwhile.
      const latest = loadTask(run, id);
      if (latest && latest.attempt > (task.attempt || 0)) return stopTask(run, latest, g);
      return null;
    }
    if (!task.stoppedAt) mark();
    stopped();
    const later = newer();
    const failed = later ? terminate(later.pid) : null;
    if (failed) throw failed;
    if (!later) return ended(`stopped the ${leftText(left)}; its relay had already exited`);
    return {
      finish: () => {
        const gone = waitForExit(later.pid, 15000, later.outDir);
        return { exited: gone, text: `stopped the ${leftText(left)}; its relay had already exited; ${gone ? "stopped" : "sent SIGTERM to"} attempt ${later.attempt}, which a resume had started (pid ${later.pid})${gone ? "" : ", which has not exited yet"}` };
      },
    };
  }
  // Recorded on the task, whatever its attempt: a task stopped as it ends parked never parks.
  if (!task.stoppedAt) mark();
  stopped();
  const failed = terminate(task.pid);
  const later = newer();
  const failedLater = later ? terminate(later.pid) : null;
  if (failed || failedLater) throw failed || failedLater;
  return {
    finish: () => {
      const gone = waitForExit(task.pid, 15000, task.outDir) && (!later || waitForExit(later.pid, 15000, later.outDir));
      const left = gone ? endCommandGroups(run, later || task) : null;
      const also = later ? ` and attempt ${later.attempt}, which a resume had started (pid ${later.pid})` : "";
      return { exited: gone, text: `${gone ? "stopped" : "sent SIGTERM to"} ${shownName(task)} (pid ${task.pid})${also}${gone ? "" : ", which has not exited yet"}; its relay records the outcome${left ? `\nalso stopped the ${leftText(left)}` : ""}` };
    },
  };
}

// One pass over the tasks below task `id` of `run`: each running task of every run that the task
// created (the run's orchestrator names it as parentRun and parentTask, as `status` lists nested
// runs), then of every run that any task of those runs created, and so on down until no run is left.
// Each run is visited once, so a cycle in the records ends the pass. Each level is signalled, then
// waited for, before the next is read, so a task has stopped before the tasks it started are, and
// cannot start more or react to theirs ending. Each is marked stopped as `stop` marks its own task.
// An error on one task never ends the pass: it is collected and the pass goes on. Adds to `stopped`
// ({ run, task, name, exited }) and `errors` ({ run, task, name, error }); `handled` holds the
// attempts already dealt with, which later passes skip. Returns how many it dealt with.
function stopPass(run, id, g, { stopped, errors, handled }) {
  let found = 0;
  const seen = new Set([run.id]);
  let parents = new Set([`${run.id}/${id}`]);
  while (parents.size) {
    const runs = listRuns().filter((r) => !seen.has(r.id) && parents.has(`${r.orchestrator?.parentRun}/${r.orchestrator?.parentTask}`));
    const level = [];
    for (const nested of runs) {
      seen.add(nested.id);
      let ng = null;
      for (const task of listTaskRecords(nested)) {
        const key = `${nested.id}/${task.id}#${task.attempt || 0}`;
        if (handled.has(key)) continue;
        const entry = { run: nested.id, task: task.id, name: shownName(task) };
        try {
          if (!ng) {
            const own = ownershipOf(nested);
            ng = { actor: g.actor, owned: own.mine, own };
          }
          const handle = stopTask(nested, task, ng);
          if (!handle) continue;
          level.push({ ...entry, handle });
        } catch (error) {
          errors.push({ ...entry, error });
        }
        handled.add(key);
        found += 1;
      }
    }
    for (const { handle, ...entry } of level) {
      try {
        stopped.push({ ...entry, exited: handle.finish().exited });
      } catch (error) {
        errors.push({ ...entry, error });
      }
    }
    parents = new Set(runs.flatMap((r) => listTaskRecords(r).map((t) => `${r.id}/${t.id}`)));
  }
  return found;
}

// Passes after the first: a task below whose `start` saved its record only after a pass read its
// run is found by the next one, as is a run created meanwhile.
const MORE_PASSES = 5;

// Stop every task below task `id` of `run` (stopPass), then read them all again, up to MORE_PASSES
// more times, until a pass finds nothing running. Owning the named task's run is enough: the runs
// below it exist only through it. `g` is guard()'s answer for `run`. Returns { stopped, errors,
// busy }, where `busy` says that the last pass still found tasks running.
function stopBelow(run, id, g) {
  const acc = { stopped: [], errors: [], handled: new Set() };
  let found = stopPass(run, id, g, acc);
  for (let pass = 0; found && pass < MORE_PASSES; pass++) found = stopPass(run, id, g, acc);
  return { stopped: acc.stopped, errors: acc.errors, busy: found > 0 };
}

// The lines that list what was stopped below the named task, by run and task, and whether the last
// pass still found tasks running; and the errors, each on a line of its own, for stderr.
function belowLines(below) {
  const lines = [];
  const list = below.stopped;
  if (list.length) lines.push(`also stopped ${list.length} task${list.length === 1 ? "" : "s"} below it: ${list.map((b) => `${b.run}/${b.name}${b.exited ? "" : " (sent SIGTERM; it has not exited yet)"}`).join(", ")}`);
  if (below.busy) lines.push(`tasks below it were still starting after ${MORE_PASSES + 1} pass${MORE_PASSES ? "es" : ""}; run stop again`);
  return lines;
}
const errorLines = (errors) => errors.map((e) => `orch: could not stop ${e.run}/${e.name}: ${e.error?.message || e.error}\n`).join("");

export function cmdStop(args) {
  const run = loadRun(args._[0]);
  const id = validTask(args._[1]);
  const task = loadTask(run, id) || die(`no task ${id} in run ${run.id}`);
  const g = guard(run, `stop task ${id} of run ${run.id}`, { adopt: args.adopt, refused: [id] });
  // The named task first, waiting for it to exit, then the tasks below it. An error on one task never
  // keeps the others from being stopped: each is reported once all have been dealt with.
  const errors = [];
  let own = null;
  try {
    own = stopTask(run, task, g)?.finish() ?? null;
  } catch (error) {
    errors.push({ run: run.id, task: id, name: shownName(task), error });
  }
  const below = stopBelow(run, id, g);
  errors.push(...below.errors);
  if (!own && !below.stopped.length && !errors.length && !below.busy) die(`task ${shownName(task)} is not running`);
  const head = own ? own.text : errors.some((e) => e.run === run.id && e.task === id) ? null : `task ${shownName(task)} is not running`;
  const lines = [head, ...belowLines(below)].filter(Boolean);
  if (lines.length) process.stdout.write(`${lines.join("\n")}\n`);
  if (errors.length) {
    process.stderr.write(errorLines(errors));
    process.exitCode = 1;
  }
}

// Stop the named tasks if still running, and mark them closed. --all skips the calling
// coordinator's own task. A refused close closes nothing and lists the refused tasks.
export async function cmdClose(args) {
  const run = loadRun(args._[0]);
  const rows = args.all ? listTasks(run) : null;
  const self = args.all && process.env.AGENT_ORCH_RUN === run.id && isCoordinatorCaller() ? process.env.AGENT_ORCH_TASK : null;
  const ids = rows
    ? rows.filter((t) => t.id !== self && (!self || ownsTask(run, loadTask(run, t.id)))).map((t) => t.id)
    : args._.slice(1).map(validTask);
  if (!ids.length && !self) die("name the tasks to close, or pass --all", 2);
  const tasks = ids.map((id) => loadTask(run, id) || die(`no task ${id} in run ${run.id}`));
  const g = guard(run, `close ${args.all ? "every task" : ids.length === 1 ? `task ${ids[0]}` : "tasks"} of run ${run.id}`, {
    adopt: args.adopt,
    refused: () => (rows || tasks.map((task) => describe(run, task))).map((r) => `${r.id} (${r.phase === "parked" ? "parked" : r.state})`),
  });
  const lines = [];
  const stoppedBelow = [];
  const errors = []; // tasks below that could not be stopped, reported after the rest
  // Tasks that had already ended share one look for the daemons they left.
  const processes = processSnapshot();
  for (const task of tasks) {
    // Reading a result or restoring its folder needs a fresh explicit close.
    const explicitlyClosed = task.closedAt && task.closedExplicitlyAttempt === (task.attempt || 0) &&
      (task.pid ? (!task.worktree?.restoredAt || Date.parse(task.closedAt) >= Date.parse(task.worktree.restoredAt)) : isClosedPreparation(task));
    // Closing a task that still runs (its relay, a park, or an interrupt's resume) stops it, and so
    // stops the tasks below it too, after it; it closes only the tasks it was asked to close.
    const ran = Boolean(task.pid) && (relayAlive(task.pid, task.startedAt, task.outDir) || isParked(run, task) || Boolean(interruptHeld(task)));
    lines.push(`${shownName(task)}: ${closeTask(run, task, explicitlyClosed ? {} : { closedBy: g.actor }, ran ? undefined : processes)}`);
    // The owner hears of a task that was open; one it had closed already changed nothing.
    if (!explicitlyClosed) recordChange(run, g, { task: task.id, attempt: task.attempt || null, action: "closed" });
    if (!ran && !task.coordinator) continue;
    const below = stopBelow(run, task.id, g);
    lines.push(...belowLines(below).map((line) => `${shownName(task)}: ${line}`));
    stoppedBelow.push(...below.stopped.map((b) => ({ below: task.id, run: b.run, task: b.task })));
    errors.push(...below.errors);
  }
  const after = listTasks(run);
  const left = args.all ? goalsLeftFor(run, after) : [];
  const allClosed = after.every((r) => {
    const task = loadTask(run, r.id);
    return task?.pid ? Boolean(task.closedAt) : Boolean(task && isClosedPreparation(task));
  });
  const preparations = tasks.filter((task) => !task.pid && task.worktree);
  let cleanup = allClosed ? await collectWorktrees(run, { actor: g.actor }) : null;
  if (!allClosed && preparations.length) {
    // Missing folders can be recorded now; existing folders wait until the run closes.
    const missing = preparations.filter((task) => !fs.existsSync(task.worktree.path));
    cleanup = await collectWorktrees(run, { tasks: missing.map((task) => task.id), actor: g.actor });
    cleanup.kept.push(...preparations.filter((task) => fs.existsSync(task.worktree.path)).map((task) => ({
      task: task.id, path: task.worktree.path, branch: task.worktree.branch,
      reason: "other tasks in the run are still open",
    })));
  }
  const idSet = new Set(ids);
  let hideSkips = null;
  if (cleanup && allClosed) {
    const file = skipsPath(run);
    const prior = readJson(file) || {};
    const next = {};
    hideSkips = new Set();
    for (const entry of cleanup.kept) {
      const key = worktreeSkipKey(entry, loadTask(run, entry.task)?.worktree);
      next[entry.task] = key;
      if (!idSet.has(entry.task) && prior[entry.task] === key) hideSkips.add(entry.task);
    }
    if (Object.keys(next).length) writeJson(file, next);
    else fs.rmSync(file, { force: true });
  } else if (!allClosed) {
    dropWorktreeSkips(run, ids);
  }
  const cleanupNote = cleanup ? collectionText(cleanup, false, { hideSkips }) : "";
  if (cleanupNote) lines.push(cleanupNote);
  if (left.length) lines.push(goalsLeftText(left));
  emit(args, { run: run.id, closed: ids, ...(left.length ? { goalsOpen: left } : {}), cleanup, ...(stoppedBelow.length ? { stoppedBelow } : {}) }, lines.join("\n"));
  if (errors.length) {
    process.stderr.write(errorLines(errors));
    process.exitCode = 1;
  }
}

// Close one task: stop it if it still runs, and record closedAt, plus `extra` fields (closedBy, the
// actor; a `reject` verdict adds its own). `processes` is the processSnapshot to look for its build
// daemons in. Returns what happened, in words.
export function closeTask(run, task, extra = {}, processes = undefined) {
  extra = { ...extra, closedExplicitlyAttempt: task.attempt || 0 };
  let note = "closed";
  const now = new Date().toISOString();
  // A parked task has no relay. Mark it closed first, so that a resume that has not started
  // its relay yet starts nothing and one that has keeps the close; then end its park, stopping its
  // watcher and any relay a resume started. Also catches an in-progress park claim or watcher left
  // by a retired park mode.
  if (hasActivePark(run, task)) {
    saveTask(run, { ...(loadTask(run, task.id) || task), ...extra, closedAt: now });
    const parked = endPark(run, task, "close");
    parked?.ended?.();
    if (parked?.ended) note = `stopped its park watcher${parked.stopped.length ? ` (pid ${parked.stopped.join(", ")})` : ""} and closed`;
    else if (parked?.busy) note = `closed, though \`${parked.busy}\` was resuming it${parked.relayStopped ? `; stopped the relay it had started (pid ${parked.relayStopped})` : ""}`;
    else if (parked?.error) note = `closed, though ending its park failed: ${parked.error}`;
    task = loadTask(run, task.id) || task; // a resume may have saved its attempt first: stopped below
  }
  // A resume between the task's two relays (steer.mjs): mark it closed first, as for a park.
  const resume = stopResume(run, task, () => saveTask(run, { ...(loadTask(run, task.id) || task), ...extra, closedAt: now }));
  if (resume?.task) task = resume.task;
  else if (resume?.text) note = `${resume.text}; closed`;
  if (relayAlive(task.pid, null, task.outDir)) {
    const latest = loadTask(run, task.id) || task;
    const stop = latest.attempt === task.attempt
      ? { stoppedAt: latest.stoppedAt || now, stoppedBy: latest.stoppedBy || extra.closedBy }
      : { attemptStops: { ...(latest.attemptStops || {}), [task.attempt]: now } };
    saveTask(run, { ...latest, ...stop });
    const failed = terminate(task.pid);
    if (failed) throw failed;
    note = waitForExit(task.pid, 15000, task.outDir) ? `stopped (pid ${task.pid}) and closed` : `sent SIGTERM to pid ${task.pid}, which has not exited yet; closed`;
  }
  // Only once the relay has gone: a live relay ends its own command's group.
  const left = relayAlive(task.pid, null, task.outDir) ? null : endCommandGroups(run, task);
  if (left) note = `stopped the ${leftText(left)}; ${note}`;
  // Closing a task that handed back a decision means the orchestrator dealt with it without
  // resuming the task, so the decision shows as resolved instead of still waiting.
  const row = describe(run, task);
  const latest = loadTask(run, task.id) || task;
  const denialFields = syncDenialFields(run, latest, row);
  const decision = row.state === "needs-decision"
    ? { decisionResolvedAt: now, decisionResolvedAttempt: row.attempt, decisionNote: "closed by the orchestrator without resuming the task" }
    : {};
  saveTask(run, { ...latest, ...denialFields, ...decision, ...extra, closedAt: now });
  reclaimTask(run, task, processes);
  return `${note}${row.state === "needs-decision" ? "; its decision is marked resolved" : ""}`;
}

// Antigravity can report usage before the attempt ends.
function tokensLater(d) {
  return d.state === "running" && d.agent === "gemini" && !d.tokensIn && !d.tokensOut ? " (waiting for Gemini usage)" : "";
}
