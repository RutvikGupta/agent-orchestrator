// Claude transcript parsing: the relay's `--output-format stream-json` events and Claude Code's
// own session and sub-agent transcripts share one shape, folded into a summary (see events.mjs).

import { relPath, shortText } from "./format.mjs";
import { lastReportBlock } from "./briefs.mjs";
import { claudeLimits } from "./limits.mjs";

export function claudeTool(name, input, cwd, width = 60) {
  if (name === "Bash") return `$ ${width ? shortText(input.command, width) : input.command}`;
  if (input.file_path) return `${name} ${relPath(input.file_path, cwd)}`;
  if (input.pattern) return `${name} ${shortText(input.pattern, 40)}`;
  return name;
}

export function toolInputSummary(input) {
  if (typeof input === "string") return shortText(input, 240);
  if (!input || typeof input !== "object") return "";
  for (const key of ["command", "file_path", "path", "notebook_path", "url", "pattern", "query"]) {
    if (typeof input[key] === "string" && input[key].trim()) return shortText(input[key], 240);
  }
  if (!Object.keys(input).length) return "";
  try {
    return shortText(JSON.stringify(input), 240);
  } catch {
    return "";
  }
}

export function normalizeDenial(entry) {
  if (!entry || typeof entry !== "object") return null;
  const tool = (typeof entry.tool === "string" && entry.tool)
    || (typeof entry.tool_name === "string" && entry.tool_name)
    || "unknown";
  const toolUseId = (typeof entry.toolUseId === "string" && entry.toolUseId)
    || (typeof entry.tool_use_id === "string" && entry.tool_use_id)
    || null;
  const input = (typeof entry.input === "string" && entry.input.trim() ? shortText(entry.input, 240) : "")
    || toolInputSummary(entry.tool_input ?? entry.toolInput);
  const reasonType = (typeof entry.reasonType === "string" && entry.reasonType)
    || (typeof entry.decision_reason_type === "string" && entry.decision_reason_type)
    || null;
  const reason = (typeof entry.reason === "string" && entry.reason.trim() ? shortText(entry.reason, 240) : null)
    || (typeof entry.decision_reason === "string" && entry.decision_reason.trim() ? shortText(entry.decision_reason, 240) : null);
  const message = typeof entry.message === "string" && entry.message.trim() ? shortText(entry.message, 240) : null;
  const unchecked = (typeof entry.unchecked === "string" && entry.unchecked)
    || (typeof entry.auto_mode_unchecked === "string" && entry.auto_mode_unchecked)
    || null;
  return {
    tool,
    ...(toolUseId ? { toolUseId } : {}),
    ...(input ? { input } : {}),
    ...(reasonType ? { reasonType } : {}),
    ...(reason ? { reason } : {}),
    ...(message ? { message } : {}),
    ...(unchecked ? { unchecked } : {}),
  };
}

export function mergeDenials(...lists) {
  const byId = new Map();
  const anon = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const item = normalizeDenial(raw);
      if (!item) continue;
      if (!item.toolUseId) {
        anon.push(item);
        continue;
      }
      const prev = byId.get(item.toolUseId);
      byId.set(item.toolUseId, prev ? {
        tool: item.tool !== "unknown" ? item.tool : prev.tool,
        toolUseId: item.toolUseId,
        ...(item.input || prev.input ? { input: item.input || prev.input } : {}),
        ...(item.reasonType || prev.reasonType ? { reasonType: item.reasonType || prev.reasonType } : {}),
        ...(item.reason || prev.reason ? { reason: item.reason || prev.reason } : {}),
        ...(item.message || prev.message ? { message: item.message || prev.message } : {}),
        ...(item.unchecked || prev.unchecked ? { unchecked: item.unchecked || prev.unchecked } : {}),
      } : item);
    }
  }
  return [...byId.values(), ...anon];
}

