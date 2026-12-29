// `start`: launch a task's relay in the background, with the policy's model and the task's permissions.

import { admissionReason, admissionEnabled, admissionSettingsError, AdmissionRevoked, withAdmissionLock } from "../admission.mjs";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { AGENTS, CLI_PATH, COORDINATOR, DEPTH, MAX_NEST_DEPTH, SKILL_DIR, SKILL_ROOTS, agentName, claudeApiHome, codexApiHome, nodeBin, parallelAt, relayFolder } from "../config.mjs";
import { prefersFirecrawl, webNote, browserNote, coordinatorNote, costNote, decisionNote, nestingNote, noEditNote, otherWorkersNote, publishHoldNote, repositoryNote, waitingChildrenNote } from "../briefs.mjs";
import { priceOf } from "../cost.mjs";
import { durationText, formatElapsed } from "../format.mjs";
import { startDetached } from "../detach.mjs";
import { ensureFinishWatcher, runById, startedByCaller, underLiveCoordinator, watchForFinish, watchHandedOver } from "../finish-notice.mjs";
import { inboxNote, inboxWake, isShared, markRead, readInbox } from "../inbox.mjs";
import { recipeFor } from "../lessons.mjs";
import { launcherClaudeModel } from "../native.mjs";
import { claimParked, reviveParked } from "../park.mjs";
import { liveClaudeSession, liveCodexSession, liveSessionReason, processExists, sessionIdPrefix } from "../session-guard.mjs";
import { resumeLock } from "../steer.mjs";
import { phaseMap, reviewRoundsOf } from "../lifecycle.mjs";
import { escalationFor, failureHint } from "../escalation.mjs";
import { readPlan, runningConflicts, typeProblem } from "../plan.mjs";
import { guard, liveAgySession, recordChange, returnReclaimed } from "../ownership.mjs";
import { briefModeWarnings, readOnlyDescription } from "../mode-warnings.mjs";
import { goalsOf, servesProblem } from "../goals.mjs";
import { areaProblem, claudeAreaWarning, validArea } from "../safeguards.mjs";
import { BILLING_AGENTS, apiBillingFor, billingNote } from "../api-billing.mjs";
import { gitHttpsEnv, inspectGitCheckout, relayHasApiKeyHome, relaySafetyArgs, unsupportedMode } from "../permissions.mjs";
import { checkoutRoot, mainCheckout, normalizeProtectList, protectionBriefNote, scrubSecretEnv, writeVerifyOnStopConfig } from "../sandbox.mjs";
import { CLAUDE_DEFAULT_TIER, COMMAND_AGENT, ModelRefused, SCORE_NAMES, lowerEffort, callerCeiling, ceilingEnv, ceilingFor, loadPolicy, lowerCeiling, modelFor, parseScoreFlags, persistentCliRefusal, persistentRefusal, persistentTierSpec, readPolicy, resolveModel, resolveRetiredEnv, scoresProblem, strongerThan, tierText, validScores, variantOf } from "../policy.mjs";
import { CHILDREN_FILE, attemptAgent, childrenWaitingOn, commandText, delegateDepth, describe, isCoordinatorCaller, listTasks, liveCoordinator, loadRun, loadTask, recordChild, relayAlive, saveTask, shownName, syncDenialFields, taskDir, validTask } from "../runs.mjs";
import { READINESS_TTL_MS, agentReadiness, effectiveAgentEnv } from "../readiness.mjs";
import { sharedNotes, takesPart } from "../shared-notes.mjs";
import { cliModelId, die, emit, findRelay, parseDuration, readJson, writeJson } from "../util.mjs";
import { deliverMissed } from "./share.mjs";

// A refused start. `dispatch` reports it and goes on with its other tasks; `start` exits with it.
// A model task whose --why says it waits: waiting needs no model. A word match cannot tell "waits
// for a sync" from "fix the script that waits", so `start` notes it rather than refusing.
const WAITING_WHY = /\b(?:wait(?:s|ing)?\s+(?:for|until|on)|poll(?:s|ing)?\b|keeps?\s+(?:checking|watching|polling)|monitor(?:s|ing)?\b|sleeps?\s+until)/i;
export const waitingWhy = (why) => WAITING_WHY.test(String(why ?? ""));
export const waitingNote = (runId, taskId) => `note: this --why describes waiting, which needs no model. A wait then fixed commands is one command task (--agent command --timeout DUR -- sh -c 'until <check>; do sleep 30; done; <commands>'); an agent that must judge after a wait parks (park-until). If that fits, stop this task: node ${CLI_PATH} stop ${runId} ${taskId}`;

const COORDINATOR_AGENTS = new Set(["gemini", "claude"]);
const GEMINI_RELAY_VALUE_FLAGS = new Set(["--session", "--allow", "--deny", "--stop-hook", "--timeout"]);
const GEMINI_RELAY_BOOL_FLAGS = new Set(["--read-only", "--no-edit", "--strict-allowlist", "--untrusted"]);

function geminiLeadSpec(policy) {
  const spec = policy?.gemini?.tiers?.complex;
  if (!spec?.model) return null;
  const model = resolveModel(spec.model, policy);
  const effort = spec.effort || null;
  return { model, effort, id: cliModelId(model, effort) };
}

function geminiLeadReadiness(policy, { refresh = false } = {}) {
  const spec = geminiLeadSpec(policy);
  if (!spec) return { ok: false, reason: "policy.json defines no gemini complex tier", fix: null, spec: null };
  const status = agentReadiness(["gemini"], { refresh, env: effectiveAgentEnv(), models: [spec.id] }).gemini;
  if (!status?.ok) {
    return {
      ok: false,
      reason: status?.reason || status?.missing || "Gemini is not ready",
      fix: status?.missing && status.missing !== status.reason ? status.missing : null,
      spec,
    };
  }
  if (status.missingModels?.includes(spec.id)) {
    return { ok: false, reason: `${AGENTS.gemini.bin} does not list ${spec.id}`, fix: null, spec };
  }
  return { ok: true, reason: null, fix: null, spec };
}

function nonSessionPassthrough(passthrough) {
  const extra = [];
  for (let i = 0; i < passthrough.length; i++) {
    const arg = passthrough[i];
    if (arg === "--session" && i + 1 < passthrough.length && !passthrough[i + 1].startsWith("--")) {
      i++;
      continue;
    }
    extra.push(arg);
  }
  return extra;
}

// Options on a default `--coordinator` start (no --agent) that worked on Claude before Gemini leads
// existed and must keep choosing Claude.
function claudeLeadOption(args, passthrough) {
  const reasons = [];
  if (args.offline) reasons.push("--offline");
  if (args.confine) reasons.push("--confine");
  if (args.auto) reasons.push("--auto");
  const extra = nonSessionPassthrough(passthrough);
  if (extra.length) reasons.push(`relay argument ${extra[0]} after --`);
  if (!reasons.length) return null;
  return `${reasons.join(", ")} ${reasons.length === 1 ? "requires" : "require"} Claude`;
}

// Validate relay passthrough arguments for a Gemini lead before anything is recorded, so options
// outside antigravity-delegate's contract (such as Claude's --max-turns) fail upfront.
function unsupportedGeminiRelayArg(passthrough) {
  for (let i = 0; i < passthrough.length; i++) {
    const arg = passthrough[i];
    if (GEMINI_RELAY_BOOL_FLAGS.has(arg)) continue;
    if (GEMINI_RELAY_VALUE_FLAGS.has(arg)) {
      const value = passthrough[i + 1];
      if (!value || value.startsWith("--")) return `${arg} (missing value)`;
      i++;
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0 && GEMINI_RELAY_VALUE_FLAGS.has(arg.slice(0, eq))) {
      return `${arg} (use "${arg.slice(0, eq)} <value>", not "=")`;
    }
    return arg;
  }
  return null;
}

export class StartRefused extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

function refuse(message, code) {
  throw new StartRefused(message, code);
}

// `start` from the command line, where only the run's owner may start or resume its tasks; the park
// watcher and `wait`'s retries resume a task through startTask() itself. It validates the request
// once; `--wait` then repeats only the machine admission and the launch.
export async function cmdStart(args) {
  if (args.agent !== COMMAND_AGENT) {
    const bad = admissionSettingsError();
    if (bad) die(bad, 2);
  }
  const duration = args.wait === undefined ? null : parseDuration(args.wait);
  const until = duration === null ? null : Date.now() + duration;
  let reported = false;
  const wake = until === null ? null : inboxWake();
  const cancel = () => { const message = wake?.check(); if (message) refuse(message.hint, 6); };
  let prepared = null;
  for (;;) {
    try {
      cancel();
      if (!prepared) {
        const run = loadRun(args._[0]);
        const prev = args._[1] ? loadTask(run, validTask(args._[1])) : null;
        const resume = Boolean(prev?.attempt);
        const g = guard(run, resume ? `resume task ${prev.id} of run ${run.id}` : `start a task in run ${run.id}`, { adopt: args.adopt, refused: prev ? [prev.id] : [] });
        prepared = { run, g, resume, launch: prepareStart({ ...args, admissionDeadline: until, admissionCancel: cancel }, resume ? { resumedBy: g.actor } : {}) };
      }
      const { task, text, warnings = [] } = prepared.launch();
      if (prepared.resume) recordChange(prepared.run, prepared.g, { task: task.id, attempt: task.attempt, action: "resumed" });
      emit(args, args.agent === COMMAND_AGENT ? task : { ...task, warnings }, text);
      return;
    } catch (error) {
      // A start stopped while it held the machine lock lost it: validate again, as startTask does.
      if (error instanceof AdmissionRevoked) { prepared = null; continue; }
      if (error instanceof StartRefused && error.code === 7 && until !== null && Date.now() < until) {
        if (!reported) { process.stderr.write(`waiting: ${error.message}\n`); reported = true; }
        await new Promise((resolve) => setTimeout(resolve, Math.min(3000, until - Date.now())));
        continue;
      }
      if (error instanceof StartRefused) die(error.message, error.code);
      throw error;
    }
  }
}

// The relay of a command task: it runs the command with no model (scripts/command-relay.mjs).
const COMMAND_RELAY = path.join(SKILL_DIR, "scripts", "command-relay.mjs");
// The task with the goals of the run that `--serves 1,3` names (goals.mjs), kept by later attempts.
function serving(run, args, task) {
  if (args.serves === undefined) return task;
  const serves = args.serves.split(",").map((n) => (n.trim() ? Number(n) : NaN));
  const bad = servesProblem(serves, goalsOf(run.dir));
  if (bad) refuse(`--serves ${args.serves}: ${bad}`, 2);
  return { ...task, serves };
}

// The options a command task has no use for: it has no brief or sandbox. The model
// policy refuses --tier, --model and --effort for it (policy.mjs).
const NOT_FOR_COMMANDS = ["brief", "no-edit", "sandbox", "confine", "offline", "no-publish", "allow-merge", "allow-domain", "strict-allowlist", "scrub-env", "no-scrub-env", "untrusted", "protect", "verify-on-stop", "area"];
const DURATION = /^\d+(?:\.\d+)?(?:ms|s|m|h)?$/;

// A command task's command and its options, checked: { argv, done, timeout, reused }. Started
// again without a command after `--`, it re-runs the previous attempt's command, with that
// attempt's --done and --timeout unless new ones are given.
function commandOf(args, prev) {
  const given = NOT_FOR_COMMANDS.filter((name) => args[name] !== undefined && args[name] !== false);
  if (given.length) refuse(`a command task has no brief, sandbox or pull request: drop ${given.map((name) => `--${name}`).join(", ")}`, 2);
  const reused = !args.passthrough.length;
  const argv = reused ? (prev.agent === COMMAND_AGENT && Array.isArray(prev.command) ? prev.command : null) : args.passthrough;
  if (!argv?.length || !argv[0]) refuse("give the command after --: start RUN TASK --agent command --why TEXT -- COMMAND [ARG...]", 2);
  const done = args.done ?? (reused ? prev.doneMarker ?? null : null);
  if (done !== null && !String(done).trim()) refuse("--done needs a marker: text the command prints when it has done its work", 2);
  const timeout = args.timeout ?? (reused ? prev.commandTimeout ?? null : null);
  if (timeout !== null && !DURATION.test(String(timeout).trim())) refuse(`bad --timeout "${timeout}" (use e.g. 90s, 10m, 2h)`, 2);
  return { argv, done, timeout, reused };
}

