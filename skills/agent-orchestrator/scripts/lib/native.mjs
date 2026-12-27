// Native sub-agents: agents that a session started with its host's own tool (Claude Code's Agent
// tool, Codex's spawn_agent, Gemini's invoke_subagent) instead of `orch.mjs start`. They bypass the model policy and
// `--why`, but the views still list them, under the run that their session launched.
//   Claude Code: <config>/projects/<project>/<session>/subagents/agent-*.jsonl plus .meta.json
//   Codex: <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl whose session_meta names the parent
//   thread and has thread_source "subagent" (Codex's automatic approval reviews are skipped).
//   Gemini: a conversation of its own (agyTranscript), named by the result of the parent's call.
// The session that launched a run is read from its own transcript the same way (`mainRow`).

import fs from "node:fs";
import path from "node:path";
import { pidLiveness } from "./addressee.mjs";
import { AGY_BRAIN, CLAUDE_PROJECTS, QUIET_AFTER_MS, TURN_SILENT_MS } from "./config.mjs";
import { decisionsIn } from "./briefs.mjs";
import { codexMeta, codexRolloutFor, codexRolloutsSince, codexThreadStart } from "./codex.mjs";
import { newSummary, summarizeAgy, summarizeEvents, summarizeRollout } from "./events.mjs";
import { firstLine, formatElapsed, slug } from "./format.mjs";
import { DASHBOARD_CALLER, ownershipOf, sessionsEnded } from "./ownership.mjs";
import { listRuns } from "./runs.mjs";
import { fileStat, readJson } from "./util.mjs";
import { claudeSessions, codexThreads } from "./vendor-status.mjs";

// How long a Claude session's transcript must be quiet, after its turn ended, before a busy listing
// is read as a background command rather than a new turn.
const BACKGROUND_QUIET_MS = 15000;

const HOST_TOOLS = { claude: "Claude Code's Agent tool", codex: "Codex's spawn_agent", gemini: "Gemini's invoke_subagent" };

// The row of a sub-agent whose turn was cut off.
const cutOff = (row, how) => ({ ...row, state: "stopped", waiting: false, closed: true, now: row.now ? `${how}; last: ${row.now}` : how });

// `nested`: `parent` names another sub-agent, not the task or session that all of them belong to.
export function nativeRow({ id, agent, parent, nested = false, startedMs, lastMs, running, summary, sessionId, file, description, why }) {
  let status = sessionId && (agent === "claude" ? claudeSessions() : agent === "codex" ? codexThreads() : null)?.get(sessionId);
  // Antigravity lists no live sessions, but its transcript shows a question dialog that is still open.
  if (summary.asking != null) status = { state: "needs-decision", waiting: true };
  // Claude Code lists a session as busy while a command it started in the background runs (a
  // `wait`, a test run), even after its turn ended. Its transcript says the turn ended: the model is
  // idle, so the row is too, once the transcript has been quiet for a moment (a new turn's first
  // event can lag the listing).
  if (agent === "claude" && status?.state === "running" && summary && summary.busy === false && lastMs && Date.now() - lastMs > BACKGROUND_QUIET_MS) {
    status = { ...status, state: "idle" };
  }
  if (status) running = status.state === "running";
  const quietMs = running && lastMs ? Date.now() - lastMs : null;
  const model = status?.model || summary.model || null;
  const decisions = running || (status && !status.waiting) ? null : decisionsIn(summary.lastMessage);
  return {
    id,
    agent,
    native: true,
    parent,
    ...(nested ? { nested } : {}),
    mode: "native",
    state: status?.state || (running ? "running" : decisions ? "needs-decision" : agent === "codex" ? "idle" : "completed"),
    stateSource: !status || summary.asking != null ? "transcript" : agent === "claude" ? "claude-agents" : "codex-app-server",
    waiting: status?.waiting || false,
    attempt: 1,
    elapsed: formatElapsed((running ? Date.now() : lastMs) - startedMs),
    steps: summary.steps,
    tokensIn: summary.tokens.input,
    tokensCached: summary.tokens.cached,
    tokensOut: summary.tokens.output,
    tokensExact: Boolean(summary.exact),
    costUsd: null,
    model,
    tier: null,
    ...(summary.effort === "persistent" ? { persistent: true } : {}),
    modelLabel: model ? `${model.replace(/^(claude|gpt|codex|gemini)-/, "")} ${summary.effort || ""}`.trim() : "-",
    why: why || `started with ${HOST_TOOLS[agent]}, not orch.mjs${description ? `: ${description}` : ""}`,
    session: sessionId,
    quietMs,
    touched: "-",
    now: status?.waiting ? status.waitingFor || "waiting for input" : running ? `${summary.effort === "persistent" ? "persistent · " : ""}${quietMs > QUIET_AFTER_MS ? `quiet ${formatElapsed(quietMs)} · ` : ""}${summary.activity || "starting"}` : decisions ? firstLine(`asks: ${decisions.join(" · ")}`) : firstLine(summary.lastMessage) || summary.activity || "",
    decisions,
    cd: null,
    branch: null,
    outDir: file,
    finalMessage: summary.lastMessage || null,
    startedAt: new Date(startedMs).toISOString(),
    lastActiveMs: lastMs || startedMs,
    closed: !running && !status?.waiting,
    result: null,
  };
}

