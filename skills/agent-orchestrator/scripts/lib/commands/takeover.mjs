// `takeover RUN TASK` (alias `hijack`): the session that launched a coordinator takes its job back.
//
// It ends the coordinator's own session and nothing else (stopTask alone, without the pass over the
// tasks below that `stop` and `close` make), marks it `takenOver: {at, by}` and closes it, so no
// retry, park wake or resume starts it again (start.mjs refuses). Every task the coordinator started
// keeps running and becomes the session's own: each run the coordinator created is re-parented to
// the session (reparentRun, which keeps the old launcher in `takenOverFrom`), and the tasks it started
// in its own run report to the session too (finish-notice.mjs, parentOf). It prints a hand-over:
// the coordinator's last report or activity, its plans, each task it started, open questions and
// decisions, the messages left unread in its inbox (shown once, then marked read), and the next
// commands. On a coordinator that has already ended, it does all of that but the stop.

import fs from "node:fs";
import path from "node:path";
import { CLI_PATH } from "../config.mjs";
import { shortText, table } from "../format.mjs";
import { answerOf, markRead, readInbox, readQuestions, senderName } from "../inbox.mjs";
import { planPath } from "../plan.mjs";
import { REFUSED, callerIdentity, guard, ownerText, ownershipOf, reparentRun } from "../ownership.mjs";
import { describe, interruptHeld, isParked, listRuns, listTaskRecords, loadRun, loadTask, relayAlive, saveTask, shownName, taskDir, validTask } from "../runs.mjs";
import { die, emit, readJson, writeJson } from "../util.mjs";
import { closeTask, stopTask } from "./task.mjs";

const cmd = (rest) => `node ${CLI_PATH} ${rest}`;