// The tier of the task whose shell runs this command ({ run, task, agent, tier }), from AGENT_ORCH_RUN
// and AGENT_ORCH_TASK; null for a session that no task started, and for a command task, which has no
// tier. A Claude task recorded before Claude had tiers ran `complex`.
function callerTier() {
  const runId = process.env.AGENT_ORCH_RUN;
  const taskId = process.env.AGENT_ORCH_TASK;
  if (!runId || !taskId) return null;
  const run = runById(runId);
  const record = run && loadTask(run, taskId);
  if (!record || record.coordinator) return null;
  const agent = attemptAgent(record, record.attempt) || record.agent;
  const tier = record.tier || (agent === "claude" ? CLAUDE_DEFAULT_TIER : null);
  let effort = record.effort || null;
  if (record.persistent && tier) {
    try { effort = readPolicy()[agent]?.tiers?.[tier]?.effort || null; } catch { effort = null; }
  }
  return agent === COMMAND_AGENT || !tier ? null : { run: runId, task: taskId, agent, tier, effort };
}

// A delegated agent never starts a stronger model than its own: it was given its task at a tier
// chosen for that task, and handing the work to a stronger model defeats that choice. A coordinator
// holds main-session standing and has no rank cap or inherited ceiling.
// A model the agent's CLI does not list never starts. Every start goes through here (start, dispatch,
// rework, resume, automatic retry, park wake, interrupt and review), so this checks the exact model and
// effort the attempt would run, with the readiness check pick uses (its cache, or a fresh check for a
// model id policy.json does not name).
function refuseUnlisted(key, model, effort) {
  if (!AGENTS[key]?.modelsCmd || !model) return;
  const id = cliModelId(model, effort);
  const status = agentReadiness([key], { env: effectiveAgentEnv(), models: [id] })[key];
  if (status.missingModels?.includes(id)) {
    refuse(`${AGENTS[key].bin} does not list ${id}, so it cannot run here; start another tier, variant or agent (pick leaves it out)`, 2);
  }
  if (status.auth === "no-models") refuse(`${AGENTS[key].bin} cannot run ${id}: it lists none of its models here (${status.missing})`, 2);
}

function refuseStronger(key, tier, variant = null) {
  if (isCoordinatorCaller()) return;
  try {
    const own = callerTier();
    if (own) callerCeiling(own); // A stale caller must not turn the guard off.
    const inherited = process.env.AGENT_ORCH_MAX_TIER;
    const cap = inherited === undefined ? null : ceilingFor(inherited);
    const bounds = [own, cap && {
      agent: "claude", tier: cap.tier,
      run: process.env.AGENT_ORCH_RUN || "environment",
      task: process.env.AGENT_ORCH_TASK || "ceiling",
    }].filter(Boolean);
    for (const bound of bounds) {
      if (!strongerThan({ agent: key, tier }, bound)) continue;
      refuse(`refusing: this command runs in task ${bound.run}/${bound.task}, on ${tierText(bound.agent, bound.tier)}, and ${tierText(key, tier, variant)} is stronger. A delegated agent never starts a stronger model than its own. Do the work at your tier, split it into pieces at your tier or lighter, or ask your orchestrator with \`node ${CLI_PATH} ask "<why it needs a stronger model>"\` (or end with NEEDS DECISION:) so it chooses.`, 2);
    }
  } catch (error) {
    if (error instanceof ModelRefused) refuse(error.message, error.code);
    throw error;
  }
}

// The close and stop that came after `since` (the task as a resume first saw it): what a resume that
// is starting must keep, and why it must start nothing. Null when none came.
function endedSince(since, latest) {
  const ended = {
    ...(latest?.closedAt && latest.closedAt !== since?.closedAt ? { closedAt: latest.closedAt } : {}),
    ...(latest?.stoppedAt && latest.stoppedAt !== since?.stoppedAt ? { stoppedAt: latest.stoppedAt } : {}),
  };
  return Object.keys(ended).length ? ended : null;
}

// The relay arguments of an attempt that resumes the attempt whose arguments were `argv`: the same
// ones, with this attempt's brief and folder, and without the session it resumed (the caller adds
// the one to resume). Every other option is kept as it was: model, effort, timeout, sandbox,
// network, permission rules, and what was passed after `--`.
function flagValue(argv, flag) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return null;
}

const VALUE_FLAGS = new Set(["--brief", "--cd", "--lane", "--out-dir", "--timeout", "--model", "--effort", "--max-turns", "--max-budget-usd", "--autocompact", "--session", "--allow-domain", "--deny", "--allow", "--allow-write", "--auto-allow", "--deny-env", "--deny-write", "--deny-read", "--protect", "--stop-hook", "--subagent-model", "--subagent-effort", "--web-search", "--sandbox", "--keep-env", "--api-key-home"]);
function rebaseRelayArgs(argv, brief, outDir, override = null, policy = null) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    // Each attempt decides its own billing (api-billing.mjs), so the earlier one's is not kept.
    if (word === "--resume-last" || word === "--allow-account-switch" || word.startsWith("--session=") || word.startsWith("--stop-hook=") || word.startsWith("--api-key-home=")) continue;
    if (word.startsWith("--out-dir=")) {
      out.push("--out-dir", outDir);
      continue;
    }
    if (override && (word.startsWith("--model=") || word.startsWith("--effort="))) continue;
    if (word.startsWith("--model=")) {
      out.push(`--model=${resolveModel(word.slice("--model=".length), policy)}`);
      continue;
    }
    if (word.startsWith("--subagent-model=")) {
      out.push(`--subagent-model=${resolveModel(word.slice("--subagent-model=".length), policy)}`);
      continue;
    }
    if (!VALUE_FLAGS.has(word)) {
      out.push(word);
      continue;
    }
    const value = argv[++i];
    if (word === "--session" || word === "--stop-hook" || word === "--api-key-home") continue;
    if (override && (word === "--model" || word === "--effort")) continue;
    const nextValue = word === "--brief" ? brief
      : word === "--out-dir" ? outDir
      : (word === "--model" || word === "--subagent-model") ? resolveModel(value, policy)
      : value;
    out.push(word, nextValue);
  }
  if (override?.model) {
    out.push("--model", override.model);
    if (override.effort) out.push("--effort", override.effort);
  }
  return out;
}

// Why a task cannot start in `cd`, which is gone. A worktree that cleanup collected after its task
// was closed or integrated keeps its branch, so the message says how to bring the folder back.
function missingDirectory(run, id, prev, cd) {
  const collected = prev?.removedWorktree;
  if (collected && path.resolve(collected.path || "") === cd) {
    return `task ${id}'s worktree was collected after the task was closed or integrated; its branch ${collected.branch} is kept. Restore the folder with \`node ${CLI_PATH} worktree ${run.id} ${id}\`, then start again`;
  }
  return `--cd does not exist: ${cd}`;
}

// Start one task from parsed `start` arguments; `dispatch` calls it too. `extra` holds fields to
// record in the task, such as its plan entry. Returns the saved task and the text `start` prints.
// A resume of a task that has an attempt claims that attempt first (steer.mjs, resumeLock), so two
// resumes never both start the next attempt; `args.parkClaim` brings a claim the caller holds (a
// park watcher's or an interrupt's), whose `since` is the task as it first saw it. Arguments only
// callers pass: `relayFrom`, the relay arguments of the attempt this one resumes, kept but for the
// brief, the folder and the session; `briefData`, text the brief carries after the brief file, such
// as messages, which is never checked for template markers; `check`, which runs every check of a
// start without starting anything, also while the task's relay still runs (the caller stops it).
export function startTask(args, extra = {}) {
  for (;;) {
    try { return prepareStart(args, extra)(); }
    catch (error) { if (!(error instanceof AdmissionRevoked)) throw error; }
  }
}

// The plan's checks on a task's first start, against the tasks that run now: it must be in the plan
// (or --unplanned), its dependencies integrated, and it must not share an owned path or a resource
// with a running task; --force skips the last two. A coordinator holds no owned path: it manages
// the run's tasks, so it neither conflicts with them nor they with it. Run when a start is validated
// and again at each launch attempt, since a start that waits for the machine sees the run change
// meanwhile. Returns the plan fields to record in the task.
function planChecks(run, id, args, previous, { note = false } = {}) {
  const plan = readPlan(run.dir);
  const entry = plan?.tasks.find((task) => task.id === id);
  if (plan && !previous?.attempt) {
    const rows = listTasks(run);
    if (!entry && !args.unplanned && !previous?.unplanned) {
      refuse(`task ${id} is not in the plan; add it with plan, or pass --unplanned to record the exception`);
    }
    const badType = entry && typeProblem(entry);
    if (badType) {
      refuse(`cannot start ${id}: ${badType}; replace or remove it in the plan and record it again`);
    }
    const badScores = !args.coordinator && args.agent !== COMMAND_AGENT && entry && scoresProblem(entry.scores);
    if (badScores) {
      refuse(`cannot start ${id}: ${badScores}; fix or remove scores in the plan and record it again`);
    }
    const badArea = !args.coordinator && args.agent !== COMMAND_AGENT && entry && areaProblem(entry.area, "area");
    if (badArea) refuse(`cannot start ${id}: ${badArea}; fix or remove it in the plan and record it again`);
    const nonEditing = Boolean(args["read-only"] || args["no-edit"] || args.agent === COMMAND_AGENT || args.coordinator);
    const reservation = { ...(entry || { id, owns: nonEditing ? [] : ["."] }), ...(args.coordinator ? { owns: [], resources: [] } : {}), agent: args.agent, readOnly: nonEditing };
    const phases = phaseMap(run, rows, plan);
    const waiting = (entry?.dependsOn || []).filter((dep) => phases.get(dep) !== "integrated");
    const held = rows.filter((row) => row.id !== id && row.state === "running" && row.phase !== "parked" && !row.coordinator).map((row) => {
      const record = loadTask(run, row.id);
      const current = plan.tasks.find((task) => task.id === row.id);
      const original = record?.plan || current || { id: row.id, owns: record?.readOnly || record?.noEdit ? [] : ["."] };
      return { ...original, agent: record?.agent || original.agent, readOnly: Boolean(record?.readOnly || record?.noEdit || record?.agent === COMMAND_AGENT),
        owns: [...new Set([...(original.owns || []), ...(current?.owns || [])])],
        resources: [...new Set([...(original.resources || []), ...(current?.resources || [])])] };
    });
    const conflicts = runningConflicts(reservation, held);
    if (!args.force && (waiting.length || conflicts.length)) {
      const reasons = [
        waiting.length ? `waits on ${waiting.join(", ")} (not integrated)` : null,
        ...conflicts.map((c) => `conflicts with running task ${c.b}: ${[...c.paths, ...c.resources].join(", ")}`),
      ].filter(Boolean);
      refuse(`cannot start ${id}: ${reasons.join("; ")}; --force overrides the plan checks`);
    }
    return entry ? { plan: entry } : { unplanned: true, unplannedAt: previous?.unplannedAt || new Date().toISOString() };
  }
  if (note && !plan && !previous?.attempt && listTasks(run).filter((row) => row.attempt).length === 2) {
    process.stderr.write(`note: this run is reaching its third task without a plan; use node ${CLI_PATH} plan ${run.id} FILE to coordinate dependencies and owned paths\n`);
  }
  return {};
}

