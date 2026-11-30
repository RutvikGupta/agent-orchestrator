// `pick`: choose the agent for a task type and tier by the rule in SKILL.md ("Choose the agent
// and model"), and print a ready `--why` line.
import { AGENTS } from "../config.mjs";
import { usdText } from "../cost.mjs";
import { loadPolicy, tierText } from "../policy.mjs";
import { listRuns } from "../runs.mjs";
import { EVIDENCE_MIN_TASKS, sinceDuration, taskStats } from "../stats.mjs";
import { die, emit } from "../util.mjs";

const CODING_TYPES = new Set(["implement", "debug", "review"]);
const GEMINI_CODING_TIERS = new Set(["strong", "complex"]);
// Shares of a kind of work by capability rank, most capable first: 50%, 30%, 20% among three
// candidates, 62% and 38% between two. A fourth and later candidate would weigh as the third.
const SHARES = [5, 3, 2];

// Abilities each --needs value requires, and why an agent that lacks it is excluded.
const NEEDS = {
  web: { allows: (agent) => agent === "codex", reason: "needs web (live web search is codex only)" },
  offline: { allows: (agent) => agent !== "gemini", reason: "needs offline (not supported on gemini)" },
};

// Every tier name present on at least one agent in `policy`, ordered lightest first.
export function availableTiers(policy) {
  const seen = new Map();
  for (const agent of Object.keys(AGENTS)) {
    const tiers = policy[agent]?.tiers || {};
    Object.entries(tiers).forEach(([name, spec], i) => {
      const rank = Number.isInteger(spec?.rank) ? spec.rank : i + 1;
      if (!seen.has(name) || rank < seen.get(name)) seen.set(name, rank);
    });
  }
  return [...seen.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([name]) => name);
}

function pctText(pct) {
  return pct === null || pct === undefined ? "-" : `${pct}%`;
}

// A tier's public capability score for a task type: its coding score for coding work when it has
// one, else its general score. null when the tier has none.
function capabilityFor(capability, kind) {
  if (typeof capability === "number") return capability;
  const score = capability && typeof capability === "object" ? capability[kind] : null;
  return typeof score === "number" ? score : null;
}

