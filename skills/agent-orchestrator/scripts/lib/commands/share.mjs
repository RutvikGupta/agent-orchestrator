// `share`: a worker tells the other workers of its run one fact that saves them time, such as "the
// port check in config.mjs already covers this". The note is recorded in the run (shared-notes.mjs) and
// goes into the inbox of every other worker that is at work, which gets it with its next tool call. It
// is information: it wakes, interrupts, resumes and alerts nobody (inbox.mjs, isShared). A worker that
// starts later reads it in its brief. Without text, `share` lists the other workers and the notes.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { withFileLock } from "../command-group.mjs";
import { CLI_PATH } from "../config.mjs";
import { callerTask, runById } from "../finish-notice.mjs";
import { shortText } from "../format.mjs";
import { SHARED_KIND, appendMessage } from "../inbox.mjs";
import { describe, listTaskRecords, loadRun, loadTask, shownName, taskDir } from "../runs.mjs";
import { NOTES_PER_TASK, NOTE_MAX_CHARS, sharedNotes, sharedNotesPath, takesPart } from "../shared-notes.mjs";
import { die, emit } from "../util.mjs";

const LINE_BREAK = /[\r\n\u2028\u2029]/;
const sameText = (a, b) => a.toLowerCase().replace(/\s+/g, "") === b.toLowerCase().replace(/\s+/g, "");
const noteText = (note) => `${note.text}${note.files?.length ? ` (files: ${note.files.join(", ")})` : ""}`;

// The other tasks of the run that take part, each { task, row }; `id` is the caller's own, if any.
const others = (run, id) => listTaskRecords(run).filter((t) => t.id !== id && takesPart(t)).map((task) => ({ task, row: describe(run, task) }));

export function cmdShare(args) {
  const listing = args.list !== undefined;
  if (listing && (args._.length || args.files !== undefined)) die("give a note to share, or --list RUN, not both", 2);
  const me = callerTask();
  if (!me && !listing) die(`share is for a worker of a run, whose AGENT_ORCH_RUN and AGENT_ORCH_TASK name its task. In your own session, message a task with \`node ${CLI_PATH} send RUN TASK "<text>"\`, or read a run's notes with \`share --list RUN\``, 2);
  const run = listing ? loadRun(args.list) : runById(me.run) || die(`unknown run "${me.run}" (from AGENT_ORCH_RUN)`, 2);
  const task = me?.run === run.id ? loadTask(run, me.task) : null;
  if (!listing && !task) die(`no task ${me.task} in run ${run.id} (from AGENT_ORCH_TASK)`, 2);
  if (task && !takesPart(task)) die(`task ${task.id} takes no part in the notes that workers share: a review, a validation, an independent or untrusted task and a command work on their own. Put what others should know in your final report instead`, 2);
  if (!args._.length && args.files === undefined) return list(args, run, task);
  return record(args, run, task);
}

function record(args, run, task) {
  const text = args._.join(" ").trim();
  const files = String(args.files ?? "").split(",").map((file) => file.trim()).filter(Boolean);
  if (!text) die('the note is empty: give one fact, as share "<one fact>"', 2);
  if (LINE_BREAK.test(text) || files.some((file) => LINE_BREAK.test(file))) die("a note is one line: put the one fact that helps the others in a single sentence, and leave the rest for your final report", 2);
  if (text.length > NOTE_MAX_CHARS) die(`the note has ${text.length} characters, and at most ${NOTE_MAX_CHARS} are allowed: shorten it to the one fact, and name the file that holds the detail with --files`, 2);
  if (files.join(", ").length > NOTE_MAX_CHARS) die(`--files names too many paths (at most ${NOTE_MAX_CHARS} characters): name only the ones the fact is about, or their folder`, 2);

  // Worked out before the lock, which is held only for a moment, since each row reads the process table.
  const atWork = others(run, task.id).filter(({ row }) => row.state === "running").map((o) => o.task);
  const attempt = task.attempt || 1;
  const note = { id: randomUUID().slice(0, 8), time: new Date().toISOString(), task: task.id, attempt, text, ...(files.length ? { files } : {}), to: [] };
  let earlier = null, full = false, locked;
  try {
    // One lock around the checks and the writes, so that two workers sharing at once lose and double
    // nothing. The action must not exit the process: the lock would stay behind.
    locked = withFileLock(sharedNotesPath(run.dir), () => {
      const notes = sharedNotes(run.dir);
      earlier = notes.find((n) => sameText(n.text, text)) || null;
      full = notes.filter((n) => n.task === task.id).length >= NOTES_PER_TASK;
      if (earlier || full) return;
      for (const peer of atWork) {
        // Written straight to the inbox: deliverMessage() would interrupt a lead that waits.
        try {
          appendMessage(taskDir(run, peer.id), peer.attempt || 1, noteText(note), { id: note.id, from: `agent:${run.id}/${task.id}`, kind: SHARED_KIND, about: { run: run.id, task: task.id, attempt } });
          note.to.push(peer.id);
        } catch {} // `to` names only those it reached
      }
      fs.appendFileSync(sharedNotesPath(run.dir), `${JSON.stringify(note)}\n`);
    });
  } catch (error) {
    // A sandboxed agent may be unable to write the state folder.
    die(`not shared: could not write it (${error.message}). Put it in your final report instead`, 1);
  }
  if (!locked) die("not shared: other workers are sharing notes right now; run the same command again", 1);
  if (earlier) return emit(args, { run: run.id, task: task.id, note: earlier, duplicate: true }, `not shared again: ${earlier.task === task.id ? "you" : earlier.task} already shared this as note ${earlier.id}`);
  if (full) die(`you have shared ${NOTES_PER_TASK} notes, the most a task may: put what else the others should know in your final report`, 2);
  emit(args, { run: run.id, task: task.id, note }, note.to.length
    ? `shared note ${note.id} with ${note.to.join(", ")}`
    : `recorded note ${note.id}: no other worker is at work now; one that starts later reads it in its brief`);
}

function list(args, run, task) {
  const workers = others(run, task?.id).filter(({ task: t }) => !t.closedAt).map(({ task: t, row }) => ({
    id: t.id, ...(t.name ? { name: t.name } : {}), title: t.title || t.plan?.goal || null, state: row.phase === "parked" ? "parked" : row.state, owns: Array.isArray(t.plan?.owns) ? t.plan.owns : [],
  }));
  const notes = sharedNotes(run.dir);
  emit(args, { run: run.id, workers, notes }, [
    workers.length ? `${task ? "other workers" : "workers"} of run ${run.id}:` : `no ${task ? "other " : ""}worker is open in run ${run.id}`,
    ...workers.map((w) => `  ${shownName(w)} (${w.state})${w.title ? `: ${shortText(w.title, 80)}` : ""}${w.owns.length ? ` · owns ${w.owns.join(", ")}` : ""}`),
    notes.length ? "notes, for information (check one before you rely on it):" : "no notes shared yet",
    ...notes.map((n) => `  [${n.id}] ${n.task}, ${n.time}: ${noteText(n)}`),
  ].join("\n"));
}