// Every check of a start that does not depend on the machine, done once. Returns the function that
// takes the machine lock, checks admission and launches; `start --wait` calls it again while the
// machine is full.
function prepareStart(args, extra = {}) {
  const callerIsCoordinator = isCoordinatorCaller();
  const dDepth = delegateDepth();
  const passthrough = args.passthrough || [];
  if (args.coordinator && (DEPTH > 0 || COORDINATOR)) {
    refuse("only a main session (depth 0) may start a coordinator; a delegated agent or another coordinator cannot start one", 2);
  }
  if (dDepth >= MAX_NEST_DEPTH && !args["allow-nested"]) {
    refuse(`refusing to dispatch: this agent is ${dDepth} levels below the user's session, the most allowed (AGENT_ORCH_MAX_DEPTH=${MAX_NEST_DEPTH}); do the work yourself`);
  }
  const run = loadRun(args._[0]);
  const id = validTask(args._[1]);
  const previous = loadTask(run, id);
  // A coordinator taken over (`takeover`) has ended for good: nothing starts it again.
  if (previous?.takenOver) refuse(`task ${id} was taken over at ${previous.takenOver.at}, so it never runs again; start a new task instead`, 2);
  const hasModelOverride = args.model !== undefined || args.effort !== undefined
    || passthrough.some((arg) => arg === "--model" || arg.startsWith("--model=") || arg === "--effort" || arg.startsWith("--effort="));
  const hasScoreFlags = SCORE_NAMES.some((k) => args[k] !== undefined && args[k] !== null);
  const prevCoordAgent = previous?.attempt && previous.coordinator
    ? (attemptAgent(previous, previous.attempt) || previous.agent || "claude")
    : null;
  if (args.coordinator) {
    if (args.persistent) refuse(persistentRefusal("coordinator", null, loadPolicy(), "a coordinator"), 2);
    if (previous?.attempt && !previous.coordinator) refuse(`task ${id} was started as a regular task, not a coordinator; start a new task with --coordinator`, 2);
    if (prevCoordAgent) {
      if (args.agent !== undefined && args.agent !== prevCoordAgent) {
        refuse(`task ${id} is a ${prevCoordAgent} coordinator and cannot switch to --agent ${args.agent}`, 2);
      }
    } else if (args.agent === "codex") {
      refuse("--coordinator cannot run on --agent codex: Codex has no per-run inbox hook for managing workers; omit --agent (defaults to Gemini when ready, else Claude) or pass --agent gemini or --agent claude", 2);
    } else if (args.agent !== undefined && !COORDINATOR_AGENTS.has(args.agent)) {
      refuse(`--coordinator supports --agent gemini or --agent claude (got --agent ${args.agent})`, 2);
    }
    if (args.tier !== undefined) refuse("--coordinator cannot be combined with --tier (a Gemini lead runs policy.json's complex tier and a Claude lead runs the main session's model)", 2);
    if (args.variant !== undefined) refuse("--coordinator cannot be combined with --variant (a lead does not take a policy variant)", 2);
    if (hasScoreFlags) refuse("--coordinator cannot be combined with score flags (--scope, --knowledge, --ambiguity)", 2);
    if (hasModelOverride) refuse("--coordinator takes no --model or --effort (a Gemini lead uses policy.json's complex tier and a Claude lead follows the launching main Claude session's model and effort)", 2);
  } else if (previous?.coordinator) {
    if (DEPTH > 0 || COORDINATOR) refuse("only a main session (depth 0) may start or resume a coordinator", 2);
    if (args.persistent) refuse(persistentRefusal("coordinator", null, loadPolicy(), "a coordinator"), 2);
    const expectedAgent = prevCoordAgent || "claude";
    if (args.agent !== undefined && args.agent !== expectedAgent) {
      refuse(`task ${id} is a ${expectedAgent} coordinator and cannot switch to --agent ${args.agent}`, 2);
    }
    const coordModelDesc = expectedAgent === "gemini"
      ? "runs policy.json's gemini complex tier"
      : "follows the main session's model";
    if (args.tier !== undefined || hasModelOverride) refuse(`task ${id} is a coordinator and ${coordModelDesc}; omit --tier, --model and --effort`, 2);
    if (args.variant !== undefined) refuse(`task ${id} is a coordinator and ${coordModelDesc}; omit --variant`, 2);
    if (hasScoreFlags) refuse(`task ${id} is a coordinator and ${coordModelDesc}; omit score flags (--scope, --knowledge, --ambiguity)`, 2);
  }
  const isCoordinator = Boolean(args.coordinator || previous?.coordinator);
  if (isCoordinator && args.area !== undefined) refuse("a coordinator takes no --area; give --area to the tasks it starts", 2);
  if (args.handover && !isCoordinator) refuse("--handover applies to --coordinator only", 2);
  // A legacy coordinator started before `--handover` existed has no `handover` marker on its task
  // record: while live (park wake, interrupt resume, or automatic retry) it keeps whole-run scope;
  // a fresh start after it ends gets the new default unless `--handover` is passed.
  const legacyLiveResume = Boolean(
    previous?.attempt && previous.handover === undefined &&
    (args.parkClaim || extra.attemptReason === "retry" || extra.attemptReason === "interrupt")
  );
  const handover = isCoordinator
    ? Boolean(args.handover || (previous?.attempt && previous.handover === true) || legacyLiveResume)
    : false;
  // One coordinator runs in a run at a time: --force does not override this. `launch` checks again
  // under the machine lock, for a start that waited for it.
  const oneCoordinator = () => {
    const other = isCoordinator ? liveCoordinator(run, { except: id }) : null;
    if (other) refuse(`coordinator ${shownName(other)} already runs in run ${run.id}, and one coordinator runs in a run at a time; send it the new work, or take it over (takeover) or wait for it to end before starting another`);
  };
  oneCoordinator();
  if (args.auto && args["no-auto"]) refuse("cannot combine --auto and --no-auto", 2);
  let key = null;
  let leadLine = null;
  let geminiFallbackReason = null;
  let claudeOptionReason = null;
  let coordPolicy = null;
  let coordAgentChoice = null;
  if (isCoordinator) {
    try {
      coordPolicy = readPolicy();
    } catch (error) {
      if (error instanceof ModelRefused) refuse(error.message, 1);
      throw error;
    }
    if (prevCoordAgent) {
      key = prevCoordAgent;
      if (key === "gemini") {
        const check = geminiLeadReadiness(coordPolicy);
        if (!check.ok) refuse(`cannot resume Gemini lead ${id}: ${check.reason}${check.fix ? ` (${check.fix})` : ""}`, 2);
        coordAgentChoice = "resume-gemini";
      }
    } else if (args.agent === "gemini") {
      const check = geminiLeadReadiness(coordPolicy);
      if (!check.ok) refuse(`cannot start a Gemini lead: ${check.reason}${check.fix ? ` (${check.fix})` : ""}; pass --agent claude to run the lead on Claude instead`, 2);
      key = "gemini";
      coordAgentChoice = "explicit-gemini";
    } else if (args.agent === "claude") {
      key = "claude";
    } else {
      const claudeOption = claudeLeadOption(args, passthrough);
      if (claudeOption) {
        key = "claude";
        claudeOptionReason = claudeOption;
        leadLine = `claude (${claudeOption})`;
      } else {
        const check = geminiLeadReadiness(coordPolicy);
        if (check.ok) {
          key = "gemini";
          leadLine = "gemini (default: Gemini is ready)";
        } else {
          key = "claude";
          geminiFallbackReason = check.reason;
          leadLine = `claude (fallback: Gemini is not ready — ${check.reason})`;
        }
        coordAgentChoice = "default";
      }
    }
  }
  const effectiveArgs = isCoordinator ? { ...args, agent: key, coordinator: true } : args;
  extra = { ...extra, ...planChecks(run, id, effectiveArgs, previous, { note: true }) };
  if (!isCoordinator) key = args.agent || refuse("--agent is required (see: node orch.mjs agents)", 2);
  if (key === COMMAND_AGENT) return () => startCommand(run, id, args, extra);
  if (passthrough.some((arg) => arg === "--out-dir" || arg.startsWith("--out-dir="))) {
    refuse("--out-dir cannot be passed after --: the orchestrator sets each attempt's output folder", 2);
  }
  if (passthrough.some((arg) => arg === "--cd" || arg.startsWith("--cd="))) {
    refuse("--cd cannot be passed after --: set the task directory before --", 2);
  }
  if (isCoordinator && passthrough.some((arg) => arg === "--api-key-home" || arg.startsWith("--api-key-home="))) {
    refuse("a coordinator task cannot use --api-key-home", 2);
  }
  if (!Object.hasOwn(AGENTS, key)) refuse(`unsupported agent "${key}" (choose: ${Object.keys(AGENTS).join(", ")}, or ${COMMAND_AGENT} to run a command with no model)`, 2);
  const parsedScores = parseScoreFlags(args);
  if (!parsedScores.ok) refuse(parsedScores.error, 2);
  const badArea = areaProblem(args.area);
  if (badArea) refuse(badArea, 2);
  const readOnly = Boolean(args["read-only"]);
  const noEdit = Boolean(args["no-edit"]);
  if (noEdit && process.platform === "win32") {
    refuse("--no-edit is not supported on Windows yet", 2);
  }
  if (readOnly && noEdit) {
    refuse("cannot combine --read-only and --no-edit: use --read-only for read-only inspection (no shell on Claude, offline on Codex) or --no-edit when the task needs shell or network without editing the repository", 2);
  }
  if (args["max-tier"] !== undefined) refuse("--max-tier applies to --agent command only", 2);
  if (args.done !== undefined) refuse("--done applies to --agent command only", 2);
  if (!args.brief) refuse("--brief FILE is required", 2);
  const briefSource = path.resolve(args.brief);
  if (!fs.existsSync(briefSource) || !fs.readFileSync(briefSource, "utf8").trim()) refuse(`brief is missing or empty: ${briefSource}`, 2);
  const briefText = fs.readFileSync(briefSource, "utf8");
  // A marker is the whole "<fill in: ...>" form on one line; prose that only mentions "<fill in:" is not one.
  const MARKER = /<fill in:[^<>\n]*>/g;
  // Text inside `code spans` only mentions the syntax; template markers are never quoted.
  const unquoted = briefText.replace(/`[^`\n]*`/g, "");
  const markers = unquoted.match(MARKER) || [];
  if (markers.length) {
    const line = unquoted.split(/\r?\n/).find((line) => line.match(MARKER));
    refuse(`brief contains ${markers.length} unfilled marker${markers.length === 1 ? "" : "s"}: ${line.trim()}`, 2);
  }
  const relay = findRelay(key) || refuse(`no ${relayFolder(key)} relay found in: ${SKILL_ROOTS.join(", ")}`);

  const saved = loadTask(run, id) || { id, createdAt: new Date().toISOString() };
  // The area Claude's safeguards flag (safeguards.mjs) stays with the task: every later attempt and
  // suggestion reads it from the record. `launch` reads it again, since the plan can change while a
  // start waits for the machine.
  const areaNow = () => (isCoordinator ? null : args.area || validArea(saved.area) || validArea(readPlan(run.dir)?.tasks?.find((t) => t.id === id)?.area));
  const plannedArea = areaNow();
  const prev = serving(run, args, plannedArea ? { ...saved, area: plannedArea } : saved);
  const previousRow = prev.attempt ? describe(run, prev) : null;
  const previousAttempts = (previousRow?.attempts || []).slice().reverse();
  const sameAgent = Boolean(prev.attempt && prev.agent === key);
  // A new task needs --tier (modelFor refuses it without). A Claude follow-up keeps the earlier
  // attempt's tier until repeated failures escalate it; Claude tasks recorded before tiers ran
  // `complex`. A coordinator has no tier and resolves the launching main Claude session's model
  // again at every new attempt.
  const prevTier = isCoordinator ? null : sameAgent ? prev.tier || (key === "claude" ? CLAUDE_DEFAULT_TIER : null) : null;
  const automatic = !isCoordinator && sameAgent && !args.tier && !args["no-escalate"]
    ? escalationFor(prev, previousAttempts, { readiness: (agents) => agentReadiness(agents, { env: effectiveAgentEnv() }) }) : null;
  if (automatic?.refusal) refuse(automatic.refusal, 2);
  let escalation = automatic?.note || null;
  const tierArgs = automatic?.tier ? { ...args, tier: automatic.tier } : args;
  let choice;
  let policy = null;
  let persistent = false;
  let droppedVariant = false;
  if (isCoordinator) {
    policy = coordPolicy;
    if (key === "gemini") {
      const spec = geminiLeadSpec(policy);
      if (!spec) refuse("cannot start a Gemini lead: policy.json defines no gemini complex tier", 2);
      choice = { tier: null, model: spec.model, effort: spec.effort };
    } else {
      const resolved = launcherClaudeModel(run);
      if (!resolved.ok) {
        refuse(
          geminiFallbackReason
            ? `Gemini is not ready (${geminiFallbackReason}), so the lead fell back to Claude: ${resolved.reason}`
            : claudeOptionReason
              ? `${claudeOptionReason}: ${resolved.reason}`
              : resolved.reason,
          2,
        );
      }
      choice = { tier: null, model: resolveModel(resolved.model, policy), effort: resolved.effort };
    }
  } else {
    try {
      policy = loadPolicy();
      if (args.persistent && !tierArgs.tier && !prevTier && !Object.values(policy[key]?.tiers || {}).some((t) => Boolean(t.persistent))) {
        refuse(persistentRefusal(key, null, policy), 2);
      }
      if (args.persistent && args.effort !== undefined) {
        refuse("--persistent cannot be combined with --effort (Persistent mode sets the effort to persistent)", 2);
      }
      // A tier variant (--variant) carries over to every later attempt that keeps the agent and tier
      // (a rework, resume, retry, park wake or interrupt), as --persistent does.
      const keptTier = !tierArgs.tier || tierArgs.tier === prevTier;
      // One that policy.json no longer lists (such as Claude frontier's old fable-high) is dropped,
      // and the task goes on with its tier's own model.
      const kept = args.variant === undefined && sameAgent && keptTier && prev.variant ? prev.variant : null;
      droppedVariant = Boolean(kept && !variantOf(policy[key]?.tiers?.[prevTier], kept));
      const variant = args.variant ?? (kept && !droppedVariant ? kept : undefined);
      const modelArgs = { ...(!tierArgs.tier && prevTier ? { ...tierArgs, tier: prevTier } : tierArgs), ...(variant !== undefined ? { variant } : {}) };
      choice = modelFor(key, modelArgs, prevTier);
      persistent = Boolean(args.persistent || (sameAgent && prev.persistent && keptTier));
      if (persistent && choice.variant) refuse(`--variant ${choice.variant} runs its own model and effort, so it cannot run in Persistent mode`, 2);
      if (persistent) {
        const refusal = persistentRefusal(key, choice.tier, policy)
          || persistentCliRefusal(key, persistentTierSpec(key, choice.tier, policy));
        if (refusal) refuse(refusal, 2);
        if (!callerIsCoordinator && process.env.AGENT_ORCH_MAX_EFFORT) {
          refuse(`--persistent cannot be used under AGENT_ORCH_MAX_EFFORT=${process.env.AGENT_ORCH_MAX_EFFORT}`, 2);
        }
        choice.effort = "persistent";
      } else if (!callerIsCoordinator && process.env.AGENT_ORCH_MAX_EFFORT !== undefined) {
        // A variant runs its own model and effort, and only that effort counts toward its record, so a
        // start that names one is refused above the ceiling (pick leaves it out there) rather than
        // lowered. A later attempt that inherits a variant is lowered, as a tier's is.
        const lowered = lowerEffort(choice.effort, process.env.AGENT_ORCH_MAX_EFFORT);
        if (args.variant !== undefined && choice.variant && lowered !== choice.effort) {
          refuse(`--variant ${choice.variant} runs at effort ${choice.effort}, above AGENT_ORCH_MAX_EFFORT=${process.env.AGENT_ORCH_MAX_EFFORT}; omit --variant to run the tier's own model`, 2);
        }
        choice.effort = lowered;
      }
    } catch (error) {
      // A refused start, not an exit: `dispatch` goes on with its other tasks.
      if (error instanceof ModelRefused) refuse(error.message, error.code);
      throw error;
    }
  }
  const { tier } = choice;
  // A resume that keeps the relay's arguments keeps the model and effort they name, except for a
  // coordinator (resolved fresh from the main session's transcript) and a retired model (replaced
  // with the tier's current model and effort, or its `retired` map target when no tier applies), and
  // for a variant policy.json no longer lists.
  const keep = Array.isArray(args.relayFrom) && args.relayFrom.includes("--brief") && args.relayFrom.includes("--out-dir") && sameAgent;
  const relayModel = keep ? flagValue(args.relayFrom, "--model") : null;
  const rawModel = keep && !isCoordinator ? (prev.model ?? relayModel ?? choice.model) : choice.model;
  const rawRetired = Boolean((rawModel && resolveModel(rawModel, policy) !== rawModel)
    || (relayModel && resolveModel(relayModel, policy) !== relayModel));
  const replaced = rawRetired || droppedVariant;
  const model = replaced ? (choice.model || resolveModel(rawModel, policy)) : resolveModel(rawModel, policy);
  const effort = keep && !isCoordinator && !replaced ? (prev.effort ?? null) : choice.effort;
  if (!isCoordinator && !escalation && extra.attemptReason !== "retry") escalation = failureHint(prev, previousAttempts, key, tier);
  if (!isCoordinator) refuseStronger(key, tier, choice.variant || null);
  if (!isCoordinator || key === "gemini") refuseUnlisted(key, model, effort);
  const callerHasSession = passthrough.some((arg) => arg === "--session" || arg.startsWith("--session=") || arg === "--resume-last");
  const candidate = callerHasSession ? null : returnSession(run, id, prev, previousRow, key);
  const freshGemini = key === "gemini" && candidate && candidate.attempt < (prev.firstAntigravityAttempt ?? Infinity);
  const returned = freshGemini ? null : candidate;
  // The session this start resumes, for the guard below and for the relay: the one the caller names,
  // else the task's own on an automatic escalation, else the one it returns to.
  const resumes = (callerHasSession ? sessionOf(passthrough) : automatic?.tier ? previousRow?.session : returned?.session) || null;
  // The last relay path is overwritten when a task switches agents. Remember where
  // Antigravity history starts so even a return to Gemini cannot reuse an older id.
  if (key === "gemini" && prev.attempt) {
    const requested = sessionOf(passthrough) || (automatic?.tier && previousRow.session);
    const legacy = previousAttempts.some((a) => a.agent === "gemini" && a.session === requested
      && a.n < (prev.firstAntigravityAttempt ?? Infinity));
    if ((requested && legacy) || (previousRow.legacyGemini && (callerHasSession || requested))) {
      refuse("cannot resume an older Gemini session on Antigravity. Start a fresh task with a new id and no --session", 2);
    }
  }
  const ownRelayRuns = relayAlive(prev.pid, null, prev.outDir);
  if (!args.check && ownRelayRuns) refuse(`task ${id} is already running (pid ${prev.pid})`);
  // An automatic escalation of a Claude or Codex task is deliberately not held back, nor is a Codex
  // session that the caller names.
  const guarded = key === "gemini" || returned || (key === "claude" && callerHasSession);
  if (!ownRelayRuns && guarded) refuseRunningSession(id, key, resumes);
  const cd = path.resolve(args.cd || prev.cd || run.repo);
  if (!fs.existsSync(cd)) refuse(missingDirectory(run, id, prev, cd));
  // The orchestrator chooses the agent and tier by assessing the task; record why. A follow-up
  // attempt with the same agent and tier keeps the earlier reason unless a new one is given, also when
  // its variant was dropped from policy.json.
  const keepsChoice = isCoordinator ? Boolean(sameAgent && prev.coordinator) : sameAgent && prevTier === tier && (droppedVariant || (prev.variant || null) === (choice.variant || null));
  // --offline, --sandbox, --untrusted, --strict-allowlist, --allow-domain, --scrub-env, and
  // --protect are task-level security settings: carry them over across every later attempt and
  // agent change unless the manager explicitly changes them.
  const planDoc = readPlan(run.dir);
  const planEntry = extra.plan || planDoc?.tasks?.find((t) => t.id === id) || null;
  const hasPrev = Boolean(prev.attempt);
  const independent = Boolean(args.independent || (hasPrev && prev.independent) || (!hasPrev && planEntry?.independent));
  const offline = Boolean(args.offline || (hasPrev && prev.offline));
  const untrusted = Boolean(args.untrusted || (hasPrev && prev.untrusted));
  const sandbox = Boolean(args.sandbox || untrusted || (hasPrev && prev.sandboxRequested));
  const strictAllowlist = Boolean(args["strict-allowlist"] || untrusted || (hasPrev && prev.strictAllowlist));
  // `--untrusted` passed only to the relay (after `--`) stays out of task-level `untrusted` so
  // task-level flag inference and refusals match bfb3aaf, while still persisting to follow-up relays.
  const relayUntrusted = !untrusted && Boolean(
    passthrough.includes("--untrusted")
    || (keep && Array.isArray(args.relayFrom) && args.relayFrom.includes("--untrusted"))
    || (hasPrev && (prev.relayUntrusted || (!prev.untrusted && Array.isArray(prev.argv) && prev.argv.includes("--untrusted")))),
  );
  const allowDomains = Array.isArray(args["allow-domain"]) && args["allow-domain"].length
    ? [...new Set(args["allow-domain"])]
    : (hasPrev && Array.isArray(prev.allowDomains) ? prev.allowDomains : []);
  const scrubEnv = args["no-scrub-env"]
    ? false
    : args["scrub-env"] || untrusted
      ? true
      : hasPrev && prev.scrubEnv !== undefined
        ? Boolean(prev.scrubEnv || args.sandbox || args.offline)
        : Boolean(sandbox || offline);
  const rawProtect = [
    ...(Array.isArray(planDoc?.protect) ? planDoc.protect : []),
    ...(Array.isArray(planEntry?.protect) ? planEntry.protect : []),
    ...(hasPrev && Array.isArray(prev.protect) ? prev.protect : []),
    ...(Array.isArray(args.protect) ? args.protect : []),
  ];
  const parsedProtect = normalizeProtectList(rawProtect);
  if (!parsedProtect.ok) refuse(parsedProtect.error, 2);
  const protect = parsedProtect.patterns;
  const verifyOnStop = args["verify-on-stop"] !== undefined
    ? String(args["verify-on-stop"]).trim()
    : (sameAgent && prev.verifyOnStop ? prev.verifyOnStop : null);
  const confine = Boolean(args.confine || (sameAgent && prev.confine));
  // A write task publishes (commits, pushes, writes to GitHub) unless the user said to review its
  // work first: --no-publish (or --untrusted), which carries over to follow-up attempts.
  const noPublish = Boolean(args["no-publish"] || untrusted || (hasPrev && prev.noPublish));
  const requestedAllowMerge = Boolean(args["allow-merge"]);
  const allowMerge = Boolean(requestedAllowMerge || (hasPrev && prev.allowMerge && !readOnly && !noEdit && !noPublish && !sandbox && !offline));
  const recipe = recipeFor(run.repo);
  if (recipe?.denyEnv !== undefined && typeof recipe.denyEnv !== "boolean") {
    process.stderr.write(`orch: ignoring invalid "denyEnv" in ${recipe.file}: must be true or false\n`);
  }
  const denyEnv = Boolean(recipe?.denyEnv === true || planDoc?.denyEnv === true || planEntry?.denyEnv === true || (hasPrev && prev.denyEnv));
  const envAuto = process.env.AGENT_ORCH_CLAUDE_AUTO === "1";
  let auto;
  if (args["no-auto"]) auto = false;
  else if (args.auto) auto = true;
  else if (sameAgent && prev.auto !== undefined) auto = Boolean(prev.auto && !readOnly);
  else auto = Boolean(envAuto && key === "claude" && !readOnly && !noEdit);
  const unsupported = unsupportedMode({
    key, offline, confine, auto, readOnly, noEdit, noPublish, allowMerge, sandbox, untrusted,
    strictAllowlist, allowDomains, protect,
    scrubEnv: Boolean(args["scrub-env"]), noScrubEnv: Boolean(args["no-scrub-env"]), effectiveScrubEnv: scrubEnv,
    verifyOnStop: args["verify-on-stop"] !== undefined ? args["verify-on-stop"] : verifyOnStop,
    cd, relay, passthrough,
  });
  if (unsupported) refuse(unsupported, 2);
  if (isCoordinator && key === "gemini") {
    const badArg = unsupportedGeminiRelayArg(passthrough);
    if (badArg) refuse(`antigravity-delegate does not support relay argument ${badArg} after --; omit it or pass --agent claude`, 2);
  }
  const gitCheckout = inspectGitCheckout(cd);
  if (noEdit && !gitCheckout.ok) refuse(gitCheckout.error, 2);
  const notGit = gitCheckout.ok && !gitCheckout.inRepo;
  const why =
    String(args.why ?? "").replace(/\s+/g, " ").trim() ||
    (automatic?.tier ? `${prev.why || "Follow-up"}; ${escalation}` : keepsChoice ? prev.why : null) ||
    refuse(isCoordinator
      ? "--why is required: one line on why this job runs as a coordinator (see references/coordinator.md)"
      : `--why is required: one line on why your assessment of this task picked ${key}${tier ? ` at the ${tier} tier` : ""} (see SKILL.md, "Choose the agent and model")`, 2);
  const sharesRepo = !prev.worktree && path.resolve(cd) === path.resolve(run.repo);

  checkSlots(run, id, args, cd, { writes: !readOnly && !noEdit });
  const agentEnv = readAgentEnv();
  // Claude's effort environment overrides --effort, including values from agent-env.json.
  // Lower those overrides too, so the relay's bounded choice remains effective.
  if (!isCoordinator && !callerIsCoordinator && process.env.AGENT_ORCH_MAX_EFFORT !== undefined) {
    for (const name of ["CLAUDE_CODE_EFFORT_LEVEL", "CLAUDE_CODE_SUBAGENT_EFFORT"]) {
      const inherited = agentEnv[name] ?? process.env[name];
      if (inherited) {
        const bounded = lowerEffort(inherited, process.env.AGENT_ORCH_MAX_EFFORT);
        if (bounded !== inherited) agentEnv[name] = bounded;
      }
    }
  }
  // The relay's rules protect the credential folders of the environment it runs in, which
  // agent-env.json can change, as well as the orchestrator's own.
  const canDelegate = isCoordinator || (!readOnly && !noEdit && !offline && !sandbox && !untrusted && (dDepth + 1) < MAX_NEST_DEPTH);
  const combinedEnv = { ...process.env, ...agentEnv };
  const scrubbed = scrubEnv ? scrubSecretEnv(combinedEnv, { agent: key }) : null;
  const net = relaySafetyArgs({
    key, relay, cd, readOnly, noEdit, offline, sandbox, untrusted, strictAllowlist, allowDomains,
    scrubEnv, subprocessDeny: scrubbed?.subprocessDeny || [], protect, confine, auto, canDelegate,
    repo: run.repo, publish: !noPublish, allowMerge, denyEnv, env: combinedEnv,
  });
  const verifyOnStopSkipped = verifyOnStop && (net.sandboxed || sandbox || offline || untrusted)
    ? "skipped under --sandbox: agent Stop hooks run outside the sandbox and cannot run the check command inside it"
    : null;

  // The context window at which Claude Code compacts the session (compactWindow).
  const compact = key === "claude" ? compactWindow({ ...process.env, ...agentEnv }) : null;

  // The agent this start replaces already held a place: a parked task's watcher, a retry and an
  // interrupt bring their claim on its attempt or retry it. They skip the count, and only they may run
  // without the machine lock when it stays busy.
  const replacement = Boolean(prev.attempt && prev.agent !== COMMAND_AGENT && (args.parkClaim || extra.attemptReason === "retry"));
  const preparedAt = Date.now();
  let launchCalls = 0;
  // Validate before acquiring the machine lock.
  const launch = (owner = () => {}, locked = false) => {
    const waitedInQueue = ++launchCalls > 1 || (Date.now() - preparedAt >= READINESS_TTL_MS);
    // Other starts may have changed the run while this one waited for the machine lock.
    const current = loadTask(run, id) || prev;
    if (current.takenOver) refuse(`task ${id} was taken over at ${current.takenOver.at}, so it never runs again; start a new task instead`, 2);
    if (!args.check && relayAlive(current.pid, current.startedAt, current.outDir)) refuse(`task ${id} is already running`);
    // Another start that began and ended meanwhile: this one was validated against the attempt before.
    if ((current.attempt || 0) !== (prev.attempt || 0)) refuse(`task ${id} was started meanwhile, in attempt ${current.attempt}, so this start started nothing; run \`status\` to see it`);
    // The plan's constraints and the run's limits as they are now, not as validation saw them.
    const area = areaNow();
    const fields = { ...extra, ...planChecks(run, id, effectiveArgs, previous), area: area || undefined };
    const running = checkSlots(run, id, args, cd, { writes: !readOnly && !noEdit });
    oneCoordinator();
    if (admissionEnabled()) {
      const reason = admissionReason(undefined, { replacement: replacement || !locked });
      owner();
      if (reason) refuse(reason, 7);
    }
    owner();
    // Every check has passed: a check run starts nothing.
    if (args.check) return { task: null, text: `${id} can start`, warnings: [] };

    if (isCoordinator && waitedInQueue && coordAgentChoice) {
      let freshPolicy;
      try {
        freshPolicy = readPolicy();
      } catch (error) {
        if (error instanceof ModelRefused) refuse(error.message, 1);
        throw error;
      }
      const fresh = geminiLeadReadiness(freshPolicy, { refresh: true });
      owner();
      if (coordAgentChoice === "default") {
        const freshKey = fresh.ok ? "gemini" : "claude";
        if (freshKey !== key) {
          refuse(
            freshKey === "claude"
              ? `Gemini became unavailable while waiting (${fresh.reason}), so ${id} would now run on Claude instead of Gemini; start ${id} again`
              : `Gemini became ready while waiting, so ${id} would now run on Gemini instead of Claude; start ${id} again`,
            2,
          );
        }
      } else if (!fresh.ok) {
        refuse(`Gemini became unavailable while waiting (${fresh.reason}); start ${id} again`, 2);
      }
    }

    // Resolve a Claude coordinator's model and effort fresh after admission, right before recording
    // and launching, so a queued `--wait` start picks up any `/model` or `/effort` switch made meanwhile.
    let launchModel = model;
    let launchEffort = effort;
    if (isCoordinator && key === "claude") {
      const fresh = launcherClaudeModel(run);
      if (!fresh.ok) {
        refuse(
          geminiFallbackReason
            ? `Gemini is not ready (${geminiFallbackReason}), so the lead fell back to Claude: ${fresh.reason}`
            : claudeOptionReason
              ? `${claudeOptionReason}: ${fresh.reason}`
              : fresh.reason,
          2,
        );
      }
      launchModel = resolveModel(fresh.model, policy);
      launchEffort = fresh.effort;
    }

    // Resuming a parked task ends its park, and exactly one resume (its watcher's, which brings
    // its claim, or this one) may: claim it before writing anything, so a resume that loses changes nothing.
    // Any other resume claims the attempt it replaces, for the same reason.
    const parkClaim = args.parkClaim || claimParked(run, prev, "start") || resumeLock(run, prev, extra.attemptReason === "retry" ? "retry" : "start");
    if (parkClaim?.refused) refuse(parkClaim.refused);
    // A claim the caller brought stays the caller's: it releases it when the start fails, and a start
    // whose admission was revoked runs again with it. Only a claim taken here is given back here.
    const giveBack = () => { if (parkClaim !== args.parkClaim) parkClaim?.release(); };

    const attempt = (prev.attempt || 0) + 1;
    // Why this attempt starts: `retry` comes from retry.mjs; a `changes` verdict on the previous
    // attempt makes this one a rework.
    const lastRound = prev.attempt ? reviewRoundsOf(run, id).at(-1) : null;
    const attemptReason = extra.attemptReason
      || (!prev.attempt ? "first" : lastRound?.verdict === "changes" && lastRound.attempt === prev.attempt ? "rework" : "resume");
    const outDir = path.join(taskDir(run, id), `attempt-${attempt}`);
    const brief = path.join(outDir, "orch-brief.md");
    // A task that can start agents (it writes, reaches the network, and runs outside the sandbox) is
    // told to hand slow side work to them; a coordinator always gets its coordinator note and fixed
    // hand-back, adapted when started in a restricted mode.
    const childDepth = dDepth + 1;
    const shell = !(readOnly && key === "claude");
    // Codex can read its inbox but cannot write questions, replies or wake conditions.
    const canWriteState = shell && !(readOnly && key === "codex");
    const canDelegate = !readOnly && !noEdit && !offline && !sandbox && (isCoordinator || childDepth < MAX_NEST_DEPTH);
    // How much of the attempt's brief is the caller's: its source and data, before the notes below.
    // A fresh continuation reruns that part as the attempt ran it (retry.mjs, continueOnApi).
    let briefBytes = 0;
    let knownNotes; // the ids of the notes shared before the brief was written (deliverMissed)
    // The task's folder decides the recipe, so a hand-made worktree gets its repository's note too.
    const repoNote = shell && !untrusted && !relayUntrusted ? repositoryNote(recipeFor(mainCheckout(cd)), key) : { text: "", warning: "" };
    try {
      owner();
      fs.mkdirSync(outDir, { recursive: true });
      fs.copyFileSync(briefSource, brief);
      // Data the brief carries, such as messages, is passed on as it is: never checked for markers.
      if (args.briefData) fs.appendFileSync(brief, `\n${String(args.briefData).trim()}\n`);
      briefBytes = fs.statSync(brief).size;
      if (isCoordinator) {
        fs.appendFileSync(brief, coordinatorNote({ readOnly, noEdit, offline, sandbox }));
      } else if (canDelegate) {
        fs.appendFileSync(brief, nestingNote(childDepth));
      }
      if (noEdit) {
        fs.appendFileSync(brief, noEditNote({ key, noPublish, sandbox, offline: offline || net.network === "off" }));
      } else if (noPublish && !readOnly && key !== "gemini") {
        // Gemini's relay enforces --no-publish with deny rules, so its brief needs no note about it.
        fs.appendFileSync(brief, publishHoldNote());
      }
      // What this model costs, and the tier's default budget. The measured budget comes from `cost`:
      // a start never reads the tier summary, which goes through every finished task.
      let defaultBudget = null;
      try { defaultBudget = tier ? readPolicy()[key]?.tiers?.[tier]?.budget ?? null : null; } catch { defaultBudget = null; }
      const costText = launchModel ? costNote({ agent: key, tier: tier || "no tier", model: launchModel, price: priceOf(launchModel), defaultBudget, coordinator: isCoordinator, shell, canDelegate }) : "";
      const web = offline || (key === "gemini" && sandbox) ? "\nStay offline. Do not use web tools or remote MCP servers.\n"
        : !shell ? "" : webNote(policy?.firecrawl, key);
      const network = readOnly && key === "codex" && !offline ? "\nThe shell is offline. Use only available hosted tools for web access.\n" : "";
      const decisions = decisionNote(key, { readOnly, noEdit, attemptReason, canWriteState, shell, focusedTests: shell && !isCoordinator });
      const children = waitingChildrenNote(childrenWaitingOn(run, id), { canWriteState });
      const protectionText = protectionBriefNote({
        protect, untrusted, strictAllowlist, allowDomains, scrubEnv, verifyOnStop, verifyOnStopSkipped,
      });
      knownNotes = new Set(sharedNotes(run.dir).map((note) => note.id));
      const sharedText = otherWorkersNote(
        run,
        {
          id,
          agent: key,
          coordinator: isCoordinator,
          plan: planEntry ?? prev.plan,
          reviews: fields.reviews ?? prev.reviews,
          validates: fields.validates ?? prev.validates,
          independent,
          untrusted,
          relayUntrusted,
        },
        { canWriteState, shell },
      );
      // The inbox note stays last: agents and tests find it at the end of the brief.
      fs.appendFileSync(brief, decisions + network + web + (shell ? browserNote() : "") + repoNote.text + protectionText + costText + children + sharedText + inboxNote(run, id, key, { readOnly, shell, canWriteState }));
      // Files the brief points to, such as the messages a parked task's watcher delivers in full.
      for (const [name, text] of Object.entries(args.attemptFiles || {})) fs.writeFileSync(path.join(outDir, path.basename(name)), text);
    } catch (error) {
      giveBack();
      throw error;
    }

    const stopHookCmd = verifyOnStop && !verifyOnStopSkipped
      ? writeVerifyOnStopConfig({ outDir, cmd: verifyOnStop, cwd: cd, agent: key })
      : null;
    const relayArgs = keep
      ? rebaseRelayArgs(args.relayFrom, brief, outDir, isCoordinator || replaced || launchModel !== rawModel ? { model: launchModel, effort: launchEffort } : null, policy)
      : ["--brief", brief, "--cd", cd, "--out-dir", outDir];
    if (!keep) {
      if (readOnly) relayArgs.push("--read-only");
      if (noEdit) relayArgs.push("--no-edit");
      if (args.timeout) relayArgs.push("--timeout", args.timeout);
      // A tier without an effort runs at the CLI's default for its model.
      relayArgs.push("--model", launchModel, ...(launchEffort ? ["--effort", launchEffort] : []));
      relayArgs.push(...net.args);
    }
    if (stopHookCmd) relayArgs.push("--stop-hook", stopHookCmd);
    // Hosted search also works in the read-only shell sandbox, except when strict/untrusted/domain allowlist blocks it.
    if (key === "codex" && !offline && !strictAllowlist && !untrusted && !relayUntrusted && !(allowDomains.length && !allowDomains.includes("*")) && prefersFirecrawl(policy?.firecrawl) &&
        !relayArgs.includes("--web-search") && !passthrough.includes("--web-search")) {
      relayArgs.push("--web-search", "live");
    }
    if (resumes && !callerHasSession) relayArgs.push("--session", resumes);
    relayArgs.push(...passthrough);
    if (relayUntrusted && !relayArgs.includes("--untrusted")) relayArgs.push("--untrusted");
    // Codex does not carry the default workspace sandbox over to a resumed session.
    if (key === "codex" && net.sandboxed && (sessionOf(relayArgs) || relayArgs.includes("--resume-last")) &&
        !relayArgs.some((arg) => arg === "--read-only" || arg === "--sandbox" || arg.startsWith("--sandbox="))) {
      relayArgs.push("--sandbox", "workspace-write");
    }
    // A Codex or Claude attempt bills the API key instead of the plan when it continues a plan
    // limit stop, or soon after one (api-billing.mjs). The relay reads the key itself: only its
    // folder is passed, never the key. Never for a coordinator, or for a relay that runs untrusted
    // (whether the task is --untrusted or the relay got --untrusted itself after `--`).
    const isUntrusted = untrusted || relayUntrusted || relayArgs.includes("--untrusted");
    const billingReason = !isCoordinator && BILLING_AGENTS.has(key)
      ? apiBillingFor(key, prev, { continues: Boolean(extra.apiBilling), untrusted: isUntrusted, env: combinedEnv })
      : null;
    if (extra.apiBilling && !billingReason) {
      giveBack();
      fs.rmSync(outDir, { recursive: true, force: true });
      refuse(`${agentName(key)}'s API-billing fallback is no longer ready`, 2);
    }
    const apiHome = billingReason ? (key === "codex" ? codexApiHome(combinedEnv) : claudeApiHome(combinedEnv)) : null;
    if (apiHome && !relayArgs.some((arg) => arg === "--api-key-home" || arg.startsWith("--api-key-home="))) {
      if (key === "claude" && !relayHasApiKeyHome(relay)) {
        giveBack();
        fs.rmSync(outDir, { recursive: true, force: true });
        refuse("the installed claude-delegate relay has no --api-key-home option; update claude-delegate", 2);
      }
      relayArgs.push("--api-key-home", apiHome);
    }
    const apiBilled = !isCoordinator && BILLING_AGENTS.has(key) && relayArgs.some((arg) => arg === "--api-key-home" || arg.startsWith("--api-key-home="));
    // Resuming a Claude session back on the plan after an earlier API-billed attempt also crosses
    // credentials, so tell the relay to pass --allow-account-switch when Claude supports it.
    if (key === "claude" && !apiBilled && (sessionOf(relayArgs) || relayArgs.includes("--resume-last")) &&
        Object.values(prev.attemptBilling || {}).includes("api") &&
        !relayArgs.includes("--allow-account-switch") &&
        relayHasApiKeyHome(relay)) {
      relayArgs.push("--allow-account-switch");
    }
    if (automatic?.tier) {
      const sessionAt = relayArgs.indexOf("--session");
      const hasSession = relayArgs.includes("--resume-last") || (sessionAt >= 0 && Boolean(relayArgs[sessionAt + 1])) || relayArgs.some((a) => a.startsWith("--session=") && a.length > "--session=".length);
      escalation += hasSession ? "; continuing the same session" : "; this attempt starts a fresh session";
    }

    // The orch task that runs this `start` is the parent this attempt reports to (finish-notice.mjs).
    // The record is ready before the relay starts, so that a resume can record both at once.
    const startedBy = startedByCaller(run, id);
    const recordAttemptModels = isCoordinator || Boolean(prev.attemptModels) || Boolean(prev.attempt);
    const priorAttemptModels = recordAttemptModels ? {
      ...Object.fromEntries(previousAttempts.map((a) => [a.n, a.model]).filter(([, m]) => m)),
      ...(prev.attempt && prev.model ? { [prev.attempt]: prev.model } : {}),
      ...(prev.attemptModels || {}),
    } : null;
    const recordAttemptEfforts = Boolean(prev.attempt) || Boolean(prev.attemptEfforts) || (isCoordinator && Boolean(launchEffort));
    const priorAttemptEfforts = recordAttemptEfforts ? {
      ...(prev.attempt && prev.effort !== undefined ? { [prev.attempt]: prev.effort ?? null } : {}),
      ...(prev.attemptEfforts || {}),
    } : null;
    const scores = isCoordinator ? null : (parsedScores.scores || validScores(prev.scores) || validScores(fields.plan?.scores) || null);
    const priorAttemptScores = !isCoordinator
      ? (prev.attemptScores || (prev.attempt === 1 && validScores(prev.scores) ? { 1: validScores(prev.scores) } : null))
      : null;
    const attemptScores = !isCoordinator && (priorAttemptScores || scores)
      ? { ...(priorAttemptScores || {}), ...(scores ? { [attempt]: scores } : {}) }
      : null;
    const effectiveAuto = keep ? Boolean(prev.auto) : auto;
    const effectiveAllowMerge = keep ? Boolean(prev.allowMerge) : allowMerge;
    const effectiveDenyEnv = keep ? Boolean(prev.denyEnv) : denyEnv;
    const priorAttemptAuto = prev.attemptAuto || (prev.attempt
      ? Object.fromEntries(Array.from({ length: prev.attempt }, (_, i) => [i + 1, Boolean(prev.auto)]))
      : null);
    const priorDenials = prev.attempt ? syncDenialFields(run, prev, previousRow) : {};
    const task = {
      ...prev,
      ...priorDenials,
      ...(isCoordinator ? { coordinator: true, handover } : {}),
      ...(recordAttemptModels ? { attemptModels: { ...priorAttemptModels, [attempt]: launchModel } } : {}),
      ...(recordAttemptEfforts ? { attemptEfforts: { ...priorAttemptEfforts, [attempt]: launchEffort ?? null } } : {}),
      agent: key,
      ...(key === "gemini" ? { firstAntigravityAttempt: prev.firstAntigravityAttempt ?? attempt } : {}),
      tier,
      // The tier variant this attempt runs (start --variant); attemptVariants keeps each attempt's,
      // so the first attempt's variant owns the task's record in stats and pick.
      ...(choice.variant ? { variant: choice.variant } : prev.variant ? { variant: null } : {}),
      ...(choice.variant || prev.attemptVariants ? { attemptVariants: { ...(prev.attemptVariants || {}), [attempt]: choice.variant || null } } : {}),
      ...(scores ? { scores } : {}),
      ...(attemptScores ? { attemptScores } : {}),
      model: launchModel,
      effort: launchEffort,
      ...(persistent ? { persistent: true } : prev.persistent ? { persistent: false } : {}),
      ...(effectiveAuto ? { auto: true } : args["no-auto"] || prev.auto !== undefined ? { auto: false } : {}),
      ...(effectiveAuto || prev.attemptAuto ? { attemptAuto: { ...(priorAttemptAuto || {}), [attempt]: effectiveAuto } } : {}),
      why,
      attemptAgents: { ...(prev.attemptAgents || {}), [attempt]: key },
      attemptTiers: { ...Object.fromEntries(previousAttempts.map((a) => [a.n, a.tier])), [attempt]: tier },
      attemptStops: { ...(prev.attemptStops || {}), ...(prev.stoppedAt ? { [prev.attempt]: prev.stoppedAt } : {}) },
      automaticEscalations: { ...(prev.automaticEscalations || {}), ...(automatic?.tier ? { [attempt]: { from: prevTier, to: tier } } : {}) },
      ...(compact ? { compactWindows: { ...(prev.compactWindows || {}), [attempt]: compact.record } } : {}),
      // The ceiling this attempt starts under (AGENT_ORCH_MAX_TIER, AGENT_ORCH_MAX_EFFORT): whoever
      // later starts its park watcher restores it (park.mjs, withCeiling), so no resume of the task
      // goes above it, even when an uncapped process such as the dashboard revives the watcher.
      inheritedCeiling: isCoordinator || callerIsCoordinator ? null : (process.env.AGENT_ORCH_MAX_TIER || process.env.AGENT_ORCH_MAX_EFFORT
        ? { maxTier: process.env.AGENT_ORCH_MAX_TIER || null, maxEffort: process.env.AGENT_ORCH_MAX_EFFORT || null }
        : null),
      attemptReason,
      attemptReasons: { ...(prev.attemptReasons || {}), [attempt]: attemptReason },
      ...(apiBilled || prev.attemptBilling ? { attemptBilling: { ...(prev.attemptBilling || {}), [attempt]: apiBilled ? "api" : "plan" } } : {}),
      resumedFrom: returned ? returned.attempt : null,
      ...(returned ? { attemptResumedFrom: { ...(prev.attemptResumedFrom || {}), [attempt]: returned.attempt } } : {}),
      title: args.title ?? prev.title ?? null,
      relay,
      cd,
      briefSource,
      briefBytes,
      readOnly,
      noEdit,
      offline,
      sandboxRequested: sandbox,
      ...(independent ? { independent: true } : {}),
      ...(untrusted ? { untrusted: true } : prev.untrusted ? { untrusted: false } : {}),
      ...(relayUntrusted ? { relayUntrusted: true } : prev.relayUntrusted ? { relayUntrusted: false } : {}),
      ...(strictAllowlist ? { strictAllowlist: true } : prev.strictAllowlist ? { strictAllowlist: false } : {}),
      ...(allowDomains.length ? { allowDomains } : prev.allowDomains ? { allowDomains: [] } : {}),
      ...(scrubEnv ? { scrubEnv: true, scrubbedEnvCount: scrubbed?.scrubbed.length ?? 0 } : args["no-scrub-env"] || prev.scrubEnv !== undefined ? { scrubEnv: false, scrubbedEnvCount: 0 } : {}),
      ...(protect.length ? { protect } : {}),
      ...(verifyOnStop ? { verifyOnStop } : prev.verifyOnStop ? { verifyOnStop: null } : {}),
      ...(verifyOnStopSkipped ? { verifyOnStopSkipped } : prev.verifyOnStopSkipped ? { verifyOnStopSkipped: null } : {}),
      confine,
      noPublish,
      allowMerge: effectiveAllowMerge,
      ...(effectiveDenyEnv ? { denyEnv: true } : {}),
      sandboxed: keep ? prev.sandboxed : net.sandboxed,
      closedAt: null,
      stoppedAt: null, // a start by hand opens a closed or stopped task again; a stop or close since its claim is kept below
      network: keep ? prev.network : net.network,
      attempt,
      outDir,
      pid: null, // set once the relay starts
      argv: relayArgs,
      startedAt: new Date().toISOString(),
      startDepth: dDepth,
      startedBy,
      // Each attempt reports to the task that started it, even after a later attempt starts.
      attemptStartedBy: { ...(prev.attemptStartedBy || {}), [attempt]: startedBy },
      resumedBy: null, // who resumed this attempt by hand (cmdStart passes it), not a park or retry resume
      ...fields,
    };
    // A close or stop that came while this resume was starting (since its claim's holder first saw
    // the task) wins: start nothing.
    const since = parkClaim?.since || prev;
    if (parkClaim) {
      const ended = endedSince(since, loadTask(run, id));
      if (ended) {
        giveBack();
        fs.rmSync(outDir, { recursive: true, force: true });
        refuse(`task ${id} was ${ended.closedAt ? "closed" : "stopped"} while this resume was starting, so it started nothing`);
      }
    }
    let started;
    try {
      // The last revocation check. A start that the system pauses after it and before the relay is
      // spawned can be revoked by another start, which then takes the place, and still spawn when it
      // continues: one agent over the limit. The limit controls load and is not a hard guarantee;
      // waiting on a stopped holder instead would let one paused process block every start.
      owner();
      // An attempt that takes no part must not get the notes that an earlier one left unread.
      if (!takesPart(task)) markRead(taskDir(run, id), readInbox(taskDir(run, id)).filter((m) => !m.read && isShared(m)).map((m) => m.id));
      const relayEnv = {
        ...agentEnv,
        AGENT_ORCH_FIRECRAWL: JSON.stringify(policy?.firecrawl ?? null),
        AGENT_ORCH_INBOX_HOOK: path.join(SKILL_DIR, "scripts", "hooks", "orch-inbox.mjs"),
        ...(net.httpsGit ? gitHttpsEnv(process.env) : {}),
        ...(compact?.env || {}),
        ...(key === "claude" && launchEffort ? { CLAUDE_CODE_EFFORT_LEVEL: launchEffort } : {}),
      };
      started = spawnRelay(run, id, relay, relayArgs, outDir, cd, relayEnv, {
        coordinator: isCoordinator,
        attempt,
        clearCeilings: isCoordinator || callerIsCoordinator,
        clearEffortEnv: key === "claude" && !launchEffort,
        scrubAgent: scrubEnv ? key : null,
        allowMerge: effectiveAllowMerge,
        denyEnv: effectiveDenyEnv,
      });
    } catch (error) {
      giveBack();
      if (error instanceof AdmissionRevoked) throw error;
      failedStart(id, outDir, error);
    }
    task.pid = started.pid;
    task.launch = started.launch;
    // First of all, record the relay: a resume that dies now leaves it for the next claimant to adopt.
    parkClaim?.spawned?.(task);
    // A resume never clears a close or stop that came while it started.
    if (parkClaim) Object.assign(task, endedSince(since, loadTask(run, id)) || {});
    saveTask(run, task);
    deliverMissed(run, task, knownNotes);
    parkClaim?.done(task);
    // A coordinator running again gets back the runs its launcher used while it had ended.
    // With `--handover`, record whole-run handover on run.json and hand existing tasks over.
    if (isCoordinator && !task.closedAt && !task.stoppedAt) {
      const runFile = path.join(run.dir, "run.json");
      const currentRun = readJson(runFile);
      if (handover) {
        const at = currentRun?.handover?.task === id && currentRun.handover.at ? currentRun.handover.at : new Date().toISOString();
        const record = { task: id, at };
        if (currentRun) writeJson(runFile, { ...currentRun, handover: record });
        run.handover = record;
      } else if (currentRun?.handover?.task && currentRun.handover.task !== id) {
        const { handover: _removed, ...rest } = currentRun;
        writeJson(runFile, rest);
        delete run.handover;
      }
      returnReclaimed(run, id);
      watchHandedOver(run, id);
    }
    // Started once the record is saved, so the watcher always reads this attempt. A delegated task,
    // a task that started tasks, and a task that reports to a coordinator get one: when its attempt
    // ends parked, the watcher starts its park watcher (park.mjs).
    if (startedBy || fs.existsSync(path.join(taskDir(run, id), CHILDREN_FILE)) || underLiveCoordinator(run, task)) watchForFinish(run, task);
    if (startedBy) noteChild(run, id, attempt, startedBy);
    const warnings = briefModeWarnings(briefText, {
      agent: key,
      type: task.plan?.type || null,
      readOnly: Boolean(args["read-only"]),
      noEdit,
      offline,
      sandbox,
      noPublish,
    }).map((w) => w.message);
    if (area && key === "claude") warnings.push(claudeAreaWarning(launchModel, area));
    if (repoNote.warning) warnings.push(repoNote.warning);
    const commands = running.filter((t) => t.agent === COMMAND_AGENT);
    if (!readOnly && !noEdit && commands.length) {
      const checkout = checkoutRoot(cd) || cd;
      for (const command of commands) {
        if ((checkoutRoot(command.cd) || command.cd) === checkout) {
          warnings.push(`command task ${command.id} is running in the same worktree (${checkout})`);
        }
      }
    }
    const warn =
      (gitCheckout.inGitDir ? `\nnote: ${cd} is a git directory, not a work tree (no worktree isolation, no diff for review)` :
        notGit ? `\nnote: ${cd} is not a git repository (no worktree isolation, no diff for review)` :
          sharesRepo && !readOnly && !noEdit ? "\nnote: writing in the main checkout; use a worktree when other tasks write in parallel" : "") +
      (waitingWhy(args.why) ? `\n${waitingNote(run.id, id)}` : "");
    const returnNote = returned
      ? `resuming attempt ${returned.attempt}'s ${key} session ${returned.session} (ended ${formatElapsed(Math.max(0, Date.now() - returned.endedMs))} ago, within the ${durationText(returned.windowMs)} cache window)`
      : freshGemini ? "starting a fresh Antigravity session because the earlier Gemini conversation used a different relay" : null;
    const modeLabel = `${task.readOnly ? "read-only" : task.noEdit ? "no-edit" : "write"}${task.auto ? ", auto" : ""}${untrusted ? ", untrusted" : ""}${task.allowMerge ? ", allow-merge" : ""}`;
    const pubLabel = task.readOnly ? "" : task.noEdit ? (noPublish || net.sandboxed ? ", does not edit or publish" : ", does not edit") : noPublish || net.sandboxed ? ", does not publish" : task.allowMerge ? ", may commit, push and merge" : ", may commit and push";
    const netLabel = strictAllowlist ? (allowDomains.length ? `, strict allowlist (${allowDomains.join(", ")})` : ", strict allowlist (network off)") : allowDomains.length ? `, allowlist (${allowDomains.join(", ")})` : "";
    const sandboxLabel = task.readOnly ? "" : net.sandboxed ? (net.network === "on" ? `, sandboxed${netLabel || ", network on"}` : key === "gemini" ? `, sandboxed${netLabel || ", no terminal network"}` : `, sandboxed${netLabel || ", offline"}`) : ", no sandbox";
    const modeLine = (task.readOnly ? `\n  mode: ${readOnlyDescription(key, { sandboxed: net.sandboxed })}` : "")
      + (task.denyEnv ? "\n  secrets: .env* and secret files denied (denyEnv)" : "")
      + (leadLine ? `\n  lead: ${leadLine}` : "")
      + (isCoordinator
        ? handover
          ? "\n  owns: whole run (--handover): every other task of this run reports to it while it runs"
          : "\n  owns: only the tasks it starts (pass --handover to take over the whole run)"
        : "");
    const extraNotes = [
      net.note ? `\nnote: ${net.note}` : "",
      verifyOnStopSkipped ? `\nnote: --verify-on-stop ${verifyOnStopSkipped}` : "",
      escalation ? `\nnote: ${escalation}` : "",
      returnNote ? `\nnote: ${returnNote}` : "",
      apiBilled ? `\nnote: ${billingNote(key, billingReason, apiHome || flagValue(relayArgs, "--api-key-home"))}` : "",
    ].join("");
    const warningLines = warnings.map((w) => `\nwarning: ${w}`).join("");
    return {
      task,
      warnings,
      text: `started ${id} → ${isCoordinator ? "coordinator" : key} ${launchModel} (${launchEffort ? `effort ${launchEffort}` : "default effort"}${isCoordinator ? ", coordinator" : tier ? `, ${tier} tier${choice.variant ? `, variant ${choice.variant}` : ""}` : ""}, ${modeLabel}${pubLabel}${sandboxLabel}) pid ${started.pid}, attempt ${attempt}\n  why: ${why}\n  cd:  ${cd}\n  out: ${outDir}${modeLine}${warn}${extraNotes}${warningLines}\nnext: node ${path.join(SKILL_DIR, "scripts", "orch.mjs")} wait ${run.id}`,
    };
  };
  // A new start never runs uncounted because another start holds the lock: it waits up to 30 seconds,
  // or with --wait until its deadline (trying once more there), then refuses with exit 7. A
  // replacement waits three seconds and then starts without the lock.
  const busy = (reason) => {
    const error = new StartRefused(reason, 7);
    error.admissionKinds = ["lock"];
    throw error;
  };
  return () => admissionEnabled() ? withAdmissionLock(launch, replacement
    ? { deadline: Date.now() + 3000, cancel: args.admissionCancel }
    : { deadline: args.admissionDeadline ?? Date.now() + 30_000, cancel: args.admissionCancel, busy }) : launch();
}

