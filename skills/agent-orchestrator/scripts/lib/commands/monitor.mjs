// `status`, `wait`, and `watch`: follow a run's tasks while they run.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NOTES_FILE, markNotesRead, noteMainWait, noteText, reviewRemindMs, unreadNotes } from "../addressee.mjs";
import { callerTask, runById } from "../finish-notice.mjs";
import { agoText, formatElapsed, shortText, table } from "../format.mjs";
import { INBOX_FILE, QUESTIONS_FILE, agentQuestion, inboxWake } from "../inbox.mjs";
import { acceptedNow, lifecycleHints, phaseMap } from "../lifecycle.mjs";
import { TASK_TYPES, manualMerge, planProgress, readPlan, waitsOnText } from "../plan.mjs";
import { reviveParked } from "../park.mjs";
import { heldHint, reportHints, resumeCommand } from "../report.mjs";
import { retryTask } from "../retry.mjs";
import { taskAttention } from "../escalate.mjs";
import { CLI_PATH, NODE_FALLBACK, RUNS_DIR, WAIT_POLL_MS, agentName, nodeBin } from "../config.mjs";
import { addresseeOf, heldAttention } from "../dashboard-state.mjs";
import { goalsLeftText } from "../goals.mjs";
import { goalsLeftFor } from "./goal.mjs";
import { callerIdentity, launcherLabel, mailItems, mailText, markNoticesSeen, mayAct, noticeText, noticesFile, ownershipOf, ownsTask, pendingMail, showMail, touchOwner, unseenNotices } from "../ownership.mjs";
import { effectiveAgentEnv } from "../readiness.mjs";
import { describe, isHandoverCoordinator, isParked, listRuns, listTaskRecords, listTasks, loadRun, loadTask, markReported, relayAlive, shownName, taskDir } from "../runs.mjs";
import { limitNext, untrustedTask } from "../api-billing.mjs";
import { SESSION_INBOX_FILE, hasOpenSessionInbox, markSessionMessagesRead, sessionMessageText, unreadSessionMessages } from "../user-inbox.mjs";
import { claudeDeclined } from "../safeguards.mjs";
import { listWithStanding, standingFor } from "./review.mjs";
import { die, emit, handOverText, parseDuration, readJson, writeJson } from "../util.mjs";
import { renderTree, statusText } from "../views.mjs";

const short = (sha) => String(sha || "").slice(0, 12);

// Every task of the run's plan, in plan order, started or not, for `status`. `status` is `waiting`
// (not started, and a prerequisite is not integrated yet: `waitsOn` names each one and its phase),
// `ready` (not started, every prerequisite integrated; `briefProblem` says when its brief is not
// ready), or the phase of a started task: running, needs-decision, awaiting-review, accepted,
// integrated, failed.
// An integrated task also carries `integratedCommit` and `integratedInto` (null when none was recorded).
function plannedTasksOf(run, plan, rows) {
  const phases = phaseMap(run, rows, plan);
  const progress = planProgress(plan, phases, run.dir);
  const waiting = new Map(progress.blocked.map((b) => [b.task.id, b.waitsOn]));
  const unbriefed = new Map(progress.unbriefed.map((u) => [u.task.id, u.problem]));
  // A planned task that has a record shows its name (`rename`).
  const names = new Map(rows.filter((r) => r.name).map((r) => [r.id, r.name]));
  return plan.tasks.map((t) => {
    const type = t.type === undefined ? "implement" : TASK_TYPES.includes(t.type) ? t.type : "retired";
    const whole = typeof t.whole === "string" ? t.whole.trim() : "";
    const base = { id: t.id, name: names.get(t.id) || null, goal: t.goal, type, agent: t.agent, tier: t.tier ?? null, readOnly: Boolean(t.readOnly), ...(t.noEdit ? { noEdit: true } : {}), ...(t.allowMerge ? { allowMerge: true } : {}), ...(t.denyEnv ? { denyEnv: true } : {}), dependsOn: t.dependsOn || [], ...(whole ? { whole } : {}) };
    if (waiting.has(t.id)) return { ...base, status: "waiting", waitsOn: waiting.get(t.id) };
    if (unbriefed.has(t.id)) return { ...base, status: "ready", briefProblem: unbriefed.get(t.id) };
    const phase = phases.get(t.id);
    if (phase !== "integrated") return { ...base, status: phase && phase !== "prepared" ? phase : "ready" };
    // The receipt `integrate` recorded; a read-only task is integrated by collecting its result, and has none.
    const record = loadTask(run, t.id);
    return { ...base, status: "integrated", integratedCommit: record?.integratedCommit ?? null, integratedInto: record?.integratedInto ?? null };
  });
}

const STATUS_ORDER = ["waiting", "ready", "running", "needs-decision", "awaiting-review", "accepted", "integrated", "failed"];

function planLines(plan, planned, unplanned, shown = new Map()) {
  if (!plan) return [];
  const counts = new Map();
  for (const t of planned) counts.set(t.status, (counts.get(t.status) || 0) + 1);
  const order = [...STATUS_ORDER, ...[...counts.keys()].filter((s) => !STATUS_ORDER.includes(s))].filter((s) => counts.has(s));
  const note = (t) => [
    t.waitsOn
      ? `waits on ${waitsOnText(t.waitsOn.map((w) => ({ ...w, id: shown.get(w.id) || w.id })))}`
      : t.briefProblem ? `brief ${t.briefProblem}`
        : t.integratedCommit ? `at ${short(t.integratedCommit)}${t.integratedInto ? ` in ${t.integratedInto}` : ""}`
          : null,
    typeof t.whole === "string" && t.whole.trim() ? `whole: ${shortText(t.whole.trim(), 80)}` : null,
  ].filter(Boolean).join(" · ");
  return [
    `plan: ${shortText(plan.goal, 100)} (${planned.length} task${planned.length === 1 ? "" : "s"}: ${order.map((s) => `${counts.get(s)} ${s}`).join(", ")})`,
    table(planned.map((t) => ({ id: t.name || t.id, status: t.status, note: note(t) })), ["id", "status", "note"]),
    ...(unplanned.length ? [`recorded outside the plan: ${unplanned.join(", ")}`] : []),
  ];
}

