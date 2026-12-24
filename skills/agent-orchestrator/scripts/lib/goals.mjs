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

// Record `change(goals)`, which returns the new list and may throw to change nothing. Two commands at
// once both count: each reads what the other wrote. Returns the new list.
export function changeGoals(run, actor, change) {
  const file = goalsPath(run.dir);
  let goals;
  const done = withFileLock(file, () => {
    goals = change(goalsOf(run.dir));
    writeJson(file, { by: readJson(file)?.by ?? actor, goals });
  });
  if (!done) throw new Error(`another command is changing the goals of run ${run.id}; run this one again`);
  return goals;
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

// The recorded goals that are open once no agent of the run works any more; else an empty list.
// `tasks` are the run's rows: one that runs or is parked reads `running`. A lead that asks does not
// count as one of them, and hears only of goals that it may record.
export function goalsLeft(run, tasks) {
  const self = process.env.AGENT_ORCH_RUN === run.id ? tasks.find((t) => t.id === process.env.AGENT_ORCH_TASK) : null;
  const others = tasks.filter((t) => t !== self);
  if (!others.some((t) => t.attempt) || others.some((t) => t.state === "running")) return [];
  if (self && !self.handover && readJson(goalsPath(run.dir))?.by?.task !== self.id) return [];
  return (recordedGoals(run.dir) || []).filter((g) => g.state === "open");
}

export const goalsLeftText = (run, left) => `no agent works any more, and ${left.length === 1 ? "a goal is" : `${left.length} goals are`} open: ${left.map((g) => `${g.n}. ${shortText(g.text, 80)}`).join("; ")}. Go on with ${left.length === 1 ? "it" : "them"}, or record each one that is met: \`node ${CLI_PATH} goal ${run.id} --met N --evidence "<what proves it>"\``;