// Refuse a start when the run has no free slot, or when `writes` and another task already writes
// in `cd`; --force overrides both.
function checkSlots(run, id, args, cd, { writes }) {
  let rows = listTasks(run);
  // A revive may adopt a relay that a dead resume left running: then look again before counting.
  if (reviveParked(run, rows.filter((t) => t.id !== id)).length) rows = listTasks(run);
  // A parked task holds no agent, so it leaves its slot free; it still owns its checkout,
  // where only its own resume may write.
  const running = rows.filter((t) => t.state === "running" && t.phase !== "parked");
  const limit = Number(args["max-parallel"] || parallelAt(delegateDepth()));
  if (running.length >= limit && !args.force) {
    refuse(`${running.length} tasks already running (limit ${limit}); wait for one, or pass --force`);
  }
  const writersHere = rows.filter((t) => t.state === "running" && t.id !== id && t.mode.startsWith("write") && path.resolve(t.cd || "") === cd);
  if (writes && writersHere.length && !args.force) {
    refuse(`task ${writersHere[0].id} is already writing in ${cd}; give this task its own worktree, or pass --force`);
  }
  return running;
}

// The context window at which Claude Code auto-compacts a Claude agent's session. Left alone, a
// session with a 1M window compacts only near its end, so every call of a long session re-sends
// up to that much. AGENT_ORCH_CLAUDE_COMPACT_WINDOW sets it: 100k to 1M tokens (300000, 300k,
// 1m), default 300k; `off` leaves Claude Code's own default, and a bad value falls back to the
// default. A CLAUDE_CODE_AUTO_COMPACT_WINDOW the caller's environment (or agent-env.json) already
// sets is kept. Returns { env, record }: the variable for the relay, and what the attempt records.
export const COMPACT_DEFAULT = 300000;
export function compactWindow(env = process.env) {
  const own = env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  if (own !== undefined && String(own).trim()) return { env: {}, record: { value: String(own).trim(), from: "CLAUDE_CODE_AUTO_COMPACT_WINDOW" } };
  const setting = String(env.AGENT_ORCH_CLAUDE_COMPACT_WINDOW ?? "").trim();
  if (/^off$/i.test(setting)) return { env: {}, record: { value: null, from: "AGENT_ORCH_CLAUDE_COMPACT_WINDOW=off" } };
  const m = /^(\d+(?:\.\d+)?)([km])?$/i.exec(setting);
  const tokens = m ? Math.round(Number(m[1]) * ({ k: 1000, m: 1000000 }[(m[2] || "").toLowerCase()] || 1)) : null;
  const valid = tokens !== null && tokens >= 100000 && tokens <= 1000000;
  const value = String(valid ? tokens : COMPACT_DEFAULT);
  return { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: value }, record: { value, from: valid ? "AGENT_ORCH_CLAUDE_COMPACT_WINDOW" : "default" } };
}

