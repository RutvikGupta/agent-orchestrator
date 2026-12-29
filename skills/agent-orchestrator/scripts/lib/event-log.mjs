// A session's event log for the dashboard's detail panel: each relay event, or each line of a
// host's transcript, as a { kind, text } entry.

import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { claudeTool, subagentEvent } from "./claude.mjs";
import { agyTool, eventShape } from "./events.mjs";
import { REPLY_PREFIX, isShared, readInbox, readReplies, senderName } from "./inbox.mjs";
import { compact, formatElapsed, relPath, shortText, unwrapShell } from "./format.mjs";
import { REMOTE_WHERE, readRemote } from "./remote.mjs";
import { attemptAgent, taskDir } from "./runs.mjs";
import { tailText } from "./util.mjs";

// Codex's events have their own shape; Claude's, Gemini's (the antigravity-delegate relay writes Claude's
// shape) and a command task's take the stream-json branch below (eventShape).
function eventText(agent, e, cwd) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  if (eventShape(agent) === "codex") {
    if (e.type === "thread.started") return ["session", `started thread ${e.thread_id}`];
    if (e.type === "turn.completed") {
      const u = e.usage || {};
      return ["usage", `turn done · ${compact(u.input_tokens)} in (${compact(u.cached_input_tokens)} cached) / ${compact(u.output_tokens)} out`];
    }
    if (e.type === "turn.failed" || e.type === "error") return ["error", e.error?.message || e.message || "error"];
    if (e.type === "item.started" && e.item?.type === "command_execution") return ["tool", `$ ${unwrapShell(e.item.command)}`];
    if (e.type !== "item.completed" || !e.item || typeof e.item !== "object") return null;
    const it = e.item;
    if (it.type === "command_execution") {
      const out = String(it.aggregated_output ?? "").trim();
      return out || it.exit_code ? ["output", `${out}${it.exit_code ? `${out ? "\n" : ""}(exit ${it.exit_code})` : ""}`] : null;
    }
    if (it.type === "file_change") return ["edit", (Array.isArray(it.changes) ? it.changes : []).filter((c) => c && typeof c === "object").map((c) => `${c.kind || "change"} ${relPath(c.path, cwd)}`).join(", ")];
    if (it.type === "agent_message") return ["says", it.text || ""];
    if (it.type === "reasoning") return ["thinking", it.text || ""];
    if (it.type === "web_search") return ["tool", `search ${it.query || ""}`];
    if (it.type === "mcp_tool_call") return ["tool", `${it.server}.${it.tool}`];
    if (it.type === "todo_list") return ["plan", (Array.isArray(it.items) ? it.items : []).filter((i) => i && typeof i === "object").map((i) => `${i.completed ? "✓" : "·"} ${i.text}`).join("  ")];
    if (it.type === "error") return ["error", it.message || ""];
    return null;
  }
  if (e.type === "system" && e.subtype === "init") return ["session", `started ${e.session_id} · ${e.model}`];
  if (e.type === "result") {
    return ["usage", `done: ${e.subtype} · ${e.num_turns ?? "?"} turns`];
  }
  if (e.type === "assistant" && Array.isArray(e.message?.content)) {
    const parts = [];
    for (const b of e.message.content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "tool_use") parts.push(["tool", claudeTool(b.name, b.input && typeof b.input === "object" ? b.input : {}, cwd, 0)]);
      else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) parts.push(["says", b.text]);
      else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) parts.push(["thinking", b.thinking]);
    }
    return parts.length ? parts : null;
  }
  if (e.type === "user" && typeof e.message?.content === "string") return e.isMeta ? null : ["user", e.message.content];
  if (e.type === "user" && Array.isArray(e.message?.content)) {
    const r = e.message.content.find((b) => b?.type === "tool_result");
    if (!r) {
      const text = e.isMeta ? "" : e.message.content.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("\n").trim();
      return text ? ["user", text] : null;
    }
    const body = Array.isArray(r.content) ? r.content.map((c) => c?.text || "").join(" ") : String(r.content ?? "");
    return [r.is_error ? "error" : "output", body];
  }
  return null;
}

