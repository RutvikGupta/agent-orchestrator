// Task lifecycle: the phase each task is in (awaiting review, accepted, integrated, ...), and the
// lines `wait` prints about it, such as planned tasks now ready to dispatch. runs.mjs imports this
// module, so it reads plan.json and task records with plain file reads instead of importing runs.mjs.

import fs from "node:fs";
import path from "node:path";
import { asksDecision, decisionsIn, lastReportBlock } from "./briefs.mjs";
import { autoBlockedReason, hasAutoDenials } from "./claude.mjs";
import { agoText, shortText } from "./format.mjs";
import { planProgress, readPlan } from "./plan.mjs";
import { readJson } from "./util.mjs";

// An acceptance covers only the attempt it reviewed, and for a live idle reported turn, only that
// reported turn: resuming the task, becoming active again, or finishing on a later turn needs a
// new review.
export function acceptedNow(task, row = null) {
  if (!task?.acceptedAt || task.acceptedAttempt !== (task.attempt || 0)) return false;
  if (!row || task.acceptedTurn == null || row.state === "stopped") return true;
  return task.acceptedTurn === (row.reported?.turn ?? row.resultTurn);
}

// A `reject` verdict, like an acceptance, covers only the attempt it reviewed.
export function rejectedNow(task) {
  return Boolean(task.rejectedAt) && task.rejectedAttempt === (task.attempt || 0);
}

// Receipts of a task's review, each an append-only JSONL file in its task directory:
// verifications.jsonl (`verify` reruns) and reviews.jsonl (`verdict` rounds).
function readJsonl(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const value = line.trim() ? JSON.parse(line) : null;
      return value && typeof value === "object" && !Array.isArray(value) ? [value] : [];
    } catch {
      return [];
    }
  });
}
export const verificationsPath = (run, id) => path.join(run.dir, "tasks", id, "verifications.jsonl");
export const reviewsPath = (run, id) => path.join(run.dir, "tasks", id, "reviews.jsonl");
export const verificationsOf = (run, id) => readJsonl(verificationsPath(run, id));
export const reviewRoundsOf = (run, id) => readJsonl(reviewsPath(run, id));

// The verification ids that no review round links yet: those recorded since the last round.
export function unlinkedVerifications(verifications, rounds) {
  const linked = new Set(rounds.flatMap((r) => (Array.isArray(r.verifications) ? r.verifications : [])));
  return verifications.map((v) => v.id).filter((id) => id && !linked.has(id));
}

// Why attempt `n` started: `first`, `resume` (a follow-up attempt), `rework` (after a `changes`
// verdict) or `retry` (the automatic retry after a transient error). Records from before
// attemptReasons existed fall back to their retry log; retired `fix` reasons show as `resume`.
export function attemptReasonOf(task, n = task.attempt || 0) {
  if (!n) return null;
  const raw = task.attemptReasons?.[n];
  if (raw) return raw === "fix" ? "resume" : raw;
  return task.retryLog?.some((r) => r.attempt === n) ? "retry" : n === 1 ? "first" : "resume";
}

// Preparing a closed, never-started task again reopens it until the next close.
export function isClosedPreparation(task) {
  const preparedAt = task.worktree?.createdAt || task.worktree?.restoredAt;
  return !task.pid && Boolean(task.closedAt) && (!preparedAt || Date.parse(task.closedAt) >= Date.parse(preparedAt));
}

// The phase of a task in a given state (describe()'s `state`).
export function phaseOf(task, state, row = null) {
  const accepted = acceptedNow(task, row);
  // Review tracks the reported work independently of the live relay and an eventual stop.
  if (row?.reported) state = row.decisions?.length ? "needs-decision" : row.autoBlocked ? "failed" : "completed";
  if (state === "stopped" && accepted && task.acceptedTurn != null) state = "completed";
  if (["prepared", "running", "needs-decision", "closed", "stopped"].includes(state)) return state;
  if (state !== "completed" || rejectedNow(task)) return "failed";
  if (accepted && task.integratedAt) return "integrated";
  // A read-only or no-edit task produces no code: collecting its result (or closing it) is its integration.
  if ((task.readOnly || task.noEdit) && task.closedAt) return "integrated";
  // Reading a result also sets closedAt; only an explicit close retires a write task.
  if (!accepted && task.closedAt && task.closedExplicitlyAttempt === (task.attempt || 0) &&
      (!task.worktree?.restoredAt || Date.parse(task.closedAt) >= Date.parse(task.worktree.restoredAt))) return "closed";
  return accepted ? "accepted" : "awaiting-review";
}

