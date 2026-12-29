// Historical task outcomes. Read records first; only unfinished/failed tasks need describe().
import fs from "node:fs";
import path from "node:path";
import { decisionsIn } from "./briefs.mjs";
import { autoBlockedReason } from "./claude.mjs";
import { RUNS_DIR, STATE_ROOT } from "./config.mjs";
import { attemptCost, attemptModel, usdText } from "./cost.mjs";
import { summarizeEvents } from "./events.mjs";
import { compact, formatElapsed } from "./format.mjs";
import { phaseOf } from "./lifecycle.mjs";
import { TASK_TYPES } from "./plan.mjs";
import { COMMAND_AGENT, EFFORT_LEVELS, POLICY_AGENTS, baseModelId, loadPolicy, modelLabel, readPolicy, scoresLabel, tierForScores, validScores, variantOf } from "./policy.mjs";
import { parseReport, reportFields } from "./report.mjs";
import { sharedNotes, takesPart } from "./shared-notes.mjs";
import { apiBilled, attemptAgent, describe, relayAlive } from "./runs.mjs";
import { die, readJson, writeJson } from "./util.mjs";

// The policy, read once per process, to name the model each earlier attempt's tier ran (cost.mjs);
// null when it cannot be read, and the task's own model is used.
let policyOnce;
const tierPolicy = () => {
  if (policyOnce === undefined) { try { policyOnce = readPolicy(); } catch { policyOnce = null; } }
  return policyOnce;
};

export function sinceDuration(value = "30d") {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value);
  const ms = match && Number(match[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]];
  if (!Number.isFinite(ms) || ms < 0) die(`bad duration "${value}" (use e.g. 7d, 12h, 90m)`, 2);
  return ms;
}

function interval(start, finish) {
  const ms = Date.parse(finish) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function median(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function attemptIsAuto(task, n, result) {
  if (task.attemptAuto && Object.hasOwn(task.attemptAuto, n)) return Boolean(task.attemptAuto[n]);
  if (result && typeof result.auto === "boolean") return result.auto;
  if (result?.permissionMode) return result.permissionMode === "auto";
  if (n === task.attempt && typeof task.auto === "boolean") return task.auto;
  return false;
}

function outcome(run, task, dir, results) {
  const result = results[task.attempt];
  // Local paths matter for archived/copied runs, whose task.outDir can point at live state.
  const local = { ...task, outDir: path.join(dir, `attempt-${task.attempt}`) };
  const isAuto = attemptIsAuto(task, task.attempt, result);
  if (result?.status !== "completed" || (isAuto && ((Array.isArray(result?.permissionDenials) && result.permissionDenials.length) || task.attemptPermissionDenials?.[task.attempt] > 0))) {
    return describe(run, local);
  }
  let tokensIn = 0, tokensOut = 0, costUsd = null, costPartial = false, billedUsd = 0;
  for (let n = 1; n <= task.attempt; n++) {
    const agent = attemptAgent(task, n);
    const summary = summarizeEvents(agent, path.join(dir, `attempt-${n}`, "events.jsonl"), task.cd);
    tokensIn += summary.tokens.input;
    tokensOut += summary.tokens.output;
    const priced = attemptCost(agent, summary, attemptModel(task, n, agent, tierPolicy(), path.join(dir, `attempt-${n}`)));
    if (priced) costUsd = (costUsd || 0) + priced.usd;
    else costPartial = true;
    if (priced && apiBilled(task, n)) billedUsd += priced.usd;
  }
  const state = decisionsIn(result.finalMessage) ? "needs-decision" : "completed";
  const row = { state, result, tokensIn, tokensOut, costUsd, costPartial: costUsd !== null && costPartial, ...(billedUsd ? { billedUsd } : {}), limitHit: false, phase: phaseOf(task, state) };
  return { ...row, ...reportFields(run, local, row) };
}

function group(items, identity) {
  const groups = new Map();
  for (const item of items) {
    const labels = identity(item);
    const key = JSON.stringify(labels);
    if (!groups.has(key)) groups.set(key, { ...labels, tasks: 0, attempts: 0, firstAttemptAccepted: 0,
      accepted: 0, integrated: 0, failed: 0, limitHits: 0, transientErrors: 0,
      tokensIn: 0, tokensOut: 0, billedUsd: 0, runMs: null, finished: 0, costUsd: 0, hasPriced: false, hasUnpriced: false, elapsed: [], reviewWait: [] });
    const g = groups.get(key);
    g.tasks++;
    g.attempts += item.attempts;
    for (const field of ["firstAttemptAccepted", "accepted", "integrated", "failed", "limitHits", "transientErrors", "tokensIn", "tokensOut", "billedUsd"]) g[field] += item[field] || 0;
    if (item.costUsd !== null && item.costUsd !== undefined) {
      g.costUsd += item.costUsd;
      g.hasPriced = true;
      if (item.costPartial) g.hasUnpriced = true;
    } else {
      g.hasUnpriced = true;
    }
    if (item.finished) {
      g.finished++;
      if (item.runMs !== null) g.runMs = (g.runMs ?? 0) + item.runMs;
    }
    if (item.elapsedMs !== null) g.elapsed.push(item.elapsedMs);
    if (item.reviewWaitMs !== null) g.reviewWait.push(item.reviewWaitMs);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, g]) => {
    const { elapsed, reviewWait, runMs, hasPriced, hasUnpriced, ...numbers } = g;
    const costUsd = hasPriced ? g.costUsd : null;
    const costPartial = hasPriced && hasUnpriced;
    // What an accepted task cost: every input token the group's tasks used, accepted or not, over the accepted ones.
    return { ...numbers, costUsd, ...(costPartial ? { costPartial: true } : {}),
      firstAttemptAcceptance: g.accepted ? g.firstAttemptAccepted / g.accepted : null,
      tokensInPerAccepted: g.accepted ? Math.round(g.tokensIn / g.accepted) : null,
      // The same for dollars: what each accepted task cost, its failed and reworked attempts included.
      costPerAccepted: g.accepted && costUsd !== null ? costUsd / g.accepted : null,
      timePerAcceptedMs: g.accepted && runMs !== null ? runMs / g.accepted : null,
      medianFirstAttemptMs: median(elapsed), medianReviewWaitMs: median(reviewWait) };
  });
}