// One line of a Codex rollout as a log entry. Commands, messages, and edits come from Codex's
// completed items; tool output comes from the model-facing tool results.
function codexRolloutText(e, cwd) {
  const p = e.payload || {};
  const joined = (parts) =>
    `${(parts || []).map((c) => c.text || "").join("\n").trim()}${(parts || []).some((c) => c.type === "encrypted_content") ? " (encrypted)" : ""}`;
  // Codex encrypts message payloads between its agents; show that rather than the ciphertext.
  const args = (raw) => {
    try {
      return JSON.stringify(JSON.parse(raw), (k, v) => (typeof v === "string" && /^gAAAAA[\w-]{40,}/.test(v) ? "(encrypted)" : v));
    } catch {
      return String(raw ?? "");
    }
  };
  if (e.type === "event_msg" && p.type === "item_completed" && p.item) {
    const it = p.item;
    if (it.type === "UserMessage") return ["user", joined(it.content)];
    if (it.type === "AgentMessage") return ["says", joined(it.content)];
    if (it.type === "Reasoning") return it.summary_text?.length ? ["thinking", it.summary_text.join("\n")] : null;
    if (it.type === "CommandExecution") {
      const command = Array.isArray(it.command) ? it.command[it.command.length - 1] : it.command;
      return ["tool", `$ ${unwrapShell(command)}${it.exit_code != null ? `  → exit ${it.exit_code}` : ""}`];
    }
    if (it.type === "FileChange") return ["edit", Object.entries(it.changes || {}).map(([f, c]) => `${c.type || "change"} ${relPath(f, cwd)}`).join(", ")];
    if (it.type === "McpToolCall") return ["tool", `${it.server}.${it.tool} ${shortText(args(JSON.stringify(it.arguments || {})), 200)}`];
    if (it.type === "Extension") return ["tool", `${it.kind} ${it.query || ""}`];
    if (it.type === "SubAgentActivity") return ["session", `sub-agent ${it.agent_path || it.agent_thread_id || ""} ${it.kind || ""}`];
    if (it.type === "ContextCompaction") return ["session", "context compacted"];
    return null;
  }
  if (e.type === "event_msg") {
    if (p.type === "task_complete") return ["usage", `turn done${p.duration_ms ? ` in ${formatElapsed(p.duration_ms)}` : ""}`];
    if (p.type === "turn_aborted") return ["error", `turn aborted${p.reason ? `: ${p.reason}` : ""}`];
    if (p.type === "error" || p.type === "stream_error") return ["error", p.message || "error"];
    return null;
  }
  if (e.type !== "response_item") return null;
  if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
    let text = (Array.isArray(p.output) ? p.output.map((c) => c.text || "").join("") : String(p.output ?? ""))
      .replace(/^Script completed\nWall time [^\n]*\nOutput:\n/, "")
      .trim();
    // A command's result arrives as JSON: {"output": ..., "exit_code": ...}.
    try {
      const r = JSON.parse(text);
      if (typeof r?.output === "string") text = `${r.output.trim()}${r.exit_code ? `\n(exit ${r.exit_code})` : ""}`;
    } catch {}
    return text ? ["output", text] : null;
  }
  // `wait` only polls a running command; its output still shows.
  if (p.type === "function_call" && p.name !== "wait") return ["tool", `${p.name} ${shortText(args(p.arguments), 200)}`];
  if (p.type === "agent_message") return ["message", `${p.author} → ${p.recipient}: ${joined(p.content)}`];
  return null;
}

// One step of an Antigravity transcript as log entries.
function agyText(e) {
  const text = String(e.content ?? "");
  if (e.type === "USER_INPUT") return ["user", /<USER_REQUEST>\s*([\s\S]*?)\s*(?:<\/USER_REQUEST>|$)/.exec(text)?.[1] ?? text];
  if (e.type === "GENERIC") return [e.status === "ERROR" ? "error" : "output", text.replace(/^Created At:.*\n(?:Completed At:.*\n)?/, "")];
  if (e.type === "ERROR_MESSAGE") return ["error", e.error || text];
  if (e.type === "CHECKPOINT") return ["session", "context compacted"];
  if (e.type === "SYSTEM_MESSAGE") {
    // Agents message each other this way: a sub-agent's brief, and its report. The host's own notices stay out.
    const head = /^\[Message\] timestamp=\S+ sender=[0-9a-f-]{36} priority=\S+ content=/m.exec(text);
    const end = text.lastIndexOf("</SYSTEM_MESSAGE>");
    const from = head && head.index + head[0].length;
    return head ? ["message", text.slice(from, end < from ? undefined : end).trim()] : null;
  }
  if (e.type !== "PLANNER_RESPONSE") return null;
  return [["thinking", e.thinking ?? ""], ["says", text], ...(e.tool_calls || []).map((call) => ["tool", agyTool(call, 0)]),
    ...(e.status === "CANCELED" ? [["error", "turn canceled"]] : [])];
}

