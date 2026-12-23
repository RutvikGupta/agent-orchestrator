// Resume a transiently failed turn in its existing session, within a per-task retry budget, and
// continue a Codex or Claude task that its plan's usage limit stopped on API billing (api-billing.mjs).
import fs from "node:fs";
import path from "node:path";
import { BILLING_AGENTS, apiClaimFile, apiFallback, notePlanLimit, untrustedTask } from "./api-billing.mjs";
import { agentName } from "./config.mjs";
import { budgetFor, usdText } from "./cost.mjs";
import { summarizeEvents } from "./events.mjs";
import { resumeSandbox } from "./park.mjs";
import { loadPolicy } from "./policy.mjs";
import { effectiveAgentEnv } from "./readiness.mjs";
import { attemptAgent, loadTask, taskDir } from "./runs.mjs";
import { EVIDENCE_MIN_TASKS, tierEvidence } from "./stats.mjs";
import { readJson } from "./util.mjs";
import { treeCost } from "./commands/cost.mjs";
import { startTask, StartRefused } from "./commands/start.mjs";

// How long an uncounted retry claim may stand before another caller takes it over. A live claim
// lasts only until its caller saves the new attempt, well under this.
const CLAIM_GRACE_MS = 60_000;

export function retryLimit(value = process.env.AGENT_ORCH_MAX_RETRIES) {
  return /^\d+$/.test(value ?? "") && Number.isSafeInteger(Number(value)) ? Number(value) : 1;
}

export function retryTask(run, row, limit = retryLimit()) {
  if (row.limitHit) return continueOnApi(run, row);
  if (row.health !== "transient-error" || row.limitHit || row.closed || !row.session || ["running", "prepared"].includes(row.state)) return null;
  const task = loadTask(run, row.id);
  if (!task || task.closedAt || task.attempt !== row.attempt || (task.retries || 0) >= limit) return null;
  const eventError = task.outDir ? summarizeEvents(task.agent, path.join(task.outDir, "events.jsonl"), task.cd).error : null;
  const error = [row.result?.error, row.result?.stderrTail, eventError, row.result?.finalMessage]
    .find((value) => value && (typeof value !== "string" || value.trim())) || "Transient provider or network error";
  const errorLine = (typeof error === "string" ? error : JSON.stringify(error)).split(/\r?\n/)[0];
  const retries = (task.retries || 0) + 1;
  const brief = path.join(taskDir(run, row.id), `retry-${retries}.md`);
  // The brief is also the claim: concurrent wait and dispatch callers cannot launch the same retry.
  // A claim whose retry was never counted and that is older than the grace was abandoned (its
  // caller was killed, or an older version left it behind): it is taken over, so the task does not
  // lose its automatic retries for good.
  const text = `Your previous turn ended with a transient provider or network error: ${errorLine}. Continue the task from where you left off; do not redo work that is already done. End with the same final report.\n`;
  const claim = () => fs.writeFileSync(brief, text, { flag: "wx" });
  try {
    claim();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    let age = 0;
    try {
      age = Date.now() - fs.statSync(brief).mtimeMs;
    } catch {
      return null; // released since: the next poll claims it
    }
    if (age < CLAIM_GRACE_MS) return null;
    try {
      fs.rmSync(brief, { force: true });
      claim();
    } catch {
      return null; // another caller took it over first
    }
  }
  try {
    startTask({
      _: [run.dir, row.id], ...(task.coordinator ? { coordinator: true, agent: attemptAgent(task, task.attempt) || task.agent || row.agent || "claude" } : { agent: row.agent, tier: row.tier }), why: row.why, brief,
      "read-only": Boolean(task.readOnly),
      "no-edit": Boolean(task.noEdit),
      passthrough: ["--session", row.session],
    }, {
      attemptReason: "retry",
      retries,
      retryLog: [...(task.retryLog || []), { time: new Date().toISOString(), attempt: (task.attempt || 0) + 1, error: errorLine }],
    });
  } catch (error) {
    // No attempt started, so release the claim whatever went wrong. A refusal by a safety check
    // (for example a parallel writer) keeps the normal resume hint; anything else is reported.
    fs.rmSync(brief, { force: true });
    if (error instanceof StartRefused) return null;
    throw error;
  }
  return `retried ${row.id} after a transient error (${retries}/${limit})`;
}

