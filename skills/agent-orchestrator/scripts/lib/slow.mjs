// Where agents lost time (`slow`): what each run's records and event logs show, ranked by time.
// It only reads. Each log is streamed once and only its commands' times are kept.
import path from "node:path";
import { commandFailed, commandTimes, stuckRepeats } from "./events.mjs";
import { attemptReasonOf, reviewRoundsOf } from "./lifecycle.mjs";
import { redactSecrets } from "./park.mjs";
import { COMMAND_AGENT, POLICY_AGENTS } from "./policy.mjs";
import { normalizeCommand } from "./report.mjs";
import { PARK_CHECK_FILE, PARK_UNTIL_FILE, attemptAgent, commandText, isParked, listTaskRecords, parkedSignal, relayAlive, taskDir } from "./runs.mjs";
import { fileStat, readJson } from "./util.mjs";

const time = (value) => Date.parse(value || "") || null;

// Whether a flag's name says its value is a secret: redactSecrets knows such names as NAME=VALUE.
const secretFlag = (flag) => redactSecrets(`${flag.replace(/^-+/, "").replaceAll("-", "_")}=x`).endsWith("=[redacted]");

// One word of a command with what changes between runs replaced. Secrets go first, while they still
// have the shape redactSecrets knows. Text with spaces (a message, a script) is never shown.
function shownWord(word) {
  const text = redactSecrets(word);
  if (/\s/.test(text)) return "<text>";
  if (/^[a-z][a-z+.-]*:\/\//i.test(text)) return "<url>";
  const [, flag = "", value] = /^(--?[\w-]+(?==))?([\s\S]*)$/.exec(text);
  if (flag && secretFlag(flag)) return `${flag}=[redacted]`;
  if (value.includes("/")) return `${flag}${flag && "="}<path>`;
  return flag + value
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b(?=[a-f]*\d)[0-9a-f]{7,}\b/gi, "<id>")
    .replace(/\d+/g, "N");
}

// What a command is, for grouping and display: normalizeCommand's words, with paths, ids and numbers
// replaced. A program and the script an interpreter runs keep their file name.
const INTERPRETER = /^(?:node|bun|deno|(?:ba|z)?sh|python[\d.]*|ruby|perl)$/;
export function commandGroup(cmd, cwd) {
  let tokens;
  try {
    tokens = JSON.parse(normalizeCommand(cmd, cwd));
  } catch {
    return "<unreadable command>"; // an open quote: its words cannot be told apart
  }
  const out = [];
  let first = true; // the next word is a program, or the script of the interpreter before it
  let flag = null;
  for (const { op, word } of tokens) {
    if (op) {
      out.push(op);
      first = !/[<>]/.test(op);
      flag = null;
      continue;
    }
    const shown = flag && secretFlag(flag) ? "[redacted]" : shownWord(first && !/\s/.test(word) ? path.basename(word) : word);
    out.push(shown);
    first = first && INTERPRETER.test(shown);
    flag = /^--?[A-Za-z][\w-]*$/.test(word) ? word : null;
  }
  return redactSecrets(out.join(" ")).replace(/^(?:cd \S+ (?:&&|;) )+(?=\S)/, "") || "<no command>";
}

// The attempts of a task with their times. One without a result ended when its log did, unless it
// still runs; `live` says so.
function attemptsOf(run, task, now) {
  return Array.from({ length: task.attempt }, (_, i) => {
    const n = i + 1;
    const dir = path.join(taskDir(run, task.id), `attempt-${n}`);
    const events = path.join(dir, "events.jsonl");
    const result = readJson(path.join(dir, "result.json"));
    const live = !result && n === task.attempt && relayAlive(task.pid, task.startedAt, task.outDir);
    const started = time(result?.startedAt) ?? (n === task.attempt ? time(task.startedAt) : null) ?? fileStat(path.join(dir, "orch-brief.md"))?.mtimeMs ?? null;
    return { n, dir, events, result, live, started, ended: live ? now : time(result?.finishedAt) ?? fileStat(events)?.mtimeMs ?? null };
  });
}

// `start --wait` returns once the machine has room, so its time is the time held at admission.
const ADMISSION_WAIT = /(?:\borch(?:\.mjs)?|\$\S+) start\b.* --wait\b/;