export function refusalSummary(denials, isAuto = true) {
  if (!Array.isArray(denials) || !denials.length) return "";
  const lead = isAuto ? "auto mode" : "permissions";
  const head = `${lead} refused ${denials.length} action${denials.length === 1 ? "" : "s"}`;
  const first = denials[0];
  const detail = `${first.tool || "unknown"}${first.input ? ` \`${shortText(first.input, 80)}\`` : ""}`;
  return denials.length === 1 ? `${head}: ${detail}` : `${head} (first: ${detail})`;
}

const UNRESOLVED_REFUSAL_RE = /(?:^\s*(?:blocked|refused|denied|stopped)\s*[:.—-]|\b(?:cannot|can't|couldn't|could not|unable to|failed to)\s+(?:proceed|continue|complete|finish|push|commit|run|edit|write|read|do|perform|carry out|make|apply)\b|\b(?:is|am|remains?|still|was)\s+blocked\b|\bblocked\s+(?:by|on|from)\b|\b(?:i\s+)?stopped\b|\bstopping\s+(?:here|now|because)\b|\bnothing\s+(?:else\s+to\s+do|was\s+(?:pushed|changed|committed|written)|reached)\b|\bdid\s+not\s+(?:proceed|complete|finish|retry|push|commit|work\s+around)\b|\bneeds?\s+(?:explicit\s+)?(?:approval|permission|manual)\b)/i;
const RECOVERED_REFUSAL_RE = /\b(?:successfully|succeeded|worked\s+around|workaround\s+succeeded|(?:all\s+)?tests?\s+pass(?:ed|ing)?|completed\s+the\s+(?:task|work|change|changes|fix|edit)|finished\s+the\s+(?:task|work|change|changes|fix|edit)|pushed\s+(?:the\s+)?(?:correct|new|feature|right)?\s*branch|committed\s+(?:the\s+)?(?:changes|fix))\b/i;
const NEGATED_RECOVERY_RE = /\b(?:not|never|no|cannot|can't|couldn't|could\s+not|unable\s+to|failed\s+to|did\s+not|nothing\s+(?:was\s+)?)\s+(?:successfully|succeeded|completed|finished|pushed|committed|pass(?:ed|ing)?)\b/i;
const BARE_DENIAL_RE = /\b(?:permission\s+)?(?:denied|refused|blocked)\b/i;

function lastMatchEnd(re, text) {
  const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  let end = -1;
  for (const m of text.matchAll(global)) end = m.index + m[0].length;
  return end;
}

function proseIndicatesBlocked(message) {
  const prose = String(message || "").replace(/```[\s\S]*?```/g, " ").trim();
  if (!prose) return true;
  const segments = prose.split(/(?:[.!?\n]+|;\s+)/).map((s) => s.trim()).filter(Boolean);
  let lastSignal = null;
  for (const seg of segments) {
    const unresolvedEnd = lastMatchEnd(UNRESOLVED_REFUSAL_RE, seg);
    const recoveredEnd = NEGATED_RECOVERY_RE.test(seg) ? -1 : lastMatchEnd(RECOVERED_REFUSAL_RE, seg);
    if (unresolvedEnd >= 0 && recoveredEnd >= 0) {
      lastSignal = recoveredEnd > unresolvedEnd ? "recovered" : "unresolved";
    } else if (unresolvedEnd >= 0) {
      lastSignal = "unresolved";
    } else if (recoveredEnd >= 0) {
      lastSignal = "recovered";
    }
  }
  if (lastSignal !== null) return lastSignal === "unresolved";
  return segments.length === 1 && BARE_DENIAL_RE.test(segments[0]);
}

// When Claude auto mode stopped a task dead (a needed action refused, nothing else to do),
// returns the refusal reason string so the task ends as failed rather than completed.
export function autoBlockedReason(task, result, report, denials, message = undefined) {
  const isAuto = Boolean(task?.auto || result?.auto || result?.permissionMode === "auto");
  if (!isAuto) return null;
  const list = Array.isArray(denials) ? denials : mergeDenials(result?.permissionDenials);
  if (result?.terminalReason === "blocking_limit") {
    return refusalSummary(list, true) || "auto mode stopped after repeated permission refusals (blocking_limit)";
  }
  if (!list.length) return null;
  if (report && !report.invalid) {
    return report.outcome === "blocked" ? refusalSummary(list, true) : null;
  }
  const text = message !== undefined ? message : result?.finalMessage;
  return proseIndicatesBlocked(text) ? refusalSummary(list, true) : null;
}

// The text of a Claude Code user line, whether its content is a string or a list of blocks.
function userText(e) {
  const c = e.message?.content;
  if (typeof c === "string") return c;
  return Array.isArray(c) ? c.filter((b) => b.type === "text").map((b) => b.text || "").join("\n") : "";
}

// /model and /effort run inside Claude Code and send nothing to the model, so no reply carries
// the new setting until the next turn. Their output line does: "Set model to `Fable 5.2` and
// saved ..." and "Set effort level to high (saved ...): ...". A model is named for display, so
// its id is built from the family and version; a name with neither leaves the model as it was.
const LOCAL_OUTPUT = "<local-command-stdout>";
function applyLocalCommand(s, text, own = true) {
  const out = text.slice(LOCAL_OUTPUT.length).replace(/\x1b\[[0-9;]*m/g, "");
  const effort = /^Set effort level to ([a-z]+)\b/.exec(out)?.[1];
  if (effort) {
    if (own) { s.ownEffort = effort; s.effort = effort; }
    else if (!s.ownEffort) s.effort = effort;
  }
  const name = /^Set model to `?([^`<\n]+)/.exec(out)?.[1];
  if (!name) return;
  const id = /\bclaude-[a-z0-9.-]*[a-z0-9](?:\[[a-z0-9._-]+\])?/i.exec(name)?.[0];
  const named = /\b(fable|mythos|opus|sonnet|haiku)\s+(\d+)(?:\.(\d+))?/i.exec(name);
  const next = id || (named ? `claude-${named[1].toLowerCase()}-${named[2]}${named[3] ? `-${named[3]}` : ""}` : null);
  if (!next) return;
  // The context-window suffix (`[1m]`) is kept only for a coordinator's launch (ownModel): the
  // model everything else shows and prices is the plain id.
  const plain = next.replace(/\[[^\]]*\]$/, "");
  if (own) { s.ownModel = next; s.model = plain; }
  else if (!s.ownModel) s.model = plain;
}

// Where the relay's session is in its turn, for steering (steer.mjs) and the idle state (runs.mjs).
// `claude -p` ends each turn with a `result` event. While a background command the agent started is
// pending, its process stays alive after that, and the next turn starts with a task notification:
// `turnEnded` holds from a `result` until an event of a next turn arrives, or a new model request.
// Only the session's own events count: a sub-agent's (stream-json marks them with
// parent_tool_use_id, Claude Code's transcripts with isSidechain) neither end nor reopen its turn.
// `openTools` holds every tool call without a result yet, the session's and its sub-agents', as
// "#<id>" -> { name, command, background, sub }, oldest first. When the session's turn ends, its
// own calls are over; a sub-agent's stays, marked `ended`, since a background sub-agent runs on.
// A sub-agent's new calls while that turn is over are background work too.
const OPEN_TOOLS = 32; // a call that never gets a result is dropped once this many are open
export const subagentEvent = (e) => Boolean(e.parent_tool_use_id) || e.isSidechain === true;
// The parent's turn boundary is shared by summaries and the steering command scan. Child events
// never reopen the parent, even when they start a new tool call after the parent's result.
export function claudeTurnEnded(ended, e) {
  if (subagentEvent(e)) return ended;
  if (e.type === "result") return true;
  if (e.type === "assistant" || e.type === "user" || e.type === "api-request" || (e.type === "system" && e.subtype === "task_notification")) return false;
  return ended;
}
function applyTurn(s, e) {
  const sub = subagentEvent(e);
  const content = Array.isArray(e.message?.content) ? e.message.content : [];
  s.openTools ||= {};
  if (e.type === "assistant") {
    for (const b of content) {
      if (b?.type !== "tool_use" || !b.id) continue;
      s.openTools[`#${b.id}`] = { name: b.name || null, command: b.name === "Bash" ? String(b.input?.command ?? "") : null, input: toolInputSummary(b.input), background: Boolean(b.input?.run_in_background), sub, ...(sub && s.turnEnded ? { ended: true } : {}) };
      const ids = Object.keys(s.openTools);
      if (ids.length > OPEN_TOOLS) delete s.openTools[ids[0]];
    }
  } else if (e.type === "user") {
    for (const b of content) if (b?.type === "tool_result" && b.tool_use_id) delete s.openTools[`#${b.tool_use_id}`];
  }
  s.turnEnded = claudeTurnEnded(s.turnEnded, e);
  // A sub-agent that works on after the session's turn ended is background work the session
  // waits on, also between two of its calls, when none is open.
  if (!s.turnEnded) s.childAfterTurn = false;
  else if (sub) s.childAfterTurn = true;
  if (!sub && e.type === "result") {
    s.lastResultLine = s.lines;
    // A background command ending can start another turn. Only a fresh report replaces the
    // previous report and its ordinal, even when the new report has exactly the same text.
    if (lastReportBlock(e.result) !== undefined) {
      s.turnResult = {
        turn: s.lines,
        message: e.result,
        ...(typeof e.terminal_reason === "string" ? { terminalReason: e.terminal_reason } : {}),
      };
    }
    for (const [id, tool] of Object.entries(s.openTools)) {
      if (tool.sub) tool.ended = true;
      else delete s.openTools[id];
    }
  }
}