// Takes the claim file `file` (created with flag wx, so concurrent wait and dispatch callers cannot
// both start the attempt). A claim older than the grace whose caller never finished is taken over.
function takeClaim(file, text) {
  const claim = () => fs.writeFileSync(file, text, { flag: "wx" });
  try {
    claim();
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  let age = 0;
  try {
    age = Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return false; // released since: the next poll claims it
  }
  if (age < CLAIM_GRACE_MS) return false;
  try {
    fs.rmSync(file, { force: true });
    claim();
    return true;
  } catch {
    return false; // another caller took it over first
  }
}

// A Codex or Claude attempt that its plan's usage limit stopped continues at once on API billing
// when its fallback is set up (api-billing.mjs): in the same session when it has one, else in a
// fresh attempt with the brief that attempt ran. It keeps the relay's options (timeout, web search,
// read-only, sandbox), as an interrupt does. It does not for a coordinator, for a task whose relay
// runs untrusted, for an attempt that already ran on API billing (that stop is final), or past the
// tier's budget, counted with the tasks it started as `cost` counts it. When `start` refuses the
// continuation (StartRefused), that refusal is recorded so the stop falls back to today's
// usage-limit stop instead of retrying on every poll. Returns what it did, or null to leave
// today's usage-limit stop.
export function continueOnApi(run, row) {
  if (!BILLING_AGENTS.has(row.agent) || row.billing === "api" || row.closed || ["running", "prepared"].includes(row.state)) return null;
  const task = loadTask(run, row.id);
  if (!task || task.closedAt || task.stoppedAt || task.coordinator || untrustedTask(task) || task.attempt !== row.attempt) return null;
  const env = effectiveAgentEnv();
  if (!apiFallback(row.agent, env, { needSignIn: false }).ready) return null;
  const dir = taskDir(run, row.id);
  const claimFile = apiClaimFile(dir, row.attempt);
  // A decision already made for this stop stands: a refusal, or the attempt that continued it.
  const decided = readJson(claimFile);
  if (decided && !decided.claimed) return null;
  if (!takeClaim(claimFile, `${JSON.stringify({ at: new Date().toISOString(), claimed: true })}\n`)) return null;
  const refuse = (why) => {
    fs.writeFileSync(claimFile, `${JSON.stringify({ at: new Date().toISOString(), refused: why })}\n`);
    return `did not continue ${row.id} on API billing: ${why}`;
  };
  // The tier's budget still holds on API billing: past it, the stop stays for the user to decide.
  const policy = loadPolicy();
  const tier = task.tier || task.attemptTiers?.[task.attempt] || null;
  const budget = tier ? budgetFor(row.agent, tier, tierEvidence(policy), EVIDENCE_MIN_TASKS, policy) : null;
  const spent = budget ? treeCost(run, task).usd : 0;
  if (budget && spent >= budget.usd) return refuse(`it has spent ${usdText(spent)} of its ${usdText(budget.usd)} budget (${budget.from})`);
  const name = agentName(row.agent);
  const fresh = !row.session;
  let text = `${name}'s plan usage limit stopped your previous turn. This turn runs on API billing. Continue the task from where you left off; do not redo work that is already done. End with the same final report.\n`;
  if (fresh) {
    // Without a session, the brief the stopped attempt ran, as it ran it: its source may have
    // changed or gone since.
    const ran = ranBrief(task);
    if (ran === null) return refuse("the brief its stopped attempt ran cannot be read, so a fresh attempt could not repeat it");
    text = `${ran.trimEnd()}\n\nAn earlier attempt of this task stopped on ${name}'s plan usage limit, in this same working directory. Check what it already did (git status, git log, the files) before you start, and do not redo it. This attempt runs on API billing.\n`;
  }
  const record = notePlanLimit(row.agent, run, row.id, row.attempt, row.startedAt);
  const brief = path.join(dir, `api-billing-${row.attempt + 1}.md`);
  fs.writeFileSync(brief, text);
  try {
    startTask({
      _: [run.dir, row.id], agent: row.agent, ...(tier ? { tier } : {}), why: row.why, brief,
      // The relay's options, kept but for the brief, the folder and the session; --no-escalate: the
      // continuation keeps the tier.
      relayFrom: Array.isArray(task.argv) ? task.argv : [], "no-escalate": true,
      "read-only": Boolean(task.readOnly),
      "no-edit": Boolean(task.noEdit),
      // A resumed Codex session must name its sandbox when it has the network (park.mjs).
      passthrough: fresh ? [] : [...(row.agent === "codex" ? resumeSandbox(task) : []), "--session", row.session],
    }, {
      attemptReason: "retry",
      apiBilling: { agent: row.agent, at: record.at, resetsAt: record.resetsAt, attempt: row.attempt + 1 },
    });
  } catch (error) {
    // A refusal from `start` stands: record it and fall back to today's usage-limit stop instead
    // of leaving the stop open and retrying on every poll. Unexpected errors release the claim.
    if (error instanceof StartRefused) return refuse(error.message);
    fs.rmSync(claimFile, { force: true });
    throw error;
  }
  fs.writeFileSync(claimFile, `${JSON.stringify({ at: new Date().toISOString(), continued: row.attempt + 1 })}\n`);
  return `continued ${row.id} on API billing: ${name}'s plan allowance ran out (attempt ${row.attempt + 1}${fresh ? ", a fresh session" : ", same session"})`;
}

// The caller's part of the brief that `task`'s latest attempt ran (start.mjs records its size as
// briefBytes), or the whole saved brief for a task recorded before that; null when it cannot be read.
function ranBrief(task) {
  let saved;
  try {
    saved = fs.readFileSync(path.join(task.outDir, "orch-brief.md"));
  } catch {
    return null;
  }
  const bytes = Number.isSafeInteger(task.briefBytes) && task.briefBytes > 0 ? task.briefBytes : saved.length;
  if (bytes > saved.length) return null;
  const text = saved.subarray(0, bytes).toString("utf8");
  return text.trim() ? text : null;
}
