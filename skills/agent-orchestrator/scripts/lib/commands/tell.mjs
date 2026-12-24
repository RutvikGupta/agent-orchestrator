// `tell`: a delegated agent sends the agent that started it a one-way note, such as a status update
// ("pushed #123; ready for review"), and keeps working. The note goes into the parent task's inbox.
// In a top-level run, whose parent is the launching main session (which has no inbox), it goes into
// the run's notes.jsonl, and that session's `wait` on the run prints it with its next exit, or
// ends on it (exit 6) with --notes (addressee.mjs). A note needs no answer: it never reaches the
// user's lane and never escalates.
// A question or a decision goes through `ask` instead.
//
// `tell --to <session>`: a main session sends a message to another main session that launched a run,
// whatever host either one is. It is a note of kind "session" in one of that session's runs, which its
// live `wait` or its next command prints (addressee.mjs; showMail, ownership.mjs). It never starts,
// resumes or replaces a session. It also closes the open messages from that session, which it
// answers; `tell --read <id>` closes one that needs no answer.

import fs from "node:fs";
import path from "node:path";
import { appendNote, mainSession, markNotesRead, processCommands, sessionLabel, sessionWaits } from "../addressee.mjs";
import { callerTask, parentOf, runById } from "../finish-notice.mjs";
import { shortText } from "../format.mjs";
import { askHow, callerIdentity, launcherLabel, pendingMail, sameLauncher, sessionEnded, showMail } from "../ownership.mjs";
import { listRuns, listTaskRecords, loadTask } from "../runs.mjs";
import { die, emit } from "../util.mjs";
import { SendError, deliverMessage } from "./inbox.mjs";

function textOf(args) {
  if (args.file && args._.length) die("give the note as text or with --file, not both", 2);
  let text = args._.join(" ");
  if (args.file) {
    try {
      text = fs.readFileSync(path.resolve(args.file), "utf8");
    } catch (error) {
      die(`cannot read --file: ${error.message}`, 2);
    }
  }
  text = text.trim();
  if (!text) die('missing the note: tell "<text>" (or --file FILE)', 2);
  return text;
}

const PREFIX = 8; // the fewest characters of a session id that may stand for it

// The session that `ref` names, as { session, runs }, its runs newest first: by a run it launched,
// its full id, or a prefix that only one session has. Anything else is refused, never guessed.
function sessionNamed(ref) {
  const sessions = [];
  for (const run of listRuns()) {
    const session = mainSession(run);
    if (!session?.sessionId) continue;
    const known = sessions.find((s) => sameLauncher(s.session, session));
    if (known) known.runs.push(run);
    else sessions.push({ session, runs: [run] });
  }
  const run = runById(ref);
  if (run) {
    const o = run.orchestrator;
    return sessions.find((s) => sameLauncher(s.session, o)) || die(`run ${ref} was launched by ${launcherLabel(o)}, which is no main session with an id: ${askHow(o)}`, 2);
  }
  const exact = sessions.filter((s) => s.session.sessionId === ref);
  const found = exact.length || ref.length < PREFIX ? exact : sessions.filter((s) => s.session.sessionId.startsWith(ref));
  if (found.length === 1) return found[0];
  if (!found.length) die(`no session that launched a run matches "${ref}": give its full session id, at least its first ${PREFIX} characters, or the id of a run it launched. Nothing was sent.`, 2);
  return die(`"${ref}" matches ${found.length} sessions, so nothing was sent. Give more of the id, or a run id:\n${found.map((s) => `  ${s.session.agent} session ${s.session.sessionId} (run ${s.runs[0].id})`).join("\n")}`, 2);
}

function closeMail(mail) {
  for (const { run, note } of mail) markNotesRead(run, [note.id]);
}

function readMessage(args) {
  const id = String(args.read);
  const found = pendingMail().filter(({ note }) => note.id === id);
  if (!found.length) {
    showMail();
    die(`you have no open message ${id}`, 2);
  }
  closeMail(found);
  showMail();
  emit(args, { closed: [id] }, `closed message ${id}`);
}