// How long after an agent's earlier attempt ended a task returning to that agent resumes its
// session: AGENT_ORCH_RESUME_WINDOW (e.g. 60m, 1h, 0 to disable), default 60m. A bad value falls
// back to the default.
export const DEFAULT_RESUME_WINDOW_MS = 60 * 60 * 1000;
export function resumeWindowMs(value = process.env.AGENT_ORCH_RESUME_WINDOW) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(value ?? "").trim());
  return m ? Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || "s"] : DEFAULT_RESUME_WINDOW_MS;
}

function attemptEndedMs(run, id, prev, attempt) {
  const parsed = attempt.finishedAt ? Date.parse(attempt.finishedAt) : NaN;
  const stopped = prev.attemptStops?.[attempt.n] ? Date.parse(prev.attemptStops[attempt.n]) : NaN;
  if (Number.isFinite(parsed) && Number.isFinite(stopped)) return Math.min(parsed, stopped);
  if (Number.isFinite(parsed)) return parsed;
  if (Number.isFinite(stopped)) return stopped;
  try {
    return fs.statSync(path.join(taskDir(run, id), `attempt-${attempt.n}`, "events.jsonl")).mtimeMs;
  } catch {
    return null;
  }
}

// When a task returns to an agent it ran on earlier (not the immediately previous attempt) and
// the caller passed no --session of its own, resume that agent's latest earlier session while
// its prompt cache is likely still warm (ended at most AGENT_ORCH_RESUME_WINDOW ago).
function returnSession(run, id, prev, previousRow, key) {
  if (!prev.attempt || prev.agent === key) return null;
  const windowMs = resumeWindowMs();
  if (!(windowMs > 0)) return null;
  const prior = (previousRow?.attempts || []).find((a) => a.agent === key && a.session);
  if (!prior) return null;
  const endedMs = attemptEndedMs(run, id, prev, prior);
  if (endedMs === null || Date.now() - endedMs > windowMs) return null;
  return { attempt: prior.n, session: prior.session, endedMs, windowMs };
}