// Codex threads spawned by thread `rootId`, directly or through other sub-agents. `window`
// limits which direct children count (by start time); their descendants always follow them.
// Codex's automatic approval reviews are summed into one row per parent.
export function codexNativeAgents(rootId, parentLabel, window = [0, Infinity]) {
  const since = Math.min(window[0], codexThreadStart(rootId) || window[0]);
  const metas = codexRolloutsSince(since)
    .map((file) => ({ file, meta: codexMeta(file) }))
    .filter((x) => x.meta?.parent_thread_id && ["subagent", "guardian_review"].includes(x.meta.thread_source));
  const rows = [];
  const walk = (parentId, parent, top) => {
    const kids = metas.filter((x) => x.meta.parent_thread_id === parentId);
    const reviews = { summary: { ...newSummary(), busy: false }, count: 0, startedMs: Infinity, latestStartMs: 0, lastMs: 0, file: null };
    for (const { file, meta } of kids) {
      const startedMs = Date.parse(meta.timestamp);
      if (top && !(startedMs >= window[0] && startedMs < window[1])) continue;
      const stat = fileStat(file);
      if (!stat) continue;
      const summary = summarizeRollout(file);
      const lastMs = stat.mtimeMs;
      const busy = summary.busy && Date.now() - lastMs < TURN_SILENT_MS;
      if (meta.thread_source === "guardian_review") {
        reviews.count += 1;
        reviews.summary.tokens.input += summary.tokens.input;
        reviews.summary.tokens.cached += summary.tokens.cached;
        reviews.summary.tokens.output += summary.tokens.output;
        reviews.summary.steps += summary.steps;
        reviews.summary.exact = true;
        reviews.summary.busy ||= busy;
        reviews.summary.model ||= summary.model;
        reviews.startedMs = Math.min(reviews.startedMs, startedMs);
        reviews.latestStartMs = Math.max(reviews.latestStartMs, startedMs);
        if (lastMs > reviews.lastMs) Object.assign(reviews, { lastMs, file });
        continue;
      }
      const name = path.basename(meta.agent_path || meta.id);
      rows.push(nativeRow({ id: name, agent: "codex", parent, nested: !top, startedMs, lastMs, running: busy, summary, sessionId: meta.id, file, description: meta.agent_nickname ? `nickname ${meta.agent_nickname}` : null }));
      walk(meta.id, name, false);
    }
    if (reviews.count) {
      reviews.summary.activity = `${reviews.count} automatic approval review(s) by Codex`;
      const row = nativeRow({ id: "approval-reviews", agent: "codex", parent, nested: !top, startedMs: reviews.startedMs, lastMs: reviews.lastMs, running: reviews.summary.busy, summary: reviews.summary, sessionId: null, file: reviews.file, why: `Codex started ${reviews.count} session(s) on its own to review approval requests; the transcript is the latest one` });
      rows.push({ ...row, state: reviews.summary.busy ? "running" : "completed", now: reviews.summary.activity, invokedAt: new Date(reviews.latestStartMs).toISOString() });
    }
  };
  walk(rootId, parentLabel, true);
  return rows;
}

