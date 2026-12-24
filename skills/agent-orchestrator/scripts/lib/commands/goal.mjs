// `goal`: list the run's goals, and record which of them are met (lib/goals.mjs).

import { CLI_PATH } from "../config.mjs";
import { table } from "../format.mjs";
import { changeGoals, goalCount, goalsOf, newGoal, recordedGoals, reset } from "../goals.mjs";
import { guard, recordChange, recordRefusal } from "../ownership.mjs";
import { loadRun } from "../runs.mjs";
import { goalsLeft } from "../session-work.mjs";
import { die, emit } from "../util.mjs";

const REASON = { met: "evidence", open: "note", drop: "note" }; // what each change must say
const STATE = { met: "met", open: "open", drop: "dropped" };

export function cmdGoal(args) {
  const run = loadRun(args._[0]);
  const actions = ["met", "open", "drop", "add"].filter((key) => args[key] !== undefined);
  if (actions.length > 1) die("pass one of --met, --open, --drop and --add at a time", 2);
  const [action] = actions;
  const reason = REASON[action];
  const wrong = ["evidence", "note"].find((key) => args[key] !== undefined && key !== reason);
  if (wrong) die(`--${wrong} goes with ${wrong === "evidence" ? "--met N" : "--open N or --drop N"}`, 2);
  if (!action) return show(args, run, goalsOf(run.dir));

  const why = args[reason]?.trim();
  if (reason && !why) die(`--${action} needs --${reason} "<${reason === "evidence" ? "what proves it: a command and its result, a link, a file" : "why"}>"`, 2);
  if (reason && !/^[1-9]\d*$/.test(args[action])) die(`--${action} takes the number of a goal, as \`goal ${run.id}\` lists it`, 2);
  const texts = (args.add || []).map((text) => text.trim());
  if (texts.includes("")) die("--add needs the check as text", 2);

  const g = guard(run, `change the goals of run ${run.id}`, { adopt: args.adopt });
  const mark = { at: new Date().toISOString(), by: g.actor };
  let goals;
  try {
    goals = changeGoals(run, g.actor, (list) => {
      for (const text of texts) {
        const same = list.find((goal) => goal.text === text);
        if (same) throw new Error(`goal ${same.n} already says that (${same.state})${same.state === "dropped" ? `; take it back with --open ${same.n}` : ""}`);
        list.push(newGoal(list, text, mark));
      }
      if (!reason) return list;
      const goal = list.find((x) => x.n === Number(args[action]));
      if (!goal) throw new Error(`run ${run.id} has no goal ${args[action]}${list.length ? `; its goals are ${list.map((x) => x.n).join(", ")}` : ""}`);
      if (action === "met" && goal.state === "dropped") throw new Error(`goal ${goal.n} was dropped (${goal.note}); take it back first with --open ${goal.n} --note "<why>"`);
      reset(goal, STATE[action], mark)[reason] = why;
      return list;
    });
  } catch (error) {
    die(error.message);
  }
  recordChange(run, g, { action: action === "add" ? "goals added" : `goal ${args[action]} recorded as ${STATE[action]}` });
  show(args, run, goals);
}

// The open goals that `status`, `wait` and `close --all` name to the caller once no agent works any more:
// those it may record. `rows` are the run's tasks.
export const goalsLeftFor = (run, rows) => goalsLeft(run, { rows, may: (r) => !recordRefusal(r, "goal") });

function show(args, run, goals) {
  const recorded = Boolean(recordedGoals(run.dir));
  emit(args, { run: run.id, recorded, goals }, goals.length
    ? [`goals of ${run.id}: ${goalCount(goals)}${recorded ? "" : " (not recorded yet: this is the plan's acceptance list)"}`,
      table(goals.map((g) => ({ goal: g.n, state: g.state, text: g.text, proof: g.evidence || (g.note ? `(${g.note})` : "") })), ["goal", "state", "text", "proof"])].join("\n")
    : `run ${run.id} has no goals; add one with: node ${CLI_PATH} goal ${run.id} --add "<check>"`);
}