// Refuses a start whose `--session` is a session that a process still runs: a second process
// on it makes two processes write one session. The caller skips this while the task's own relay
// runs: the process on the session may be that relay's, and a start then is refused as "already
// running" anyway (a `--check` passes). It asks `claude agents --json`, or reads the process list for
// Codex and Gemini, and any failure of that, or an id that is not a session id (a name, a path), lets
// the start go on. A process that was told to end a moment ago, as an interrupt does, gets two seconds to go.
function refuseRunningSession(id, key, session) {
  const wanted = sessionIdPrefix(session);
  if (!wanted) return;
  let live = null;
  try {
    live = key === "gemini" ? liveAgySession(wanted) : key === "codex" ? liveCodexSession(wanted, { timeoutMs: 1900 }) : liveClaudeSession(wanted, { timeoutMs: 1900 });
    for (let waited = 0; live && waited < 2000 && processExists(live.pid); waited += 200) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    if (live && !processExists(live.pid)) live = null;
  } catch {
    live = null;
  }
  if (live) refuse(`cannot start ${id}: ${liveSessionReason(live, key)}`);
}

// The session id that relay arguments resume, or null.
function sessionOf(argv) {
  const at = argv.indexOf("--session");
  if (at >= 0) return argv[at + 1] || null;
  return argv.find((a) => a.startsWith("--session="))?.slice("--session=".length) || null;
}

