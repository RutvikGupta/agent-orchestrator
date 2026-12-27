// Who must act on an attention item (its addressee), and how items reach the launching main session
// of a top-level run. That session has no inbox, so they reach it through its `wait` on the run:
//
// - A question that `ask` sends it has `to: "orchestrator"` in the asker's questions.jsonl. It shows
//   as a `question` attention item for the session and wakes its `wait` (exit 5).
// - A note that `tell` sends it goes into the run's notes.jsonl, one {id, time, from, about, text}
//   per line. It needs no answer, so it does not end the session's `wait`: the wait prints every
//   unread note, oldest first, with its next exit of any other kind (a result, attention, a message
//   or the timeout). `wait --notes` instead ends at the first new note (exit 6). notes-read.jsonl
//   records each note a wait has printed, one {id, time} per line, so none prints twice.
// - A message from another main session (`tell --to`) is a note too, with kind "session", its sender
//   as `from` and its receiver as `to`, both {agent, sessionId}. It is for that session alone,
//   whichever run holds it, and stays open until that session answers its sender or runs `tell
//   --read`, since printed output is often thrown away. Until then every command of the session
//   prints it (showMail, ownership.mjs), and a live `wait` of the session ends with it (exit 6) once:
//   that exit is a line {id, time, woke: true} in notes-read.jsonl, which does not close it.
// - Each poll of a `wait` that the session runs (one that no orch task runs) records the time in the
//   run's main-wait.json, {pid, at}; `ps` shows a wait parked in its shell. A session with no live
//   `wait` on its run for AGENT_ORCH_AGENT_GRACE (15 minutes, and never less than twice
//   AGENT_ORCH_PARK_MAX), or whose process has ended, no longer takes its items, and they go to the
//   user. Whether its process still lives decides what they say (sessionAbsence).
//
// The hooks (hooks/orch-stop.mjs, hooks/orch-ask.mjs, through session-work.mjs) import this module,
// so it loads only config.mjs and util.mjs.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RUNS_DIR } from "./config.mjs";
import { parseDuration, readJson, writeJson } from "./util.mjs";

// The `to` of a question for the launching main session of a top-level run.
export const ORCHESTRATOR = "orchestrator";
export const MAIN_WAIT_FILE = "main-wait.json";
// The latest `wait` that the launching session itself ran, {pid, session}: main-wait.json also
// records one that the user runs at a terminal, which takes none of the session's messages.
const SESSION_WAIT_FILE = "session-wait.json";
export const NOTES_FILE = "notes.jsonl";
export const NOTES_READ_FILE = "notes-read.jsonl";

// Read when used, so a test or a session can set them per command. A parked `wait` records itself
// only when it returns to Node, at least every AGENT_ORCH_PARK_MAX (30s), so the grace is never
// shorter than two of those intervals, whatever AGENT_ORCH_AGENT_GRACE says.
export function agentGraceMs() {
  const grace = parseDuration(process.env.AGENT_ORCH_AGENT_GRACE || "15m");
  // `wait` itself rejects a bad AGENT_ORCH_PARK_MAX; here it only falls back to the default.
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(process.env.AGENT_ORCH_PARK_MAX || "30s").trim());
  const park = m ? Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] || "s"] : 30_000;
  return Math.max(grace, 2 * (park > 0 && Number.isFinite(park) ? park : 30_000));
}
export const reviewRemindMs = () => parseDuration(process.env.AGENT_ORCH_REVIEW_REMIND || "10m");

// The Claude Code, Codex or Antigravity session that launched a top-level run, or null: a run
// started from a terminal has the user as its orchestrator, and a nested run has an orch task.
export function mainSession(run) {
  const o = run?.orchestrator;
  return o && (o.agent === "claude" || o.agent === "codex" || o.agent === "agy") && !o.parentRun ? o : null;
}

// How the dashboard and notices name that session: "orchestrator session 425c2bc2".
export function sessionLabel(o) {
  return `orchestrator session ${o.sessionId ? String(o.sessionId).slice(0, 8) : `(${o.agent}${o.pid ? `, pid ${o.pid}` : ""})`}`;
}

const exists = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

