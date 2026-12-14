// `remote-follow`: poll a remote orchestrator's `status --json` command on an interval, print one
// `orch-remote:` marker line per poll so a local command task shows as the remote agent, optionally
// mirror the remote attempt's `events.jsonl` lines through an events command (capped at 500 lines
// or 1 MB per poll), stop when the remote task is no longer running (or after 3 consecutive status
// poll failures), then run the final command and exit with its exit code.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUNS_DIR } from "../config.mjs";
import { firstLine } from "../format.mjs";
import {
  MAX_REMOTE_EVENT_LINE,
  REMOTE_EVENTS_MAX_BYTES,
  REMOTE_EVENTS_MAX_LINES,
  REMOTE_STATES,
  REMOTE_WHERE,
  fitRemoteEvent,
  normalizeRemoteMarker,
  parseElapsed,
} from "../remote.mjs";
import { die, parseDuration } from "../util.mjs";

const USAGE = "usage: remote-follow --where LABEL [--task TASK] [--every DUR] [--state FILE] -- STATUS_CMD... [--events EVENTS_CMD...] --then FINAL_CMD...";
const MAX_FAILURES = 3;
const MAX_DRAIN_PAGES = 20;
const MAX_CAPTURE_BYTES = REMOTE_EVENTS_MAX_BYTES + 64 * 1024;

const signalCode = (name) => 128 + (os.constants.signals[name] || 15);

function mapRemoteState(state) {
  if (REMOTE_STATES.has(state)) return state;
  if (state === "aborted" || state === "stalled") return "failed";
  return undefined;
}

function rowElapsedMs(row) {
  if (typeof row.elapsedMs === "number" && Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0) return row.elapsedMs;
  const started = row.startedAt ? Date.parse(row.startedAt) : NaN;
  const finished = row.state !== "running" && row.result?.finishedAt ? Date.parse(row.result.finishedAt) : NaN;
  if (Number.isFinite(started) && Number.isFinite(finished) && finished >= started) return finished - started;
  const parsed = parseElapsed(row.elapsed);
  if (parsed !== null) return parsed;
  if (Number.isFinite(started)) return Math.max(0, Date.now() - started);
  return undefined;
}

function markerFromRow(where, parsed, row, taskId) {
  const cachedIn = typeof row.tokensCached === "number" ? row.tokensCached
    : typeof row.cachedIn === "number" ? row.cachedIn : undefined;
  const activity = typeof row.now === "string" && row.now.trim() ? row.now
    : typeof row.activity === "string" ? row.activity : undefined;
  return normalizeRemoteMarker({
    where,
    agent: row.agent,
    model: row.model,
    effort: row.effort,
    tier: row.tier,
    state: mapRemoteState(row.state),
    steps: typeof row.steps === "number" ? row.steps : undefined,
    tokensIn: typeof row.tokensIn === "number" ? row.tokensIn : undefined,
    tokensOut: typeof row.tokensOut === "number" ? row.tokensOut : undefined,
    cachedIn,
    elapsedMs: rowElapsedMs(row),
    activity,
    run: parsed.run || row.run,
    task: row.id || taskId,
  });
}

function defaultStateFile(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.AGENT_ORCH_RUN && process.env.AGENT_ORCH_TASK) {
    const dir = path.join(RUNS_DIR, process.env.AGENT_ORCH_RUN, "tasks", process.env.AGENT_ORCH_TASK);
    if (fs.existsSync(dir)) return path.join(dir, "remote-cursor.json");
  }
  if (process.env.AGENT_ORCH_ATTEMPT_DIR && fs.existsSync(process.env.AGENT_ORCH_ATTEMPT_DIR)) {
    return path.join(process.env.AGENT_ORCH_ATTEMPT_DIR, "remote-cursor.json");
  }
  return null;
}

function loadCursor(file) {
  if (!file) return { stream: null, offset: 0 };
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data && typeof data === "object" && typeof data.stream === "string" && Number.isInteger(data.offset) && data.offset >= 0) {
      return { stream: data.stream, offset: data.offset };
    }
  } catch {}
  return { stream: null, offset: 0 };
}

