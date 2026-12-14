// Remote agent markers (`orch-remote: <JSON>`) printed by a command task that follows an agent
// running on another machine (such as a cloud VM). `command-relay.mjs` saves the newest valid
// marker as `remote.json` in the attempt folder, and `runs.mjs` projects it onto the task's row.

import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { attemptCost, priceOf, prices } from "./cost.mjs";
import { shortText } from "./format.mjs";
import { modelLabel } from "./policy.mjs";

export const REMOTE_FILE = "remote.json";
export const REMOTE_WHERE = /^[A-Za-z0-9-]{1,12}$/;
export const REMOTE_AGENTS = new Set(["claude", "codex", "gemini"]);
export const REMOTE_STATES = new Set(["running", "completed", "failed", "stopped", "timeout"]);
export const REMOTE_EVENT_PREFIX = "orch-remote-event:";
export const REMOTE_EVENTS_MAX_LINES = 500;
export const REMOTE_EVENTS_MAX_BYTES = 1024 * 1024;
export const MAX_REMOTE_EVENT_LINE = 256 * 1024;
export const SOFT_REMOTE_EVENT_BYTES = 64 * 1024;

const MARKER_RE = /^orch-remote:[ \t]+(.+)$/;
const EVENT_RE = /^orch-remote-event:[ \t]+(.+)$/;
const ANSI_SEQ = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-_]|\x9b[0-?]*[ -/]*[@-~]/g;
const CTRL_ALL = /[\x00-\x1f\x7f-\x9f]/g;
const CTRL_KEEP_NL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// Strip ANSI/VT escape sequences and C0/C1/DEL control characters after JSON decoding.
export function stripControlChars(value, { keepNewlines = false } = {}) {
  if (typeof value !== "string") return "";
  return value.replace(ANSI_SEQ, "").replace(keepNewlines ? CTRL_KEEP_NL : CTRL_ALL, "");
}

const oneLine = (value) => (
  typeof value === "string"
    ? stripControlChars(value.replace(/\s+/g, " ")).replace(/\s+/g, " ").trim()
    : ""
);
const nonNeg = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const nonNegInt = (value) => (Number.isInteger(value) && value >= 0 ? value : null);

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

// The row's model column for a remote marker: "<usual model label> (<where>)".
export function remoteModelLabel(remote, labelOf = modelLabel) {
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

// Parse one `orch-remote-event: <JSON>` line into a normalized wrapper, or null if malformed.
export function normalizeRemoteEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.where !== "string" || !REMOTE_WHERE.test(raw.where)) return null;
  if (!raw.event || typeof raw.event !== "object" || Array.isArray(raw.event)) return null;
  const out = { where: raw.where, event: raw.event };
  if (typeof raw.agent === "string" && REMOTE_AGENTS.has(raw.agent)) out.agent = raw.agent;
  const seq = nonNegInt(raw.seq);
  if (seq !== null) out.seq = seq;
  const stream = oneLine(raw.stream);
  if (stream) out.stream = stream.slice(0, 160);
  return out;
}

export function parseRemoteEvent(line) {
  const m = EVENT_RE.exec(String(line ?? ""));
  if (!m) return null;
  try {
    return normalizeRemoteEvent(JSON.parse(m[1].trim()));
  } catch {
    return null;
  }
}

// Shrink overly long string fields inside one JSON event object only when the whole line exceeds
// `maxBytes`, so a huge tool output never stalls mirroring or breaks the relay's line limit.
function trimStrings(value, limit) {
  if (typeof value === "string") return value.length > limit ? `${value.slice(0, limit)} … [truncated]` : value;
  if (Array.isArray(value)) return value.map((item) => trimStrings(item, limit));
  if (value && typeof value === "object") {
    const copy = {};
    for (const [k, v] of Object.entries(value)) copy[k] = trimStrings(v, limit);
    return copy;
  }
  return value;
}

export function fitRemoteEvent(event, maxBytes = SOFT_REMOTE_EVENT_BYTES) {
  if (Buffer.byteLength(JSON.stringify(event), "utf8") <= maxBytes) return event;
  for (const limit of [8192, 2048, 512, 128]) {
    const shrunk = trimStrings(event, limit);
    if (Buffer.byteLength(JSON.stringify(shrunk), "utf8") <= maxBytes) return shrunk;
  }
  return { type: typeof event.type === "string" ? event.type : "event", truncated: true };
}

// Read complete `\n`-terminated lines from an attempt's `events.jsonl` after 0-based line `after`,
// capped at `maxLines` lines and `maxBytes` bytes. Never emits a trailing partial line without `\n`.
export function readEventsAfter(file, after = 0, maxLines = REMOTE_EVENTS_MAX_LINES, maxBytes = REMOTE_EVENTS_MAX_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let lineIndex = 0;
    const out = [];
    let outBytes = 0;
    let stop = false;
    while (!stop) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const parts = (pending + decoder.write(buf.subarray(0, n))).split("\n");
      pending = parts.pop();
      for (const raw of parts) {
        const idx = lineIndex++;
        if (idx < after) continue;
        let line = raw;
        let bytes = Buffer.byteLength(line, "utf8") + 1;
        if (out.length >= maxLines || (out.length > 0 && outBytes + bytes > maxBytes)) {
          stop = true;
          break;
        }
        if (out.length === 0 && bytes > maxBytes) {
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              line = JSON.stringify(fitRemoteEvent(parsed, Math.min(SOFT_REMOTE_EVENT_BYTES, maxBytes - 1)));
              bytes = Buffer.byteLength(line, "utf8") + 1;
            }
          } catch {
            // Keep non-JSON fallback bounded so a single bad line cannot exceed maxBytes.
            line = line.slice(0, Math.max(0, maxBytes - 1));
            bytes = Buffer.byteLength(line, "utf8") + 1;
          }
        }
        out.push(line);
        outBytes += bytes;
        if (out.length >= maxLines || outBytes >= maxBytes) {
          stop = true;
          break;
        }
      }
    }
    return out.length ? `${out.join("\n")}\n` : "";
  } finally {
    fs.closeSync(fd);
  }
}