// The folder of every task in `runs`, as { run, dir }.
function* taskDirs(runs) {
  for (const run of runs) {
    const tasksDir = path.join(run.dir, "tasks");
    if (!fs.existsSync(tasksDir)) continue;
    for (const entry of fs.readdirSync(tasksDir)) yield { run, dir: path.join(tasksDir, entry) };
  }
}

// The task record in `dir`, or null when it is not a dispatched task: prepared worktrees, main
// sessions, and native sub-agents are not.
function dispatchedTask(dir) {
  const task = readJson(path.join(dir, "task.json"));
  return task && POLICY_AGENTS.includes(task.agent) && task.attempt > 0 ? task : null;
}

function attemptResults(dir, task) {
  const results = {};
  for (let n = 1; n <= task.attempt; n++) results[n] = readJson(path.join(dir, `attempt-${n}`, "result.json"));
  return results;
}

// Sum recorded attempts separately so gaps for parking and review never count as run time.
function baseItem(task, results) {
  const durations = results.map((result, i) =>
    interval(result?.startedAt || (i + 1 === task.attempt ? task.startedAt : null), result?.finishedAt));
  const recorded = durations.filter((ms) => ms !== null);
  const accepted = Boolean(task.acceptedAt);
  return { agent: task.agent, attempts: task.attempt, accepted: Number(accepted),
    firstAttemptAccepted: Number(accepted && task.acceptedAttempt === 1),
    elapsedMs: durations[0], runMs: recorded.length ? recorded.reduce((sum, ms) => sum + ms, 0) : null };
}

// Scores from attempt 1, used for learning records (stats, pick, tier-evidence) so a later retry
// with updated scores never reattributes attempt 1's outcome. Coordinators and command tasks carry
// no scores even if started against a scored plan entry.
function firstAttemptScores(task) {
  if (!task || task.coordinator || task.agent === COMMAND_AGENT || attemptAgent(task, 1) === COMMAND_AGENT) return null;
  if (task.attemptScores && typeof task.attemptScores === "object") {
    return validScores(task.attemptScores[1]) || null;
  }
  return validScores(task.scores) || validScores(task.plan?.scores) || null;
}

function attemptRefusalCount(task, dir, n, result) {
  if (Array.isArray(result?.permissionDenials)) return result.permissionDenials.length;
  const recorded = task.attemptPermissionDenials?.[n];
  if (typeof recorded === "number" && Number.isFinite(recorded)) return recorded;
  if (task.attempt === 1 && typeof task.permissionDenials === "number" && Number.isFinite(task.permissionDenials)) {
    return task.permissionDenials;
  }
  const s = summarizeEvents(attemptAgent(task, n), path.join(dir, `attempt-${n}`, "events.jsonl"), task.cd);
  return s.permissionDenials?.length || 0;
}