// Log of a session that orch.mjs did not start, read from its host's transcript. A Codex
// sub-agent's rollout opens with a copy of its parent's history; Codex ids are time-ordered
// (UUIDv7), so turns older than the thread itself belong to that copy and are skipped.
export function transcriptLog(file, codex, limit, agy = false) {
  const text = tailText(file);
  if (text == null) return [];
  const own = codex ? /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(file)?.[1] : null;
  let turn = null;
  let cwd = null;
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    let r;
    try {
      if (codex) {
        const p = e.payload || {};
        turn = p.turn_id || p.internal_chat_message_metadata_passthrough?.turn_id || turn;
        if (e.type === "turn_context" && p.cwd) cwd = p.cwd;
        if (!turn || (own && turn < own)) continue;
        r = codexRolloutText(e, cwd);
      } else if (agy) {
        r = agyText(e);
      } else {
        r = eventText("claude", e, e.cwd || null);
      }
    } catch {
      continue;
    }
    if (!r) continue;
    for (const [kind, body] of Array.isArray(r[0]) ? r : [r]) if (String(body).trim()) out.push({ kind, text: String(body).slice(0, 4000) });
  }
  return out.slice(-limit);
}

// Keep a byte offset and any unfinished line for each recent real path. A file replacement
// or truncation invalidates the cached prompts and the partially decoded UTF-8.
const PROMPT_KEEP = 500;
const PROMPT_CHARS = 4000;
const PROMPT_CHUNK = 1 << 20;
const PROMPT_FILES = 32;
const promptCache = new Map();

// User entries Claude Code writes that the user did not type: notices of finished background
// work, local command records, injected reminders, and the mark of an interrupted turn.
const NOT_TYPED = ["<task-notification>", "<local-command-", "<command-", "<system-reminder>", "<bash-stdout>", "<bash-stderr>", "[Request interrupted by user"];

const capped = (text) => {
  if (text.length <= PROMPT_CHARS) return text;
  const cut = text.slice(0, PROMPT_CHARS);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut; // never end on half a surrogate pair
};

// One transcript line as a prompt, or null when it is not one the user typed.
function promptOf(e) {
  if (e?.type !== "user" || e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly || subagentEvent(e)) return null;
  const c = e.message?.content;
  let blocks;
  if (typeof c === "string") blocks = [c];
  else if (Array.isArray(c) && !c.some((b) => b?.type === "tool_result")) blocks = c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text);
  else return null;
  const text = blocks.filter((block) => {
    const text = block.trimStart();
    return text && !NOT_TYPED.some((prefix) => text.startsWith(prefix));
  }).join("\n");
  return text ? { time: typeof e.timestamp === "string" ? e.timestamp : null, text: capped(text) } : null;
}

function addPrompt(entry, line) {
  // Most lines are model requests. When the first key identifies the type, skip non-user lines.
  const type = /^\{"type":"([^"]+)"/.exec(line)?.[1];
  if (type && type !== "user") return;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return; // not JSON: skip it, the rest of the file still reads
  }
  const prompt = promptOf(e);
  if (!prompt) return;
  entry.prompts.push(prompt);
  if (entry.prompts.length > PROMPT_KEEP) entry.prompts.shift();
}

function readPrompts(entry, file) {
  const fd = fs.openSync(file, "r");
  try {
    const { dev, ino, size } = fs.fstatSync(fd);
    if (dev !== entry.dev || ino !== entry.ino || size < entry.offset) {
      Object.assign(entry, { dev, ino, offset: 0, rest: "", decoder: new StringDecoder("utf8"), prompts: [] });
    }
    if (size === entry.offset) return;
    const chunk = Buffer.allocUnsafe(Math.min(PROMPT_CHUNK, size - entry.offset));
    while (entry.offset < size) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - entry.offset), entry.offset);
      if (n === 0) break;
      entry.offset += n;
      const lines = (entry.rest + entry.decoder.write(chunk.subarray(0, n))).split("\n");
      entry.rest = lines.pop();
      for (const line of lines) if (line) addPrompt(entry, line);
    }
  } finally {
    fs.closeSync(fd);
  }
}