// The ranking over `runs`, for what happened between `since` and `now` (ms): { entries, logs }.
// `logs` counts each agent's commands, and how many of them its log gives no times for. Entries of
// different kinds can cover the same minutes: a failed attempt's time holds its commands' time.
export function slowEntries(runs, { since = 0, now = Date.now() } = {}) {
  const groups = new Map();
  const logs = {};
  // Add one loss of `ms` (null when unknown) to its entry, which names the task of its worst case.
  const add = (kind, what, ms, where, failed = 0) => {
    const key = `${kind} ${what}`;
    const g = groups.get(key) || { kind, what, ms: null, count: 0, failed: 0, longestMs: null, worst: where };
    groups.set(key, g);
    g.count += 1;
    g.failed += failed;
    if (ms === null) return;
    g.ms = (g.ms ?? 0) + ms;
    if (g.longestMs === null || ms > g.longestMs) Object.assign(g, { longestMs: ms, worst: where });
  };
  // The part of a span inside the period: null when a time is missing, false when it is all outside.
  const inPeriod = (start, end) => {
    if (end !== null && end < since) return false;
    return start === null || end === null ? null : Math.max(0, Math.min(end, now) - Math.max(start, since));
  };
  const addSpan = (kind, what, start, end, where, failed) => {
    const ms = inPeriod(start, end);
    if (ms) add(kind, what, ms, where, failed);
  };

  const addCommands = (task, a, where, failures) => {
    const agent = attemptAgent(task, a.n);
    const commands = agent !== COMMAND_AGENT ? commandTimes(agent, a.events)
      : a.result?.command ? [{ cmd: commandText(a.result.command), atMs: a.started, endMs: a.ended, exitCode: a.result.exitCode ?? null }] : [];
    const log = (logs[agent] ||= { commands: 0, untimed: 0 });
    for (const c of commands) {
      // A command that has not returned ran until its attempt ended.
      const ms = inPeriod(c.atMs, c.endMs ?? (c.background || c.atMs === null ? null : a.ended));
      if (ms === false) continue;
      log.commands += 1;
      if (ms === null) log.untimed += 1;
      const what = commandGroup(c.cmd, task.cd);
      if (ADMISSION_WAIT.test(what)) {
        add("waiting", "held at admission (start --wait)", ms, where);
        continue;
      }
      const failed = commandFailed(c.cmd, c.exitCode);
      add("command", what, ms, where, Number(failed));
      if (!failed) continue;
      const key = normalizeCommand(c.cmd, task.cd);
      const same = failures.get(key) || { what, count: 0, ms: null, where };
      failures.set(key, same);
      same.count += 1;
      if (ms !== null) same.ms = (same.ms ?? 0) + ms;
    }
  };

  // What came after an attempt ended: a park until its resume, or a result until someone took it up.
  const addWait = (run, task, a, next, where) => {
    const { result, ended } = a;
    if (!result || ended === null) return;
    const after = (...times) => Math.min(...times.filter((ms) => ms !== null && ms >= ended));
    if (result.status === "completed" && parkedSignal(result.finalMessage)) {
      const parked = !next && isParked(run, task);
      const check = parked ? readJson(path.join(a.dir, PARK_CHECK_FILE)) : null;
      // A park whose resume the machine refuses now is held at admission since the first refusal.
      const held = check?.waiting ? time(check.waitingSince || check.at) : null;
      const end = after(next?.started ?? null, time(task.stoppedAt), time(task.closedAt), held, parked ? now : null);
      const what = readJson(path.join(a.dir, PARK_UNTIL_FILE)) ? "parked on a condition (park-until)" : "parked on tasks it started";
      if (Number.isFinite(end)) addSpan("waiting", what, ended, end, where);
      if (held !== null) addSpan("waiting", "held at admission (resume of a parked task)", held, now, where);
      return;
    }
    if (next && ["retry", "interrupt"].includes(attemptReasonOf(task, next.n))) return;
    const read = after(next?.started ?? null, time(readJson(path.join(a.dir, "evidence.json"))?.readAt),
      ...["closedAt", "acceptedAt", "rejectedAt", "stoppedAt", "decisionResolvedAt"].map((key) => time(task[key])),
      ...reviewRoundsOf(run, task.id).map((r) => time(r.at)));
    addSpan("waiting", Number.isFinite(read) ? "finished result, until it was read" : "finished result, still unread", ended, Math.min(read, now), where);
  };

  for (const run of runs) {
    for (const task of listTaskRecords(run)) {
      if (!(task.attempt > 0) || ![...POLICY_AGENTS, COMMAND_AGENT].includes(task.agent)) continue;
      const attempts = attemptsOf(run, task, now);
      const failures = new Map(); // the task's failing commands, across its attempts
      for (const [i, a] of attempts.entries()) {
        const next = attempts[i + 1];
        const where = { run: run.id, task: task.id, attempt: a.n };
        const agentRan = attemptAgent(task, a.n) !== COMMAND_AGENT;
        if (agentRan) addWait(run, task, a, next, where);
        if ((a.ended ?? 0) < since) continue;
        addCommands(task, a, where, failures);
        if (!agentRan || a.live) continue;
        const status = a.result?.status || "aborted";
        const stopped = task.attemptStops?.[a.n] || (!next && task.stoppedAt) || (next && attemptReasonOf(task, next.n) === "interrupt");
        if (["failed", "timeout", "aborted"].includes(status) && !stopped) addSpan("attempt", `attempt ended ${status}`, a.started, a.ended, where, 1);
        else if (attemptReasonOf(task, a.n) === "rework") addSpan("attempt", "rework after a review", a.started, a.ended, where);
      }
      for (const same of failures.values()) if (same.count >= stuckRepeats()) add("repeat", same.what, same.ms, same.where, same.count);
    }
  }
  const entries = [...groups.values()].sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1) || b.count - a.count);
  return { entries, logs };
}