// Per-attempt Claude auto mode stats for a task: only attempts that actually ran under auto mode
// qualify, only their refusals are counted, and the task aggregates under its first auto attempt's tier.
function taskAutoRecord(task, dir, results, finished, failed) {
  const autoAttempts = [];
  for (let n = 1; n <= task.attempt; n++) {
    if (attemptIsAuto(task, n, results[n])) autoAttempts.push(n);
  }
  if (!autoAttempts.length) return null;
  let refusals = 0;
  for (const n of autoAttempts) refusals += attemptRefusalCount(task, dir, n, results[n]);
  const firstAuto = autoAttempts[0];
  const lastAuto = autoAttempts[autoAttempts.length - 1];
  const tier = task.coordinator
    ? "coordinator"
    : task.attemptTiers?.[firstAuto] || (firstAuto === task.attempt ? task.tier : null) || task.attemptTiers?.[1] || task.tier || "unknown";
  const accepted = Number(Boolean(task.acceptedAt && autoAttempts.includes(task.acceptedAttempt)));
  const firstAttemptAccepted = Number(Boolean(accepted && task.acceptedAttempt === firstAuto));
  const autoFinished = lastAuto < task.attempt ? true : finished;
  let autoFailed;
  if (lastAuto === task.attempt) {
    autoFailed = failed;
  } else {
    const res = results[lastAuto];
    const rep = parseReport(res?.finalMessage);
    const blocked = autoBlockedReason({ auto: true }, res, rep);
    autoFailed = Number(!res || res.status !== "completed" || Boolean(blocked));
  }
  return { tier, refusals, accepted, firstAttemptAccepted, finished: autoFinished, failed: autoFailed };
}

// One record per task, with the numbers the stats groups add up.
function taskItems(runs, policy = null) {
  const items = [];
  for (const { run, dir } of taskDirs(runs)) {
    const task = dispatchedTask(dir);
    if (!task) continue;
    const results = attemptResults(dir, task);
    const row = outcome(run, task, dir, results);
    const firstSummary = !task.coordinator && !results[1]?.model && !task.attemptModels?.[1]
      ? summarizeEvents(attemptAgent(task, 1), path.join(dir, "attempt-1", "events.jsonl"), task.cd)
      : null;
    const firstStartedAt = results[1]?.startedAt || (task.attempt === 1 ? task.startedAt : null) || null;
    let startedMs = firstStartedAt ? Date.parse(firstStartedAt) : NaN;
    if (!Number.isFinite(startedMs)) {
      startedMs = fileTime(path.join(dir, "attempt-1", "orch-brief.md"))
        ?? newestFileTime(path.join(dir, "attempt-1"))
        ?? Date.parse(task.createdAt || task.startedAt || run.createdAt || "");
    }
    const scores = firstAttemptScores(task);
    const finished = !["running", "prepared"].includes(row.state);
    const failed = Number(!["completed", "needs-decision", "running", "prepared"].includes(row.state));
    const autoRecord = taskAutoRecord(task, dir, results, finished, failed);
    items.push({ ...baseItem(task, Object.values(results)), finished, workerRun: takesPart(task) ? run.dir : null,
      startedMs: Number.isFinite(startedMs) ? startedMs : 0,
      modelLabel: modelLabel(task),
      currentTier: task.coordinator ? "coordinator" : task.tier || "unknown",
      // The tier variant the task runs now (start --variant), which names its model's record.
      ...(typeof task.variant === "string" && task.variant ? { currentVariant: task.variant } : {}),
      tier: task.coordinator ? "coordinator" : task.attemptTiers?.[1] || task.tier || "unknown",
      first: task.coordinator ? null : firstAttempt(task, results[1], firstSummary, policy || tierPolicy()),
      // Older records may hold the retired "babysit" plan type; treat them as ordinary tasks.
      type: (TASK_TYPES.includes(task.plan?.type) ? task.plan.type : null) || (task.readOnly ? "read-only" : task.noEdit ? "no-edit" : "write"),
      ...(scores ? { scores } : {}),
      ...(autoRecord ? { auto: true, autoRecord, refusals: autoRecord.refusals } : {}),
      integrated: Number(Boolean(task.integratedAt) || row.phase === "integrated"),
      failed,
      limitHits: Number(Boolean(row.limitHit)), transientErrors: Number(row.health === "transient-error" || task.retries > 0),
      reviewWaitMs: task.acceptedAt ? interval(results[task.acceptedAttempt]?.finishedAt, task.acceptedAt) : null,
      tokensIn: row.tokensIn, tokensOut: row.tokensOut, costUsd: row.costUsd ?? null, costPartial: Boolean(row.costPartial),
      // Dollars spent on API billing after the plan allowance ran out: billed, not estimated.
      billedUsd: row.billedUsd || 0 });
  }
  return items;
}

