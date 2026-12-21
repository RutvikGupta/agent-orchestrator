// `pick`: choose the agent for a task type and tier by the rule in SKILL.md ("Choose the agent
// and model"), and print a ready `--why` line.
import { AGENTS } from "../config.mjs";
import { usdText } from "../cost.mjs";
import { SCORE_NAMES, codingFirstFor, loadPolicy, lowerEffort, parseScoreFlags, scoreTierReason, scoresFlags, scoresLabel, scoresProblem, tierFirstFor, tierForScores, tierText, validScores } from "../policy.mjs";
import { agentReadiness, effectiveAgentEnv } from "../readiness.mjs";
import { isCoordinatorCaller, listRuns } from "../runs.mjs";
import { areaProblem, leftOutReason } from "../safeguards.mjs";
import { EVIDENCE_MIN_TASKS, sinceDuration, taskStats, tierTime, timeText } from "../stats.mjs";
import { cliModelId, die, emit } from "../util.mjs";

const CODING_TYPES = new Set(["implement", "debug", "review"]);
const GEMINI_CODING_TIERS = new Set(["strong", "complex"]);
// Shares of a kind of work by capability rank, most capable first: 50%, 30%, 20% among three
// candidates, 62% and 38% between two. A fourth and later candidate would weigh as the third.
const SHARES = [5, 3, 2];
// Judged tasks of a kind at which an agent's own record counts as much as its public score.
const HISTORY_HALF = 5;
// The first-try rate the best candidate is taken to start from when no candidate has a record.
const TYPICAL_RATE = 75;
// Default number of recent tasks of a tier and task type used to decide whose turn it is.
const DEFAULT_ROTATION_WINDOW = 20;

// Abilities each --needs value requires, and why an agent that lacks it is excluded.
const NEEDS = {
  web: { allows: () => true, reason: "" },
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

// A candidate's name: its agent, or "agent/variant" for a tier variant (policy.json `variants`).
const nameOf = ({ agent, variant }) => (variant ? `${agent}/${variant}` : agent);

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

// Whole-percent shares summing to 100 (largest remainder, breaking ties by earlier candidate).
function sharePcts(weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => (w / total) * 100);
  const floors = exact.map((x) => Math.floor(x));
  const left = 100 - floors.reduce((a, b) => a + b, 0);
  const byRem = exact.map((x, i) => ({ i, rem: x - floors[i] })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let k = 0; k < left; k++) floors[byRem[k].i] += 1;
  return floors;
}

// Compare dollars × minutes per accepted task. If either time is unknown,
// keep the dollar tie-break without mixing index estimates into local results.
function byCostAndTime(a, b) {
  const left = a.costPerAccepted ?? Infinity;
  const right = b.costPerAccepted ?? Infinity;
  if (a.costPerAccepted == null || b.costPerAccepted == null || a.timePerAcceptedMs == null || b.timePerAcceptedMs == null) return left - right;
  return left * (a.timePerAcceptedMs / 60000) - right * (b.timePerAcceptedMs / 60000);
}

// The effort ceiling a start from this process applies (AGENT_ORCH_MAX_EFFORT), as start applies it:
// none for a coordinator's starts.
export const effortCeiling = () => (isCoordinatorCaller() ? null : process.env.AGENT_ORCH_MAX_EFFORT || null);

// The runs of `agent`'s `tier` it can start: the tier's own model, then each of its variants
// (policy.json `variants`). A model the agent's CLI does not list (`status.missingModels`) leaves out
// only the tier or variant that runs it. A variant whose effort is above the effort ceiling is left
// out too: it runs its own model and effort, so start refuses to lower it, as it lowers a tier's.
// Returns { runs, left } with each run left out and why.
export function tierRuns(policy, agent, tier, status = null, maxEffort = null) {
  const spec = policy[agent].tiers[tier];
  const unlisted = new Set(status?.missingModels || []);
  const runs = [];
  const left = [];
  for (const [variant, run] of [[null, spec], ...(Array.isArray(spec.variants) ? spec.variants.map((v) => [v.id, v]) : [])]) {
    const id = cliModelId(run.model, run.effort);
    const reason = unlisted.has(id) ? `${AGENTS[agent].bin} does not list ${id}`
      : variant && run.effort && lowerEffort(run.effort, maxEffort) !== run.effort ? `effort ${run.effort} is above AGENT_ORCH_MAX_EFFORT=${maxEffort}`
        : null;
    if (reason) left.push({ agent: nameOf({ agent, variant }), reason });
    else runs.push({ agent, variant, spec: run, tierSpec: spec });
  }
  return { runs, left };
}

