// Failure receipts are per attempt, so a failed relay and its rejected review count only once.
import fs from "node:fs";
import { POLICY_PATH } from "./config.mjs";
import { attemptReasonOf } from "./lifecycle.mjs";
import { CLAUDE_DEFAULT_TIER, baseModelId, loadPolicy, peerAgent, peerTier, policyAgents, resolveModel, tierOrder } from "./policy.mjs";
import { DECLINED_ADVICE, claudeDeclined, leftOutReason } from "./safeguards.mjs";
import { cliModelId, readJson } from "./util.mjs";

let policyMemo = null;
// Only old attempts without a recorded tier need this fallback. A missing or half-saved policy
// must not interrupt status, the dashboard or the processes watching for finished attempts.
function tierForModel(agent, model, effort = null) {
  if (!model) return null;
  let stamp;
  try {
    const st = fs.statSync(POLICY_PATH);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    policyMemo = null;
    return null;
  }
  if (policyMemo?.stamp !== stamp) policyMemo = { stamp, value: readJson(POLICY_PATH) };
  const resolved = baseModelId(resolveModel(model, policyMemo.value));
  const tiers = policyMemo.value?.[agent]?.tiers || {};
  const matching = Object.keys(tiers).flatMap((t) => [tiers[t], ...(Array.isArray(tiers[t]?.variants) ? tiers[t].variants : [])]
    .filter((spec) => spec?.model === resolved)
    .map((spec) => ({ tier: t, effort: spec.effort || null })));
  if (matching.length === 1) return matching[0].tier;
  return (effort && matching.find((m) => m.effort === effort)?.tier) || matching[0]?.tier || null;
}

// Results and their usage-limit/report flags come from runs.mjs's per-attempt cache. Review and
// gate facts are supplied by the caller, so this path never rereads attempt results or log tails.
export function failureHistory(task, facts, rounds = [], verifications = []) {
  const attempts = facts.map((fact) => {
    const { n, agent } = fact;
    const tier = task.coordinator ? null : (task.attemptTiers?.[n] || (n === task.attempt ? task.tier : null)
      || tierForModel(agent, fact.model, fact.effort) || (agent === "claude" ? CLAUDE_DEFAULT_TIER : null));
    const stopped = Boolean(task.attemptStops?.[n] || (n === task.attempt && task.stoppedAt));
    const continued = n < task.attempt && attemptReasonOf(task, n + 1) === "retry";
    const failedResult = ["failed", "timeout", "aborted"].includes(fact.state);
    const failedReview = rounds.some((r) => r.attempt === n && ["changes", "reject"].includes(r.verdict));
    const lastGates = new Map();
    for (const v of verifications) if (v.attempt === n) lastGates.set(v.cmd, v);
    const failedGate = [...lastGates.values()].some((v) => v.passed === false);
    // Gate-refused accept receipts are optional: older versions recorded no such refusal.
    const refusedAccept = (task.acceptRefusals || []).some((r) => r.attempt === n && ["missing-gates", "failed-gates"].includes(r.reason));
    const eligible = !stopped && !continued && !fact.limitHit;
    const hintReasons = [
      failedResult ? ({ failed: "failed", timeout: "timed out", aborted: "was aborted" })[fact.state] : null,
      failedReview ? "failed its review" : null,
      refusedAccept ? "was refused acceptance for missing or failed gates" : null,
      failedGate ? "failed a verify gate" : null,
      fact.failedCheck ? "reported a failing check" : null,
    ].filter(Boolean);
    return { n, agent, tier, failed: eligible && (failedResult || failedReview || refusedAccept), hintReason: eligible ? hintReasons.join(" and ") : null };
  });
  return { failureCount: attempts.filter((a) => a.failed).length, attempts };
}

function generalScore(policy, agent, tier) {
  const score = policy?.[agent]?.tiers?.[tier]?.capability?.general;
  return typeof score === "number" ? score : null;
}

function tierRank(policy, agent, tier) {
  const tiers = policy?.[agent]?.tiers;
  const spec = tiers && Object.hasOwn(tiers, tier) ? tiers[tier] : null;
  if (!spec) return null;
  return Number.isInteger(spec.rank) ? spec.rank : Object.keys(tiers).indexOf(tier) + 1;
}

function preferReady(policy, targets, readiness, onlyReady = false) {
  if (!readiness || (!onlyReady && targets.length <= 1)) return targets;
  const map = typeof readiness === "function" ? readiness(targets.map((t) => t.agent)) : readiness;
  if (!map) return targets;
  const ready = targets.filter(({ agent, tier }) => {
    const status = map[agent];
    if (!status) return true;
    if (!status.ok) return false;
    const spec = policy[agent].tiers[tier];
    return !(status.missingModels || []).includes(cliModelId(spec.model, spec.effort));
  });
  return ready.length || onlyReady ? ready : targets;
}