// Tasks whose branch is already in the branch they would merge into (someone merged it by hand, or
// from another checkout), though the run does not record them as integrated. manualMerge leaves out
// read-only tasks, integrated ones and branches with no commits of their own, so any phase may show.
// Reading a repository must never make `status` fail: a task whose check errors is left out.
function manualMergesOf(run, rows) {
  const found = [];
  for (const row of rows) {
    try {
      const task = loadTask(run, row.id);
      const merged = task && manualMerge(run, task);
      if (merged) found.push({ id: row.id, phase: row.phase, ...merged });
    } catch {}
  }
  return found;
}

// `integrate --already-merged` takes an accepted task only, so the line names what is left to do.
function manualMergeLines(run, merges, shown = new Map()) {
  const cmd = (rest) => `node ${CLI_PATH} ${rest}`;
  const record = (id) => cmd(`integrate ${run.id} ${id} --already-merged`);
  return merges.flatMap((m) => [
    `warning: ${shown.get(m.id) || m.id}'s branch ${m.branch} (${short(m.commit)}) is already in ${m.into}, but ${shown.get(m.id) || m.id} is not recorded as integrated (${m.phase}).`,
    m.phase === "accepted"
      ? `  record it: ${record(m.id)}`
      : m.phase === "awaiting-review"
        ? `  review it and accept it (${cmd(`accept ${run.id} ${m.id}`)}), then record it: ${record(m.id)}`
        : `  once it is finished, reviewed and accepted, record it: ${record(m.id)}`,
  ]);
}

export function cmdStatus(args) {
  const run = loadRun(args._[0]);
  const tasks = listTasks(run);
  const own = ownershipOf(run);
  const notices = unseenNotices(run);
  const ownership = { owner: launcherLabel(own.direct), mine: own.mine, readOnly: !mayAct(own), orphaned: own.orphaned };
  // `plannedTasks` lists the whole plan, including tasks that never started; `unplannedTasks` the
  // recorded tasks that no plan entry names; `manualMerges` the tasks whose branch was merged by hand.
  // Each is an empty list when nothing applies. `tasks` is unchanged.
  const plan = readPlan(run.dir);
  const plannedTasks = plan ? plannedTasksOf(run, plan, tasks) : [];
  const unplannedTasks = plan ? tasks.filter((t) => !plan.tasks.some((p) => p.id === t.id)).map((t) => t.id) : [];
  const shown = new Map(tasks.map((t) => [t.id, shownName(t)]));
  const manualMerges = manualMergesOf(run, tasks);
  const activeHandover = tasks.find((t) => t.coordinator && t.handover && !t.takenOver && t.state === "running") || null;
  const handover = run.handover
    ? { ...run.handover, active: Boolean(activeHandover && activeHandover.id === run.handover.task) }
    : activeHandover
      ? { task: activeHandover.id, at: activeHandover.startedAt || null, active: true }
      : null;
  const left = mayAct(own) ? goalsLeftFor(run, tasks) : [];
  emit(
    args,
    { run: run.id, dir: run.dir, tasks, ...(left.length ? { goalsOpen: left } : {}), plannedTasks, unplannedTasks, manualMerges, ownership, ...(handover ? { handover } : {}), ...(notices.length ? { changedByOthers: notices.map((n) => ({ ...n, text: noticeText(n) })) } : {}) },
    [statusText(run, tasks, notices), ...planLines(plan, plannedTasks, unplannedTasks.map((id) => shown.get(id) || id), shown), ...manualMergeLines(run, manualMerges, shown), ...(left.length ? [goalsLeftText(left)] : [])].join("\n"),
  );
}