// Pure decision rule: given { type, tier, needs, policy, byAgentTierType }, returns either
// { ok: true, result } or { ok: false, error }.
export function chooseAgent({ type, tier, needs = [], policy, byAgentTierType = [] }) {
  const allTiers = availableTiers(policy);
  if (!tier) return { ok: false, error: `--tier is required (choose: ${allTiers.join(", ")})` };
  const unknownNeed = needs.find((n) => !Object.hasOwn(NEEDS, n));
  if (unknownNeed) return { ok: false, error: `unknown --needs "${unknownNeed}" (choose: ${Object.keys(NEEDS).join(", ")})` };

  const uniqueNeeds = [...new Set(needs)];
  const withTier = [];
  const excluded = [];
  for (const agent of Object.keys(AGENTS)) {
    const tiers = policy[agent]?.tiers;
    if (tiers && Object.hasOwn(tiers, tier)) withTier.push(agent);
    else excluded.push({ agent, reason: `no ${tier} tier in policy` });
  }
  if (!withTier.length) {
    return { ok: false, error: `unknown --tier "${tier}" (available tiers: ${allTiers.join(", ")})` };
  }

  const remaining = [];
  for (const agent of withTier) {
    const failed = uniqueNeeds.filter((n) => !NEEDS[n].allows(agent));
    if (failed.length) {
      excluded.push({ agent, reason: failed.map((n) => NEEDS[n].reason).join("; ") });
    } else {
      remaining.push(agent);
    }
  }
  if (!remaining.length) {
    const reasons = excluded.map((e) => `${e.agent}: ${e.reason}`).join("; ");
    return { ok: false, error: `no candidate left for tier "${tier}" with --needs ${uniqueNeeds.join(", ")} (${reasons})` };
  }

  // One kind of score per comparison, so models are ranked like for like: the coding score for
  // coding work when every candidate has one, else the general score.
  const hasCoding = (agent) => capabilityFor(policy[agent].tiers[tier].capability, "coding") !== null;
  const kind = CODING_TYPES.has(type) && remaining.every(hasCoding) ? "coding" : "general";
  const records = remaining.map((agent) => {
    const spec = policy[agent].tiers[tier];
    const row = byAgentTierType.find((g) => g.agent === agent && g.tier === tier && g.type === type);
    const firstTryPct = row && row.firstAttemptAcceptance !== null && row.firstAttemptAcceptance !== undefined
      ? Math.round(row.firstAttemptAcceptance * 100) : null;
    const costPerAccepted = row?.costPerAccepted ?? null;
    return {
      agent,
      tier,
      model: spec.model,
      effort: spec.effort || null,
      budget: typeof spec.budget === "number" ? spec.budget : Infinity,
      capability: capabilityFor(spec.capability, kind),
      finished: row?.tasks ?? 0,
      firstTryPct,
      costPerAccepted,
    };
  });

  // policy.json `prefer: "capability"`: work of a kind is shared among the candidates, weighted by
  // capability (each tier's public `capability` score), whatever it costs: the most capable model
  // takes the largest share (SHARES, by rank), and the next task goes to the candidate furthest behind
  // its share of the finished tasks of that kind. It applies only when every candidate has a score.
  const pool = records;
  let shared = null;
  if (policy.prefer === "capability" && records.length > 1 && records.every((c) => c.capability !== null)) {
    const ranked = [...records].sort((a, b) => b.capability - a.capability
      || (b.firstTryPct ?? -1) - (a.firstTryPct ?? -1)
      || (a.costPerAccepted ?? Infinity) - (b.costPerAccepted ?? Infinity)
      || a.agent.localeCompare(b.agent));
    const weights = ranked.map((_, i) => SHARES[Math.min(i, SHARES.length - 1)]);
    const total = weights.reduce((a, b) => a + b, 0);
    shared = ranked.map((c, i) => ({ ...c, sharePct: Math.round((weights[i] / total) * 100), behind: c.finished / weights[i], order: i }));
  }
  const byCapability = shared !== null;
  const alternate = !byCapability && pool.some((c) => c.finished < EVIDENCE_MIN_TASKS);
  const rule = byCapability ? "capability" : alternate ? "alternate" : "records";
  const preferGemini = CODING_TYPES.has(type) && GEMINI_CODING_TIERS.has(tier);

  let winner;
  let why;
  if (byCapability) {
    const next = [...shared].sort((a, b) => a.behind - b.behind || a.order - b.order)[0];
    winner = records.find((c) => c.agent === next.agent);
    const list = shared.map((c) => `${c.agent} ${c.sharePct}% (${kind} score ${c.capability}, ${c.finished} finished)`).join(", ");
    why = `${winner.agent} ${tier}: its turn in the capability-weighted rotation: ${list}`;
  } else if (alternate) {
    const sorted = [...pool].sort((a, b) => {
      if (a.finished !== b.finished) return a.finished - b.finished;
      if (preferGemini) {
        const ga = a.agent === "gemini" ? 0 : 1;
        const gb = b.agent === "gemini" ? 0 : 1;
        if (ga !== gb) return ga - gb;
      }
      if (a.budget !== b.budget) return a.budget - b.budget;
      return a.agent.localeCompare(b.agent);
    });
    winner = sorted[0];
    if (records.length === 1) {
      const note = uniqueNeeds.length ? `needs ${uniqueNeeds.join(", ")}` : `only agent with ${tier} tier`;
      why = `${winner.agent} ${tier}: only candidate (${note})`;
    } else if (preferGemini && winner.agent === "gemini") {
      why = `${winner.agent} ${tier}: Gemini's first coding tasks of this kind (${winner.finished} of ${EVIDENCE_MIN_TASKS} finished ${type} tasks)`;
    } else {
      why = `${winner.agent} ${tier}: alternating while building records (${winner.finished} of ${EVIDENCE_MIN_TASKS} finished ${type} tasks)`;
    }
  } else {
    // Under `prefer: "capability"`, competence on this kind of task decides among equally capable
    // models: the best first-try acceptance, then the lowest cost per accepted task. Under a cost
    // preference, cost per accepted task decides (it counts every failed and reworked attempt)
    // and first-try acceptance breaks a tie.
    const contenders = pool;
    const costOf = (c) => (c.costPerAccepted === null || c.costPerAccepted === undefined ? Infinity : c.costPerAccepted);
    const byRate = (a, b) => (b.firstTryPct ?? -1) - (a.firstTryPct ?? -1);
    const byCost = (a, b) => costOf(a) - costOf(b);
    const order = policy.prefer === "capability" ? [byRate, byCost] : [byCost, byRate];
    const sorted = [...contenders].sort((a, b) => {
      for (const cmp of order) { const d = cmp(a, b); if (d) return d; }
      if (a.budget !== b.budget) return a.budget - b.budget;
      return a.agent.localeCompare(b.agent);
    });
    winner = sorted[0];
    const others = records.filter((c) => c.agent !== winner.agent);
    if (!others.length) {
      const note = uniqueNeeds.length ? `needs ${uniqueNeeds.join(", ")}` : `only agent with ${tier} tier`;
      why = `${winner.agent} ${tier}: only candidate (${note}; ${pctText(winner.firstTryPct)} first try, ${usdText(winner.costPerAccepted)} per accepted)`;
    } else {
      const vs = others.map((o) => `${o.agent} ${usdText(o.costPerAccepted)} (${pctText(o.firstTryPct)})`).join(", ");
      why = `${winner.agent} ${tier}: ${usdText(winner.costPerAccepted)} per accepted, ${pctText(winner.firstTryPct)} first try vs ${vs}`;
    }
  }

  const candidates = records.map(({ agent, tier: t, model, finished, firstTryPct, costPerAccepted, capability }) => ({
    agent, tier: t, model, finished, firstTryPct, costPerAccepted, ...(capability !== null ? { capability } : {}),
  }));
  return {
    ok: true,
    result: {
      agent: winner.agent,
      tier: winner.tier,
      model: winner.model,
      effort: winner.effort,
      why,
      rule,
      candidates,
      excluded,
    },
  };
}