// Record that the calling task started task `id` (attempt `attempt`) of `run`, so that it may park
// while that task runs (runs.mjs, parkBasis), and make sure its own finish watcher runs, which starts
// its park watcher then. Never fails the start.
function noteChild(run, id, attempt, startedBy) {
  try {
    const parentRun = runById(startedBy.run);
    const parent = parentRun && loadTask(parentRun, startedBy.task);
    if (!parent) return;
    recordChild(parentRun, parent.id, run, id, attempt);
    ensureFinishWatcher(parentRun, parent);
  } catch {}
}

// The user's extra environment for agents (agent-env.json), read before creating attempt
// artifacts. A broken optional file must not prevent work, and it cannot change the
// orchestrator's identity or execution setup.
export function readAgentEnv() {
  const envFile = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "agent-orchestrator", "agent-env.json");
  const agentEnv = {};
  try {
    const values = JSON.parse(fs.readFileSync(envFile, "utf8"));
    if (!values || Array.isArray(values) || typeof values !== "object" || Object.entries(values).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || !["string", "number", "boolean"].includes(typeof value) || String(value).includes("\0"))) throw new Error("expected a flat object of environment values");
    const reserved = new Set(["XDG_STATE_HOME", "HOME", "PATH", "NODE_OPTIONS"]);
    for (const [key, value] of Object.entries(values)) {
      if (key.startsWith("AGENT_ORCH_") || reserved.has(key)) process.stderr.write(`orch: ignoring reserved agent environment key ${key}\n`);
      else agentEnv[key] = String(value);
    }
    return agentEnv;
  } catch (error) {
    if (error.code !== "ENOENT") process.stderr.write(`orch: ignoring agent environment ${envFile}: ${error instanceof SyntaxError ? "invalid JSON" : error.message}\n`);
    return {};
  }
}