// Replace the waiting Node process with a small shell, then resume the same command and PID.
// Keep state in a private file rather than argv/environment (large inboxes can exceed ARG_MAX).
// Older Node releases and Windows retain the ordinary timer loop.
export function parkHelper(deadline, command, args, state, { pids = [], files = [], checkedAt = Date.now() } = {}) {
  if (typeof process.execve !== "function" || process.platform === "win32") return false;
  // Do not discard a retry notice still buffered behind a slow stdout/stderr consumer.
  if (process.stdout.writableLength || process.stderr.writableLength) return false;
  const max = parseDuration(process.env.AGENT_ORCH_PARK_MAX ?? "30s");
  if (!(max > 0) || !Number.isFinite(max)) die("AGENT_ORCH_PARK_MAX must be a finite positive duration", 2);
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-park-"));
    const file = path.join(dir, "state.json");
    const marker = path.join(dir, "marker");
    fs.writeFileSync(file, JSON.stringify({ args, state, execArgv: process.execArgv }), { mode: 0o600 });
    fs.writeFileSync(marker, "", { mode: 0o600 });
    // Bash 3.2's -nt compares whole seconds. Start before the Node snapshot so changes
    // during that snapshot or in the marker's second cannot disappear in the handoff.
    // Check only after sleeping: a recently read file causes at most one extra poll.
    const stamp = Math.floor(checkedAt / 1000) - 1;
    fs.utimesSync(marker, stamp, stamp);
    const module = command === "cmdWait" ? import.meta.url : new URL("./inbox.mjs", import.meta.url).href;
    // The shell's name, and a comment that starts the resumed source, are the command it stands
    // for, so `ps` shows a parked or resumed wait as `orch.mjs wait <run dir>` (waitsOn, addressee.mjs).
    const label = `${CLI_PATH} ${command === "cmdWait" ? "wait" : "nap"} ${args._.join(" ")}`;
    const source = `/* ${label.replace(/\*\//g, "* /")} */ import fs from 'node:fs'; const file=process.argv[1]; const {args,state,execArgv}=JSON.parse(fs.readFileSync(file,'utf8')); fs.rmSync(process.argv[2],{recursive:true}); process.execArgv=execArgv; const mod=await import(${JSON.stringify(module)}); await mod.${command}(args,state);`;
    // Only sleep forks. PID checks, file tests and the bounded countdown are shell builtins.
    // Function arguments retain each path literally, including whitespace and newlines.
    // Node cannot run a source given with -e in a folder that is gone, such as a worktree that
    // `integrate` removed meanwhile, so the shell first leaves one.
    const script = `file=$1; dir=$2; ticks=$3; tail=$4; marker=$dir/marker; shift 4
pids=; n=$1; shift
while [ "$n" -gt 0 ]; do pids="$pids $1"; shift; n=$((n-1)); done
child=
trap '[ -z "$child" ] || kill "$child" 2>/dev/null; rm -rf "$dir"; trap - TERM; kill -TERM "$$"' TERM
trap '[ -z "$child" ] || kill "$child" 2>/dev/null; rm -rf "$dir"; trap - INT; kill -INT "$$"' INT
changed() {
  for pid in $pids; do kill -0 "$pid" 2>/dev/null || return 0; done
  n=$1; shift
  for f do
    [ "$n" -gt 0 ] || break
    [ "$f" -nt "$marker" ] && return 0
    n=$((n-1))
  done
  return 1
}
woke=0
while [ "$ticks" -gt 0 ]; do
  sleep 1 & child=$!; wait "$child"; child=
  ticks=$((ticks-1))
  if changed "$@"; then woke=1; break; fi
done
if [ "$woke" -eq 0 ] && [ "$tail" != 0 ]; then sleep "$tail" & child=$!; wait "$child"; child=; fi
n=$1; shift
while [ "$n" -gt 0 ]; do shift; n=$((n-1)); done
${NODE_FALLBACK}
/bin/pwd >/dev/null 2>&1 || cd /
exec "$@" "$file" "$dir"`;
    const ms = Math.min(max, Math.max(0, deadline - Date.now()));
    const watchedPids = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
    const watchedFiles = [...new Set(files)];
    process.execve("/bin/sh", ["sh", "-c", script, label,
      file, dir, String(Math.floor(ms / 1000)), String((ms % 1000) / 1000),
      String(watchedPids.length), ...watchedPids.map(String), String(watchedFiles.length), ...watchedFiles,
      nodeBin(), ...process.execArgv, "--input-type=module", "-e", source], process.env);
  } catch {
    // A missing execve facility or unwritable temporary folder must not break waiting.
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  return false;
}

// The review reminder: a finished task that has waited longer than AGENT_ORCH_REVIEW_REMIND (10m;
// 0 turns it off) without being accepted, closed or given a verdict on its current attempt.
// `wait` exits 5 for it once per interval per task, recorded in
// the run's review-reminders.json ({task: {attempt, at}}), and prints the commands that clear it.
const REMINDERS_FILE = "review-reminders.json";
// A held task wakes `wait` once per originating run, task and attempt. Claiming creates an
// exclusive file inside that task's folder before emitting the notice, so concurrent waits race
// safely and an acknowledged hold is not repeated in later waits' attention or hints.
function claimHoldNotice(runDir, taskId, attempt) {
  const file = path.join(runDir, "tasks", taskId, `hold-notice-${attempt}.json`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ attempt, at: new Date().toISOString() })}\n`, { flag: "wx" });
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}
// An overdue unread message wakes `wait` once per message id, claimed atomically like hold notices.
function claimUnreadNotice(runDir, taskId, messageId) {
  const safe = String(messageId).replace(/[^A-Za-z0-9._-]/g, "_");
  const file = path.join(runDir, "tasks", taskId, `unread-notice-${safe}.json`);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ message: messageId, at: new Date().toISOString() })}\n`, { flag: "wx" });
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}
function reviewsDue(run, tasks, now = Date.now()) {
  const every = reviewRemindMs();
  if (!(every > 0)) return [];
  const sent = readJson(path.join(run.dir, REMINDERS_FILE)) || {};
  return tasks.filter((t) => {
    if (t.phase !== "awaiting-review" || !((t.awaitingReviewMs ?? 0) >= every)) return false;
    if (loadTask(run, t.id)?.closedAt || t.reviewRounds?.some((r) => r.attempt === t.attempt)) return false;
    const last = sent[t.id];
    return !last || last.attempt !== t.attempt || !(now - Date.parse(last.at) < every);
  });
}

// The attention items that pass up through `roots`, tasks of `run` that are not running (stopped or
// ended), to whom they report, usually the run's owner (addresseeOf, dashboard-state.mjs): the items
// of the tasks in the runs such a task created, and, below each of those that is not running either,
// of the runs it created, and so on down. A `wait` on the run shows them as it shows its own tasks'
// items, so an item whose agent is not running reaches the agent above instead of waiting unseen.
// Each item names its run, task and shown name, and its reason says whom it passed. Results awaiting
// review count: nobody below reads them. Items for the user (a usage limit, `ask --user`, or an agent
// at the top that is gone) are left out. A run taken over from a task (`takeover`, which records
// `takenOverFrom`) still counts as below it, and its items, which go to the session now, pass up too.
function passedUp(run, roots) {
  const below = new Map(); // "run/task" -> the runs that task created
  for (const r of listRuns()) {
    const o = r.takenOverFrom?.parentTask ? r.takenOverFrom : r.orchestrator;
    if (!o?.parentRun || !o.parentTask) continue;
    const key = `${o.parentRun}/${o.parentTask}`;
    below.set(key, [...(below.get(key) || []), r]);
  }
  const items = [];
  const heldItems = [];
  const seen = new Set([run.id]);
  const visit = (parentRun, id) => {
    for (const nested of below.get(`${parentRun}/${id}`) || []) {
      if (seen.has(nested.id)) continue;
      seen.add(nested.id);
      // Passed up, or addressed to the session that took the run over.
      const reaches = (to) => to.to === "agent" && (to.passed.length > 0 || (Boolean(nested.takenOverFrom) && !to.agentTask));
      for (const record of listTaskRecords(nested)) {
        if (!record.pid) continue;
        const row = record.closedAt ? null : describe(nested, record);
        const item = row && taskAttention(row, false, { review: true });
        if (item && item.kind !== "held") {
          const to = addresseeOf(nested, record, row, item);
          if (reaches(to)) {
            items.push({ ...item, run: nested.id, task: record.id, name: shownName(record), attempt: row.attempt, reason: `${item.reason} (passed on: ${to.passed.join("; ")})`, passed: to.passed });
          }
        }
        // Detect holds independently of any higher-ranked attention item (e.g. silent).
        const heldItem = row && heldAttention(row, false);
        if (heldItem) {
          const to = addresseeOf(nested, record, row, heldItem);
          if (reaches(to)) {
            heldItems.push({ ...heldItem, run: nested.id, runDir: nested.dir, task: record.id, name: shownName(record), attempt: row.attempt, held: row.held, reason: `${heldItem.reason} (passed on: ${to.passed.join("; ")})`, passed: to.passed });
          }
        }
        const running = row ? row.state === "running" : relayAlive(record.pid, record.startedAt, record.outDir) || isParked(nested, record);
        if (!running) visit(nested.id, record.id);
      }
    }
  };
  for (const t of roots) if (t.state !== "running") visit(run.id, t.id);
  return { items, heldItems };
}

