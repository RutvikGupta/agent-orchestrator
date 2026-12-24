// A run's goals (<run-dir>/goals.json): the checks that must be true at the end, and which of them are
// met. Only a recorded proof meets one (`goal --met N --evidence ...`); no count of finished tasks does.
//
// The file holds { by, goals: [{ n, text, state, evidence?, note?, at, by, plan?, unlisted? }] }, where
// `state` is "open", "met" or "dropped" (taken out of the goal). `n` is the goal's number: it never
// changes and is never used again, since `serves` and `goal --met` name goals by it. `plan` marks one
// that came from a plan's `acceptance`, and `unlisted` one dropped because a later plan left it out.
// This module reads files only, with no import of runs.mjs: plan.mjs and the Stop hook use it.

import path from "node:path";
import { withFileLock } from "./command-group.mjs";
import { CLI_PATH } from "./config.mjs";
import { shortText } from "./format.mjs";
import { readJson, writeJson } from "./util.mjs";

export const GOALS_FILE = "goals.json";
export const goalsPath = (runDir) => path.join(runDir, GOALS_FILE);

// The recorded goals, or null for a run that has none on record.
export function recordedGoals(runDir) {
  const goals = readJson(goalsPath(runDir))?.goals;
  return Array.isArray(goals) ? goals : null;
}

// The run's goals, recorded or not. A run planned before goals were recorded has its plan's
// `acceptance`, all open, until its owner records the first one.
export function goalsOf(runDir) {
  return recordedGoals(runDir) || plannedGoals([], readJson(path.join(runDir, "plan.json"))?.acceptance);
}

// The goals once a plan with this `acceptance` is recorded. A check whose text did not change keeps its
// number and all that is known about it, a new one is added open, and one that the plan no longer lists
// is dropped. One added with `goal --add` stays. A plan without checks changes nothing.
export function plannedGoals(goals, acceptance, mark = {}) {
  if (!Array.isArray(acceptance) || !acceptance.length) return goals;
  const next = goals.map((g) => ({ ...g }));
  const listed = new Set();
  for (const text of acceptance.map((a) => String(a).trim())) {
    let goal = next.find((g) => g.text === text && !listed.has(g));
    if (!goal) next.push(goal = newGoal(next, text, mark));
    // One that only the plan dropped is open again. One dropped by hand stays out.
    else if (goal.unlisted) reset(goal, "open", mark);
    goal.plan = true;
    listed.add(goal);
  }
  for (const goal of next) {
    if (goal.plan && !listed.has(goal) && goal.state !== "dropped") Object.assign(reset(goal, "dropped", mark), { note: "no longer in the plan", unlisted: true });
  }
  return next;
}

export const newGoal = (goals, text, mark = {}) => ({ n: Math.max(0, ...goals.map((g) => g.n)) + 1, text, state: "open", ...mark });

// Give a goal a new state, without the proof, the note and the mark of the old one.
export function reset(goal, state, mark = {}) {
  for (const key of ["evidence", "note", "unlisted"]) delete goal[key];
  return Object.assign(goal, { state, ...mark });
}

// Run `action` while no other command changes the goals or the plan of `run`, so that of two commands at
// once each reads what the other wrote. It may throw, and must not exit the process.
export function lockGoals(run, action) {
  if (!withFileLock(goalsPath(run.dir), action)) throw new Error(`another command is changing the goals or the plan of run ${run.id}; run this one again`);
}

export function saveGoals(run, actor, goals) {
  const file = goalsPath(run.dir);
  writeJson(file, { by: readJson(file)?.by ?? actor, goals });
}

// Record `change(goals)`, which returns the new list and may throw to change nothing. Returns the new list.
export function changeGoals(run, actor, change) {
  let goals;
  lockGoals(run, () => saveGoals(run, actor, goals = change(goalsOf(run.dir))));
  return goals;
}

// `top` and the runs started inside it, out of `all`. `follow(run, parent)` may leave one out, together
// with the runs inside it.
export function runsInside(top, all, follow = () => true) {
  const inside = new Map([[top.id, top]]);
  for (let size = 0; size !== inside.size;) {
    size = inside.size;
    for (const run of all) {
      const parent = inside.get(run.orchestrator?.parentRun);
      if (parent && !inside.has(run.id) && follow(run, parent)) inside.set(run.id, run);
    }
  }
  return [...inside.values()];
}

// The goals that a run shows, on the board and in every reminder: its own, or, when it has none, those
// of the runs that leads started inside it, oldest first. A run that a worker started is that worker's
// own matter: its goals show nowhere else. `all` is every run (listRuns). Each goal has its `run`, and
// `of` names that run when several have some. `unrecorded` marks a run planned before goals were
// recorded: nobody knows which of its checks are met.
export function shownGoals(top, all, checksOf = (run) => readJson(path.join(run.dir, "plan.json"))?.acceptance) {
  const recorded = (run) => (recordedGoals(run.dir) || []).map((g) => ({ run: run.id, ...g }));
  const own = recorded(top);
  if (own.length || checksOf(top)?.length) return { goals: own, unrecorded: !own.length };
  const byLead = (run, parent) => Boolean(readJson(path.join(parent.dir, "tasks", String(run.orchestrator.parentTask), "task.json"))?.coordinator);
  const inner = runsInside(top, all, byLead).slice(1).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const lists = inner.map((run) => ({ run, list: recorded(run) })).filter((x) => x.list.length);
  const goals = lists.flatMap(({ run, list }) => (lists.length > 1 ? list.map((g) => ({ ...g, of: shortText(run.goal || run.id, 40) })) : list));
  return { goals, unrecorded: !goals.length && inner.some((run) => checksOf(run)?.length) };
}

// What is wrong with the goal numbers a task serves, or null.
export function servesProblem(serves, goals) {
  if (!Array.isArray(serves) || !serves.every((n) => Number.isInteger(n) && n > 0)) return "serves must be a list of goal numbers, such as [1, 3]";
  const unknown = serves.filter((n) => !goals.some((g) => g.n === n));
  if (!unknown.length) return null;
  return `serves goal ${unknown.join(", ")}, but ${goals.length ? `the run's goals are ${goals.map((g) => g.n).join(", ")}` : "the run has no goals: list them in the plan's acceptance, or add them with `goal --add`"}`;
}

export const goalCount = (goals) => {
  const kept = goals.filter((g) => g.state !== "dropped"), dropped = goals.length - kept.length;
  return `${kept.filter((g) => g.state === "met").length} of ${kept.length} goal${kept.length === 1 ? "" : "s"} met${dropped ? `, ${dropped} dropped` : ""}`;
};

// The line that names `left`, the goals that are open after the last agent (goalsLeft in session-work.mjs).
export function goalsLeftText(left) {
  const runs = [...new Set(left.map((g) => g.run))], one = left.length === 1;
  const list = left.map((g) => `${g.n}. ${shortText(g.text, 80)}${runs.length > 1 ? ` (run ${g.run})` : ""}`).join("; ");
  return `no agent works any more, and ${one ? "a goal is" : `${left.length} goals are`} open: ${list}. Go on with ${one ? "it" : "them"}, or record each one that is met: \`node ${CLI_PATH} goal ${runs.length > 1 ? "<run>" : runs[0]} --met N --evidence "<what proves it>"\``;
}