// Pure decision rule: given { type, tier, scores, needs, area, policy, byAgentTierType, tasks,
// readiness, maxEffort }, returns either { ok: true, result } or { ok: false, error }. An `area`
// Claude's safeguards flag (safeguards.mjs) leaves Claude out.
export function chooseAgent({ type, tier, scores = null, needs = [], area = null, policy, byAgentTierType = [], tasks = null, readiness = null, maxEffort = null }) {
  const allTiers = availableTiers(policy);
  let normalizedScores = null;
  let derivedTier = null;
  let scoreReason = null;
  if (scores !== null && scores !== undefined) {
    const badScores = scoresProblem(scores);
    if (badScores) return { ok: false, error: badScores };
    normalizedScores = validScores(scores);
    derivedTier = tierForScores(normalizedScores);
    scoreReason = scoreTierReason(normalizedScores);
  }
  const givenTier = tier || null;
  tier = givenTier || derivedTier;
  if (!tier) return { ok: false, error: `--tier is required (choose: ${allTiers.join(", ")})` };
  const unknownNeed = needs.find((n) => !Object.hasOwn(NEEDS, n));
  if (unknownNeed) return { ok: false, error: `unknown --needs "${unknownNeed}" (choose: ${Object.keys(NEEDS).join(", ")})` };
  const badArea = areaProblem(area);
  if (badArea) return { ok: false, error: badArea };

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

  const eligible = [];
  for (const agent of withTier) {
    const failed = uniqueNeeds.filter((n) => !NEEDS[n].allows(agent));
    if (area && agent === "claude") {
      excluded.push({ agent, reason: leftOutReason(area) });
    } else if (failed.length) {
      excluded.push({ agent, reason: failed.map((n) => NEEDS[n].reason).join("; ") });
    } else {
      eligible.push(agent);
    }
  }
  // What narrowed the candidates, for an error.
  const limits = [uniqueNeeds.length ? `--needs ${uniqueNeeds.join(", ")}` : null, area ? `--area ${area}` : null].filter(Boolean).join(" and ");
  if (!eligible.length) {
    const reasons = excluded.map((e) => `${e.agent}: ${e.reason}`).join("; ");
    return { ok: false, error: `no candidate left for tier "${tier}" with ${limits} (${reasons})` };
  }

  const notReady = [];
  const remaining = [];
  for (const agent of eligible) {
    const status = readiness?.[agent];
    if (status && !status.ok) {
      const reason = status.reason || "not ready";
      excluded.push({ agent, reason: `not ready: ${reason}` });
      notReady.push({ agent, reason, hint: status.ready || `no (${reason})` });
    } else {
      remaining.push(agent);
    }
  }
  // Each ready agent's tier, then each of the tier's variants: a variant is a candidate of its own,
  // with its own record and share (tierRuns).
  const runs = [];
  for (const agent of remaining) {
    const own = tierRuns(policy, agent, tier, readiness?.[agent], maxEffort);
    runs.push(...own.runs);
    for (const { agent: name, reason } of own.left) {
      excluded.push({ agent: name, reason: reason.startsWith("effort ") ? reason : `not ready: ${reason}` });
      notReady.push({ agent: name, reason, hint: `no (${reason})` });
    }
  }
  if (!remaining.length || !runs.length) {
    const reasons = notReady.map((e) => `${e.agent}: ${e.hint}`).join("; ");
    return { ok: false, error: `no agent is ready for tier "${tier}"${limits ? ` with ${limits}` : ""} (${reasons}${area ? `; claude: left out, ${leftOutReason(area)}` : ""})` };
  }

  // One kind of score per comparison, so models are ranked like for like: the coding score for
  // coding work when every candidate has one, else the general score.
  const hasCoding = ({ spec }) => capabilityFor(spec.capability, "coding") !== null;
  const kind = CODING_TYPES.has(type) && runs.every(hasCoding) ? "coding" : "general";
  const records = runs.map(({ agent, variant, spec, tierSpec }) => {
    const row = byAgentTierType.find((g) => g.agent === agent && g.tier === tier && g.type === type && (g.variant || null) === variant);
    const firstTryPct = row && row.firstAttemptAcceptance !== null && row.firstAttemptAcceptance !== undefined
      ? Math.round(row.firstAttemptAcceptance * 100) : null;
    const costPerAccepted = row?.costPerAccepted ?? null;
    return {
      agent,
      ...(variant ? { variant } : {}),
      tier,
      model: spec.model,
      effort: spec.effort || null,
      // A variant takes its tier's budget.
      budget: typeof tierSpec.budget === "number" ? tierSpec.budget : Infinity,
      capability: capabilityFor(spec.capability, kind),
      finished: row?.tasks ?? 0,
      judged: firstTryPct === null ? 0 : row?.accepted ?? row?.tasks ?? 0,
      firstTryPct,
      costPerAccepted,
      ...tierTime(row, spec),
    };
  });

  // policy.json `prefer: "capability"`: who gets a task rests on who is most capable of this kind of
  // task, whatever it costs. Each candidate gets a score from 0 to 100 that blends two things: the
  // public `capability` score of its tier (relative to the best candidate's), and its own first-try
  // acceptance on this kind of task on this machine; the score reads as an expected first-try rate. History takes over as it accumulates: with no
  // judged task the score is the public one, at HISTORY_HALF judged tasks history counts for half,
  // and it goes on growing. Work is then shared by rank of that score (SHARES), and the next task
  // goes to the candidate furthest behind its share of the finished tasks of that kind, so every
  // agent keeps building the history the score rests on. Needs a public score for every candidate.
  const pool = records;
  const rotationWindow = Number.isInteger(policy.rotationWindow) && policy.rotationWindow > 0
    ? policy.rotationWindow
    : DEFAULT_ROTATION_WINDOW;
  let recentCounts = null;
  const lastStarted = new Map(); // candidate name -> place of its latest task at this tier
  if (Array.isArray(tasks)) {
    const candidateSet = new Set(records.map(nameOf));
    const atTier = tasks
      .filter((t) => t.tier === tier && candidateSet.has(nameOf(t)))
      .map((t, index) => {
        const ms = typeof t.startedMs === "number" ? t.startedMs : Date.parse(t.startedAt || "");
        return { agent: nameOf(t), type: t.type, startedMs: Number.isFinite(ms) ? ms : 0, index };
      })
      .sort((a, b) => a.startedMs - b.startedMs || a.index - b.index);
    atTier.forEach((item, place) => lastStarted.set(item.agent, place));
    const matching = atTier.filter((item) => item.type === type).slice(-rotationWindow);
    recentCounts = new Map();
    for (const item of matching) recentCounts.set(item.agent, (recentCounts.get(item.agent) || 0) + 1);
  }
  let shared = null;
  let pinned = null;
  let pinnedScope = null;
  if (policy.prefer === "capability" && records.length > 1 && records.every((c) => c.capability !== null)) {
    const top = Math.max(...records.map((c) => c.capability));
    // The score is an expected first-try acceptance, in percent. The public score sets where an agent
    // starts: the best candidate starts at the first-try rate all candidates have had together on
    // this kind of task (TYPICAL_RATE with no record), and the others lower in proportion.
    const judgedAll = records.reduce((n, c) => n + c.judged, 0);
    // TYPICAL_RATE counts as HISTORY_HALF tasks, so one early result cannot set the starting point alone.
    const typical = (TYPICAL_RATE * HISTORY_HALF + records.reduce((n, c) => n + c.judged * (c.firstTryPct ?? 0), 0)) / (HISTORY_HALF + judgedAll);
    const scored = records.map((c) => {
      const historyWeight = c.judged / (c.judged + HISTORY_HALF);
      const prior = (c.capability / top) * typical;
      const score = c.firstTryPct === null ? prior : (1 - historyWeight) * prior + historyWeight * c.firstTryPct;
      return { ...c, score: Math.round(score * 10) / 10, historyPct: Math.round(historyWeight * 100) };
    });
    const ranked = scored.sort((a, b) => b.score - a.score
      || b.capability - a.capability
      || byCostAndTime(a, b)
      || nameOf(a).localeCompare(nameOf(b)));
    // policy.json `tierFirst` (all task types) and `codingFirst` (coding work) (the user's choice):
    // each pinned agent (or tier variant) for this tier ranks first in order with its stated weight;
    // unpinned candidates present split 100 minus the weights of all candidates pinned at this tier
    // (present or not) in the usual proportions, and everything scales to 100%.
    const pinnedEntries = [
      ...tierFirstFor(policy, tier).map((entry) => ({ ...entry, scope: "all" })),
      ...(CODING_TYPES.has(type) ? codingFirstFor(policy, tier).map((entry) => ({ ...entry, scope: "coding" })) : []),
    ];
    const pinnedWeight = pinnedEntries.reduce((n, entry) => n + entry.share, 0);
    const presentPinned = [];
    for (const entry of pinnedEntries) {
      const at = ranked.findIndex((c) => nameOf(c) === nameOf(entry));
      if (at >= 0) presentPinned.push({ candidate: ranked.splice(at, 1)[0], share: entry.share, scope: entry.scope });
    }
    if (presentPinned.length) ranked.unshift(...presentPinned.map((p) => p.candidate));
    pinned = presentPinned.map((p) => nameOf(p.candidate));
    pinnedScope = presentPinned.some((p) => p.scope === "all") ? "all" : "coding";
    const rest = ranked.slice(presentPinned.length).map((_, i) => SHARES[Math.min(i, SHARES.length - 1)]);
    const restTotal = rest.reduce((a, b) => a + b, 0);
    const restShare = 100 - pinnedWeight;
    const weights = [
      ...presentPinned.map((p) => p.share),
      ...(restTotal > 0 ? rest.map((w) => (w / restTotal) * restShare) : []),
    ];
    const pcts = sharePcts(weights);
    const windowed = recentCounts !== null;
    shared = ranked.map((c, i) => {
      const recent = windowed ? (recentCounts.get(nameOf(c)) || 0) : null;
      const count = windowed ? recent : c.finished;
      return { ...c, ...(windowed ? { recent } : {}), sharePct: pcts[i], weight: weights[i], behind: count / weights[i], order: i };
    });
  }
  const byCapability = shared !== null;
  const windowed = byCapability && recentCounts !== null;
  const alternate = !byCapability && pool.some((c) => c.finished < EVIDENCE_MIN_TASKS);
  const rule = byCapability ? "capability" : alternate ? "alternate" : "records";
  const preferGemini = CODING_TYPES.has(type) && GEMINI_CODING_TIERS.has(tier);

  let winner;
  let why;
  if (byCapability) {
    // Candidates equally far behind on equal shares take turns: the one whose last task at this tier,
    // of any type, is oldest goes next, so the first one listed does not win every tie.
    const first = [...shared].sort((a, b) => a.behind - b.behind || a.order - b.order)[0];
    const next = shared.filter((c) => c.behind === first.behind && c.weight === first.weight)
      .sort((a, b) => (lastStarted.get(nameOf(a)) ?? -1) - (lastStarted.get(nameOf(b)) ?? -1) || a.order - b.order)[0];
    winner = records.find((c) => nameOf(c) === nameOf(next));
    const list = shared.map((c) => `${nameOf(c)} ${c.sharePct}% (${windowed ? `${c.recent} of last ${rotationWindow}; ` : ""}score ${c.score}: ${kind} benchmark ${c.capability}, ${c.firstTryPct === null ? "no record yet" : `${c.firstTryPct}% first try over ${c.judged}`}; ${c.finished} finished)`).join(", ");
    why = `${nameOf(winner)} ${tier}: its turn${windowed ? ` over the last ${rotationWindow} tasks` : ""} among the agents ranked for ${type} work by benchmark and record${pinned?.length ? ` (${pinned.join(", then ")} first${pinnedScope === "coding" ? " for coding" : ""}, by the user's choice)` : ""}: ${list}`;
  } else if (alternate) {
    const sorted = [...pool].sort((a, b) => {
      if (a.finished !== b.finished) return a.finished - b.finished;
      if (preferGemini) {
        const ga = a.agent === "gemini" ? 0 : 1;
        const gb = b.agent === "gemini" ? 0 : 1;
        if (ga !== gb) return ga - gb;
      }
      if (a.budget !== b.budget) return a.budget - b.budget;
      return nameOf(a).localeCompare(nameOf(b));
    });
    winner = sorted[0];
    if (records.length === 1) {
      const note = uniqueNeeds.length ? `needs ${uniqueNeeds.join(", ")}` : notReady.length ? "only ready candidate" : `only ${area ? "other " : ""}agent with ${tier} tier`;
      why = `${nameOf(winner)} ${tier}: only candidate (${note})`;
    } else if (preferGemini && winner.agent === "gemini") {
      why = `${nameOf(winner)} ${tier}: Gemini's first coding tasks of this kind (${winner.finished} of ${EVIDENCE_MIN_TASKS} finished ${type} tasks)`;
    } else {
      why = `${nameOf(winner)} ${tier}: alternating while building records (${winner.finished} of ${EVIDENCE_MIN_TASKS} finished ${type} tasks)`;
    }
  } else {
    // Without benchmark scores, capability puts first-try acceptance first.
    // The cost preference uses that rate to break equal products.
    const contenders = pool;
    const byRate = (a, b) => (b.firstTryPct ?? -1) - (a.firstTryPct ?? -1);
    const order = policy.prefer === "capability" ? [byRate, byCostAndTime] : [byCostAndTime, byRate];
    const sorted = [...contenders].sort((a, b) => {
      for (const cmp of order) { const d = cmp(a, b); if (d) return d; }
      if (a.budget !== b.budget) return a.budget - b.budget;
      return nameOf(a).localeCompare(nameOf(b));
    });
    winner = sorted[0];
    const others = records.filter((c) => nameOf(c) !== nameOf(winner));
    if (!others.length) {
      const note = uniqueNeeds.length ? `needs ${uniqueNeeds.join(", ")}` : notReady.length ? "only ready candidate" : `only ${area ? "other " : ""}agent with ${tier} tier`;
      why = `${nameOf(winner)} ${tier}: only candidate (${note}; ${pctText(winner.firstTryPct)} first try, ${usdText(winner.costPerAccepted)} per accepted)`;
    } else {
      const duration = (c) => c.timePerAcceptedMs == null ? "" : ` × ${(c.timePerAcceptedMs / 60000).toFixed(2)} min`;
      const vs = others.map((o) => `${nameOf(o)} ${usdText(o.costPerAccepted)}${duration(o)} (${pctText(o.firstTryPct)})`).join(", ");
      why = `${nameOf(winner)} ${tier}: ${usdText(winner.costPerAccepted)}${duration(winner)} per accepted, ${pctText(winner.firstTryPct)} first try vs ${vs}`;
    }
  }
  if (notReady.length) {
    why += `; ${notReady.map((e) => `${e.agent} left out: ${e.reason}`).join("; ")}`;
  }
  if (area) why += `; claude left out: ${leftOutReason(area)}`;
  if (normalizedScores) {
    const prefix = `${nameOf(winner)} ${tier}: `;
    const tag = `scores ${scoresLabel(normalizedScores)}`;
    why = why.startsWith(prefix) ? `${prefix}${tag}; ${why.slice(prefix.length)}` : `${why}; ${tag}`;
  }

  const ordered = shared || records;
  const candidates = ordered.map(({ agent, variant, tier: t, model, effort, finished, recent, firstTryPct, costPerAccepted,
    timePerAcceptedMs, publicTimePerTaskMinutes, capability, score, sharePct }) => ({
    agent, ...(variant ? { variant } : {}), tier: t, model, ...(variant ? { effort } : {}), finished, firstTryPct, costPerAccepted, ...(capability !== null ? { capability } : {}),
    ...(publicTimePerTaskMinutes !== undefined ? { publicTimePerTaskMinutes } : { timePerAcceptedMs }),
    ...(score !== undefined ? { score, sharePct, ...(windowed ? { recent } : {}) } : {}),
  }));
  return {
    ok: true,
    result: {
      agent: winner.agent,
      // A tier variant: `start --variant <id>` runs its model and effort.
      ...(winner.variant ? { variant: winner.variant } : {}),
      tier: winner.tier,
      model: winner.model,
      effort: winner.effort,
      why,
      rule,
      ...(area ? { area } : {}),
      ...(windowed ? { rotationWindow } : {}),
      ...(normalizedScores ? {
        scores: normalizedScores,
        derivedTier,
        scoreReason,
        ...(givenTier && derivedTier !== tier ? { tierDisagrees: true } : {}),
        scoreFlags: scoresFlags(normalizedScores),
      } : {}),
      candidates,
      excluded,
    },
  };
}

export function cmdPick(args) {
  const hasScoreFlags = SCORE_NAMES.some((k) => args[k] !== undefined && args[k] !== null);
  if (args._.length) {
    die(hasScoreFlags
      ? "usage: pick --type TYPE [--tier TIER] [--scope 1|2|3 --knowledge 1|2|3 --ambiguity 1|2|3] [--needs web|offline] [--since DUR] [--prefer capability|cost] [--json]"
      : "usage: pick --type TYPE --tier TIER [--needs web|offline] [--since DUR] [--prefer capability|cost] [--json]", 2);
  }
  if (!args.type) die("--type is required (e.g. implement, debug, review, research)", 2);
  // --prefer overrides policy.json's `prefer` for this call.
  if (args.prefer !== undefined && !["capability", "cost"].includes(args.prefer)) die('--prefer must be "capability" or "cost"', 2);
  const parsedScores = parseScoreFlags(args);
  if (!parsedScores.ok) die(parsedScores.error, 2);
  const badArea = areaProblem(args.area);
  if (badArea) die(badArea, 2);
  const scores = parsedScores.scores;
  const effectiveTier = args.tier || (scores ? tierForScores(scores) : undefined);
  const policy = { ...loadPolicy(), ...(args.prefer ? { prefer: args.prefer } : {}) };
  const since = sinceDuration(args.since);
  const cutoff = Date.now() - since;
  const runs = listRuns().filter((run) => Date.parse(run.createdAt) >= cutoff);
  const { byAgentTierType, tasks } = taskStats(runs, { policy, currentTierOnly: true });
  const needs = args.needs || [];
  const eligible = effectiveTier && needs.every((n) => Object.hasOwn(NEEDS, n))
    ? Object.keys(AGENTS).filter((a) => policy[a]?.tiers && Object.hasOwn(policy[a].tiers, effectiveTier) && !(args.area && a === "claude") && needs.every((n) => NEEDS[n].allows(a)))
    : [];
  const readiness = eligible.length ? agentReadiness(eligible, { env: effectiveAgentEnv() }) : null;
  const choice = chooseAgent({
    type: args.type,
    tier: args.tier,
    scores,
    needs,
    area: args.area,
    policy,
    byAgentTierType,
    tasks,
    readiness,
    maxEffort: effortCeiling(),
  });
  if (!choice.ok) die(choice.error, 2);
  const res = choice.result;
  const labels = res.candidates.map((c) => tierText(c.agent, c.tier, c.variant));
  const width = Math.max(...labels.map((s) => s.length));
  const scoreHeader = !scores
    ? []
    : !args.tier
      ? [`tier: ${res.derivedTier} (scores ${scoresLabel(scores)}: ${res.scoreReason})`]
      : res.derivedTier !== res.tier
        ? [`note: --tier ${res.tier} differs from score-derived tier ${res.derivedTier} (scores ${scoresLabel(scores)}: ${res.scoreReason})`]
        : [];
  // Ready-to-paste start flags: a tier variant's --variant, the area, the scores, then --why.
  const whyLine = `${res.variant ? `--variant ${res.variant} ` : ""}${res.area ? `--area ${res.area} ` : ""}${scores ? `${res.scoreFlags} ` : ""}--why "${res.why}"`;
  const lines = [
    ...scoreHeader,
    `pick: ${tierText(res.agent, res.tier, res.variant)}`,
    ...res.candidates.map((c, i) => `  ${labels[i].padEnd(width)}  ${c.finished} finished, ${pctText(c.firstTryPct)} first try, ${usdText(c.costPerAccepted)} per accepted, ${timeText(c)}${c.capability !== undefined ? `, benchmark ${c.capability}` : ""}${c.score !== undefined ? `, score ${c.score}, share ${c.sharePct}%${c.recent !== undefined ? ` (${c.recent} of last ${res.rotationWindow})` : ""}` : ""}`),
    ...(res.excluded.length ? [`  excluded: ${res.excluded.map((e) => `${e.agent} (${e.reason})`).join("; ")}`] : []),
    whyLine,
  ];
  emit(args, res, lines.join("\n"));
}