// Whether `agent` at `tier` has already reached the 2-failure limit on this task.
const exhausted = (attempts, agent, tier) =>
  attempts.filter((a) => a.agent === agent && a.tier === tier && a.failed).length >= 2;

// The targets a refusal may name: not exhausted on this task, ready ones first. A task in an area
// Claude's safeguards flag (safeguards.mjs) leaves out Claude and any agent that is not ready.
const openTargets = (policy, task, attempts, targets, readiness) => preferReady(policy,
  targets.filter((t) => !exhausted(attempts, t.agent, t.tier) && !(task.area && t.agent === "claude")), readiness, Boolean(task.area));
const claudeLeftOut = (task) => `Claude is left out because ${leftOutReason(task.area)}`;
const noneLeft = (task, tier) => `${claudeLeftOut(task)}, and no other agent at ${tier} is ready and not already exhausted on this task; stop and ask the user how to proceed`;

// Other agents offering `tier`, Claude first then Codex, putting ready ones first when `readiness`
// (either an agentReadiness map or a function `(agents) => map`) is supplied.
function crossAgentTargets(policy, agent, tier, readiness = null) {
  const targets = [];
  for (const a of ["claude", "codex", ...policyAgents(policy)]) {
    if (a === agent || targets.some((t) => t.agent === a)) continue;
    if (policy[a]?.tiers?.[tier]) targets.push({ agent: a, tier });
  }
  return preferReady(policy, targets, readiness);
}

// When `agent` has no tier above `tier` (for example Gemini at `complex`, rank 4), find the lowest
// strictly higher rank offered by other agents (e.g. `frontier`, rank 5), Claude first then Codex.
function higherAgentTargets(policy, agent, tier, readiness = null) {
  const curRank = tierRank(policy, agent, tier);
  if (curRank === null) return [];
  const all = [];
  for (const a of ["claude", "codex", ...policyAgents(policy)]) {
    if (a === agent || all.some((t) => t.agent === a)) continue;
    const tiers = policy[a]?.tiers || {};
    const above = Object.keys(tiers)
      .map((t) => ({ agent: a, tier: t, rank: tierRank(policy, a, t) }))
      .filter((x) => x.rank !== null && x.rank > curRank)
      .sort((x, y) => x.rank - y.rank);
    if (above.length) all.push(above[0]);
  }
  if (!all.length) return [];
  const minRank = Math.min(...all.map((x) => x.rank));
  return preferReady(policy, all.filter((x) => x.rank === minRank), readiness);
}

// What a start after repeated failures does: { tier, note } to go one tier up, { refusal }, or null.
// After Claude declined the request, the text names no other agent (safeguards.mjs).
export function escalationFor(task, attempts, options = {}) {
  const found = escalationOf(task, attempts, options);
  if (!found || !claudeDeclined(attempts)) return found;
  return found.tier ? { ...found, note: `${found.note}; ${DECLINED_ADVICE}` } : { refusal: `${found.refusal.split(";")[0]}; ${DECLINED_ADVICE}.` };
}