// Called on every poll of a `wait` that the main session runs, and as it exits. `session` is that
// session's id, or null when the user at a terminal waits.
export function noteMainWait(run, now = Date.now(), session = null) {
  try {
    writeJson(path.join(run.dir, MAIN_WAIT_FILE), { pid: process.pid, at: new Date(now).toISOString() });
    if (session) writeJson(path.join(run.dir, SESSION_WAIT_FILE), { pid: process.pid, session });
  } catch {}
}

// Whether session `id` itself has a `wait` live on the run, from a process table: unlike waitLive,
// a wait that someone else runs does not count, since it takes none of the session's messages. The
// recorded process counts while it lives when its command cannot be read: without a table (`ps` can be too
// slow on a busy machine), or as it parks or wakes, when `ps` shows only a name such as "(sh)".
export function sessionWaits(run, id, table) {
  const last = readJson(path.join(run.dir, SESSION_WAIT_FILE));
  if (!last?.pid || last.session !== id) return false;
  const command = table?.get(last.pid)?.trim();
  return command && !/^\(.*\)$/.test(command) ? command.includes("orch.mjs wait") : exists(last.pid);
}

// When a `wait` of the main session was last live on the run, in ms since the epoch, or null.
export function mainWaitSeenMs(run) {
  return Date.parse(readJson(path.join(run.dir, MAIN_WAIT_FILE))?.at || "") || null;
}

const minutes = (ms) => `${Math.max(1, Math.round(ms / 60000))}m`;

// Every process as a map from PID to its command line, from one `ps`, or null when `ps` fails.
export function processCommands() {
  const r = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 1000 });
  if (r.status !== 0) return null;
  const table = new Map();
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s(.*)$/.exec(line);
    if (m) table.set(Number(m[1]), m[2]);
  }
  return table;
}

// Whether a `wait` on the run is live now, from a process table (PID to command line): a process
// whose command line is a wait on the run (waitsOn), parked or not, or the process that
// main-wait.json names while it still runs a wait (a `wait latest` names its run only once it parks).
export function waitLive(run, table) {
  if (!table) return false;
  for (const command of table.values()) if (waitsOn(command, run)) return true;
  const pid = Number(readJson(path.join(run.dir, MAIN_WAIT_FILE))?.pid);
  return Boolean(pid) && String(table.get(pid) ?? "").includes("orch.mjs wait");
}

// Whether a session's process lives, from its recorded PID alone: ended once that PID is gone, else
// unknown, since a PID can be reused and a resumed session runs under a new one. The board passes a
// better answer (dashboard-state.mjs, from ownership.mjs, which also finds a resumed session).
export const pidLiveness = (run, session) => (session?.pid && !exists(session.pid) ? { state: "ended" } : { state: "unknown" });

// Why the main session does not take its items, or null while it does: { state, why, gone, text }.
//
// Who gets the items is decided first, by the rule alone (sessionGone): the session takes them while
// one of its waits on the run is live, recorded within the grace (agentGraceMs) or seen in `ps`,
// which also finds a wait parked in its shell. Past that, it no longer takes them once its recorded
// PID is gone, or once no wait has been live for the grace; a run's age stands in for a wait that
// never ran. `why` is that rule's reason: "its process has ended", or "no wait on its run for 3h".
//
// Only then does `liveness(run, session)`, as { state, pid }, choose the words; it never changes who
// gets the items, which then go to the user:
//
// - "alive": it is not reading its results, though its process lives (pid N, or a new process for a
//   resumed session); it may be stopped in a question dialog or a long turn. `gone` is null.
// - "ended": it is gone, and `gone` is "its process has ended".
// - "unknown": only what is known is said: how long it has had no wait, and that its recorded process
//   ended, when it did. `gone` is the rule's reason.
//
// `text` is what the board and the notice say after the session's label ("orchestrator session
// 425c2bc2 is gone (its process has ended)"). `table` is a process table from processCommands();
// without one, it runs `ps` itself, only when the record is too old.
export function sessionAbsence(run, session = mainSession(run), now = Date.now(), table = undefined, liveness = pidLiveness) {
  const grace = agentGraceMs();
  const seen = mainWaitSeenMs(run);
  if (seen && now - seen < grace) return null;
  if (waitLive(run, table === undefined ? processCommands() : table)) return null;
  const pidEnded = Boolean(session?.pid) && !exists(session.pid);
  const since = seen ?? (Date.parse(run.createdAt) || now);
  if (!pidEnded && now - since < grace) return null;
  const noWait = (where) => (seen ? `no wait on ${where} for ${minutes(now - seen)}` : `no wait on ${where} in ${minutes(now - since)}`);
  const why = pidEnded ? "its process has ended" : noWait("its run");
  let live;
  try {
    live = liveness(run, session) || { state: "unknown" };
  } catch {
    live = { state: "unknown" };
  }
  if (live.state === "alive") {
    const state = `its process is alive (${live.pid ? `pid ${live.pid}` : "resumed in a new process"}) but has had ${noWait("this run")}`;
    return { state: "alive", why, gone: null, text: `is not reading its results: ${state}; it may be stopped in a question dialog or a long turn` };
  }
  if (live.state === "ended") return { state: "ended", why, gone: "its process has ended", text: "is gone (its process has ended)" };
  return { state: "unknown", why, gone: why, text: `has had ${noWait("its run")}${pidEnded ? `, and its recorded process (pid ${session.pid}) has ended` : ""}` };
}