function noteStats(items) {
  const workers = new Map();
  for (const { workerRun } of items) {
    if (workerRun) workers.set(workerRun, (workers.get(workerRun) || 0) + 1);
  }
  let runs = 0, runsWithNotes = 0, notes = 0, readers = 0;
  for (const [dir, count] of workers) {
    if (count < 2) continue;
    runs++;
    const entries = sharedNotes(dir);
    if (entries.length) runsWithNotes++;
    notes += entries.length;
    // Only delivery to running workers is recorded. Later briefs can also include the note.
    for (const note of entries) readers += Array.isArray(note.to) ? note.to.length : 0;
  }
  return runs ? { sharedNotes: { notes, runsWithNotes, runs, readersPerNote: notes ? readers / notes : 0 } } : {};
}

export function taskStats(runs, { policy = loadPolicy(), currentTierOnly = false } = {}) {
  const items = taskItems(runs, policy);
  const rank = ({ agent, tier }) => {
    const tiers = policy[agent]?.tiers || {};
    return tiers[tier]?.rank ?? (Object.keys(tiers).includes(tier) ? Object.keys(tiers).indexOf(tier) + 1 : Infinity);
  };
  // Keep older models and persistent effort visible in stats, separate from the
  // current tier's record. Pick counts running and parked tasks toward each share,
  // including attempts whose effort was lowered by a ceiling (kept out of benchmark stats).
  const tierItems = [];
  const rotationItems = currentTierOnly ? [] : null;
  for (const item of items) {
    const variant = matchedVariant(policy, item.first);
    const matched = variant ? item.first.tier : matchedTier(policy, item.first);
    if (matched) {
      const entry = { ...item, agent: item.first?.agent || item.agent, tier: matched, ...(variant ? { variant } : {}), historical: null };
      tierItems.push(entry);
      if (rotationItems) rotationItems.push(entry);
      continue;
    }
    if (currentTierOnly) {
      const lowered = loweredRotation(policy, item.first);
      if (lowered) rotationItems.push({ ...item, agent: item.first?.agent || item.agent, ...lowered });
      continue;
    }
    const historical = item.first?.model ? modelLabel(item.first) : null;
    tierItems.push({ ...item, agent: item.first?.agent || item.agent, tier: item.tier, historical });
  }
  const byAgentTierType = group(tierItems, ({ agent, tier, variant, type, historical }) =>
    ({ agent, tier, ...(variant ? { variant } : {}), type, ...(historical ? { modelLabel: historical } : {}) }));
  byAgentTierType.sort((a, b) => a.type.localeCompare(b.type) || a.agent.localeCompare(b.agent)
    || rank(a) - rank(b) || a.tier.localeCompare(b.tier) || (a.variant || "").localeCompare(b.variant || ""));
  const tasks = currentTierOnly
    ? rotationItems
      .map(({ agent, tier, variant, type, startedMs, scores }) => ({ agent, tier, ...(variant ? { variant } : {}), type, startedMs, ...(scores ? { scores } : {}) }))
      .sort((a, b) => a.startedMs - b.startedMs)
    : undefined;
  const tierOrder = { light: 1, standard: 2, strong: 3, complex: 4, frontier: 5 };
  const scoredFinished = items.filter((item) => item.scores && item.finished);
  const byScores = group(scoredFinished, ({ scores }) => ({
    scores: scoresLabel(scores),
    scope: scores.scope,
    knowledge: scores.knowledge,
    ambiguity: scores.ambiguity,
    derivedTier: tierForScores(scores),
  }))
    .map(({ scores, scope, knowledge, ambiguity, derivedTier, finished, accepted, firstAttemptAccepted, firstAttemptAcceptance, failed }) => ({
      scores, scope, knowledge, ambiguity, derivedTier, finished, accepted, firstAttemptAccepted, firstAttemptAcceptance, failed,
    }))
    .sort((a, b) => (tierOrder[a.derivedTier] ?? 99) - (tierOrder[b.derivedTier] ?? 99)
      || a.scope - b.scope || a.knowledge - b.knowledge || a.ambiguity - b.ambiguity);
  const autoOrder = { light: 1, standard: 2, strong: 3, complex: 4, frontier: 5, coordinator: 6 };
  const autoMap = new Map();
  for (const item of items) {
    if (!item.autoRecord) continue;
    const ar = item.autoRecord;
    const tier = ar.tier;
    if (!autoMap.has(tier)) autoMap.set(tier, { tier, tasks: 0, finished: 0, accepted: 0, firstAttemptAccepted: 0, failed: 0, refusals: 0 });
    const g = autoMap.get(tier);
    g.tasks += 1;
    if (ar.finished) g.finished += 1;
    g.accepted += ar.accepted;
    g.firstAttemptAccepted += ar.firstAttemptAccepted;
    g.failed += ar.failed;
    g.refusals += ar.refusals;
  }
  const byAuto = [...autoMap.values()]
    .map((g) => ({
      ...g,
      refusalsPerTask: g.tasks ? Number((g.refusals / g.tasks).toFixed(2)) : 0,
      firstAttemptAcceptance: g.accepted ? g.firstAttemptAccepted / g.accepted : null,
    }))
    .sort((a, b) => (autoOrder[a.tier] ?? 99) - (autoOrder[b.tier] ?? 99) || a.tier.localeCompare(b.tier));
  return { byAgent: group(items, ({ agent, currentTier, currentVariant, modelLabel }) =>
    ({ agent, tier: currentTier, ...(currentVariant ? { variant: currentVariant } : {}), modelLabel })),
    byType: group(items, ({ type }) => ({ type })), byAgentTierType,
    ...(byScores.length ? { byScores } : {}),
    ...(byAuto.length ? { byAuto } : {}),
    ...(currentTierOnly ? { tasks } : noteStats(items)) };
}