// Refuse a start whose relay did not start, by either way (detach.mjs): nothing is recorded as
// started. When it is not known whether the relay started (`unknown`), the attempt's folder stays,
// since a relay that did start writes there.
function failedStart(id, outDir, error) {
  if (error.unknown) refuse(`task ${id}: ${error.message}`);
  fs.rmSync(outDir, { recursive: true, force: true });
  refuse(`task ${id} did not start: ${error.message}`);
}

function stripCeilings(env) {
  delete env.AGENT_ORCH_MAX_TIER;
  delete env.AGENT_ORCH_MAX_EFFORT;
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_ORCH_MAX_MODEL_")) delete env[key];
  }
  return env;
}

// Start a relay detached, in its own process group (on macOS through launchd, outside the terminal
// application; detach.mjs), writing its output to the attempt's relay.log, with the variables that
// link what it runs to the task. Returns { pid, launch }: its PID, and how it started, which the
// task records for its attempt. Throws when it could not start.
function spawnRelay(run, id, relay, relayArgs, outDir, cd, env, { coordinator = false, attempt = null, clearCeilings = false, clearEffortEnv = false, allowMerge = false, denyEnv = false, scrubAgent = null } = {}) {
  const log = path.join(outDir, "relay.log");
  const base = clearCeilings ? stripCeilings({ ...process.env }) : { ...process.env };
  let merged = { ...base, ...env };
  try { merged = resolveRetiredEnv(merged, readPolicy()); } catch {}
  if (scrubAgent) merged = scrubSecretEnv(merged, { agent: scrubAgent }).env;
  const childEnv = {
    ...merged,
    AGENT_ORCH_HEAVY_ACTIVE: undefined, // A new agent needs its own heavy admissions.
    AGENT_ORCH_DEPTH: String(delegateDepth() + 1),
    AGENT_ORCH_RUN: run.id,
    AGENT_ORCH_TASK: id,
  };
  if (allowMerge) childEnv.AGENT_ORCH_ALLOW_MERGE = "1";
  else delete childEnv.AGENT_ORCH_ALLOW_MERGE;
  if (denyEnv) childEnv.AGENT_ORCH_DENY_ENV = "1";
  else delete childEnv.AGENT_ORCH_DENY_ENV;
  if (clearEffortEnv) delete childEnv.CLAUDE_CODE_EFFORT_LEVEL;
  if (coordinator) {
    childEnv.AGENT_ORCH_COORDINATOR = "1";
    if (attempt !== null) childEnv.AGENT_ORCH_COORDINATOR_ATTEMPT = String(attempt);
  } else {
    delete childEnv.AGENT_ORCH_COORDINATOR;
    delete childEnv.AGENT_ORCH_COORDINATOR_ATTEMPT;
  }
  return startDetached({
    command: nodeBin(),
    args: [relay, ...relayArgs],
    cwd: cd,
    near: [run.repo],
    stdout: log,
    env: childEnv,
  });
}

// Start a command task: COMMAND_RELAY runs the words after `--` as an argument vector, with no
// shell and no model, and writes the files a delegate relay writes (relay.log, events.jsonl,
// result.json). It has no session: each start runs the command again, as a new attempt. It counts
// as read-only, since its work is never committed: `accept` takes it as it is, and it does not
// claim its folder as a writer. Its environment links any agent it starts to the task.
function startCommand(run, id, args, extra) {
  const prev = serving(run, args, loadTask(run, id) || { id, createdAt: new Date().toISOString() });
  if (args.auto) refuse("--auto applies to Claude tasks only (not command tasks)", 2);
  if (args.persistent) refuse(persistentRefusal(COMMAND_AGENT, null, loadPolicy(), "a command task"), 2);
  try {
    modelFor(COMMAND_AGENT, args); // refuses --tier, --model and --effort
  } catch (error) {
    if (error instanceof ModelRefused) refuse(error.message, error.code);
    throw error;
  }
  const agentEnv = readAgentEnv();
  const callerIsCoordinator = isCoordinatorCaller();
  const inheritedEnv = callerIsCoordinator ? stripCeilings({ ...process.env, ...agentEnv }) : { ...process.env, ...agentEnv };
  const dDepth = delegateDepth();
  let maxTier, defaults;
  try {
    const own = callerIsCoordinator ? null : callerTier();
    maxTier = callerIsCoordinator
      ? lowerCeiling(args["max-tier"] ?? prev.maxTier)
      : lowerCeiling(args["max-tier"] ?? prev.maxTier, process.env.AGENT_ORCH_MAX_TIER, callerCeiling(own));
    defaults = ceilingEnv(maxTier, inheritedEnv);
    if (own?.effort) defaults = ceilingEnv(maxTier, {
      ...inheritedEnv,
      AGENT_ORCH_MAX_EFFORT: lowerEffort(defaults.AGENT_ORCH_MAX_EFFORT, own.effort),
    });
  } catch (error) {
    if (error instanceof ModelRefused) refuse(error.message, error.code);
    throw error;
  }
  const { argv, done, timeout, reused } = commandOf(args, prev);
  if (relayAlive(prev.pid, null, prev.outDir)) refuse(`task ${id} is already running (pid ${prev.pid})`);
  const cd = path.resolve(args.cd || prev.cd || run.repo);
  if (!fs.existsSync(cd)) refuse(missingDirectory(run, id, prev, cd));
  const sameAgent = Boolean(prev.attempt && prev.agent === COMMAND_AGENT);
  const line = commandText(argv);
  const why =
    String(args.why ?? "").replace(/\s+/g, " ").trim() ||
    (sameAgent ? prev.why : null) ||
    refuse("--why is required: one line on why this work runs as a command with no model watching it (see SKILL.md, \"Choose the agent and model\")", 2);
  checkSlots(run, id, args, cd, { writes: false });
  // Running it again claims what startTask claims, so two starts never both run: the park of a
  // parked task, whose watcher may be resuming it, or else the attempt it replaces.
  const claim = args.parkClaim || claimParked(run, prev, "start") || resumeLock(run, prev, extra.attemptReason === "retry" ? "retry" : "start");
  if (claim?.refused) refuse(claim.refused);
  const since = claim?.since || prev;
  const attempt = (prev.attempt || 0) + 1;
  const lastRound = prev.attempt ? reviewRoundsOf(run, id).at(-1) : null;
  const attemptReason = extra.attemptReason
    || (!prev.attempt ? "first" : lastRound?.verdict === "changes" && lastRound.attempt === prev.attempt ? "rework" : "resume");
  const outDir = path.join(taskDir(run, id), `attempt-${attempt}`);
  fs.mkdirSync(outDir, { recursive: true });
  const relayArgs = ["--out-dir", outDir, "--cd", cd, ...(done !== null ? ["--done", done] : []), ...(timeout !== null ? ["--timeout", timeout] : []), "--", ...argv];

  const startedBy = startedByCaller(run, id);
  const task = {
    ...prev,
    agent: COMMAND_AGENT,
    tier: null,
    scores: undefined,
    model: null,
    effort: null,
    why,
    attemptAgents: { ...(prev.attemptAgents || {}), [attempt]: COMMAND_AGENT },
    attemptStops: { ...(prev.attemptStops || {}), ...(prev.stoppedAt ? { [prev.attempt]: prev.stoppedAt } : {}) },
    attemptReason,
    attemptReasons: { ...(prev.attemptReasons || {}), [attempt]: attemptReason },
    // The row's title is the command, unless --title names it.
    title: args.title ?? (sameAgent && reused ? prev.title : null) ?? line,
    command: argv,
    maxTier,
    doneMarker: done,
    commandTimeout: timeout,
    relay: COMMAND_RELAY,
    cd,
    readOnly: true,
    noEdit: false,
    offline: false,
    sandboxRequested: false,
    confine: false,
    noPublish: false,
    sandboxed: false,
    closedAt: null,
    stoppedAt: null, // a start by hand opens a closed or stopped task again
    network: "on",
    attempt,
    outDir,
    pid: null, // set once the relay starts
    argv: relayArgs,
    startedAt: new Date().toISOString(),
    startDepth: dDepth,
    startedBy,
    attemptStartedBy: { ...(prev.attemptStartedBy || {}), [attempt]: startedBy },
    resumedBy: null,
    ...extra,
  };
  const ended = claim ? endedSince(since, loadTask(run, id)) : null;
  if (ended) {
    claim.release();
    fs.rmSync(outDir, { recursive: true, force: true });
    refuse(`task ${id} was ${ended.closedAt ? "closed" : "stopped"} while it was starting again, so it started nothing`);
  }
  let started;
  try {
    started = spawnRelay(run, id, COMMAND_RELAY, relayArgs, outDir, cd, { ...agentEnv, ...defaults }, { clearCeilings: callerIsCoordinator });
  } catch (error) {
    claim?.release();
    failedStart(id, outDir, error);
  }
  task.pid = started.pid;
  task.launch = started.launch;
  claim?.spawned?.(task);
  if (claim) Object.assign(task, endedSince(since, loadTask(run, id)) || {});
  saveTask(run, task);
  claim?.done(task);
  if (startedBy || underLiveCoordinator(run, task)) watchForFinish(run, task);
  if (startedBy) noteChild(run, id, attempt, startedBy);
  const opts = [done !== null ? `done marker ${JSON.stringify(done)}` : null, timeout !== null ? `timeout ${timeout}` : null].filter(Boolean);
  return {
    task,
    text: `started ${id} → command (no model${opts.length ? `, ${opts.join(", ")}` : ""}) pid ${started.pid}, attempt ${attempt}\n  run: ${line}\n  why: ${why}\n  cd:  ${cd}\n  out: ${outDir}\nnext: node ${path.join(SKILL_DIR, "scripts", "orch.mjs")} wait ${run.id}`,
  };
}