export function cmdTakeover(args) {
  const run = loadRun(args._[0]);
  const id = validTask(args._[1]);
  const task = loadTask(run, id) || die(`no task ${id} in run ${run.id}`);
  // Only the session that launched the run, or the user. Another session gets guard()'s refusal; a
  // running coordinator owns its run too (ownership.mjs), but is not its launcher.
  const what = `take over task ${id} of run ${run.id}`;
  const caller = callerIdentity();
  const own = ownershipOf(run, caller);
  if (!own.matched && caller.kind !== "user") {
    if (!own.mine) guard(run, what, { refused: [id] });
    die(`refusing to ${what}: only the session that launched the run (${ownerText(own)}) or the user at a terminal may take a coordinator's job back.\n  Nothing was changed.`, REFUSED);
  }
  if (!task.coordinator) {
    die(`refusing to ${what}: it is not a coordinator (start --coordinator); use stop or close for other tasks.\n  Nothing was changed.`, 2);
  }
  const g = guard(run, what, { refused: [id] });
  const before = describe(run, task);
  const live = relayAlive(task.pid, task.startedAt, task.outDir) || isParked(run, task) || Boolean(interruptHeld(task));

  // Marked first, so that a resume racing the stop finds it and starts nothing; then its session
  // alone is stopped, and the task is closed.
  const takenOver = task.takenOver || { at: new Date().toISOString(), by: g.actor };
  if (!task.takenOver) saveTask(run, { ...(loadTask(run, id) || task), takenOver });
  const stopped = live ? stopTask(run, loadTask(run, id), g)?.finish() ?? null : null;
  const latest = loadTask(run, id);
  if (!latest.closedAt) closeTask(run, latest, { closedBy: g.actor });
  // Clear run-level handover recorded for this coordinator, since takeover is final.
  const runFile = path.join(run.dir, "run.json");
  const currentRun = readJson(runFile);
  if (currentRun?.handover?.task === id) {
    const { handover: _removed, ...rest } = currentRun;
    writeJson(runFile, rest);
    delete run.handover;
  }

  // What it started: the tasks of its own run it started, and the runs it created, which become
  // the launching session's (re-parented once; a later call finds them by takenOverFrom).
  const by = (p) => p?.run === run.id && p?.task === id;
  const mine = listTaskRecords(run).filter((t) => t.id !== id && (by(t.startedBy) || Object.values(t.attemptStartedBy || {}).some(by)));
  const nested = listRuns().filter((r) => by({ run: r.orchestrator?.parentRun, task: r.orchestrator?.parentTask }) || by({ run: r.takenOverFrom?.parentRun, task: r.takenOverFrom?.parentTask }));
  const reparented = [];
  for (const r of nested) {
    if (r.orchestrator?.agent !== "delegated-agent") continue;
    reparentRun(r, run.orchestrator, g.actor);
    reparented.push(r.id);
  }
  const children = [...mine.map((t) => [run, t]), ...nested.flatMap((r) => listTaskRecords(r).map((t) => [r, t]))]
    .map(([r, t]) => ({ r, t, row: describe(r, t) }));

  // Questions its tasks asked it, still open; the questions it asked the session; its unread messages.
  const to = `agent:${run.id}/${id}`;
  const questions = [];
  for (const { r, t, row } of children) {
    const dir = taskDir(r, t.id);
    const messages = readInbox(dir);
    for (const q of readQuestions(dir)) {
      if (q.to === to && q.attempt === row.attempt && !q.withdrawnAt && !answerOf(q, messages)) questions.push({ run: r.id, task: t.id, name: shownName(row), id: q.id, question: q.question, options: q.options || [], recommend: q.recommend || null });
    }
  }
  const coordDir = taskDir(run, id);
  const coordMessages = readInbox(coordDir);
  const asked = readQuestions(coordDir).filter((q) => (q.to === "orchestrator" || q.to === "user") && q.attempt === before.attempt && !q.withdrawnAt && !answerOf(q, coordMessages))
    .map((q) => ({ id: q.id, question: q.question, options: q.options || [], recommend: q.recommend || null }));
  const unread = coordMessages.filter((m) => !m.read).map((m) => ({ id: m.id, time: m.time, from: senderName(run, m), kind: m.kind || null, text: String(m.body ?? m.text) }));
  if (unread.length) markRead(coordDir, unread.map((m) => m.id));

  const report = before.result?.finalMessage ? shortText(before.result.finalMessage, 400) : null;
  const plans = [run, ...nested].map((r) => planPath(r.dir)).filter((file) => fs.existsSync(file));
  const tasks = children.map(({ r, t, row }) => ({
    run: r.id, id: t.id, name: row.name, agent: row.agent, tier: row.tier, state: row.phase === "parked" ? "parked" : row.state, phase: row.phase,
    worktree: t.worktree?.path || null, branch: row.branch || null, cd: row.cd || null,
  }));
  const next = [];
  if (tasks.some((t) => ["running", "parked"].includes(t.state))) next.push(`${cmd(`wait ${run.id} --timeout 0`)}   (in the background: it wakes for every task listed here)`);
  for (const t of tasks) {
    const name = t.name || t.id;
    if (t.phase === "awaiting-review") next.push(`${cmd(`result ${t.run} ${name}`)}   (review it, then accept or rework)`);
    else if (["needs-decision", "failed"].includes(t.phase)) next.push(`${cmd(`result ${t.run} ${name}`)}   (${t.phase === "failed" ? "failed" : "decide, then resume it"})`);
  }
  for (const q of questions) next.push(`${cmd(`send ${q.run} ${q.name} "<answer>"`)}   (answers question ${q.id})`);
  if (before.decisions?.length || asked.length) next.push(`${cmd(`result ${run.id} ${shownName(task)}`)}   (the coordinator's own questions)`);

  const ended = live ? `stopped its session${task.pid ? ` (pid ${task.pid})` : ""}${stopped && !stopped.exited ? ", which has not exited yet" : ""}` : task.takenOver ? `it was taken over at ${task.takenOver.at}` : `it had already ended (${before.phase === "parked" ? "parked" : before.state})`;
  const lines = [
    `took over coordinator ${shownName(task)} of run ${run.id}: ${ended}. ${tasks.length ? `The ${tasks.length} task${tasks.length === 1 ? "" : "s"} it started ${tasks.length === 1 ? "was" : "were"} left as ${tasks.length === 1 ? "it was" : "they were"} and ${tasks.length === 1 ? "is" : "are"} yours now.` : "It started no tasks."}`,
    live || !report ? `last activity: ${shortText(before.now, 300)}` : null,
    report ? `last report: ${report}` : null,
    ...before.decisions?.length ? [`it asked: ${before.decisions.map((d) => shortText(d, 200)).join(" · ")}`] : [],
    ...asked.map((q) => `it asked you (question ${q.id}): ${shortText(q.question, 300)}${q.options.length ? ` [${q.options.join(" | ")}]` : ""}`),
    ...plans.map((file) => `plan: ${file}`),
    ...reparented.map((r) => `run ${r} is yours now (re-parented; its old launcher is kept in takenOverFrom)`),
    tasks.length ? table(tasks.map((t) => ({ run: t.run, task: t.name || t.id, agent: t.agent, tier: t.tier || "-", state: t.phase === "awaiting-review" ? "awaiting-review" : t.state, where: t.branch || t.worktree || t.cd || "" })), ["run", "task", "agent", "tier", "state", "where"]) : null,
    ...questions.map((q) => `open question from ${q.run}/${q.name} (${q.id}): ${shortText(q.question, 300)}${q.options.length ? ` [${q.options.join(" | ")}${q.recommend ? `; recommends ${q.recommend}` : ""}]` : ""}`),
    ...unread.length ? [`unread in its inbox (shown here, now marked read):`, ...unread.map((m) => `  ${m.time} from ${m.from}${m.kind ? ` (${m.kind})` : ""}: ${shortText(m.text, 300)}`)] : [],
    ...next.length ? ["next:", ...next.map((n) => `  ${n}`)] : [],
  ].filter((l) => l !== null);
  emit(args, {
    run: run.id, task: id, takenOver, stopped: Boolean(live), stateBefore: before.phase === "parked" ? "parked" : before.state,
    activity: before.now, report: before.result?.finalMessage ?? null, decisions: before.decisions || [], asked,
    plans, reparented, tasks, questions, unread, next,
  }, lines.join("\n"));
}