// How each tier has done on this machine, which is what an orchestrator weighs when it picks one.
// A task counts toward the tier its first attempt ran at (the tier chosen for it), even when it
// was redone one tier up and finished there. The task record keeps only the latest attempt's
// tier, so the first attempt's model names the tier: from its result, or, when it left none, from
// the task record (a one-attempt task) or its event log. A task is in the window by its own finish time.
export const EVIDENCE_DAYS = 30;
// Fewer finished tasks than this say too little about a tier to show a rate.
export const EVIDENCE_MIN_TASKS = 5;

// Only the local measurement can enter a cost comparison. Keep the public
// estimate in its own field with its own unit until there is enough history.
export function tierTime(record, spec) {
  if ((record?.finished ?? record?.tasks ?? 0) < EVIDENCE_MIN_TASKS) {
    return { publicTimePerTaskMinutes: spec?.timePerTask ?? null };
  }
  return { timePerAcceptedMs: record.timePerAcceptedMs ?? null };
}

export function timeText(record) {
  if (Object.hasOwn(record, "publicTimePerTaskMinutes")) {
    return record.publicTimePerTaskMinutes == null ? "-" : `${record.publicTimePerTaskMinutes} min per index task (public)`;
  }
  return record.timePerAcceptedMs == null ? "unknown per accepted" : `${formatElapsed(record.timePerAcceptedMs)} per accepted`;
}

// Deliberately counts ONLY tasks whose first attempt ran a tier's current model and effort:
// when a tier's model or effort changes (for example Codex light moving from gpt-6-luna to
// gpt-6.3-astra), older-model tasks return null here so the tier's measured budget (`cost`),
// per-tier figures (`agents`, `--tier` error) and `pick` records fall back to the default budget
// and public benchmark until 5 tasks finish on the new model and effort. Older tasks remain in
// `stats` under their own model label and price as baselines.
// When several tiers share both model and effort (such as Codex light and standard), `recordedTier`
// disambiguates them; when a recorded tier disagrees with the tier running `(model, effort)`,
// returns null so tasks from one tier cannot pollute another after an effort change.
// Antigravity's relay writes a combined `<model>-<effort>` id (e.g. `gemini-4-neon-high`) into
// events.jsonl. Split a trailing `-<effort>` suffix so it compares cleanly against policy tiers.
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/;
function normalizeModelEffort(agent, model, effort, policy = null) {
  if (!model) return { model, effort };
  const tiers = Object.values(policy?.[agent]?.tiers || {});
  if (tiers.some((t) => t.model === model)) return { model, effort };
  const match = EFFORT_SUFFIX.exec(model);
  if (!match) return { model, effort };
  const base = model.slice(0, match.index);
  if (agent === "gemini" || tiers.some((t) => t.model === base)) {
    return { model: base, effort: effort || match[1] };
  }
  return { model, effort };
}

function effortFits(tier, effort) {
  if (!tier.effort) return true;
  if (tier.effort === effort) return true;
  return Array.isArray(tier.efforts) && tier.efforts.includes(effort);
}