// Extra fields for one task row from describe(); `row` is the row built so far.
export function lifecycleFields(run, task, row) {
  const resolved = row.state === "needs-decision" && task.decisionResolvedAttempt === row.attempt;
  const state = resolved ? "completed" : row.state;
  const phase = phaseOf(task, state, row);
  const finished = Date.parse(row.result?.finishedAt || "");
  // Review receipts. The rows leave out each verification's output tail, which `result` and
  // verifications.jsonl keep.
  const rounds = task.id ? reviewRoundsOf(run, task.id) : [];
  const verifications = task.id ? verificationsOf(run, task.id) : [];
  const rejected = rejectedNow(task);
  const accepted = acceptedNow(task, row) && !rejected;
  return {
    ...(resolved ? {
      state,
      closed: true,
      decisions: (row.decisions || []).map((question) => `${question} Resolved: ${task.decisionNote}`),
      now: `decision resolved: ${task.decisionNote}`,
    } : {}),
    phase,
    awaitingReviewMs: phase === "awaiting-review" && finished ? Math.max(0, Date.now() - finished) : null,
    attemptReason: attemptReasonOf(task),
    reviewRounds: rounds.map((r) => ({
      round: r.round, attempt: r.attempt, verdict: r.verdict, note: r.note ? shortText(r.note, 200) : null,
      reviewer: r.reviewer, at: r.at, verifications: r.verifications || [],
    })),
    verifications: verifications.slice(-5).map(({ outputTail, ...v }) => v),
    rejected,
    acceptNote: accepted ? task.acceptNote ?? null : null,
    ...(accepted && task.unverifiedReason ? { unverifiedReason: task.unverifiedReason } : {}),
    ...(accepted && task.allowScopeReason ? { allowScopeReason: task.allowScopeReason } : {}),
    acceptance: acceptanceOf(task),
  };
}

// The task's latest acceptance or rejection, for the dashboard's receipts, with the attempt it
// covered (an earlier attempt's no longer covers the task); null when it has neither.
function acceptanceOf(task) {
  const rejectedLast = task.rejectedAt && !(task.acceptedAt > task.rejectedAt);
  if (rejectedLast) return { verdict: "rejected", attempt: task.rejectedAttempt ?? null, at: task.rejectedAt, note: task.rejectNote ? shortText(task.rejectNote, 300) : null };
  if (!task.acceptedAt) return null;
  return {
    verdict: "accepted", attempt: task.acceptedAttempt ?? null, at: task.acceptedAt, by: task.acceptedBy || null,
    ...(task.acceptedTurn != null ? { turn: task.acceptedTurn } : {}),
    commit: task.acceptedCommit || null, note: task.acceptNote ? shortText(task.acceptNote, 300) : null,
    checkoutGone: task.acceptedCheckoutGone || false, unverifiedReason: task.unverifiedReason || null,
    ...(task.allowScopeReason ? { allowScopeReason: task.allowScopeReason } : {}),
  };
}

// A task's phase from its records alone, for a task that `wait` was not asked about. Without the
// process check a finished-looking task may still be starting, but it is never taken as integrated.
function recordedPhase(run, id) {
  const task = readJson(path.join(run.dir, "tasks", id, "task.json"));
  if (!task) return undefined;
  if (!task.pid) return isClosedPreparation(task) ? "closed" : "prepared";
  const result = task.outDir ? readJson(path.join(task.outDir, "result.json")) : null;
  if (!result) return "running";
  let state = result.status;
  if (state === "completed") {
    let report = null;
    const raw = lastReportBlock(result.finalMessage);
    if (raw !== undefined) {
      try {
        const parsed = JSON.parse(raw.trim());
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          report = { outcome: parsed.outcome ?? null, decisions: Array.isArray(parsed.decisions) ? parsed.decisions.filter(asksDecision) : [] };
        }
      } catch {
        report = { invalid: true };
      }
    }
    if (autoBlockedReason(task, result, report)) state = "failed";
    else if (!hasAutoDenials(task, result) && (report?.decisions?.length || decisionsIn(result.finalMessage))) state = "needs-decision";
  }
  return lifecycleFields(run, task, { state, attempt: task.attempt || 0, result }).phase;
}

// Phases of every task in `rows`, plus the planned tasks that `rows` leaves out.
export function phaseMap(run, rows, plan) {
  const phases = new Map(rows.map((r) => [r.id, r.phase]));
  for (const t of plan?.tasks || []) {
    if (!phases.has(t.id)) {
      const phase = recordedPhase(run, t.id);
      if (phase) phases.set(t.id, phase);
    }
  }
  return phases;
}

// Extra lines that `wait` prints for these task rows, for example tasks now ready to dispatch.
export function lifecycleHints(run, tasks) {
  const plan = readPlan(run.dir);
  const planned = new Set((plan?.tasks || []).map((t) => t.id));
  const lines = [];
  if (plan) {
    // A planned task that has a record (prepared by `worktree`, say) shows its name (`rename`).
    const nameOf = (id) => readJson(path.join(run.dir, "tasks", id, "task.json"))?.name || id;
    const { ready, unbriefed } = planProgress(plan, phaseMap(run, tasks, plan), run.dir);
    if (ready.length) lines.push(`ready to dispatch: ${ready.map((t) => nameOf(t.id)).join(", ")} (run \`dispatch\`)`);
    if (unbriefed.length) lines.push(`ready, waiting for a brief: ${unbriefed.map((u) => `${nameOf(u.task.id)} (${u.problem})`).join(", ")} (run \`brief\`, fill it in, then \`dispatch\`)`);
  }
  // Outside the plan, a task whose result was already collected has been seen; only the plan's
  // tasks wait on acceptance.
  const reviewing = tasks.filter(
    (t) => t.phase === "awaiting-review" && (planned.has(t.id) || !readJson(path.join(run.dir, "tasks", t.id, "task.json"))?.closedAt),
  );
  if (reviewing.length) {
    lines.push(`awaiting review: ${reviewing.map((t) => `${t.name || t.id} (${agoText(t.awaitingReviewMs || 0)})`).join(", ")}; review, commit, then run \`accept\``);
  }
  const accepted = tasks.filter((t) => t.phase === "accepted");
  if (accepted.length) lines.push(`accepted, not integrated: ${accepted.map((t) => t.name || t.id).join(", ")} (run \`integrate\`)`);
  return lines;
}