// Claude Code sub-agents of session `sessionId` that started inside `window`.
// The folders that hold a session's sub-agent transcripts. Every row of a refresh asks, so the
// answer is kept for a second instead of checking every project folder each time.
const SUBAGENT_DIRS_MS = 1000;
let subagentDirs = { at: 0, root: null, bySession: new Map(), projects: null };
function sessionSubagentDirs(sessionId) {
  if (subagentDirs.root !== CLAUDE_PROJECTS || Date.now() - subagentDirs.at >= SUBAGENT_DIRS_MS) {
    let projects = null;
    try {
      projects = fs.readdirSync(CLAUDE_PROJECTS);
    } catch {}
    subagentDirs = { at: Date.now(), root: CLAUDE_PROJECTS, bySession: new Map(), projects };
  }
  if (!subagentDirs.projects) return [];
  if (!subagentDirs.bySession.has(sessionId)) {
    subagentDirs.bySession.set(sessionId, subagentDirs.projects
      .map((project) => path.join(CLAUDE_PROJECTS, project, sessionId, "subagents"))
      .filter((dir) => fs.existsSync(dir)));
  }
  return subagentDirs.bySession.get(sessionId);
}

export function claudeNativeAgents(sessionId, parentLabel, window = [0, Infinity]) {
  const rows = [];
  for (const dir of sessionSubagentDirs(sessionId)) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // removed since it was found
    }
    for (const n of names.filter((f) => /^agent-.*\.jsonl$/.test(f))) {
      const file = path.join(dir, n);
      const stat = fileStat(file);
      if (!stat) continue;
      const startedMs = stat.birthtimeMs || stat.mtimeMs;
      if (!(startedMs >= window[0] && startedMs < window[1])) continue;
      const meta = readJson(file.replace(/\.jsonl$/, ".meta.json")) || {};
      const summary = summarizeEvents("claude", file, null);
      const agentId = n.replace(/^agent-|\.jsonl$/g, "");
      const id = slug(meta.description || agentId).slice(0, 28);
      // Claude Code only sometimes adds `finished: true` to .meta.json; the transcript's end is reliable.
      const finished = meta.finished === true || Boolean(summary.ended);
      const interrupted = summary.interrupted && !summary.busy;
      const silent = Date.now() - stat.mtimeMs > TURN_SILENT_MS;
      const row = nativeRow({ id, agent: "claude", parent: parentLabel, startedMs, lastMs: stat.mtimeMs, running: !finished && !interrupted && !silent, summary, sessionId: agentId, file, description: meta.description || meta.agentType });
      if (row.stateSource !== "transcript" || finished || !(interrupted || silent)) rows.push(row);
      else rows.push(cutOff(row, interrupted ? "interrupted by the user" : "stopped without finishing"));
    }
  }
  return rows;
}

// A resumed session can move to another project. Recheck hits and retry misses
// after a second so a new transcript can appear without scanning for every run.
const transcripts = new Map();
export function claudeTranscript(sessionId, cwd, projects = CLAUDE_PROJECTS) {
  const key = `${projects}:${sessionId}`;
  const hit = transcripts.get(key);
  if (hit?.file && fileStat(hit.file)) return hit.file;
  if (hit && !hit.file && Date.now() - hit.at < 1000) return null;
  const name = `${sessionId}.jsonl`;
  const guess = cwd && path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, "-"), name);
  let file = guess && fileStat(guess) ? guess : null;
  if (!file) {
    let folders = [];
    try {
      folders = fs.readdirSync(projects);
    } catch {}
    for (const project of folders) {
      const candidate = path.join(projects, project, name);
      if (fileStat(candidate)) {
        file = candidate;
        break;
      }
    }
  }
  transcripts.set(key, { file, at: Date.now() });
  return file;
}

// Where Antigravity writes a conversation's transcript, under its `brain` folder; null for an id that is
// not a UUID, so the path never leaves that conversation's folder.
export const agyTranscript = (id, brain = AGY_BRAIN) =>
  (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? path.join(brain, id, ".system_generated", "logs", "transcript.jsonl") : null);