export function applyClaudeEvent(s, e, cwd) {
  applyTurn(s, e);
  if (e.timestamp && (e.type === "assistant" || (e.type === "user" && !e.isCompactSummary && !e.isVisibleInTranscriptOnly))) s.lastAt = e.timestamp;
  // A command Claude Code runs itself (/model, /effort) is recorded as two user lines: the command,
  // then its output. The command line reads as a prompt, so it opens a turn below, as a command
  // that sends a prompt must. Its output shows that nothing went to the model, so the session
  // goes back to how it was before the command: an idle session stays idle.
  const before = s.beforeCommand;
  s.beforeCommand = null;
  const text = e.type === "user" && typeof e.message?.content === "string" ? e.message.content : "";
  const own = !subagentEvent(e);
  if (own && e.type === "user" && !e.isMeta && !e.isCompactSummary && !e.isVisibleInTranscriptOnly) {
    const input = userText(e).trim();
    if (/^\/(exit|quit)$|^<command-name>\/(exit|quit)<\/command-name>(?:\s|$)/.test(input)) {
      s.sessionExited = true;
      s.busy = false;
      s.ended = true;
      s.turnEnded = true;
      s.interrupted = false;
      return;
    }
  }
  if (text.startsWith(LOCAL_OUTPUT) || text.startsWith("<local-command-stderr>")) {
    if (before) Object.assign(s, before);
    if (text.startsWith(LOCAL_OUTPUT)) applyLocalCommand(s, text, own);
    return;
  }
  if (text.startsWith("<command-name>")) s.beforeCommand = { busy: s.busy, ended: s.ended, interrupted: s.interrupted };
  // The session id, model and effort of the main session come only from its own events: a
  // sub-agent's events name another session/model, while its usage still counts in s.messages.
  if (e.type === "system" && e.subtype === "init") {
    if (own) {
      s.sessionId = e.session_id || s.sessionId;
      if (e.model && e.model !== "<synthetic>") { s.ownModel = e.model; s.model = e.model; }
    } else if (!s.ownModel && e.model && e.model !== "<synthetic>") {
      s.model = e.model;
    }
  } else if (e.type === "assistant" && e.message) {
    const m = e.message;
    const eff = e.perTurnEffort || e.effort || null;
    if (own) {
      if (m.model && m.model !== "<synthetic>") { s.ownModel = m.model; s.model = m.model; }
      if (eff) { s.ownEffort = eff; s.effort = eff; }
    } else {
      if (!s.ownModel && m.model && m.model !== "<synthetic>") s.model = m.model;
      if (!s.ownEffort && eff) s.effort = eff;
    }
    // A message's usage can be recorded more than once while it streams; keep the largest counts.
    if (m.id && m.usage) {
      const prev = s.messages.get(m.id) || {};
      const merged = { ...prev };
      for (const [k, v] of Object.entries(m.usage)) if (typeof v === "number") merged[k] = Math.max(prev[k] || 0, v);
      // Each call is priced at its own model (cost.mjs): a session can change model between calls.
      if (m.model) merged.model = m.model;
      s.messages.set(m.id, merged);
    }
    for (const b of m.content || []) {
      if (b.type === "tool_use" && b.name === "SubagentHandback") {
        s.lastMessage = String(b.input?.message || "").trim() || s.lastMessage; // a sub-agent's final report
        s.activity = "handed back its report";
      } else if (b.type === "tool_use") {
        if (!s.seen.has(b.id)) s.steps += 1;
        s.seen.add(b.id);
        s.activity = claudeTool(b.name, b.input || {}, cwd);
      } else if (b.type === "text" && b.text?.trim()) {
        s.activity = `says: ${shortText(b.text, 50)}`;
        s.lastMessage = b.text.trim();
      } else if (b.type === "thinking") {
        s.activity = "thinking";
      }
    }
    // A sub-agent is done once it replies without calling a tool, or hands its report back.
    const tools = (m.content || []).filter((b) => b.type === "tool_use").map((b) => b.name);
    s.ended = tools.length ? tools.includes("SubagentHandback") : Boolean(m.stop_reason) && m.stop_reason !== "tool_use";
    s.busy = !s.ended;
    if (!s.exact) {
      const t = { input: 0, cached: 0, output: 0 };
      for (const u of s.messages.values()) {
        t.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        t.cached += u.cache_read_input_tokens || 0;
        t.output += u.output_tokens || 0;
      }
      s.tokens = t;
    }
  } else if (e.type === "system" && e.subtype === "permission_denied") {
    const known = e.tool_use_id ? s.openTools?.[`#${e.tool_use_id}`] : null;
    s.permissionDenials = mergeDenials(s.permissionDenials, [{
      tool: e.tool_name || known?.name || "unknown",
      toolUseId: e.tool_use_id || null,
      input: known?.input || (known?.command ? shortText(known.command, 240) : ""),
      reasonType: e.decision_reason_type || null,
      reason: e.decision_reason || null,
      message: e.message || null,
    }]);
  } else if (e.type === "system" && (e.subtype === "turn_duration" || e.subtype === "stop_hook_summary")) {
    s.busy = false; // Claude Code writes these when a turn ends
  } else if (e.type === "api-request" || (e.type === "user" && Array.isArray(e.message?.content) && e.message.content.some((b) => b.type === "tool_result"))) {
    s.busy = true;
  } else if (e.type === "user" && (e.isCompactSummary || e.isVisibleInTranscriptOnly)) {
    // A compaction summary is not a prompt: compacting an idle session leaves it idle.
  } else if (e.type === "user" && userText(e).startsWith("[Request interrupted by user")) {
    s.busy = false; // the user pressed Esc or rejected a tool: the turn ended unfinished
    s.interrupted = true;
  } else if (e.type === "user" && !e.isMeta && (typeof e.message?.content === "string" || e.message?.content?.some?.((b) => b.type === "text"))) {
    if (own) s.sessionExited = false;
    s.ended = false; // a new message resumes the session
    s.interrupted = false;
    s.busy = true;
  } else if (e.type === "result") {
    // A result without usage (the gemini relay's when Antigravity reported none, as after a stop) leaves
    // the count as the messages had it: an estimate, or unknown.
    const u = e.usage;
    if (u) {
      s.tokens = {
        input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
        cached: u.cache_read_input_tokens || 0,
        output: u.output_tokens || 0,
      };
      s.exact = true;
    }
    if (typeof e.total_cost_usd === "number") s.costUsd = e.total_cost_usd;
    if (own) s.sessionId = e.session_id || s.sessionId;
    if (Array.isArray(e.permission_denials) && e.permission_denials.length) {
      s.permissionDenials = mergeDenials(s.permissionDenials, e.permission_denials);
    }
    if (e.is_error) s.error = shortText(e.result || e.subtype);
  } else if (e.type === "rate_limit_event") {
    s.limits = claudeLimits(e.rate_limit_info);
  }
}

