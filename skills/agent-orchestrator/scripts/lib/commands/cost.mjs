// `cost`: what work costs, in US dollars (API-equivalent; cost.mjs).
//
// With a task (named, or the caller's own from AGENT_ORCH_RUN and AGENT_ORCH_TASK): what the task
// and the tasks it started have cost so far, against its tier's budget, and what to do past it.
// Without one: what each tier costs here per accepted task, beside its price and first-try
// acceptance, for choosing a model.
import { CLI_PATH, agentName } from "../config.mjs";
import { budgetFor, priceOf, prices, usdText } from "../cost.mjs";
import { POLICY_AGENTS, loadPolicy, tierModelLabel } from "../policy.mjs";
import { childrenOf, describe, loadRun, loadTask, taskIdOf } from "../runs.mjs";
import { EVIDENCE_MIN_TASKS, tierEvidence, tierTime, timeText } from "../stats.mjs";
import { die, emit } from "../util.mjs";

// The cost of a task and, below it, of every task it started, each once.
export function treeCost(run, task, seen = new Set()) {
  const key = `${run.id}/${task.id}`;
  if (seen.has(key)) return { usd: 0, billed: 0, billedAgents: [], exact: true, tasks: 0, priced: false, ownPriced: false };
  seen.add(key);
  const row = describe(run, task);
  const ownPriced = row.costUsd !== null;
  let usd = row.costUsd || 0, exact = row.costExact !== false, tasks = 1, priced = ownPriced;
  let billed = row.billedUsd || 0; // spent on API billing rather than a plan (api-billing.mjs)
  const billedAgents = new Set(
    billed > 0
      ? (row.attempts || []).filter((a) => a.billing === "api").map((a) => a.agent || row.agent)
      : [],
  );
  if (billed > 0 && !billedAgents.size && row.agent) billedAgents.add(row.agent);
  for (const child of childrenOf(run, task.id)) {
    try {
      const childRun = loadRun(child.run);
      const childTask = loadTask(childRun, child.task);
      if (!childTask || (childTask.agent === "command" && !describe(childRun, childTask).remote)) continue;
      const sub = treeCost(childRun, childTask, seen);
      usd += sub.usd;
      billed += sub.billed;
      for (const a of sub.billedAgents) billedAgents.add(a);
      exact &&= sub.exact;
      priced ||= sub.priced;
      tasks += sub.tasks;
    } catch {
      // A child run that is gone costs nothing more now.
    }
  }
  return { usd, billed, billedAgents: [...billedAgents], exact, tasks, own: row.costUsd || 0, priced, ownPriced };
}

function tierTable(args) {
  const policy = loadPolicy();
  const evidence = tierEvidence(policy);
  const table = prices();
  const rows = [];
  for (const agent of POLICY_AGENTS) {
    for (const [tier, spec] of Object.entries(policy[agent]?.tiers || {})) {
      const entry = evidence?.find((e) => e.agent === agent && e.tier === tier);
      const enough = entry && entry.tasks >= EVIDENCE_MIN_TASKS;
      const price = priceOf(spec.model, table);
      rows.push({ agent, tier, model: spec.model, effort: spec.effort || null,
        inputPerMillion: price?.input ?? null, outputPerMillion: price?.output ?? null,
        tasks: entry?.tasks ?? 0, firstTry: enough ? entry.firstAttemptAcceptance : null,
        costPerAccepted: enough ? entry.costPerAccepted : null, medianCost: enough ? entry.medianCost : null,
        ...tierTime(entry, spec),
        budget: budgetFor(agent, tier, evidence, EVIDENCE_MIN_TASKS, policy)?.usd ?? null });
    }
  }
  const pct = (x) => (x === null || x === undefined ? "-" : `${Math.round(x * 100)}%`);
  const labels = rows.map((r) => tierModelLabel(policy[r.agent]?.tiers, r.tier));
  const modelWidth = Math.max(18, ...labels.map((s) => s.length));
  const lines = rows.map((r, i) => `${`${r.agent} ${r.tier}`.padEnd(16)} ${labels[i].padEnd(modelWidth)} ${`$${r.inputPerMillion ?? "?"}/$${r.outputPerMillion ?? "?"}`.padEnd(10)} ${String(r.tasks).padStart(5)}  ${pct(r.firstTry).padStart(5)}  ${usdText(r.costPerAccepted).padStart(9)}  ${usdText(r.medianCost).padStart(7)}  ${timeText(r)}`);
  const text = [
    "What each tier costs here (API-equivalent dollars, last 30d; prices per million input/output tokens):",
    `${"TIER".padEnd(16)} ${"MODEL".padEnd(modelWidth)} ${"PRICE".padEnd(10)} ${"TASKS".padStart(5)}  ${"FIRST".padStart(5)}  ${"PER ACCEPT".padStart(9)}  ${"MEDIAN".padStart(7)}  TIME`,
    ...lines,
    `Compare dollars × minutes per accepted task for this kind of work (stats). Below ${EVIDENCE_MIN_TASKS} finished tasks, time is the public index estimate.`,
  ].join("\n");
  emit(args, { tiers: rows }, text);
}