function escalationOf(task, attempts, { readiness = null } = {}) {
  if (task.coordinator) return null;
  const agent = task.agent;
  const tier = task.tier || (agent === "claude" ? CLAUDE_DEFAULT_TIER : null);
  const order = tierOrder(agent);
  const at = order.indexOf(tier);
  if (at < 0) return null; // modelFor reports a removed tier instead of silently choosing another.
  // Switching agents starts a fresh ladder; earlier attempts still count in the task's total.
  const lastSwitch = attempts.findLastIndex((a) => a.agent !== agent);
  const same = attempts.slice(lastSwitch + 1);
  const failures = same.filter((a) => a.tier === tier && a.failed).length;
  if (failures < 2) return null;
  const next = order[at + 1];
  const policy = loadPolicy();
  const curScore = generalScore(policy, agent, tier);
  const nextScore = next ? generalScore(policy, agent, next) : null;
  const leaveClaude = Boolean(task.area) && agent === "claude";
  if (next && (leaveClaude || (curScore !== null && nextScore !== null && nextScore < curScore))) {
    const allTargets = crossAgentTargets(policy, agent, next, null);
    if (allTargets.length || leaveClaude) {
      const targets = openTargets(policy, task, attempts, allTargets, readiness);
      if (!targets.length) {
        if (task.area) return { refusal: `${failures} counted failures at ${agent} ${tier}; ${noneLeft(task, next)}.` };
        return { refusal: `${failures} counted failures at ${agent} ${tier}; every other agent at ${next} is already exhausted on this task; stop and ask the user how to proceed.` };
      }
      const [first, ...rest] = targets;
      const alt = rest.length ? ` (or ${rest.map((t) => `--agent ${t.agent} --tier ${t.tier}`).join(", ")})` : "";
      const reason = leaveClaude ? claudeLeftOut(task) : `${agent} ${next} scores below ${agent} ${tier} (${nextScore} vs ${curScore}), so it does not escalate there`;
      return { refusal: `${failures} counted failures at ${agent} ${tier}; ${reason}; start another agent at ${next} with a fresh brief: --agent ${first.agent} --tier ${first.tier}${alt} and a new --why.` };
    }
  }
  const alreadyUp = same.some((a) => task.automaticEscalations?.[a.n]?.to === tier);
  if (!next) {
    const allHigher = higherAgentTargets(policy, agent, tier, null);
    if (allHigher.length) {
      const higher = openTargets(policy, task, attempts, allHigher, readiness);
      if (!higher.length) {
        if (task.area) return { refusal: `${failures} counted failures at ${agent} ${tier}; ${noneLeft(task, allHigher[0].tier)}.` };
        return { refusal: `${failures} counted failures at ${agent} ${tier}${alreadyUp ? " after automatic escalation" : ", the top tier"}; every agent at ${allHigher[0].tier} is already exhausted on this task; stop and ask the user how to proceed.` };
      }
      const [first, ...rest] = higher;
      const alt = rest.length ? ` (or ${rest.map((t) => `--agent ${t.agent} --tier ${t.tier}`).join(", ")})` : "";
      return { refusal: `${failures} counted failures at ${agent} ${tier}${alreadyUp ? " after automatic escalation" : ", the top tier"}; escalate to another agent at ${first.tier} with a fresh brief: --agent ${first.agent} --tier ${first.tier}${alt} and a new --why.` };
    }
  }
  if (!next || alreadyUp) {
    const peers = [
      peerTier(agent, tier),
      ...policyAgents(policy)
        .filter((a) => a !== agent && a !== peerAgent(agent))
        .map((a) => peerTier(agent, tier, a))
        .filter((p) => p.equalRank),
    ];
    const available = openTargets(policy, task, attempts, peers, readiness);
    if (!available.length) {
      if (task.area) return { refusal: `${failures} counted failures at ${agent} ${tier}; ${noneLeft(task, tier)}.` };
      return { refusal: `${failures} counted failures at ${agent} ${tier}${alreadyUp ? " after automatic escalation" : ", the top tier"}; every agent at ${tier} is already exhausted on this task; stop and ask the user how to proceed.` };
    }
    const peer = available[0];
    return { refusal: `${failures} counted failures at ${agent} ${tier}${alreadyUp ? " after automatic escalation" : ", the top tier"}; start another agent with a fresh brief: --agent ${peer.agent} --tier ${peer.tier} and a new --why (${peer.equalRank ? "equal rank in policy.json" : "no equal rank in policy.json; closest lower rank"}).` };
  }
  return { tier: next, note: `automatically escalated ${agent} from ${tier} to ${next}: ${failures} counted failures at the ${tier} tier` };
}

// Gates and reported checks advise a stronger tier without adding to the failure count.
export function failureHint(task, attempts, key, chosenTier) {
  if (task.coordinator) return null;
  const previous = attempts.find((a) => a.n === task.attempt);
  if (!previous?.hintReason || previous.agent !== key) return null;
  const order = tierOrder(key);
  const at = order.indexOf(previous.tier);
  // At the agent's top tier the author reworks a failed attempt; escalationFor names another agent
  // only after two counted failures.
  if (at < 0 || at === order.length - 1 || order.indexOf(chosenTier) > at) return null;
  const failed = `attempt ${task.attempt} at the ${previous.tier} tier ${previous.hintReason}`;
  if (claudeDeclined(attempts)) return `${failed}; ${DECLINED_ADVICE}`;
  const policy = loadPolicy();
  const next = order[at + 1];
  const curScore = generalScore(policy, key, previous.tier);
  const nextScore = generalScore(policy, key, next);
  const leaveClaude = Boolean(task.area) && key === "claude";
  if (leaveClaude || (curScore !== null && nextScore !== null && nextScore < curScore)) {
    const targets = openTargets(policy, task, attempts, crossAgentTargets(policy, key, next), null);
    if (!targets.length) return task.area ? `${failed}; ${noneLeft(task, next)}` : null;
    const [first, ...rest] = targets;
    const alt = rest.length ? ` (or ${rest.map((t) => `--agent ${t.agent} --tier ${t.tier}`).join(", ")})` : "";
    return `${failed}; ${leaveClaude ? claudeLeftOut(task) : `${key} ${next} scores below ${key} ${previous.tier} (${nextScore} vs ${curScore})`}, so redo it on another agent at ${next}, with --agent ${first.agent} --tier ${first.tier}${alt} and a new --why`;
  }
  return `${failed}; redo it one tier up, with --tier ${next} and a new --why`;
}
