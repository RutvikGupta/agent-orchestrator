// Where agents lost time (`slow`): what each run's records and event logs show, ranked by time.
// It only reads. Each log is streamed once and only its commands' times are kept.
import path from "node:path";
import { commandFailed, commandTimes } from "./events.mjs";
import { redactSecrets } from "./park.mjs";
import { COMMAND_AGENT } from "./policy.mjs";
import { normalizeCommand } from "./report.mjs";
import { attemptAgent, commandText, listTaskRecords, taskDir } from "./runs.mjs";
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

// The ranking over `runs`, for what happened between `since` and `now` (ms): { entries, logs }.
// `logs` counts each agent's commands, and how many of them its log gives no times for.
export function slowEntries(runs, { since = 0, now = Date.now() } = {}) {
  const groups = new Map();
  const logs = {};
  // Add one loss of `ms` (null when unknown) to its entry, which names the task of its worst case.
  const add = (kind, what, ms, failed, where) => {
    const key = `${kind} ${what}`;
    const g = groups.get(key) || { kind, what, ms: null, count: 0, failed: 0, longestMs: null, worst: where };
    if (!groups.has(key)) groups.set(key, g);
    g.count += 1;
    if (failed) g.failed += 1;
    if (ms === null) return;
    g.ms = (g.ms ?? 0) + ms;
    if (g.longestMs === null || ms > g.longestMs) Object.assign(g, { longestMs: ms, worst: where });
  };
  // The part of a span inside the period: null when a time is missing, false when it is all outside.
  const inPeriod = (start, end) => {
    if (end !== null && end < since) return false;
    return start === null || end === null ? null : Math.max(0, Math.min(end, now) - Math.max(start, since));
  };

  for (const run of runs) {
    for (const task of listTaskRecords(run)) {
      for (let n = 1; n <= (task.attempt || 0); n++) {
        const dir = path.join(taskDir(run, task.id), `attempt-${n}`);
        const events = path.join(dir, "events.jsonl");
        const result = readJson(path.join(dir, "result.json"));
        const finished = time(result?.finishedAt);
        if ((finished ?? fileStat(events)?.mtimeMs ?? 0) < since) continue;
        const agent = attemptAgent(task, n);
        const where = { run: run.id, task: task.id, attempt: n };
        const commands = agent !== COMMAND_AGENT ? commandTimes(agent, events)
          : result?.command ? [{ cmd: commandText(result.command), atMs: time(result.startedAt), endMs: finished, exitCode: result.exitCode ?? null }] : [];
        const log = (logs[agent] ||= { commands: 0, untimed: 0 });
        for (const c of commands) {
          // A command that never returned ran until its attempt ended.
          const ms = inPeriod(c.atMs, c.endMs ?? (c.background ? null : finished));
          if (ms === false) continue;
          log.commands += 1;
          if (ms === null) log.untimed += 1;
          add("command", commandGroup(c.cmd, task.cd), ms, commandFailed(c.cmd, c.exitCode), where);
        }
      }
    }
  }
  const entries = [...groups.values()].sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1) || b.count - a.count);
  return { entries, logs };
}
