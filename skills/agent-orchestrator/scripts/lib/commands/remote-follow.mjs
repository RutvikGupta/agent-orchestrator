// `remote-follow`: poll a remote orchestrator's `status --json` command on an interval, print one
// `orch-remote:` marker line per poll so a local command task shows as the remote agent, stop when
// the remote task is no longer running (or after 3 consecutive poll failures), then run the final
// command and exit with its exit code.

import { spawn } from "node:child_process";
import os from "node:os";
import { firstLine } from "../format.mjs";
import { REMOTE_STATES, REMOTE_WHERE, normalizeRemoteMarker, parseElapsed } from "../remote.mjs";
import { die, parseDuration } from "../util.mjs";

const USAGE = "usage: remote-follow --where LABEL [--task TASK] [--every DUR] -- STATUS_CMD... --then FINAL_CMD...";
const MAX_FAILURES = 3;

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

function runCaptured(argv, onChild) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ error });
      return;
    }
    onChild(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { onChild(null); resolve({ error, stdout, stderr }); });
    child.on("close", (code, signal) => { onChild(null); resolve({ code, signal, stdout, stderr }); });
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

export async function cmdRemoteFollow(args) {
  if (args._.length) die(USAGE, 2);
  const where = args.where;
  if (!where || !REMOTE_WHERE.test(where)) die(`--where must be 1..12 letters, digits or dashes\n${USAGE}`, 2);
  const taskId = args.task || "main";
  const everyMs = args.every === undefined ? 30_000 : parseDuration(args.every);
  if (!Number.isFinite(everyMs) || everyMs < 0) die(`--every must be a non-negative duration\n${USAGE}`, 2);
  const split = args.passthrough.indexOf("--then");
  if (split === -1) die(`missing --then FINAL_CMD...\n${USAGE}`, 2);
  const statusCmd = args.passthrough.slice(0, split);
  const finalCmd = args.passthrough.slice(split + 1);
  if (!statusCmd.length || !statusCmd[0] || !finalCmd.length || !finalCmd[0]) die(USAGE, 2);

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
    const marker = markerFromRow(where, parsed, row, taskId);
    if (!marker) {
      if (failPoll("could not build remote marker")) break;
      await sleep(everyMs);
      continue;
    }
    failures = 0;
    process.stdout.write(`orch-remote: ${JSON.stringify(marker)}\n`);
    if (row.state !== "running") break;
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