function tierRunning(policy, agent, model, effort, recordedTier = null) {
  ({ model, effort } = normalizeModelEffort(agent, model, effort, policy));
  const named = Object.entries(policy[agent]?.tiers || {}).filter(([, tier]) => tier.model === model);
  if (named.length === 1) {
    const [name, tier] = named[0];
    if (recordedTier && name !== recordedTier) return null;
    return effort == null || effortFits(tier, effort) ? name : null;
  }
  const same = named.filter(([, tier]) => (tier.effort ? effort != null && effortFits(tier, effort) : effort == null));
  if (same.length === 1) return !recordedTier || same[0][0] === recordedTier ? same[0][0] : null;
  if (recordedTier && same.some(([name]) => name === recordedTier)) return recordedTier;
  if (effort == null && recordedTier && named.some(([name]) => name === recordedTier)) return recordedTier;
  return null;
}

// The tier whose own model and effort a first attempt ran; null for a variant's attempt, which counts
// toward its variant (matchedVariant), not its tier's record or budget.
function matchedTier(policy, first) {
  if (!first || first.variant) return null;
  if (first.model) return tierRunning(policy, first.agent, first.model, first.effort, first.tier);
  return first.tier && Object.hasOwn(policy[first.agent]?.tiers || {}, first.tier) ? first.tier : null;
}

// The variant a first attempt ran, when policy.json still lists it at that tier with the same model
// and effort; else null (the task then counts as an older model, as for a tier whose model changed).
function matchedVariant(policy, first) {
  if (!first?.variant) return null;
  const spec = variantOf(policy[first.agent]?.tiers?.[first.tier], first.variant);
  if (!spec) return null;
  const sameModel = !first.model || first.model === spec.model;
  const sameEffort = first.effort == null || first.effort === (spec.effort ?? null);
  return sameModel && sameEffort ? first.variant : null;
}

// A first attempt whose effort was capped below its tier's or variant's configured effort
// (for example under AGENT_ORCH_MAX_EFFORT). Counted toward pick's rotation window so capped
// launches still rotate across agents, while staying out of the tier's benchmark and cost record.
function loweredRotation(policy, first) {
  if (!first?.tier) return null;
  const tierSpec = policy[first.agent]?.tiers?.[first.tier];
  if (!tierSpec) return null;
  const spec = first.variant ? variantOf(tierSpec, first.variant) : tierSpec;
  if (!spec?.effort) return null;
  const { model, effort } = normalizeModelEffort(first.agent, first.model, first.effort, policy);
  if (!effort) return null;
  const base = baseModelId(model);
  if (base && spec.model !== base) return null;
  const actual = EFFORT_LEVELS.indexOf(effort);
  const expected = EFFORT_LEVELS.indexOf(spec.effort);
  if (actual < 0 || expected < 0 || actual >= expected) return null;
  return { tier: first.tier, ...(first.variant ? { variant: first.variant } : {}) };
}

// One entry per policy tier, in policy order (claude, codex, then gemini, lightest first), from the
// per-task records `tierItem` makes. An entry counts the tier's finished tasks (first attempt
// ended), how many of the reviewed ones were accepted on that first attempt, the median
// first-attempt time, and what an accepted task cost: every input token of the tier's finished
// tasks, accepted or not, over the accepted ones.
export function tierSummary(items, policy) {
  const entries = [];
  for (const agent of POLICY_AGENTS) {
    for (const tier of Object.keys(policy[agent]?.tiers || {})) {
      const mine = items.filter(({ first }) => first && first.agent === agent && matchedTier(policy, first) === tier);
      const accepted = mine.filter((item) => item.accepted);
      const reviewed = mine.filter((item) => item.reviewed);
      const acceptedFirst = reviewed.filter((item) => item.firstAttemptAccepted).length;
      entries.push({ agent, tier, tasks: mine.length, reviewed: reviewed.length, firstAttemptAccepted: acceptedFirst,
        firstAttemptAcceptance: reviewed.length ? acceptedFirst / reviewed.length : null,
        accepted: accepted.length,
        tokensInPerAccepted: accepted.length ? Math.round(mine.reduce((sum, item) => sum + item.tokensIn, 0) / accepted.length) : null,
        // Dollars only when some task could be priced (prices.json): unknown is not free.
        costPerAccepted: accepted.length && mine.some((item) => Number.isFinite(item.costUsd))
          ? mine.reduce((sum, item) => sum + (item.costUsd || 0), 0) / accepted.length : null,
        timePerAcceptedMs: accepted.length && mine.some((item) => Number.isFinite(item.runMs))
          ? mine.reduce((sum, item) => sum + (item.runMs ?? 0), 0) / accepted.length : null,
        medianCost: median(mine.map((item) => item.costUsd).filter((usd) => Number.isFinite(usd))),
        medianFirstAttemptMs: median(mine.map((item) => item.elapsedMs).filter((ms) => ms !== null)) });
    }
  }
  return entries;
}