// Gemini sub-agents of a conversation, directly or through other sub-agents. `window` limits which
// direct children count (by start time); their descendants always follow them. `live` says whether the
// session or task they belong to still runs: once it has ended, nobody can answer their open questions.
export function agyNativeAgents(conversationId, parentLabel, window = [0, Infinity], live = () => true) {
  const rows = [];
  const seen = new Set([conversationId]);
  const taken = new Set();
  const walk = (parentId, parent, top) => {
    const own = agyTranscript(parentId);
    if (!own || !fileStat(own)) return;
    for (const { id: sessionId, role } of summarizeAgy(own).subAgents) {
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      // Sub-agents often share a role. Their order is fixed, so each keeps its number.
      const name = slug(role || sessionId.slice(0, 8)).slice(0, 28);
      let id = name;
      for (let n = 2; taken.has(id); n += 1) id = `${name}-${n}`;
      taken.add(id);
      const file = agyTranscript(sessionId);
      const stat = file && fileStat(file);
      if (!stat) continue;
      const startedMs = stat.birthtimeMs || stat.mtimeMs;
      if (top && !(startedMs >= window[0] && startedMs < window[1])) continue;
      const summary = summarizeAgy(file);
      // An open question may wait for the user for hours.
      const silent = summary.busy && (summary.asking != null ? !live() : Date.now() - stat.mtimeMs > TURN_SILENT_MS);
      const row = nativeRow({ id, agent: "gemini", parent, nested: !top, startedMs, lastMs: stat.mtimeMs, running: summary.busy && !silent, summary, sessionId, file, description: role });
      rows.push(summary.canceled ? cutOff(row, "canceled") : silent ? cutOff(row, "stopped without finishing") : row);
      walk(sessionId, id, false);
    }
  };
  walk(conversationId, parentLabel, true);
  return rows;
}

// By the name of a run's launcher or of a task's agent; Antigravity goes by both of its names.
const NATIVE_AGENTS = { claude: claudeNativeAgents, codex: codexNativeAgents, agy: agyNativeAgents, gemini: agyNativeAgents };

export function mainTranscript(run) {
  const o = run.orchestrator;
  if (!o?.sessionId) return null;
  if (o.agent === "agy") return agyTranscript(o.sessionId);
  if (o.agent === "codex") return codexRolloutFor(o.sessionId, 0);
  if (o.agent !== "claude") return null;
  const projects = o.hostRoot && path.join(o.hostRoot, "projects");
  return (projects && claudeTranscript(o.sessionId, run.repo, projects)) || claudeTranscript(o.sessionId, run.repo);
}

const CLAUDE_MODEL_NAME = /^[A-Za-z0-9._:@/[\]-]+$/;
const CLAUDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultracode"]);

// The model (and effort, when recorded) that the launching main Claude Code session uses now,
// read from its transcript. Used by `start --coordinator` on every new attempt so a model change
// in the main session reaches the coordinator. Model ids outside policy.json are accepted as is.
export function launcherClaudeModel(run) {
  const o = run.orchestrator;
  if (!o || o.agent !== "claude") {
    return { ok: false, reason: `cannot start a coordinator: run ${run.id} was launched by ${o?.agent || "an unknown host"}, not Claude Code` };
  }
  if (!o.sessionId) {
    return { ok: false, reason: `cannot start a coordinator: run ${run.id} has no launching Claude Code session id recorded` };
  }
  const file = mainTranscript(run);
  if (!file) {
    return { ok: false, reason: `cannot read the launching Claude Code session's model: transcript for session ${o.sessionId} was not found` };
  }
  let summary;
  try {
    summary = summarizeEvents("claude", file, run.repo);
  } catch (error) {
    return { ok: false, reason: `cannot read the launching Claude Code session's model from ${file}: ${error.message}` };
  }
  const model = typeof summary.ownModel === "string" && CLAUDE_MODEL_NAME.test(summary.ownModel) ? summary.ownModel : null;
  if (!model) {
    return { ok: false, reason: `cannot read the launching Claude Code session's model from ${file}: no assistant model entry found` };
  }
  const effort = typeof summary.ownEffort === "string" && CLAUDE_EFFORTS.has(summary.ownEffort) ? summary.ownEffort : null;
  return { ok: true, model, effort, file };
}

