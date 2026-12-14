// Remote agent markers (`orch-remote: <JSON>`) printed by a command task that follows an agent
// running on another machine (such as a cloud VM). `command-relay.mjs` saves the newest valid
// marker as `remote.json` in the attempt folder, and `runs.mjs` projects it onto the task's row.

import fs from "node:fs";
import path from "node:path";
import { attemptCost, priceOf, prices } from "./cost.mjs";
import { shortText } from "./format.mjs";

export const REMOTE_FILE = "remote.json";
export const REMOTE_WHERE = /^[A-Za-z0-9-]{1,12}$/;
export const REMOTE_AGENTS = new Set(["claude", "codex", "gemini"]);
export const REMOTE_STATES = new Set(["running", "completed", "failed", "stopped", "timeout"]);

const MARKER_RE = /^orch-remote:[ \t]+(.+)$/;
const oneLine = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const nonNeg = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

// Keep only the documented marker fields; drop unknown fields and invalid optional values.
// Returns null when the object is not a plain object or lacks a valid `where` label.
export function normalizeRemoteMarker(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.where !== "string" || !REMOTE_WHERE.test(raw.where)) return null;
  const out = { where: raw.where };
  if (typeof raw.agent === "string" && REMOTE_AGENTS.has(raw.agent)) out.agent = raw.agent;
  const model = oneLine(raw.model);
  if (model) out.model = model;
  const effort = oneLine(raw.effort);
  if (effort) out.effort = effort;
  const tier = oneLine(raw.tier);
  if (tier) out.tier = tier;
  if (typeof raw.state === "string" && REMOTE_STATES.has(raw.state)) out.state = raw.state;
  const steps = nonNeg(raw.steps);
  if (steps !== null) out.steps = steps;
  const tokensIn = nonNeg(raw.tokensIn);
  if (tokensIn !== null) out.tokensIn = tokensIn;
  const tokensOut = nonNeg(raw.tokensOut);
  if (tokensOut !== null) out.tokensOut = tokensOut;
  const cachedIn = nonNeg(raw.cachedIn);
  if (cachedIn !== null) out.cachedIn = cachedIn;
  const elapsedMs = nonNeg(raw.elapsedMs);
  if (elapsedMs !== null) out.elapsedMs = elapsedMs;
  const activity = oneLine(raw.activity);
  if (activity) out.activity = activity;
  const run = oneLine(raw.run);
  if (run) out.run = run;
  const task = oneLine(raw.task);
  if (task) out.task = task;
  return out;
}

// Parse one output line into a normalized remote marker, or null if it is ordinary output.
export function parseRemoteMarker(line) {
  const m = MARKER_RE.exec(String(line ?? ""));
  if (!m) return null;
  try {
    return normalizeRemoteMarker(JSON.parse(m[1].trim()));
  } catch {
    return null;
  }
}

// Atomically save the newest marker in the attempt folder.
export function writeRemote(dir, marker) {
  const file = path.join(dir, REMOTE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// Read an attempt's saved marker, memoized by file size and mtime.
const remoteMemo = new Map(); // remote.json path -> { mtimeMs, size, value }
export function readRemote(dir) {
  if (!dir) return null;
  const file = path.join(dir, REMOTE_FILE);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    remoteMemo.delete(file);
    return null;
  }
  const hit = remoteMemo.get(file);
  if (hit?.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
  let value = null;
  try {
    value = normalizeRemoteMarker(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {}
  if (remoteMemo.size >= 2000) remoteMemo.delete(remoteMemo.keys().next().value);
  remoteMemo.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

const defaultModelLabel = (task) => (task.model ? `${task.model.replace(/^(claude|gpt|gemini)-/, "")} ${task.effort || ""}`.trim() : "-");

// The row's model column for a remote marker: "<usual model label> (<where>)".
export function remoteModelLabel(remote, labelOf = defaultModelLabel) {
  if (!remote?.where) return "-";
  if (!remote.model) return `${remote.agent || "-"} (${remote.where})`;
  const effort = remote.effort && !remote.model.endsWith(`-${remote.effort}`) ? remote.effort : null;
  return `${labelOf({ model: remote.model, effort })} (${remote.where})`;
}

function inferAgent(remote) {
  if (remote.agent) return remote.agent;
  if (remote.model?.startsWith("claude-")) return "claude";
  if (remote.model?.startsWith("gpt-")) return "codex";
  if (remote.model?.startsWith("gemini-")) return "gemini";
  return null;
}

// Price a remote marker's token counts with the local price table, or null when unpriceable.
export function remoteCost(remote, table = prices()) {
  if (!remote || (typeof remote.tokensIn !== "number" && typeof remote.tokensOut !== "number")) return null;
  const agent = inferAgent(remote);
  if (!agent || !remote.model) return null;
  let model = remote.model;
  if (!priceOf(model, table) && remote.effort && model.endsWith(`-${remote.effort}`)) {
    const stripped = model.slice(0, -(remote.effort.length + 1));
    if (priceOf(stripped, table)) model = stripped;
  }
  const tokens = { input: remote.tokensIn || 0, cached: remote.cachedIn || 0, output: remote.tokensOut || 0 };
  return attemptCost(agent, { model, tokens }, model, table);
}

// The row's NOW / activity text for a remote marker: "<where> · <activity>".
export function remoteNow(remote) {
  if (!remote?.where) return null;
  const text = remote.activity || remote.state || "";
  if (!text) return null;
  const prefix = `${remote.where} · `;
  return shortText(text.startsWith(prefix) ? text : `${prefix}${text}`, 300);
}

// Inverse of formatElapsed() (format.mjs): "45s", "1m05s", "2h10m", "3d4h", "2mo5d", "1y2mo" -> ms.
export function parseElapsed(text) {
  const s = String(text ?? "").trim();
  let m;
  if ((m = /^(\d+)s$/.exec(s))) return Number(m[1]) * 1000;
  if ((m = /^(\d+)m(\d+)s$/.exec(s))) return (Number(m[1]) * 60 + Number(m[2])) * 1000;
  if ((m = /^(\d+)h(\d+)m$/.exec(s))) return (Number(m[1]) * 3600 + Number(m[2]) * 60) * 1000;
  if ((m = /^(\d+)d(\d+)h$/.exec(s))) return (Number(m[1]) * 86400 + Number(m[2]) * 3600) * 1000;
  if ((m = /^(\d+)mo(\d+)d$/.exec(s))) return (Number(m[1]) * 30 + Number(m[2])) * 86400 * 1000;
  if ((m = /^(\d+)y(\d+)mo$/.exec(s))) return (Number(m[1]) * 365 + Number(m[2]) * 30) * 86400 * 1000;
  return null;
}