// A tier's numbers on one line, for `agents` and for the error that asks for --tier.
export function evidenceText(entry) {
  const window = `last ${EVIDENCE_DAYS}d`;
  if (!entry || entry.tasks < EVIDENCE_MIN_TASKS) return `${window}: too few tasks (${entry?.tasks ?? 0} finished, ${EVIDENCE_MIN_TASKS} needed)`;
  const first = entry.firstAttemptAcceptance === null ? "no reviewed task yet"
    : `${Math.round(entry.firstAttemptAcceptance * 100)}% accepted first try (${entry.firstAttemptAccepted} of ${entry.reviewed} reviewed)`;
  const tokens = entry.tokensInPerAccepted === null ? "no accepted task yet"
    : `${compact(entry.tokensInPerAccepted)} input tokens${entry.costPerAccepted == null ? "" : ` (${usdText(entry.costPerAccepted)})`} per accepted task`;
  return `${window}: ${entry.tasks} tasks, ${first}, median first attempt ${formatElapsed(entry.medianFirstAttemptMs)}, ${tokens}`;
}

// A tier's numbers as the note that follows the tier on a line: ` [last 30d: ...]`, or nothing
// when the summary could not be read.
export function evidenceNote(summary, agent, tier) {
  return summary ? ` [${evidenceText(summary.find((entry) => entry.agent === agent && entry.tier === tier))}]` : "";
}

// Attempt `n` of a task: its result and whether it has ended. An attempt has ended when it left a
// result, when a later attempt replaced it, or when its relay is gone without one (a crash or a kill).
function attemptState(dir, task, n) {
  const file = path.join(dir, `attempt-${n}`, "result.json");
  const result = readJson(file);
  if (result || n < task.attempt) return { result, ended: true };
  if (!task.pid || relayAlive(task.pid, task.startedAt, task.outDir)) return { result: null, ended: false };
  // The relay may have published its result and exited between the two checks.
  return { result: readJson(file), ended: true };
}

function fileTime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

// When an attempt that left no result ended: the newest file time in its folder (its event log, its
// error log), which a crash leaves behind. null when the folder holds no file.
function newestFileTime(dir) {
  let newest = null;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ms = fs.statSync(path.join(dir, entry.name)).mtimeMs;
      if (newest === null || ms > newest) newest = ms;
    }
  } catch {
    // A folder that is gone has no file time.
  }
  return newest;
}

// Unified first-attempt resolver shared by `pick` and `tierEvidence`: returns
// `{ agent, model, effort, tier }` for attempt 1 from result.json, recorded attempt metadata
// (`attemptAgents`, `attemptModels`, `attemptEfforts`, `attemptTiers`, or task fields on a
// one-attempt or same-tier task), and attempt 1's event log (including Antigravity combined
// `<model>-<effort>` ids such as `gemini-4-neon-high`).
function firstAttempt(task, firstResult, firstSummary, policy = null) {
  const agent = attemptAgent(task, 1);
  const recordedTier = typeof task.attemptTiers?.[1] === "string" && task.attemptTiers[1]
    ? task.attemptTiers[1]
    : (task.attempt === 1 && typeof task.tier === "string" && task.tier ? task.tier : null);
  let model = null;
  let effort = null;
  if (firstResult?.model) {
    model = firstResult.model;
    effort = firstResult.effort || task.attemptEfforts?.[1] || firstSummary?.effort
      || (task.attempt === 1 && task.model === model ? task.effort : null) || null;
  } else {
    const sameAgentTier = (!task.agent || task.agent === agent) && recordedTier && recordedTier === task.tier;
    model = task.attemptModels?.[1]
      || (task.attempt === 1 ? task.model : null)
      || firstSummary?.model
      || (sameAgentTier ? task.model : null)
      || null;
    effort = task.attemptEfforts?.[1]
      || firstSummary?.effort
      || ((task.attempt === 1 || sameAgentTier) && (!model || task.model === model) ? task.effort : null)
      || null;
  }
  ({ model, effort } = normalizeModelEffort(agent, model, effort, policy));
  // A tier variant (start --variant) gets its own record, apart from its tier's own model.
  const variant = typeof task.attemptVariants?.[1] === "string" && task.attemptVariants[1] ? task.attemptVariants[1] : null;
  return { agent, model, effort, tier: recordedTier, ...(variant ? { variant } : {}) };
}