// The session that launched the run, read from its own transcript: Codex's rollout, Claude Code's
// <projects>/<project>/<session>.jsonl, or Antigravity's (agyTranscript). Its counts cover the whole
// session, not only this run, so they stay out of the run's totals.
export function mainRow(run, liveness = (run) => sessionsEnded(ownershipOf(run, DASHBOARD_CALLER)), showMissing = false) {
  const o = run.orchestrator;
  const file = mainTranscript(run);
  const stat = file && fileStat(file);
  if (!stat && (!showMissing || !o?.sessionId || !["claude", "codex", "agy"].includes(o.agent))) return null;
  const summary = !stat ? newSummary() : o.agent === "codex" ? summarizeRollout(file) : o.agent === "agy" ? summarizeAgy(file) : summarizeEvents("claude", file, run.repo);
  // The hosts mark each turn's start and end; a turn left open but silent for long was cut off
  // (the session was killed mid-turn). A Codex Persistent-mode turn can stay silent for hours.
  const running = Boolean(stat && summary.busy) && (summary.effort === "persistent" || Date.now() - stat.mtimeMs < TURN_SILENT_MS);
  const startedMs = (o.agent === "codex" && codexThreadStart(o.sessionId)) || stat?.birthtimeMs || stat?.mtimeMs || Date.parse(run.createdAt);
  // Claude Code also writes bookkeeping lines (costs, titles) to an idle session; its last message dates it.
  const lastMs = stat ? Math.min(Date.parse(summary.lastAt) || stat.mtimeMs, stat.mtimeMs) : startedMs;
  const row = nativeRow({ id: "main", agent: o.agent, parent: null, startedMs, lastMs, running, summary, sessionId: o.sessionId, file: stat ? file : null, why: "the session that launched this run; its counts cover the whole session" });
  // A missing recorded PID is a cheap first check. The shared host view also finds resumes.
  // Antigravity keeps no list of live sessions, so there a session counts as ended unless a process
  // says that it resumed it; one resumed from the menu records its new PID with its first command on
  // the run.
  const lives = () => liveness(run, o).state;
  const ended = pidLiveness(run, o).state === "ended" && (o.agent === "agy" ? lives() !== "alive" : lives() === "ended");
  const state = ended ? "ended" : summary.sessionExited ? "idle"
    : row.stateSource === "transcript" && !row.waiting ? running ? "running" : "idle"
    : row.state === "completed" ? "idle" : row.state;
  return { ...row, native: false, main: true, mode: "main", state, closed: false,
    ...(!stat ? { now: "transcript not found" } : ended || summary.sessionExited ? { quietMs: null, waiting: false, elapsed: formatElapsed(lastMs - startedMs), now: firstLine(summary.lastMessage) || summary.activity || "" } : {}) };
}

// Every native sub-agent of the session that launched this run, shown once: each belongs to the
// session's latest run created before it started, and the session's first run also takes those
// started earlier. Native sub-agents of the run's own tasks follow those tasks.
// `runs` is the list of every run when the caller already has it: the dashboard asks for each
// run on the board, and reading every run record each time cost most of a refresh.
export function listNative(run, tasks, runs = null) {
  const rows = [];
  const o = run.orchestrator;
  if (o?.sessionId && NATIVE_AGENTS[o.agent]) {
    const sessionRuns = (runs || listRuns())
      .filter((r) => r.orchestrator?.sessionId === o.sessionId)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const i = sessionRuns.findIndex((r) => r.id === run.id);
    const window = [i <= 0 ? 0 : Date.parse(run.createdAt), i >= 0 && i + 1 < sessionRuns.length ? Date.parse(sessionRuns[i + 1].createdAt) : Infinity];
    rows.push(...NATIVE_AGENTS[o.agent](o.sessionId, "orchestrator", window, () => mainRow(run)?.state !== "ended"));
  }
  for (const t of tasks) {
    if (t.session && !t.native && NATIVE_AGENTS[t.agent]) rows.push(...NATIVE_AGENTS[t.agent](t.session, t.id, undefined, () => t.state === "running"));
  }
  return rows;
}