function saveCursor(file, cursor) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(cursor)}\n`);
    fs.renameSync(tmp, file);
  } catch {
    // Cursor persistence errors must not fail the follow task.
  }
}

function expandEventsCmd(template, offset) {
  let replaced = false;
  const argv = template.map((arg) => {
    const next = arg
      .replaceAll("{offset}", String(offset))
      .replaceAll("{line}", String(offset + 1))
      .replaceAll("{nextLine}", String(offset + 1));
    if (next !== arg) replaced = true;
    return next;
  });
  return replaced ? argv : [...argv, String(offset)];
}

function runCaptured(argv, onChild, { env = process.env, maxBytes = 0 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ error });
      return;
    }
    onChild(child);
    let stdout = "";
    let stdoutBytes = 0;
    let capped = false;
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (capped) return;
      if (maxBytes > 0) {
        const bytes = Buffer.byteLength(chunk, "utf8");
        if (stdoutBytes + bytes > maxBytes) {
          capped = true;
          try { child.kill("SIGTERM"); } catch {}
          return;
        }
        stdoutBytes += bytes;
      }
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on("error", (error) => { onChild(null); resolve({ error, stdout, stderr, capped }); });
    child.on("close", (code, signal) => { onChild(null); resolve({ code, signal, stdout, stderr, capped }); });
  });
}

function runFinal(argv, onChild) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: "inherit" });
    } catch (error) {
      resolve({ error });
      return;
    }
    onChild(child);
    child.on("error", (error) => { onChild(null); resolve({ error }); });
    child.on("close", (code, signal) => { onChild(null); resolve({ code, signal }); });
  });
}

function isJsonObject(line) {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Parse `\n`-terminated complete event lines from `stdout`, skipping any trailing partial line
// (either missing `\n` or incomplete JSON at the end), respecting the per-poll cap, emitting
// `orch-remote-event:` lines, and returning how many lines to advance the cursor by.
function consumeRemoteEvents(stdout, { where, agent, stream, offset, capped = false, maxLines = REMOTE_EVENTS_MAX_LINES, maxBytes = REMOTE_EVENTS_MAX_BYTES }) {
  if (!stdout && !capped) return { advanced: 0, bytes: 0, more: false };
  const parts = stdout.split("\n");
  parts.pop(); // discard any trailing incomplete line without '\n'
  if (!parts.length) {
    if (capped) {
      process.stderr.write(`remote-follow: skipped over-long event at line ${offset + 1} (exceeded ${MAX_CAPTURE_BYTES} bytes)\n`);
      return { advanced: 1, bytes: 0, more: true };
    }
    return { advanced: 0, bytes: 0, more: false };
  }
  const emitted = [];
  let copiedBytes = 0;
  let advance = 0;
  let more = false;
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i];
    if (!raw.trim()) {
      advance = i + 1;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        process.stderr.write(`remote-follow: skipped mirrored event at line ${offset + i + 1} (${error?.message || error})\n`);
        advance = i + 1;
        continue;
      }
      // Hold back a truncated last line until a later poll sees it complete. Only skip a corrupt
      // line when a later complete JSON event already follows it in the file.
      const hasLaterValid = parts.slice(i + 1).some((later) => later.trim() && isJsonObject(later));
      if (!hasLaterValid) break;
      advance = i + 1;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      advance = i + 1;
      continue;
    }
    const rawBytes = Buffer.byteLength(raw, "utf8") + 1;
    if (emitted.length >= maxLines || (emitted.length > 0 && copiedBytes + rawBytes > maxBytes)) {
      more = true;
      break;
    }
    try {
      const event = fitRemoteEvent(parsed);
      const wrapper = { where, ...(agent ? { agent } : {}), seq: offset + i, stream, event };
      emitted.push(`orch-remote-event: ${JSON.stringify(wrapper)}\n`);
    } catch (error) {
      process.stderr.write(`remote-follow: skipped mirrored event at line ${offset + i + 1} (${error?.message || error})\n`);
      advance = i + 1;
      continue;
    }
    copiedBytes += rawBytes;
    advance = i + 1;
  }
  for (const line of emitted) process.stdout.write(line);
  return { advanced: advance, bytes: copiedBytes, more };
}

export async function cmdRemoteFollow(args) {
  if (args._.length) die(USAGE, 2);
  const where = args.where;
  if (!where || !REMOTE_WHERE.test(where)) die(`--where must be 1..12 letters, digits or dashes\n${USAGE}`, 2);
  const taskId = args.task || "main";
  const everyMs = args.every === undefined ? 30_000 : parseDuration(args.every);
  if (!Number.isFinite(everyMs) || everyMs < 0) die(`--every must be a non-negative duration\n${USAGE}`, 2);
  const thenIdx = args.passthrough.indexOf("--then");
  if (thenIdx === -1) die(`missing --then FINAL_CMD...\n${USAGE}`, 2);
  const beforeThen = args.passthrough.slice(0, thenIdx);
  const finalCmd = args.passthrough.slice(thenIdx + 1);
  const eventsIdx = beforeThen.indexOf("--events");
  const statusCmd = eventsIdx === -1 ? beforeThen : beforeThen.slice(0, eventsIdx);
  const eventsCmd = eventsIdx === -1 ? null : beforeThen.slice(eventsIdx + 1);
  if (!statusCmd.length || !statusCmd[0] || !finalCmd.length || !finalCmd[0]) die(USAGE, 2);
  if (eventsIdx !== -1 && (!eventsCmd.length || !eventsCmd[0])) die(USAGE, 2);

  const stateFile = eventsCmd ? defaultStateFile(args.state) : null;
  let cursor = loadCursor(stateFile);

  let active = null;
  let stopSignal = null;
  let wakeTimer = null;
  let wakeResolve = null;
  const onSignal = (name) => {
    stopSignal ||= name;
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
    if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); }
    if (active && !active.killed) {
      try { active.kill(name); } catch {}
    }
  };
  for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(name, () => onSignal(name));

  const sleep = (ms) => {
    if (!(ms > 0) || stopSignal) return Promise.resolve();
    return new Promise((resolve) => {
      wakeResolve = resolve;
      wakeTimer = setTimeout(() => { wakeTimer = null; wakeResolve = null; resolve(); }, ms);
    });
  };

  let failures = 0;
  const failPoll = (reason) => {
    failures += 1;
    const suffix = failures >= MAX_FAILURES ? `; ${MAX_FAILURES} polls failed in a row, falling through to final command` : "";
    process.stderr.write(`remote-follow: poll failed (${reason})${suffix}\n`);
    return failures >= MAX_FAILURES;
  };

  const pollEvents = async (marker, row) => {
    if (!eventsCmd || stopSignal) return { advanced: 0, mayHaveMore: false };
    const remoteAttempt = Number.isInteger(row.attempt) && row.attempt > 0 ? row.attempt : 1;
    const stream = `${where}:${marker.run || ""}:${marker.task || taskId}:${remoteAttempt}`;
    if (cursor.stream !== stream) {
      cursor = { stream, offset: 0 };
      saveCursor(stateFile, cursor);
    }
    const argv = expandEventsCmd(eventsCmd, cursor.offset);
    const env = { ...process.env, ORCH_REMOTE_OFFSET: String(cursor.offset), ORCH_REMOTE_NEXT_LINE: String(cursor.offset + 1) };
    const res = await runCaptured(argv, (c) => { active = c; }, { env, maxBytes: MAX_CAPTURE_BYTES });
    if (stopSignal) return { advanced: 0, mayHaveMore: false };
    if (res.error) {
      process.stderr.write(`remote-follow: events poll failed (could not run ${argv[0]}: ${res.error.message})\n`);
      return { advanced: 0, mayHaveMore: false };
    }
    if (res.code !== 0 && !res.capped) {
      const detail = firstLine(res.stderr, 160);
      const why = res.code === null && res.signal ? `killed by ${res.signal}` : `exit ${res.code}`;
      process.stderr.write(`remote-follow: events poll failed (${argv[0]} ${why}${detail ? `: ${detail}` : ""})\n`);
      return { advanced: 0, mayHaveMore: false };
    }
    const { advanced, bytes, more } = consumeRemoteEvents(res.stdout, {
      where,
      agent: marker.agent,
      stream,
      offset: cursor.offset,
      capped: res.capped,
    });
    if (advanced > 0) {
      cursor = { stream, offset: cursor.offset + advanced };
      saveCursor(stateFile, cursor);
    }
    const mayHaveMore = res.capped || more || advanced >= REMOTE_EVENTS_MAX_LINES || bytes >= REMOTE_EVENTS_MAX_BYTES - MAX_REMOTE_EVENT_LINE;
    return { advanced, mayHaveMore };
  };

  while (!stopSignal) {
    const res = await runCaptured(statusCmd, (c) => { active = c; });
    if (stopSignal) break;
    if (res.error) {
      if (failPoll(`could not run ${statusCmd[0]}: ${res.error.message}`)) break;
      await sleep(everyMs);
      continue;
    }
    if (res.code !== 0) {
      const detail = firstLine(res.stderr, 160);
      const why = res.code === null && res.signal ? `killed by ${res.signal}` : `exit ${res.code}`;
      if (failPoll(`${statusCmd[0]} ${why}${detail ? `: ${detail}` : ""}`)) break;
      await sleep(everyMs);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      if (failPoll("status command did not print JSON")) break;
      await sleep(everyMs);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.tasks)) {
      if (failPoll("status JSON has no tasks list")) break;
      await sleep(everyMs);
      continue;
    }
    const row = parsed.tasks.find((t) => t && (t.id === taskId || t.name === taskId));
    if (!row) {
      if (failPoll(`task "${taskId}" not found in status output`)) break;
      await sleep(everyMs);
      continue;
    }
    const remoteState = mapRemoteState(row.state);
    if (!remoteState) {
      const shown = row.state === undefined ? "missing state" : `unknown state "${String(row.state).slice(0, 40)}"`;
      if (failPoll(`task "${taskId}" has ${shown}`)) break;
      await sleep(everyMs);
      continue;
    }
    const marker = markerFromRow(where, parsed, row, taskId);
    if (!marker) {
      if (failPoll("could not build remote marker")) break;
      await sleep(everyMs);
      continue;
    }
    failures = 0;
    process.stdout.write(`orch-remote: ${JSON.stringify(marker)}\n`);
    let last = await pollEvents(marker, row);
    if (remoteState !== "running") {
      for (let page = 1; page < MAX_DRAIN_PAGES && !stopSignal && last.advanced > 0 && last.mayHaveMore; page++) {
        last = await pollEvents(marker, row);
      }
      break;
    }
    await sleep(everyMs);
  }

  if (stopSignal) process.exit(signalCode(stopSignal));

  const done = await runFinal(finalCmd, (c) => { active = c; });
  if (done.error) {
    process.stderr.write(`remote-follow: could not run ${finalCmd[0]}: ${done.error.message}\n`);
    process.exit(done.error.code === "ENOENT" ? 127 : done.error.code === "EACCES" ? 126 : 1);
  }
  process.exit(done.code ?? (done.signal ? signalCode(done.signal) : 1));
}