// One relay event's part in the shell commands a session ran (events.mjs, commandRuns): each Bash
// call, with its exit code from its result ("Exit code N" on failure), or, for a background
// command, from its task notification. `s` is { runs, byId }.
export function claudeCommandEvent(s, e) {
  if (e.type === "assistant") {
    for (const b of e.message?.content || []) {
      if (b.type !== "tool_use" || b.name !== "Bash" || s.byId.has(b.id)) continue;
      const run = { cmd: String(b.input?.command ?? ""), atMs: Date.parse(e.timestamp || "") || null, exitCode: null, background: Boolean(b.input?.run_in_background) };
      s.byId.set(b.id, run);
      s.runs.push(run);
    }
  } else if (e.type === "user" && Array.isArray(e.message?.content)) {
    for (const b of e.message.content) {
      const run = b.type === "tool_result" ? s.byId.get(b.tool_use_id) : null;
      if (!run) continue;
      const text = Array.isArray(b.content) ? b.content.map((c) => c.text || "").join("\n") : String(b.content ?? "");
      if (b.is_error) {
        const code = /^(?:Error: )?Exit code (\d+)/.exec(text);
        if (code) run.exitCode = Number(code[1]);
        else if (/^(?:Error: )?Permission to use [\s\S]* has been denied/.test(text)) run.denied = true;
      } else if (run.background || e.tool_use_result?.backgroundTaskId) {
        run.background = true; // its exit code comes with its task notification
      } else if (!e.tool_use_result?.interrupted) {
        run.exitCode = 0;
      }
    }
  } else if (e.type === "system" && e.subtype === "permission_denied") {
    const run = s.byId.get(e.tool_use_id);
    if (run) run.denied = true;
  } else if (e.type === "system" && e.subtype === "task_notification") {
    const run = s.byId.get(e.tool_use_id);
    const code = /exit code (\d+)/i.exec(e.summary || "");
    if (run) run.exitCode = code ? Number(code[1]) : e.status === "completed" ? 0 : null;
  }
}