// The dashboard route passes an already-resolved path. The user turns of Codex and Antigravity are in
// their events.
export function transcriptPrompts(file, inEvents) {
  if (inEvents) return [];
  const entry = promptCache.get(file) || { prompts: [] };
  promptCache.delete(file);
  try {
    readPrompts(entry, file);
  } catch {
    // Use the last successful read if the file vanished or could not be read.
  }
  promptCache.set(file, entry);
  if (promptCache.size > PROMPT_FILES) promptCache.delete(promptCache.keys().next().value);
  return entry.prompts;
}

const CODEX_EVENT_TYPES = new Set(["thread.started", "turn.completed", "turn.failed", "item.started", "item.completed"]);

export function eventLog(run, task, attempt, limit) {
  const attemptDir = path.join(taskDir(run, task.id), `attempt-${attempt}`);
  const file = path.join(attemptDir, "events.jsonl");
  const text = tailText(file);
  const baseAgent = attemptAgent(task, attempt);
  const remoteMarker = baseAgent === "command" ? readRemote(attemptDir) : null;
  // Messages to the agent go in the log at the size it had when each was sent, and again where the
  // agent read it: the stream itself never records them.
  const marks = [];
  for (const m of readInbox(taskDir(run, task.id))) {
    if ((m.attempt || 1) !== attempt) continue;
    const shared = isShared(m);
    const who = m.from === "user" ? "You" : shared ? `Note shared by ${senderName(run, m)}` : "Orchestrator";
    const said = String(m.body ?? m.text);
    const images = m.images?.length ? `\n(${m.images.length === 1 ? "1 image" : `${m.images.length} images`} attached)` : "";
    if (Number.isInteger(m.logOffset)) marks.push({ at: m.logOffset, order: 0, kind: "sent", text: `${who}: ${said}${images}`.slice(0, 4000) });
    if (Number.isInteger(m.readOffset)) marks.push({ at: m.readOffset, order: 1, kind: "received", text: `The agent received ${m.from === "user" ? "your message" : shared ? "a shared note" : "the orchestrator's message"}: ${shortText(said, 160)}` });
  }
  for (const r of readReplies(taskDir(run, task.id))) {
    if ((r.attempt || 1) === attempt && Number.isInteger(r.logOffset)) marks.push({ at: r.logOffset, order: 2, kind: "reply", text: r.text.slice(0, 4000) });
  }
  marks.sort((a, b) => a.at - b.at || a.order - b.order);
  if (text == null && !marks.length) return [];
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {}
  // tailText starts at a line boundary; count bytes from the end to find each line's offset.
  let offset = size - Buffer.byteLength(text || "", "utf8");
  const out = [];
  const flush = (upTo) => {
    while (marks.length && marks[0].at <= upTo) {
      const { kind, text: body } = marks.shift();
      out.push({ kind, text: body });
    }
  };
  for (const line of (text || "").split("\n")) {
    flush(offset);
    offset += Buffer.byteLength(line, "utf8") + 1;
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const remoteMeta = e?.orch_remote && typeof e.orch_remote === "object" ? e.orch_remote : null;
    const remoteWhere = typeof remoteMeta?.where === "string" && REMOTE_WHERE.test(remoteMeta.where) ? remoteMeta.where : null;
    const lineAgent = remoteMeta?.agent
      || (remoteWhere ? remoteMarker?.agent : null)
      || (remoteWhere && CODEX_EVENT_TYPES.has(e?.type) ? "codex" : null)
      || baseAgent;
    let r;
    try {
      r = eventText(lineAgent, e, task.cd);
    } catch {
      continue;
    }
    if (!r) continue;
    for (const [kind, body] of Array.isArray(r[0]) ? r : [r]) {
      const said = String(body);
      // An agent without a shell answers the user in a message that starts with REPLY_PREFIX.
      const entry = kind === "says" && said.trimStart().startsWith(REPLY_PREFIX)
        ? { kind: "reply", text: said.trimStart().slice(REPLY_PREFIX.length).trim().slice(0, 4000) }
        : { kind, text: said.slice(0, 4000) };
      if (remoteWhere) entry.remote = remoteWhere;
      out.push(entry);
    }
  }
  flush(Infinity);
  return out.slice(-limit);
}