// The tier summary reads far less of a task than `stats` does: its verdict, how its first attempt
// ran and ended, and the input tokens of its attempts. This is that record as
// { settled, at, item }. A task is finished only when its last attempt has ended: while a retry
// still runs, `item` is null and `settled` false, so that the record is read again next time.
// `item` is also null when the task is not dispatched. `at` is when the task finished (ms), which
// places it in the window: its last result's time, or, for a last attempt that left none, the
// newest file time in that attempt's folder. A task that finished before `cutoff` is placed by its
// time alone: its event logs are not read.
function tierItem(dir, cutoff) {
  const task = dispatchedTask(dir);
  if (!task || task.coordinator) return { settled: true, at: null, item: null };
  const attempts = Array.from({ length: task.attempt }, (_, i) => attemptState(dir, task, i + 1));
  const [first] = attempts;
  const last = attempts[attempts.length - 1];
  if (!last.ended) return { settled: false, at: null, item: null };
  let at = Date.parse(last.result?.finishedAt);
  if (!Number.isFinite(at)) at = newestFileTime(path.join(dir, `attempt-${task.attempt}`)) ?? Date.parse(task.startedAt || task.createdAt);
  at = Number.isFinite(at) ? at : null;
  if (at === null || at < cutoff) return { settled: true, at, item: null };
  let tokensIn = 0, costUsd = 0;
  let firstSummary = null;
  attempts.forEach((attempt, i) => {
    const agent = attemptAgent(task, i + 1);
    const summary = summarizeEvents(agent, path.join(dir, `attempt-${i + 1}`, "events.jsonl"), task.cd);
    tokensIn += summary.tokens.input;
    costUsd += attemptCost(agent, summary, attemptModel(task, i + 1, agent, tierPolicy(), path.join(dir, `attempt-${i + 1}`)))?.usd || 0;
    if (i === 0) firstSummary = summary;
  });
  const scores = firstAttemptScores(task);
  return { settled: true, at,
    item: { ...baseItem(task, attempts.map((a) => a.result)), tokensIn, costUsd,
      first: firstAttempt(task, first.result, firstSummary, tierPolicy()),
      ...(scores ? { scores } : {}),
      // The first attempt's outcome is known once it was accepted or rejected, once the task needed
      // another attempt, or once the attempt itself failed: a result that is not "completed", or none
      // at all. A task closed with no verdict says nothing about its tier.
      reviewed: Boolean(task.acceptedAt) || Boolean(task.rejectedAt) || task.attempt > 1 || first.result?.status !== "completed" } };
}

function statKey(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "-";
  }
}

// Where each task's record for the summary is kept between calls, so that reading the summary
// costs a few file stats and not a read of every task's event log. A record is read again when its
// task's record or first result changes; tasks that other sessions run in the meantime change only
// their own. A task that finished before the window keeps only its time, so that the file holds
// no record of work the summary no longer counts. A task whose last attempt still runs is not kept.
const EVIDENCE_CACHE = path.join(STATE_ROOT, "tier-evidence.json");
const EVIDENCE_VERSION = 9;

// The tier summary over the tasks that finished in the last EVIDENCE_DAYS days, in every run (an old
// run may hold a task that finished today). null when it cannot be read: callers then print no
// numbers, and what they were doing goes on.
export function tierEvidence(policy = loadPolicy()) {
  try {
    const cutoff = Date.now() - EVIDENCE_DAYS * 86400000;
    const runs = fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR).map((id) => ({ dir: path.join(RUNS_DIR, id) })) : [];
    const cached = readJson(EVIDENCE_CACHE);
    const known = cached?.version === EVIDENCE_VERSION && cached.tasks && typeof cached.tasks === "object" ? cached.tasks : {};
    const kept = {};
    const items = [];
    let changed = false;
    for (const { dir } of taskDirs(runs)) {
      const key = `${statKey(path.join(dir, "task.json"))} ${statKey(path.join(dir, "attempt-1", "result.json"))}`;
      let entry = Object.hasOwn(known, dir) && known[dir]?.key === key ? known[dir] : null;
      if (entry) {
        kept[dir] = entry;
      } else {
        const { settled, at, item } = tierItem(dir, cutoff);
        entry = { key, at, item };
        if (settled) {
          kept[dir] = entry;
          changed = true;
        }
      }
      if (entry.item && entry.at !== null && entry.at >= cutoff) items.push(entry.item);
    }
    if (changed || Object.keys(known).length !== Object.keys(kept).length) {
      try {
        const written = Object.fromEntries(Object.entries(kept).map(([dir, entry]) =>
          [dir, entry.item && entry.at >= cutoff ? entry : { key: entry.key, at: entry.at, item: null }]));
        writeJson(EVIDENCE_CACHE, { version: EVIDENCE_VERSION, tasks: written });
      } catch {
        // A read-only or missing state folder only costs the next call a full read.
      }
    }
    return tierSummary(items, policy);
  } catch {
    return null;
  }
}