function remindText(run, t) {
  const cmd = (rest) => `node ${CLI_PATH} ${rest}`;
  const baseMode = t.mode?.split("+")[0];
  const ways = baseMode === "read-only" || baseMode === "no-edit"
    ? [`read it, which closes it: ${cmd(`result ${run.id} ${shownName(t)}`)}`, `or close it: ${cmd(`close ${run.id} ${shownName(t)}`)}`]
    : [
      `accept it after committing its work: ${cmd(`accept ${run.id} ${shownName(t)} --note "<why>"`)}`,
      `or ask for changes, then resume it: ${cmd(`verdict ${run.id} ${shownName(t)} changes --note "<fixes>"`)}`,
      `or close it if you handled it another way: ${cmd(`close ${run.id} ${shownName(t)}`)}`,
    ];
  return [`${shownName(t)} has waited ${agoText(t.awaitingReviewMs || 0)} for review: not accepted, closed or given a verdict. Handle it now:`, ...ways.map((w) => `  ${w}`)].join("\n");
}

export async function cmdWait(args, resumed = null) {
  const wake = inboxWake(resumed?.inbox);
  const run = loadRun(args._[0]);
  // Reviving a parked watcher and retrying a task change the run: only the owner's `wait` does them.
  // Another agent session's `wait` changes nothing at all (ownership.mjs): it records no live main
  // wait, reads no notes and shows no reminders, which stay for the run's own session.
  const own = ownershipOf(run);
  const mine = own.mine;
  const may = mayAct(own);
  // A wait that no orch task runs is the launching session's (or a terminal's): it records that it
  // is live (addressee.mjs) and prints the notes that the run's tasks sent with `tell`. A note needs
  // no answer, so by default it does not end the wait: the wait holds every unread note and prints
  // them all, oldest first, with its next exit of any other kind, the timeout included. With
  // --notes, for a session that wants each note at once, the first new note ends the wait (exit 6).
  const caller = callerTask();
  const main = !caller && may;
  // A message from another session (`tell --to`) ends the wait of the session it is for (exit 6)
  // once, and prints with every exit while it is open. On a run the session does not own, it prints
  // at once instead, as with any other command.
  const self = main && mine && callerIdentity().kind === "session" ? callerIdentity().record.sessionId : null;
  if (!self && !resumed) showMail();
  // A coordinator's wait takes the open questions that the watched tasks asked it, in any run.
  // With `--handover` on its own run, it also takes those they asked the launching session, as it
  // takes their reports while it runs (finish-notice.mjs, parentOf).
  const callerRun = caller && (caller.run === run.id ? run : runById(caller.run));
  const callerRecord = callerRun ? loadTask(callerRun, caller.task) : null;
  const me = callerRecord?.coordinator ? `agent:${caller.run}/${caller.task}` : null;
  const coordSelf = Boolean(me && caller.run === run.id);
  const leads = Boolean(coordSelf && isHandoverCoordinator(run, callerRecord));
  const mayTask = (r, id) => {
    if (!may) return false;
    if (!coordSelf || leads || r.id !== run.id) return true;
    return ownsTask(r, loadTask(r, id));
  };
  const wakeOnNotes = Boolean(args.notes);
  const ids = args._.slice(1);
  const timeout = args.timeout === undefined ? 9 * 60000 : parseDuration(args.timeout);
  const deadline = resumed ? (resumed.deadline ?? Infinity) : timeout === 0 ? Infinity : Date.now() + timeout;
  // A long wait hands itself to a shell and back, without exiting: record the owner's use now.
  if (mine && !resumed) touchOwner(run);
  const snapshot = () => {
    let rows = mine ? listWithStanding(run) : listTasks(run);
    // A parked task whose watcher died (after a reboot, say) gets a new one; an adopted
    // relay changes the rows, so read them again.
    if (mine && reviveParked(run, rows).length) rows = listTasks(run);
    // The relay can write its result and exit between describe()'s result read and process
    // check. Health then sees that file; reread this inconsistent snapshot before waking wait. A
    // stopped task with no result yet may be such a relay, too.
    return rows.some((t) => ["aborted", "stopped"].includes(t.state) && !t.result && t.health === "ok") ? listTasks(run) : rows;
  };
  // This run's tasks' non-hold items, then those passed up to it from below its tasks that are not
  // running. Holds are detected independently and claimed once per originating (run, task, attempt).
  const collectAttention = (tasks) => {
    const passed = passedUp(run, tasks);
    const items = [...tasks.flatMap((t) => {
      const item = taskAttention(t, Boolean(loadTask(run, t.id)?.closedAt));
      return item && item.kind !== "held" ? [{ task: t.id, attempt: t.attempt, ...item }] : [];
    }), ...passed.items];
    const heldItems = [
      ...tasks.flatMap((t) => {
        const item = heldAttention(t, Boolean(loadTask(run, t.id)?.closedAt));
        return item ? [{ ...item, task: t.id, attempt: t.attempt, runDir: run.dir }] : [];
      }),
      ...passed.heldItems,
    ];
    return { items, heldItems };
  };
  const key = (item) => JSON.stringify([item.run ? `${item.run}/${item.task}` : item.task, item.attempt, item.kind]);
  let previous = resumed ? new Set(resumed.previous) : null;
  let polled = Boolean(resumed);
  // By default wait returns as soon as any watched task has an unread result: it finished, and
  // nobody has collected it with `result`, closed it, accepted it, or resolved its decision. That
  // includes a task that finished while no wait was running, for example while the orchestrator
  // reviewed an earlier one, so re-arming wait never strands it. --all keeps the old behavior:
  // return only when every watched task has finished. A task that a stop ended has no result to
  // read: it counts as finished, so wait returns once nothing else runs, but it is never unread.
  const unreadIn = (r, t) => {
    if (["running", "prepared", "stopped"].includes(t.state)) return false;
    const record = loadTask(r, t.id) || {};
    if (t.resultRead || t.resultAnnounced || record.closedAt || acceptedNow(record, t) || record.decisionResolvedAttempt === t.attempt) return false;
    return t.state !== "needs-decision" || record.decisionSeenAttempt !== t.attempt;
  };
  const unread = (t) => unreadIn(run, t);
  // The runs taken over from this run's coordinators (`takeover`) report to this session: its wait
  // keeps them live (sessionAbsence), runs while their tasks run, and wakes for their items, their
  // unread results and their open questions, as for its own tasks.
  const takenOver = () => (main && !ids.length ? listRuns().filter((r) => r.takenOverFrom?.parentRun === run.id) : []);
  for (;;) {
    const checkedAt = Date.now();
    const adopted = takenOver();
    if (main) for (const r of [run, ...adopted]) noteMainWait(r, checkedAt, self);
    const rows = snapshot();
    // The reviewer that a watched review is queued for (review.mjs), whoever started it.
    const standing = standingFor(run, rows, (t) => (ids.length ? ids.includes(t.id) : (t.startedBy?.task || null) === (caller?.task || null)));
    let tasks = rows.filter((t) => t.id === standing || (ids.length ? ids.includes(t.id) : !["prepared", "closed"].includes(t.state)));
    if (main && !ids.length) {
      // While a handover coordinator (`start --coordinator --handover`) runs in the run, the
      // launching session's wait watches it alone: every other task of the run reports to it.
      // Without `--handover`, a running coordinator owns only the tasks it started (`startedBy`),
      // so the launching session's wait still watches the coordinator and the run's other tasks
      // (its own tasks, plus any task whose coordinator has ended, stopped or been taken over).
      const handover = tasks.find((t) => t.coordinator && t.handover && !t.takenOver && t.state === "running");
      if (handover) {
        tasks = [handover];
      } else {
        const liveCoords = new Set(tasks.filter((t) => t.coordinator && !t.takenOver && t.state === "running").map((t) => t.id));
        if (liveCoords.size) {
          tasks = tasks.filter((t) => {
            if (t.coordinator || t.id === standing) return true;
            const by = loadTask(run, t.id)?.startedBy;
            return !(by && by.run === run.id && liveCoords.has(by.task));
          });
        }
      }
    } else if (coordSelf && !leads && !ids.length) {
      // Without `--handover`, a coordinator waiting on its own run watches only the tasks it started.
      tasks = tasks.filter((t) => {
        if (t.id === caller.task) return false;
        if (t.id === standing) return true;
        const by = loadTask(run, t.id)?.startedBy;
        return Boolean(by && by.run === run.id && by.task === caller.task);
      });
    }
    const sessionMessages = main ? unreadSessionMessages(run) : [];
    const mail = self ? pendingMail() : [];
    const newMail = mail.filter(({ note }) => !note.woke);
    const sessionInboxOpen = main && !ids.length && hasOpenSessionInbox(run);
    const coordWaitingEmpty = coordSelf && !leads && !ids.length;
    if (!tasks.length && !(main && !ids.length && (sessionInboxOpen || sessionMessages.length > 0 || newMail.length > 0)) && !coordWaitingEmpty) {
      if (self) showMail();
      die(ids.length ? `no tasks named ${ids.join(", ")}` : "no started tasks in this run");
    }
    // Snapshot before retries, so attention already present at entry never wakes a repeated wait.
    previous ??= new Set(collectAttention(tasks).items.map(key));
    let retried = false;
    for (const task of mine ? tasks : []) {
      if (!mayTask(run, task.id)) continue;
      const message = retryTask(run, task);
      if (message) {
        (args.json ? process.stderr : process.stdout).write(`${message}\n`);
        retried = true;
      }
    }
    if (retried) tasks = snapshot().filter((t) => tasks.some((previous) => previous.id === t.id));
    const finishedNow = tasks.filter(unread);
    // A change someone else made to the caller's tasks wakes it once, even when it came before this
    // wait started: the owner learns of it without asking (ownership.mjs).
    const notices = unseenNotices(run);
    const changed = notices.map((n) => ({ task: n.task, attempt: n.attempt, kind: "changed-by-other", label: `${n.action} by ${n.user ? "the user" : "someone else"}`, reason: noticeText(n), notice: n.id }));
    const { items: baseItems, heldItems } = collectAttention(tasks);
    const claimedHolds = [];
    if (may) {
      for (const candidate of heldItems) {
        // Leave the caller's own hold for the session supervising it.
        if (caller && caller.run === (candidate.run ?? run.id) && caller.task === candidate.task) continue;
        if (!mayTask({ id: candidate.run ?? run.id, dir: candidate.runDir }, candidate.task)) continue;
        if (claimHoldNotice(candidate.runDir, candidate.task, candidate.attempt)) {
          const { runDir: _runDir, held: heldInfo, ...item } = candidate;
          claimedHolds.push({ item, heldInfo });
        }
      }
    }
    const needing = [...baseItems, ...claimedHolds.map((c) => c.item), ...changed];
    const newAttention = claimedHolds.length > 0 || baseItems.some((item) => !previous.has(key(item))) || changed.length > 0;
    previous = new Set(baseItems.map(key));
    const running = tasks.filter((t) => t.state === "running");
    const below = adopted.flatMap((r) => listTasks(r).filter((t) => !["prepared", "closed"].includes(t.state)).map((t) => ({ run: r, t })));
    const runningBelow = below.filter(({ t }) => t.state === "running");
    const unreadBelow = below.filter(({ run: r, t }) => unreadIn(r, t));
    // A reported relay still runs. Announce its turn once, without collecting its result.
    // Under --all, hold the announcement until all remaining live tasks have reported.
    const live = [...running.map((t) => ({ run, t })), ...runningBelow];
    // A review queued for the `standing` reviewer has not ended, also while no slot is free for its turn.
    const ready = !args.all || (!standing && live.every(({ t }) => t.reported));
    const needsAnswer = (t) => t.decisions?.length || t.report.outcome !== "done";
    const reports = live.filter(({ run: r, t }) => t.reported && !t.reported.read && !t.reported.announced &&
      !["accepted", "integrated"].includes(t.phase) && (ready || needsAnswer(t)) && (!mayTask(r, t.id) || markReported(t, "announced")));
    const done = (tasks.length > 0 && !live.length && !standing && !(sessionInboxOpen && !args.all && finishedNow.length === 0)) || (ready && (reports.length > 0 || finishedNow.length > 0 || unreadBelow.length > 0));
    // A finish notice about a task this wait watches is no reason to wake: the finished result
    // wakes it (exit 0) and names the task. The notice stays unread for the hook or `inbox`.
    const message = wake.check((m) => m.kind === "finished" && m.about?.run === run.id && tasks.some((t) => t.id === m.about.task));
    const notesBy = main ? [run, ...adopted].map((r) => [r, unreadNotes(r)]) : [];
    const notes = notesBy.flatMap(([, list]) => list);
    // Only with --notes does a note end the wait by itself; otherwise it rides along with the next exit.
    const noteWake = wakeOnNotes && notes.length > 0;
    const sessionWake = sessionMessages.length > 0 || newMail.length > 0;
    const due = may ? reviewsDue(run, tasks.filter((t) => mayTask(run, t.id))) : [];
    // An open question for the session wakes its wait every time, until it is answered with
    // `send`, even one asked before this wait began. So does one for the coordinator that waits.
    const asked = main || me ? tasks.flatMap((t) => {
      if (t.state !== "running" || (coordSelf && t.id === caller.task)) return [];
      const question = ((main || leads) && t.sessionQuestion) || (me ? agentQuestion(run, t, me) : null);
      return question ? [{ ...t, sessionQuestion: question }] : [];
    }) : [];
    const askedBelow = runningBelow.filter(({ t }) => t.sessionQuestion);
    const claimedUnread = [];
    if (may) {
      for (const { run: r, t } of live) {
        if (!t.unreadWaiting?.messages?.length) continue;
        if (caller && caller.run === r.id && caller.task === t.id) continue;
        if (!mayTask(r, t.id)) continue;
        for (const m of t.unreadWaiting.messages) {
          if (claimUnreadNotice(r.dir, t.id, m.id)) claimedUnread.push({ run: r, t, message: m });
        }
      }
    }
    const reportAttention = reports.filter(({ t }) => needsAnswer(t)).map(({ run: r, t }) => ({
      task: t.id, attempt: t.attempt, kind: "reported", label: "reported", reason: t.decisions?.[0] || `outcome: ${t.report.outcome || "unknown"}`,
      ...(r.id !== run.id ? { run: r.id } : {}),
    }));
    const wakes = newAttention || reportAttention.length > 0 || due.length > 0 || asked.length > 0 || askedBelow.length > 0 || claimedUnread.length > 0;
    if (wakes || done || message || noteWake || sessionWake || Date.now() >= deadline) {
      // A named task (`rename`) shows its name in place of its id; commands take either.
      const label = (id) => shownName(tasks.find((t) => t.id === id)) || id;
      // An item passed up from a run below names that run too.
      const itemLabel = (item) => (item.run ? `${item.run}/${item.name || item.task}` : label(item.task));
      const asking = tasks.filter((t) => t.state === "needs-decision").map(shownName);
      // Questions this wait does not own: for the user, or, in a wait that an orch task runs, any.
      const questions = needing.filter((item) => item.kind === "question" && !item.run && !asked.some((t) => t.id === item.task)).map((item) => label(item.task));
      // A Codex or Claude plan limit stop that the API-billing fallback continues needs no ping (api-billing.mjs).
      const agentEnv = effectiveAgentEnv();
      const onApi = [], stoppedHard = [];
      for (const t of tasks) {
        if (!t.limitHit) continue;
        const next = limitNext(t, taskDir(run, t.id), { untrusted: untrustedTask(loadTask(run, t.id)), env: agentEnv });
        (next === "continue" ? onApi : stoppedHard).push(t);
      }
      const limitedAgents = stoppedHard.map((t) => t.agent);
      const limitedHint = (stopped, options) => (stopped.length ? `\n${stopped.map((t) => `${shownName(t)} (${t.agent})`).join(", ")} stopped on a usage limit: ping the user, and ${handOverText(limitedAgents, options)} (SKILL.md, "Usage limits")` : "");
      const onApiAgents = [...new Set(onApi.map((t) => agentName(t.agent)))];
      const onApiLabel = onApiAgents.length === 1 ? `${onApiAgents[0]}'s` : "their";
      const claimedOwnHeld = new Set(claimedHolds.filter((c) => !c.item.run).map((c) => c.item.task));
      const passedHeldHints = claimedHolds
        .filter((c) => c.item.run && c.heldInfo)
        .map((c) => heldHint(c.item.run, c.item.task, `${c.item.run}/${c.item.name || c.item.task}`, c.heldInfo));
      const hint =
        // A change someone else made shows in statusText(), once.
        needing.filter((item) => item.kind !== "changed-by-other").map((item) => `\n${itemLabel(item)}: ${item.label} — ${item.reason}`).join("") +
        (questions.length ? `\n${questions.join(", ")} asked ${main ? "the user" : "a question"} and ${questions.length > 1 ? "keep" : "keeps"} working: ${main ? "it waits on the dashboard for the user's answer" : `answer what your brief covers with \`node ${CLI_PATH} send ${run.id} <task> "<answer>"\``} (SKILL.md, "Decisions agents hand back"). Read ${questions.length > 1 ? "them" : "it"} in full with \`node ${CLI_PATH} questions ${run.id}\`` : "") +
        (asking.length ? `\n${asking.join(", ")} handed back a decision: read \`result\`, decide, and resume (SKILL.md, "Decisions agents hand back")` : "") +
        limitedHint(stoppedHard.filter((t) => !t.area && !claudeDeclined(t.attempts)), {}) +
        limitedHint(stoppedHard.filter((t) => t.area && !claudeDeclined(t.attempts)), { area: true }) +
        limitedHint(stoppedHard.filter((t) => claudeDeclined(t.attempts)), { declined: true }) +
        (onApi.length ? `\n${onApi.map(shownName).join(", ")} stopped on ${onApiLabel} plan allowance: its owner's next \`wait\` continues ${onApi.length > 1 ? "them" : "it"} on API billing, with no need to ask the user` : "") +
        [...lifecycleHints(run, tasks), ...reportHints(run, tasks, { heldIds: claimedOwnHeld }), ...passedHeldHints].map((line) => `\n${line}`).join("") +
        due.map((t) => `\n${remindText(run, t)}`).join("");
      const unreadNames = [...finishedNow.map(shownName), ...unreadBelow.map(({ run: r, t }) => `${r.id}/${shownName(t)}`)];
      const unreadText = unreadNames.length ? `\n(${unreadNames.join(", ")} finished and nobody has read ${unreadNames.length > 1 ? "their results" : "its result"}: review ${unreadNames.length > 1 ? "them" : "it"} now with \`result\`, or \`close\` what you handled another way${running.length ? `, then wait again for ${running.map(shownName).join(", ")}` : ""})` : "";
      const reportText = reports.map(({ run: r, t }) => {
        const name = r.id === run.id ? shownName(t) : `${r.id}/${shownName(t)}`;
        const work = t.idle.background ? `background command \`${t.idle.background}\`` : "background work";
        const decision = t.decisions?.length ? ` Decision: ${t.decisions[0]}` : "";
        return `\n${name} reported (${t.report.outcome || "unknown outcome"}) and still runs its ${work}. Read the report with \`result\`. Use \`close\` to stop both the relay and its background work.${decision}`;
      }).join("");
      const reminded = `\n(review overdue: ${due.map(shownName).join(", ")})${done ? unreadText : ""}`;
      // A line per asking task, cut short; `questions` prints each question whole, with its options.
      const openLine = (r, t, name) => `\n${name} asked you, ${agoText(Date.now() - Date.parse(t.sessionQuestion.time))} ago, and keeps working: "${shortText(t.sessionQuestion.text, 300)}"${t.sessionQuestion.open > 1 ? ` (+${t.sessionQuestion.open - 1} more)` : ""}. Answer it now with \`node ${CLI_PATH} send ${r.id} ${shownName(t)} "<answer>"\`: wait exits 5 until you do.\n  Read ${t.sessionQuestion.open > 1 ? "them" : "it"} in full, with the options and the recommendation: \`node ${CLI_PATH} questions ${r.id} ${shownName(t)}\``;
      const open = [...asked.map((t) => openLine(run, t, shownName(t))), ...askedBelow.map(({ run: r, t }) => openLine(r, t, `${r.id}/${shownName(t)}`))].join("");
      const askedNames = [...asked.map(shownName), ...askedBelow.map(({ run: r, t }) => `${r.id}/${shownName(t)}`)];
      const unreadLine = (r, t, name, m) =>
        `\n${name} has not read message ${m.id} after ${formatElapsed(m.ms)}: "${shortText(m.text, 300)}". Stop it (\`node ${CLI_PATH} stop ${r.id} ${shownName(t)}\`) and resume it with the message as a delta brief (\`${resumeCommand(r, t)}\`).`;
      const unreadNoticeText = claimedUnread.map(({ run: r, t, message: m }) => unreadLine(r, t, r.id === run.id ? shownName(t) : `${r.id}/${shownName(t)}`, m)).join("");
      const unreadWaitNames = [...new Set(claimedUnread.map(({ run: r, t }) => (r.id === run.id ? shownName(t) : `${r.id}/${shownName(t)}`)))];
      const exitCode = wakes ? 5 : done && (!sessionWake || finishedNow.length || reports.length) ? 0 : message || noteWake || sessionWake ? 6 : 3;
      const deliverSession = exitCode === 6 && sessionMessages.length > 0;
      const tail = newAttention || reportAttention.length ? "\n(a task needs attention)" : due.length ? reminded : askedNames.length ? `\n(${askedNames.join(", ")} ${askedNames.length > 1 ? "wait" : "waits"} for your answer)${done ? unreadText : ""}` : unreadWaitNames.length ? `\n(${unreadWaitNames.join(", ")} ${unreadWaitNames.length > 1 ? "have" : "has"} unread messages waiting)${done ? unreadText : ""}` : done && exitCode === 0 ? unreadText : message || noteWake || sessionWake ? "" : "\n(still running: wait timed out)";
      const noted = notes.length ? `\n${notes.map(noteText).join("\n")}\n(${notes.length > 1 ? "notes" : "a note"} from your tasks, sent with \`tell\`: no answer needed)` : "";
      const left = may ? goalsLeftFor(run, rows) : [];
      const messages = mailItems(mail);
      const answeredText = deliverSession ? `\n${sessionMessages.map(sessionMessageText).join("\n")}` : "";
      emit(args, {
        run: run.id, finished: done, tasks, attention: [...needing, ...reportAttention], ...(message ? { message } : {}),
        ...(reports.length ? { reported: reports.map(({ run: r, t }) => ({ run: r.id, task: t.id, turn: t.reported.turn })) } : {}),
        ...(due.length ? { reminders: due.map((t) => ({ task: t.id, attempt: t.attempt, waitedMs: t.awaitingReviewMs })) } : {}),
        ...(notes.length ? { notes } : {}),
        ...(left.length ? { goalsOpen: left } : {}),
        ...(deliverSession ? { inboxAnswers: sessionMessages } : {}),
        ...(messages.length ? { sessionMessages: messages } : {}),
        ...(askedNames.length ? { questions: [...asked.map((t) => ({ task: t.id, ...t.sessionQuestion })), ...askedBelow.map(({ run: r, t }) => ({ run: r.id, task: t.id, ...t.sessionQuestion }))] } : {}),
        ...(claimedUnread.length ? { unreadMessages: claimedUnread.map(({ run: r, t, message: m }) => ({ ...(r.id !== run.id ? { run: r.id } : {}), task: t.id, id: m.id, time: m.time, waitedMs: m.ms, text: m.text })) } : {}),
        ...(unreadBelow.length ? { unreadBelow: unreadBelow.map(({ run: r, t }) => ({ run: r.id, task: t.id, state: t.state })) } : {}),
      }, `${statusText(run, tasks, notices)}${hint}${open}${unreadNoticeText}${reportText}${tail}${left.length ? `\n${goalsLeftText(left)}` : ""}${message ? `\n${message.hint}` : ""}${answeredText}${messages.map((m) => `\n${mailText(m)}`).join("")}${noted}`);
      if (message) {
        if (wakes || done) writeJson(wake.pendingPath, { id: message.id });
        else fs.rmSync(wake.pendingPath, { force: true });
      }
      try {
        if (due.length) {
          const file = path.join(run.dir, REMINDERS_FILE);
          const at = new Date().toISOString();
          writeJson(file, { ...readJson(file), ...Object.fromEntries(due.map((t) => [t.id, { attempt: t.attempt, at }])) });
        }
        for (const [r, list] of notesBy) markNotesRead(r, list.map((n) => n.id));
        // Another exit leaves a message its own exit 6.
        if (exitCode === 6) for (const { run: r, note } of newMail) markNotesRead(r, [note.id], { woke: true });
        if (deliverSession) markSessionMessagesRead(run, sessionMessages.map((m) => m.id));
        markNoticesSeen(run, notices); // each owner acknowledges a change for itself (ownership.mjs)
      } catch (error) {
        process.stderr.write(`orch: could not record the reminders or notes as shown (${error.message}); they will show again\n`);
      }
      process.exit(exitCode);
    }
    if (polled) {
      // A held note is read again at the next poll; only a wait that a note or a message from
      // another session can end watches the file.
      const files = [
        ...wake.files,
        ...(coordWaitingEmpty ? [path.join(run.dir, "tasks")] : []),
        ...(self || (main && wakeOnNotes) ? [run, ...adopted].map((r) => path.join(r.dir, NOTES_FILE)) : []),
        ...(main ? [path.join(run.dir, SESSION_INBOX_FILE)] : []),
      ];
      const pids = [];
      for (const task of tasks) {
        const dir = path.join(run.dir, "tasks", task.id);
        files.push(path.join(dir, INBOX_FILE), path.join(dir, QUESTIONS_FILE), path.join(dir, "task.json"));
        if (task.outDir) files.push(path.join(task.outDir, "result.json"), path.join(task.outDir, "final.txt"));
      }
      files.push(noticesFile(run));
      for (const r of adopted) {
        for (const task of listTaskRecords(r)) {
          const dir = path.join(r.dir, "tasks", task.id);
          files.push(path.join(dir, QUESTIONS_FILE), path.join(dir, "task.json"));
          if (task.outDir) files.push(path.join(task.outDir, "result.json"), path.join(task.outDir, "final.txt"));
        }
      }
      for (const { run: r, t } of runningBelow) if (t.phase !== "parked") pids.push(loadTask(r, t.id)?.pid);
      for (const task of tasks) {
        // Parked tasks remain running without a relay. A dead PID only asks Node
        // for another snapshot; it never decides whether any task has finished.
        if (task.state === "running" && task.phase !== "parked") pids.push(loadTask(run, task.id)?.pid);
      }
      parkHelper(deadline, "cmdWait", { ...args, _: [run.dir, ...ids] },
        { deadline: Number.isFinite(deadline) ? deadline : null, previous: [...previous], inbox: wake.snapshot },
        { pids, files, checkedAt });
    }
    // Short waits usually finish within the first interval; avoid a handoff for those.
    polled = true;
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
  }
}

export async function cmdWatch(args) {
  const tty = process.stdout.isTTY && !args.once;
  const interval = Math.max(1, Number(args.interval || 2)) * 1000;
  const pick = () => {
    if (args._[0]) return [loadRun(args._[0])];
    const runs = listRuns();
    if (args.all) return runs;
    // Default: every run with a running task, else the most recent run.
    const active = runs.filter((r) => listTasks(r).some((t) => t.state === "running"));
    return active.length ? active : runs.slice(0, 1);
  };
  for (;;) {
    const runs = pick();
    const body = runs.length ? renderTree(runs, tty) : `no runs in ${RUNS_DIR}`;
    const header = `agent-orchestrator · ${new Date().toLocaleTimeString()}${tty ? ` · every ${interval / 1000}s · Ctrl-C to exit` : ""}`;
    process.stdout.write(tty ? `\x1b[H\x1b[2J${header}\n\n${body}\n` : `${header}\n\n${body}\n`);
    if (!tty) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