export function cmdPick(args) {
  if (args._.length) die("usage: pick --type TYPE --tier TIER [--needs web|offline] [--since DUR] [--prefer capability|cost] [--json]", 2);
  if (!args.type) die("--type is required (e.g. implement, debug, review, research)", 2);
  // --prefer overrides policy.json's `prefer` for this call.
  if (args.prefer !== undefined && !["capability", "cost"].includes(args.prefer)) die('--prefer must be "capability" or "cost"', 2);
  const policy = { ...loadPolicy(), ...(args.prefer ? { prefer: args.prefer } : {}) };
  const since = sinceDuration(args.since);
  const cutoff = Date.now() - since;
  const runs = listRuns().filter((run) => Date.parse(run.createdAt) >= cutoff);
  const { byAgentTierType } = taskStats(runs);
  const choice = chooseAgent({
    type: args.type,
    tier: args.tier,
    needs: args.needs || [],
    policy,
    byAgentTierType,
  });
  if (!choice.ok) die(choice.error, 2);
  const res = choice.result;
  const labels = res.candidates.map((c) => tierText(c.agent, c.tier));
  const width = Math.max(...labels.map((s) => s.length));
  const lines = [
    `pick: ${tierText(res.agent, res.tier)}`,
    ...res.candidates.map((c, i) => `  ${labels[i].padEnd(width)}  ${c.finished} finished, ${pctText(c.firstTryPct)} first try, ${usdText(c.costPerAccepted)} per accepted${c.capability !== undefined ? `, capability ${c.capability}` : ""}`),
    ...(res.excluded.length ? [`  excluded: ${res.excluded.map((e) => `${e.agent} (${e.reason})`).join("; ")}`] : []),
    `--why "${res.why}"`,
  ];
  emit(args, res, lines.join("\n"));
}