// One relay event's part in stuck detection (events.mjs, addAction): each Bash call with its exit
// code, and each successful Edit, Write, MultiEdit or NotebookEdit. An exit code comes only from the
// first line of an error result ("Exit code N" or "Error: Exit code N"); a successful result exits 0,
// unless it ran in the background or was interrupted. A call its permissions denied never ran.
// `t` is the summary's tracker: start(id, call), finish(id) returning the call, and act(action).
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const DENIED = /^(?:Error: )?Permission to use [\s\S]* has been denied/;
export function claudeActionEvent(e, t) {
  const ms = Date.parse(e.timestamp || "") || null;
  const sub = Boolean(e.parent_tool_use_id);
  if (e.type === "assistant") {
    for (const b of e.message?.content || []) {
      if (b.type !== "tool_use" || !b.id) continue;
      if (b.name === "Bash") t.start(b.id, { command: String(b.input?.command ?? ""), background: Boolean(b.input?.run_in_background), sub });
      else if (EDIT_TOOLS.has(b.name)) t.start(b.id, { edit: true });
    }
  } else if (e.type === "user" && Array.isArray(e.message?.content)) {
    for (const b of e.message.content) {
      const call = b.type === "tool_result" && b.tool_use_id ? t.finish(b.tool_use_id) : null;
      if (!call) continue;
      if (call.edit) {
        if (!b.is_error) t.act({ edit: true, ms });
        continue;
      }
      const text = Array.isArray(b.content) ? b.content.map((c) => c.text || "").join("\n") : String(b.content ?? "");
      if (b.is_error && DENIED.test(text)) continue;
      // A background run has not finished yet, and an interrupted one did not finish.
      const unsettled = !b.is_error && Boolean(call.background || e.tool_use_result?.backgroundTaskId || e.tool_use_result?.interrupted);
      const code = b.is_error ? /^(?:Error: )?Exit code (\d+)\b/.exec(text.split("\n", 1)[0]) : null;
      const exitCode = code ? Number(code[1]) : b.is_error || unsettled ? null : 0;
      t.act({ command: call.command, exitCode, interrupted: unsettled, output: text, sub: call.sub || sub, ms });
    }
  } else if (e.type === "system" && e.subtype === "permission_denied" && e.tool_use_id) {
    t.finish(e.tool_use_id);
  }
}

// Most of a Claude Code transcript is copies of each model request. A line whose first key is its
// type can be judged without parsing it; the rest are parsed. Returns true when a line is done.
const CLAUDE_SKIPPED = new Set(["api-request-blob", "api-request-shape", "file-history-snapshot", "file-history-delta", "mode", "permission-mode", "atis-latch", "last-prompt", "ai-title", "cost-state", "queue-operation", "pr-link"]);
export function claudeLineShortcut(s, line) {
  const type = /^\{"type":"([^"]+)"/.exec(line)?.[1];
  if (type === "api-request") {
    s.busy = true; // the session sent a model request: a turn is open
    // A sub-agent's request leaves the session's own turn as it was (applyTurn).
    if (!/"isSidechain":true|"parent_tool_use_id":"/.test(line)) s.turnEnded = false;
  }
  return type === "api-request" || CLAUDE_SKIPPED.has(type);
}