// `open`: the messages this command has just shown. One that arrives meanwhile stays open.
function tellSession(args, open) {
  const caller = callerIdentity();
  if (process.env.AGENT_ORCH_DEPTH || callerTask()) die('tell --to is for main sessions; a delegated agent asks its own parent: ask "<question>"', 2);
  if (caller.kind !== "session") die("tell --to needs a sender with a session id, and this caller has none (a plain terminal, or a host that does not name its session)", 2);
  const text = textOf(args);
  const { session, runs } = sessionNamed(String(args.to));
  if (sameLauncher(session, caller.record)) die("that is your own session: nothing was sent", 2);
  const label = `${session.agent} session ${session.sessionId}`;
  const ended = sessionEnded(runs.map((r) => r.orchestrator));
  if (ended) die(`not sent: ${label} has ended (${ended}). Tell the user; do not resume it to deliver this.`, 1);
  // The newest run in use: one that its wait watches, else one with a task that is not closed.
  const table = processCommands();
  const waited = runs.find((r) => sessionWaits(r, session.sessionId, table));
  const run = waited || runs.find((r) => listTaskRecords(r).some((t) => !t.closedAt)) || runs[0];
  const id = (o) => ({ agent: o.agent, sessionId: o.sessionId });
  let note;
  try {
    note = appendNote(run, { kind: "session", from: id(caller.record), to: id(session), text });
  } catch (error) {
    die(`not sent: could not write it (${error.message})`, 1);
  }
  const delivery = waited ? "its wait is live: it gets this now" : "no wait is live: it reads this with its next orch.mjs command";
  const answered = open.filter((m) => sameLauncher(m.note.from, session));
  try {
    closeMail(answered);
  } catch (error) {
    process.stderr.write(`orch: sent, but could not close the messages it answers (${error.message}); they will show again\n`);
  }
  emit(args, { to: note.to, run: run.id, note: note.id, waitLive: Boolean(waited), delivery, ...(answered.length ? { closed: answered.map((m) => m.note.id) } : {}) },
    `sent to ${label} (message ${note.id}, run ${run.id})${answered.map((m) => `\nanswers and closes its message ${m.note.id}: "${shortText(m.note.text, 100)}"`).join("")}\n${delivery}`);
}

export function cmdTell(args) {
  if (args.read !== undefined) return readMessage(args);
  const open = showMail();
  if (args.to !== undefined) return tellSession(args, open);
  const me = callerTask();
  if (!me) die("tell is for a delegated agent, whose AGENT_ORCH_RUN and AGENT_ORCH_TASK name its task; in your own session, tell the user directly, or another session with --to <session>", 2);
  const run = runById(me.run) || die(`unknown run "${me.run}" (from AGENT_ORCH_RUN)`, 2);
  const task = loadTask(run, me.task) || die(`no task ${me.task} in run ${run.id} (from AGENT_ORCH_TASK)`, 2);
  const text = textOf(args);
  const attempt = task.attempt || 1;
  const from = `agent:${run.id}/${task.id}`;
  const about = { run: run.id, task: task.id, attempt };
  const parent = parentOf(run, task);
  const undelivered = (why) => die(`not delivered: ${why}. Put the note in your final report instead.`, 1);
  try {
    if (parent) {
      const parentRun = runById(parent.run) || undelivered(`your parent's run ${parent.run} is gone`);
      let sent;
      try {
        sent = deliverMessage(parentRun, parent.task, `Note from agent ${run.id}/${task.id} (attempt ${attempt}), which needs no answer:\n${text}`, { from, kind: "note", about });
      } catch (error) {
        if (!(error instanceof SendError)) throw error;
        undelivered(`your parent ${parent.run}/${parent.task} cannot take it (${error.message.replace(/; (resume it|put the message) .*$/, "")})`);
      }
      const to = `agent:${parent.run}/${parent.task}`;
      emit(args, { run: run.id, task: task.id, to, message: sent.message.id, delivery: sent.delivery, reaches: sent.reaches },
        `told your parent, ${parent.run}/${parent.task}, in its inbox (message ${sent.message.id})\ndelivery: ${sent.delivery}`);
      return;
    }
    const note = appendNote(run, { from, about, text });
    const session = mainSession(run);
    emit(args, { run: run.id, task: task.id, to: "orchestrator", note: note.id },
      `told ${session ? `your orchestrator, ${sessionLabel(session)}` : `whoever waits on run ${run.id}`}: its next \`wait\` on run ${run.id} prints it (note ${note.id})`);
  } catch (error) {
    // A sandboxed agent may be unable to write the state folder.
    undelivered(`could not write it (${error.message})`);
  }
}
