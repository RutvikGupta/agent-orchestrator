// `stats`: historical evidence about delegated tasks, grouped independently by agent and type.
import { usdText } from "../cost.mjs";
import { compact, formatElapsed, table } from "../format.mjs";
import { loadPolicy, modelLabel, variantOf } from "../policy.mjs";
import { listRuns, loadRun } from "../runs.mjs";
import { sinceDuration, taskStats, tierTime, timeText } from "../stats.mjs";
import { die, emit } from "../util.mjs";

export function cmdStats(args) {
  if (args._.length > 1) die("usage: stats [RUN] [--since DUR] [--json]", 2);
  const since = sinceDuration(args.since);
  const cutoff = Date.now() - since;
  const runs = args._[0] ? [loadRun(args._[0])] : listRuns().filter((run) => Date.parse(run.createdAt) >= cutoff);
  const policy = loadPolicy();
  const groups = taskStats(runs, { policy });
  for (const row of [...groups.byAgent, ...groups.byAgentTierType]) {
    const tierSpec = policy[row.agent]?.tiers[row.tier];
    const spec = row.variant ? variantOf(tierSpec, row.variant) : tierSpec;
    if (spec && (!row.modelLabel || row.modelLabel === modelLabel(spec))) Object.assign(row, tierTime(row, spec));
  }
  const costCell = (usd, partial) => (usd === null || usd === undefined ? "-" : `${usdText(usd)}${partial ? "+" : ""}`);
  const rows = (entries, label) => entries.map((g) => ({
    group: label(g), tasks: g.tasks, attempts: g.attempts,
    "first accepted": `${g.firstAttemptAccepted}/${g.accepted}`, accepted: g.accepted, integrated: g.integrated,
    failed: g.failed, "limit hits": g.limitHits, transient: g.transientErrors,
    "first elapsed": formatElapsed(g.medianFirstAttemptMs), "review wait": formatElapsed(g.medianReviewWaitMs),
    "tokens in": compact(g.tokensIn), "tokens out": compact(g.tokensOut),
    "tokens in per accepted": compact(g.tokensInPerAccepted),
    cost: costCell(g.costUsd, g.costPartial), billed: g.billedUsd ? usdText(g.billedUsd) : "-", "cost per accepted": costCell(g.costPerAccepted, g.costPartial), time: timeText(g),
  }));
  // Cost is an API-equivalent estimate for plan attempts; `billed` is the part that ran on API
  // billing after the plan allowance ran out, shown only when there is some (api-billing.mjs).
  const anyBilled = groups.byAgent.some((g) => g.billedUsd > 0);
  const columns = ["group", "tasks", "attempts", "first accepted", "accepted", "integrated", "failed", "limit hits", "transient", "first elapsed", "review wait", "tokens in", "tokens out", "tokens in per accepted", "cost", ...(anyBilled ? ["billed"] : []), "cost per accepted", "time"];
  const scoreRows = (entries) => entries.map((g) => ({
    scores: g.scores,
    "derived tier": g.derivedTier,
    finished: g.finished,
    "first accepted": `${g.firstAttemptAccepted}/${g.accepted}`,
    "first try": g.firstAttemptAcceptance === null ? "-" : `${Math.round(g.firstAttemptAcceptance * 100)}%`,
  }));
  const scoreColumns = ["scores", "derived tier", "finished", "first accepted", "first try"];
  const autoRows = (entries) => entries.map((g) => ({
    tier: g.tier,
    tasks: g.tasks,
    refusals: g.refusals,
    "refusals/task": g.refusalsPerTask.toFixed(2),
    "first accepted": `${g.firstAttemptAccepted}/${g.accepted}`,
    "first try": g.firstAttemptAcceptance === null ? "-" : `${Math.round(g.firstAttemptAcceptance * 100)}%`,
  }));
  const autoColumns = ["tier", "tasks", "refusals", "refusals/task", "first accepted", "first try"];
  const shared = groups.sharedNotes;
  const text = groups.byAgent.length ? [
    "By agent and model", table(rows(groups.byAgent, (g) => `${g.agent} ${g.modelLabel}${g.tier && g.tier !== "unknown" ? ` (${g.tier})` : ""}`), columns),
    "By task type", table(rows(groups.byType, (g) => g.type), columns),
    "By agent, tier and task type", table(rows(groups.byAgentTierType, (g) => `${g.agent} ${g.tier}${g.variant ? ` --variant ${g.variant}` : ""} ${g.type}${g.modelLabel ? ` (${g.modelLabel})` : ""}`), columns),
    ...(groups.byScores?.length ? ["By task scores", table(scoreRows(groups.byScores), scoreColumns)] : []),
    ...(groups.byAuto?.length ? ["Claude auto mode (by tier)", table(autoRows(groups.byAuto), autoColumns)] : []),
    ...(shared ? [`shared notes: ${shared.notes} in ${shared.runsWithNotes} of ${shared.runs} runs with 2 or more workers, ${shared.readersPerNote.toFixed(1)} readers each`] : []),
  ].join("\n") : "no tasks in range";
  emit(args, groups, text);
}
