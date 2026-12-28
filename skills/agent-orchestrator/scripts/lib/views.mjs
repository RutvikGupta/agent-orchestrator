// Views of a run's sessions shared by `status`, `wait`, `watch`, `runs`, and the dashboard: totals,
// status rows and text, and the session tree.

import path from "node:path";
import { refusalSummary } from "./claude.mjs";
import { billingLine } from "./api-billing.mjs";
import { CLI_PATH } from "./config.mjs";
import { compact, formatElapsed, shortText, table } from "./format.mjs";
import { listNative, mainRow } from "./native.mjs";
import { noticeText, ownershipOf, readOnlyMark, unseenNotices } from "./ownership.mjs";
import { reviveParked } from "./park.mjs";
import { scoresLabel, sharedModelEffort } from "./policy.mjs";
import { listRuns, listTasks, liveHandoverCoordinator, shownName } from "./runs.mjs";

export function totals(tasks) {
  const t = { running: 0, finished: 0, tokensIn: 0, tokensOut: 0, costUsd: null, exact: true };
  for (const task of tasks) {
    if (task.state === "running") t.running += 1;
    else if (!["prepared", "closed"].includes(task.state)) t.finished += 1;
    t.tokensIn += task.tokensIn;
    t.tokensOut += task.tokensOut;
    if (typeof task.costUsd === "number" && Number.isFinite(task.costUsd)) t.costUsd = (t.costUsd || 0) + task.costUsd;
    if (!task.tokensExact) t.exact = false;
  }
  return t;
}

export function totalsText(t) {
  const approx = t.exact ? "" : "~";
  return `${t.running} running · ${t.finished} finished · ${approx}${compact(t.tokensIn)} in / ${approx}${compact(t.tokensOut)} out`;
}

// A closed session shows its outcome; a sub-agent that went idle and was closed has completed. A
// parked task (park.mjs) runs as far as `wait` can tell, and shows as parked.
function stateLabel(t) {
  return t.phase === "parked" ? "parked" : t.closed && t.state === "idle" ? "completed" : t.state;
}