export function cmdCost(args) {
  if (args._.length === 1 || args._.length > 2) die("usage: cost [RUN TASK] [--json]", 2);
  const runRef = args._[0] || process.env.AGENT_ORCH_RUN;
  const taskRef = args._[1] || process.env.AGENT_ORCH_TASK;
  if (!runRef || !taskRef) return tierTable(args);
  const run = loadRun(runRef);
  const task = loadTask(run, taskIdOf(run, taskRef));
  if (!task) die(`no task ${taskRef} in run ${run.id}`, 2);
  const row = task.agent === "command" ? describe(run, task) : null;
  if (task.agent === "command" && !row.remote) return emit(args, { task: task.id, usd: 0 }, `${task.name || task.id}: a command task runs no model and costs nothing`);
  const tree = treeCost(run, task);
  const remote = row?.remote || null;
  const tier = task.coordinator ? null : remote ? (remote.tier || null) : (task.tier || task.attemptTiers?.[task.attempt] || null);
  const policy = loadPolicy();
  const budgetAgent = remote ? remote.agent : task.agent;
  const budget = tier && budgetAgent ? budgetFor(budgetAgent, tier, tierEvidence(policy), EVIDENCE_MIN_TASKS, policy) : null;
  const over = budget && tree.usd > budget.usd;
  const exact = task.coordinator || remote ? (tree.priced && tree.exact) : tree.exact;
  const est = exact ? "" : "~";
  const role = task.coordinator
    ? `coordinator, ${task.model || "unknown model"}`
    : remote
      ? `${remote.agent || "remote"}${tier ? ` ${tier}` : ""} on ${remote.where}`
      : `${task.agent} ${tier || "no tier"}${task.persistent ? ", persistent" : ""}`;
  const ownText = (!task.coordinator && !remote) || tree.ownPriced ? `${est}${usdText(tree.own)}` : "unknown";
  const totalText = (!task.coordinator && !remote) || tree.priced ? `${est}${usdText(tree.usd)}` : "unknown";
  const lines = [
    `${task.name || task.id} (${role}, attempt ${task.attempt}): ${ownText} itself${tree.tasks > 1 ? `, ${totalText} with the ${tree.tasks - 1} task${tree.tasks === 2 ? "" : "s"} it started` : ""}`,
    // Plan attempts' dollars are what the tokens would cost on the API; these were billed.
    tree.billed > 0 ? `billed: ${usdText(tree.billed)} of it ran on API billing after ${tree.billedAgents.length === 1 ? `${agentName(tree.billedAgents[0])}'s` : "the"} plan allowance ran out, and is billed to the API key; the rest is an API-equivalent estimate` : null,
    budget ? `budget: ${usdText(budget.usd)}, ${budget.from}; ${Math.round((tree.usd / budget.usd) * 100)}% used`
      : task.coordinator ? "budget: none (coordinator follows the main session's model)" : "budget: none known for this tier",
  ].filter((line) => line !== null);
  if (over) {
    lines.push(`over budget. Stop and judge before you spend more: if the task is harder than its tier, say so (node ${CLI_PATH} ask "<why>" or end with NEEDS DECISION:); if you are going in circles, change the approach; if it is nearly done for a clear reason, finish it and say why in your report.`);
  } else if (budget) {
    lines.push("Re-reading a large context is most of the cost: keep long output out of your session, and start lighter agents (or command tasks) for side work.");
  }
  const json = task.coordinator
    ? { run: run.id, task: task.id, coordinator: true, model: task.model || null, tier, usd: tree.priced ? tree.usd : null, ownUsd: tree.ownPriced ? tree.own : null, exact, tasks: tree.tasks, budget: budget?.usd ?? null, budgetFrom: budget?.from ?? null, over: Boolean(over), ...(tree.billed > 0 ? { billedUsd: tree.billed } : {}) }
    : { run: run.id, task: task.id, ...(remote ? { remote } : {}), tier, ...(task.persistent ? { persistent: true } : {}), usd: remote && !tree.priced ? null : tree.usd, ownUsd: remote && !tree.ownPriced ? null : tree.own, exact, tasks: tree.tasks, budget: budget?.usd ?? null, budgetFrom: budget?.from ?? null, over: Boolean(over), ...(tree.billed > 0 ? { billedUsd: tree.billed } : {}) };
  emit(args, json, `${lines.join("\n")}\n(API-equivalent dollars${exact ? "" : "; ~ marks an estimate from token counts"}.)`);
}
