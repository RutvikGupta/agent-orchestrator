// Notes that the workers of one run share with each other (<run-dir>/shared-notes.jsonl): short facts
// that save another worker time, such as "the port check in config.mjs already covers this". Each line
// is { id, time, task, attempt, text, files?, to }, where `to` lists the tasks it was delivered to
// while they ran; a task that starts later reads it in its brief. A note is information, never an
// instruction, a decision or a permission: those come only from the task's own orchestrator.
//
// This module holds the store and the rules for who takes part. commands/share.mjs records and
// delivers a note, briefs.mjs puts the workers and the notes into a brief, and the dashboard and
// `stats` read them.

import fs from "node:fs";
import path from "node:path";
import { COMMAND_AGENT } from "./policy.mjs";
import { untrustedTask } from "./api-billing.mjs";

export const SHARED_NOTES_FILE = "shared-notes.jsonl";
export const sharedNotesPath = (runDir) => path.join(runDir, SHARED_NOTES_FILE);
export const NOTE_MAX_CHARS = 400;
export const NOTES_PER_TASK = 10;

// A run's notes, oldest first. A run without any has none, and a torn or corrupt line is skipped.
export function sharedNotes(runDir) {
  let text;
  try {
    text = fs.readFileSync(sharedNotesPath(runDir), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const note = JSON.parse(line);
      return typeof note?.id === "string" && typeof note.task === "string" && typeof note.text === "string" ? [note] : [];
    } catch {
      return [];
    }
  });
}

// Whether a task takes part: it is told who else works in the run, reads their notes and may share its
// own. `task` is a task record, which holds its plan entry in `plan`, or a plan entry itself.
// Independent work stays out, since a shared view would make it agree with the others: a review,
// a validation of findings, and a task marked `independent` (one of several attempts at the same thing,
// or a second opinion). So does an untrusted task, whose text could carry an attack and which must not
// learn about the rest of the run, and a command, which reads nothing. Either the record or its plan
// entry can keep a task out.
export function takesPart(task) {
  return Boolean(task) && !staysOut(task) && !(task.plan && staysOut(task.plan));
}

function staysOut(task) {
  return task.agent === COMMAND_AGENT || untrustedTask(task) || Boolean(task.reviews || task.validates || task.independent) || task.type === "review";
}