// "(2 attempts, 1 rework round)": the attempts, and the review rounds that asked for changes.
function attemptsLabel(t) {
  const reworks = (t.reviewRounds || []).filter((r) => r.verdict === "changes").length;
  const parts = [t.attempt > 1 ? `${t.attempt} attempts` : null, reworks ? `${reworks} rework round${reworks === 1 ? "" : "s"}` : null].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

function statusRows(tasks) {
  return tasks.map((t) => ({
    // A named task shows its name in place of its id (`rename`).
    id: t.native && t.parent !== "orchestrator" ? `${t.parent}/${t.id}` : shownName(t),
    agent: t.coordinator ? "coordinator" : t.agent,
    model: t.modelLabel !== "-" && t.tier && sharedModelEffort(t.agent, t.model, t.effort) ? `${t.modelLabel} (${t.tier})` : t.modelLabel,
    mode: t.mode,
    state: `${stateLabel(t)}${attemptsLabel(t)}`,
    elapsed: t.elapsed,
    steps: t.steps,
    tokens: t.tokensIn || t.tokensOut ? `${t.tokensExact ? "" : "~"}${compact(t.tokensIn)}/${compact(t.tokensOut)}` : noTokens(t),
    now: shortText(`${unreadMarker(t)}${refusalMarker(t)}${stuckMarker(t)}${heldMarker(t)}${t.now ?? ""}`, 70),
  }));
}

// "auto refused 2 · " before a task's activity when permission refusals occurred (unless `now`
// already leads with the refusal summary).
function refusalMarker(t) {
  const n = t.permissionDenials?.length || 0;
  if (!n) return "";
  const auto = t.auto || t.result?.permissionMode === "auto";
  const summary = refusalSummary(t.permissionDenials, auto);
  if (t.now === summary || t.now === `reported · ${summary}`) return "";
  return `${auto ? "auto refused" : "refused"} ${n} · `;
}

// A running Gemini task can still be waiting for its first step count.
function noTokens(t) {
  return t.state === "running" && t.agent === "gemini" ? "pending" : "-";
}

// "stuck: `npm test` failed 3× · " before a stuck task's activity; empty otherwise.
function stuckMarker(t) {
  return t.stuck ? `stuck: \`${shortText(t.stuck.command, 30)}\` failed ${t.stuck.failures}× · ` : "";
}

// "unread msg 12m05s · " (or "unread 2 msgs 12m05s · ") when a running task has a message unread
// past AGENT_ORCH_UNREAD_MINUTES; empty otherwise.
function unreadMarker(t) {
  if (t.inbox?.delivery?.how === "unconfirmed") return `${t.inbox.delivery.text} · `;
  if (!t.unreadWaiting) return "";
  const { count, ms } = t.unreadWaiting;
  return count > 1 ? `unread ${count} msgs ${formatElapsed(ms)} · ` : `unread msg ${formatElapsed(ms)} · `;
}

// "held 47m00s · " before a held write task's activity; empty otherwise.
function heldMarker(t) {
  return t.held ? `held ${formatElapsed(t.held.ms)} · ` : "";
}

// `notices` are the owner's unseen notices (ownership.mjs) that `wait` already read; by default
// they are read here.
export function statusText(run, tasks, notices = unseenNotices(run)) {
  const native = listNative(run, tasks);
  const main = mainRow(run);
  const names = new Map(tasks.filter((t) => t.name).map((t) => [t.id, t.name]));
  const changed = notices.map((n) => `${names.get(n.task) || n.task || "run"}: ${noticeText(n)}`);
  const own = ownershipOf(run);
  if (!tasks.length && !native.length) return [`run ${run.id}: no tasks yet${readOnlyMark(own)}`, ...changed].join("\n");
  // A parked task whose watcher is not running (after a reboot, say) gets a new one, and is reported.
  // Only for the owner: anyone else's `status` changes nothing.
  const revived = own.mine ? reviveParked(run, tasks) : [];
  const cols = ["id", "agent", "model", "mode", "state", "elapsed", "steps", "tokens", "now"];
  return [
    `run ${run.id}${orchestratorLabel(run)}${handoverLabel(run, tasks)}${readOnlyMark(own)}`,
    ...(main ? [`main session (whole session, not in the totals): ${main.modelLabel} · ${paint(main.state, main.state, process.stdout.isTTY && main.state === "ended")} · tokens ${main.tokensExact ? "" : "~"}${compact(main.tokensIn)}/${compact(main.tokensOut)} · ${shortText(main.now, 70)}`] : []),
    tasks.length ? table(statusRows(tasks), cols) : "(no orch.mjs tasks)",
    ...(native.length ? ["native sub-agents (started with the host's own tool, not orch.mjs):", table(statusRows(native), cols)] : []),
    `total: ${totalsText(totals([...tasks, ...native]))}`,
    ...revived.map((r) => (r.adopted
      ? `${names.get(r.id) || r.id}: a resume died after starting its relay (pid ${r.pid}), which still runs; recorded it as attempt ${r.adopted}`
      : `${names.get(r.id) || r.id}: parked, and its watcher was not running; started a new one (pid ${r.pid})`)),
    ...nestedLines(run, names),
    ...whyLines(tasks),
    ...acceptedOverrideLines(tasks),
    ...tasks.filter((t) => t.state !== "closed").flatMap((t) => [
      `  ${shownName(t)}: ${t.failureCount || 0} counted failures; attempts: ${(t.attempts || []).slice().reverse().map((a) => `${a.n} ${a.agent} ${t.coordinator ? `coordinator${a.model ? ` ${a.model}` : ""}` : a.tier || "no tier"}${a.billing === "api" ? " (API billing)" : ""}`).join(", ") || "none"}`,
      ...(billingLine(t) ? [`  ${shownName(t)}: ${billingLine(t)}`] : []),
      ...(t.safeguard ? [`  ${shownName(t)}: ${t.safeguard.text}`] : []),
    ]),
    ...(changed.length ? ["changed by someone other than you, the owner:", ...changed.map((line) => `  ${line}`)] : []),
  ].join("\n");
}

// Runs that this run's tasks started in turn, and those taken over from them (`takeover`).
function nestedLines(run, names = new Map()) {
  const kids = listRuns().filter((r) => r.orchestrator?.parentRun === run.id || r.takenOverFrom?.parentRun === run.id);
  if (!kids.length) return [];
  return [
    "nested runs (started by this run's tasks):",
    ...kids.map((r) => {
      const from = r.orchestrator?.parentRun === run.id ? r.orchestrator : r.takenOverFrom;
      return `  ${names.get(from.parentTask) || from.parentTask || "?"} → ${r.id}${from === r.orchestrator ? "" : " (taken over: yours now)"}: ${totalsText(totals(listTasks(r)))}  (status: node ${CLI_PATH} status ${r.id})`;
    }),
  ];
}

function whyLines(tasks) {
  const chosen = tasks.filter((t) => t.why);
  if (!chosen.length) return [];
  const width = Math.max(...chosen.map((t) => shownName(t).length));
  return ["why:", ...chosen.map((t) => `  ${shownName(t).padEnd(width)}  ${t.agent}${t.coordinator ? " coordinator" : t.tier ? ` ${t.tier}${t.persistent ? " persistent" : ""}` : ""}${t.scores ? ` [${scoresLabel(t.scores)}]` : ""}: ${shortText(t.why, 110)}`)];
}

function acceptedOverrideLines(tasks) {
  return tasks.flatMap((t) => {
    const notes = [
      t.unverifiedReason ? `unverified: ${shortText(t.unverifiedReason, 110)}` : null,
      t.allowScopeReason ? `scope allowed: ${shortText(t.allowScopeReason, 110)}` : null,
    ].filter(Boolean);
    return notes.length ? [`  ${shownName(t)}: accepted (${notes.join("; ")})`] : [];
  });
}

function handoverLabel(run, tasks) {
  const row = run?.handover?.task
    ? tasks.find((t) => !t.main && !t.native && t.id === run.handover.task)
    : tasks.find((t) => !t.main && !t.native && t.coordinator && t.handover && !t.takenOver && t.state === "running");
  const coord = row
    ? (row.coordinator && !row.takenOver && row.state === "running" ? row : null)
    : (run?.handover?.task ? liveHandoverCoordinator(run) : null);
  return coord ? ` · handed over to coordinator ${shownName(coord)}` : "";
}

function orchestratorLabel(run) {
  const o = run.orchestrator;
  if (!o?.agent) return "";
  const from = run.takenOverFrom?.parentTask ? ` (taken over from coordinator ${run.takenOverFrom.parentTask} of run ${run.takenOverFrom.parentRun})` : "";
  return ` · launched by ${o.agent}${o.sessionId ? ` session ${o.sessionId.slice(0, 8)}` : ""}${from}`;
}

const COLORS = { running: 33, "needs-decision": 35, completed: 32, failed: 31, timeout: 31, stalled: 31, stopped: 90, aborted: 31, prepared: 90, closed: 90, idle: 90, ended: 90 };

function paint(text, state, tty) {
  const code = COLORS[state] ?? (String(state).endsWith("_unavailable") ? 31 : null);
  return tty && code ? `\x1b[${code}m${text}\x1b[0m` : text;
}

// Orders a run's sessions as a tree: the main session, then everything it launched (its orch.mjs
// tasks and its own sub-agents), each followed by the sub-agents it started in turn. Each session
// gets the tree prefix for its row and for the activity line under it.
export function treeOrder(tasks) {
  const main = tasks.find((t) => t.main) || null;
  const others = tasks.filter((t) => !t.main);
  const parentOf = (t, i) => {
    if (t.under && !t.native) return others.find((o) => (!o.native || o.taskAgent) && o.run === t.under.run && o.id === t.under.id) || main;
    if (!t.native || t.parent === "orchestrator" || !t.parent) return main;
    // Sub-agents can share a name, with each other or with their task. Each host lists them right after
    // their parent, so the parent is the nearest match of the right kind above; that never makes a circle.
    const near = [...others.slice(0, i).reverse(), ...others.slice(i + 1)].filter((o) => o.id === t.parent && o.run === t.run);
    return near.find((o) => Boolean(o.native && !o.external && !o.taskAgent) === Boolean(t.nested)) || near[0] || main;
  };
  const children = new Map();
  for (const [i, t] of others.entries()) {
    const p = parentOf(t, i);
    if (!children.has(p)) children.set(p, []);
    children.get(p).push(t);
  }
  // Among siblings, a session whose subtree is running comes first, then other open ones (such as
  // a failure not yet handled), then finished ones. Running ones are ordered by the latest started
  // (so rows do not reshuffle on every event); the others by the most recent activity.
  const rank = (n) => {
    const kids = children.get(n) || [];
    const own = n.state === "running" ? 0 : n.closed ? 2 : 1;
    return Math.min(own, ...kids.map(rank));
  };
  const recency = (n) => Math.max(n.lastActiveMs || 0, ...(children.get(n) || []).map(recency));
  const invoked = (n) =>
    Math.max(n.state === "running" ? Date.parse(n.invokedAt || n.startedAt || "") || 0 : 0, ...(children.get(n) || []).map(invoked));
  for (const list of children.values()) {
    const keys = new Map(list.map((n) => [n, [rank(n), rank(n) === 0 ? invoked(n) : recency(n)]]));
    list.sort((a, b) => keys.get(a)[0] - keys.get(b)[0] || keys.get(b)[1] - keys.get(a)[1]);
  }
  const keys = new Map([[null, null], [main, main && "~main"]]);
  const used = new Set();
  for (const n of others) {
    const name = `${n.run ? `${n.run}~` : ""}${n.native ? `${n.parent}~` : ""}${n.id}`;
    let key = name;
    for (let i = 2; used.has(key); i++) key = `${name}~${i}`;
    used.add(key);
    keys.set(n, key);
  }
  const keyOf = (n) => keys.get(n);
  const descendants = (n) => (children.get(n) || []).reduce((sum, k) => sum + 1 + descendants(k), 0);
  const out = [];
  const walk = (nodes, lead, depth, parent) => {
    nodes.forEach((n, i) => {
      const last = i === nodes.length - 1;
      const kids = children.get(n) || [];
      out.push({
        ...n,
        key: keyOf(n),
        parentKey: keyOf(parent),
        depth,
        kids: kids.length,
        descendants: descendants(n),
        treePrefix: `${lead}${last ? "└─ " : "├─ "}`,
        nowPrefix: `${lead}${last ? "   " : "│  "}${kids.length ? "│  " : "   "}`,
      });
      walk(kids, `${lead}${last ? "   " : "│  "}`, depth + 1, n);
    });
  };
  if (main) {
    const kids = children.get(main) || [];
    out.push({ ...main, key: keyOf(main), parentKey: null, depth: 0, kids: kids.length, descendants: descendants(main), treePrefix: "", nowPrefix: "" });
    walk(kids, "", 1, main);
  } else {
    walk(children.get(null) || [], "", 0, null);
  }
  return out;
}

export function renderTree(runs, tty) {
  const out = [];
  for (const run of runs) {
    const described = listTasks(run);
    const main = mainRow(run);
    const tasks = treeOrder([...(main ? [main] : []), ...described, ...listNative(run, described)]);
    const counted = tasks.filter((t) => !t.main);
    const repo = path.basename(run.repo || "");
    out.push(`run ${run.id}${orchestratorLabel(run)}${handoverLabel(run, described)}${readOnlyMark(ownershipOf(run))} · ${repo}${run.baseBranch ? ` @ ${run.baseBranch}` : ""}`);
    if (run.goal) out.push(`   goal: ${shortText(run.goal, 90)}`);
    const rows = statusRows(tasks).map((row, i) => ({
      ...row,
      id: `${tasks[i].treePrefix}${tasks[i].main ? "main session" : tasks[i].native ? tasks[i].id : shownName(tasks[i])}`,
      session: tasks[i].session ? tasks[i].session.slice(0, 8) : "-",
    }));
    const cols = ["id", "agent", "model", "mode", "state", "elapsed", "steps", "tokens", "session", "now"];
    const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
    const line = (r) => cols.map((c, i) => (c === "now" ? String(r[c]) : String(r[c]).padEnd(widths[i]))).join("  ");
    out.push(`   ${line(Object.fromEntries(cols.map((c) => [c, c.toUpperCase()])))}`);
    rows.forEach((r, i) => {
      out.push(`   ${paint(line(r), tasks[i].closed && tasks[i].state === "idle" ? "completed" : tasks[i].state, tty)}`);
    });
    if (!rows.length) out.push("   (no tasks yet)");
    out.push(`   total: ${totalsText(totals(counted))}${main ? " (without the main session)" : ""}`, "");
  }
  return out.join("\n");
}