// Why the main session no longer takes its items, or null while it does: the rule alone, whatever
// its process's liveness.
export function sessionGone(run, session = mainSession(run), now = Date.now(), table = undefined) {
  return sessionAbsence(run, session, now, table, pidLiveness)?.why ?? null;
}

// The JSON lines of a file. A missing file has none, and a torn or corrupt line is skipped.
function readLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const value = line.trim() ? JSON.parse(line) : null;
      return value && typeof value === "object" ? [value] : [];
    } catch {
      return [];
    }
  });
}

export function appendNote(run, entry) {
  const note = { id: randomUUID().slice(0, 8), time: new Date().toISOString(), ...entry };
  fs.appendFileSync(path.join(run.dir, NOTES_FILE), `${JSON.stringify(note)}\n`);
  return note;
}

function unread(run, wanted) {
  const notes = readLines(path.join(run.dir, NOTES_FILE)).filter((n) => typeof n.id === "string" && typeof n.text === "string" && wanted(n));
  if (!notes.length) return notes;
  const receipts = readLines(path.join(run.dir, NOTES_READ_FILE));
  const read = new Set(receipts.filter((r) => !r.woke).map((r) => r.id));
  const woke = new Set(receipts.filter((r) => r.woke).map((r) => r.id));
  return notes.filter((n) => !read.has(n.id)).map((n) => (woke.has(n.id) ? { ...n, woke: true } : n));
}

// The run's notes from its tasks for its main session that no wait has printed yet, oldest first.
export const unreadNotes = (run) => unread(run, (n) => n.kind !== "session");

// The open messages from other sessions to a session with one of these ids, in any run, as
// { run, note }, oldest first; `note.woke` once a `wait` ended for it. Every command looks for them,
// so it reads no run.json.
export function unreadMail(ids) {
  let names = [];
  try {
    names = fs.readdirSync(RUNS_DIR);
  } catch {}
  return names.flatMap((name) => {
    const run = { id: name, dir: path.join(RUNS_DIR, name) };
    return unread(run, (n) => n.kind === "session" && ids.includes(n.to?.sessionId)).map((note) => ({ run, note }));
  }).sort((a, b) => Date.parse(a.note.time) - Date.parse(b.note.time));
}

// `more`: { woke: true } records only that a `wait` ended for the notes, and leaves them open.
export function markNotesRead(run, ids, more = {}) {
  if (!ids.length) return;
  const time = new Date().toISOString();
  fs.appendFileSync(path.join(run.dir, NOTES_READ_FILE), ids.map((id) => `${JSON.stringify({ id, time, ...more })}\n`).join(""));
}

// A note as `wait` prints it.
export const noteText = (n) => `note from ${String(n.from || "an agent").replace(/^agent:/, "agent ")} (${n.time}): ${n.text}`;

// Whether a process's command line is a `wait` on the run: `orch.mjs wait <run> ...`, the shell it
// parks in between checks (whose name is that command, with the run's folder), or the Node process
// that shell resumes (whose source starts with that command in a comment). A `wait latest` names its
// run only once it parks. `ps` shows the parked shell's newlines as \012.
export function waitsOn(command, run) {
  const text = String(command || "");
  const at = text.indexOf("orch.mjs wait ");
  if (at < 0) return false;
  const rest = ` ${text.slice(at + "orch.mjs wait ".length)} `;
  return rest.includes(` ${run.dir} `) || rest.includes(` ${run.dir}/ `) || rest.includes(` ${run.id} `);
}
