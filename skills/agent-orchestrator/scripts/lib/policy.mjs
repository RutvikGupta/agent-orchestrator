// Model policy (policy.json): each agent's tiers, lightest first, and the model and effort each
// tier runs. The orchestrating agent picks a task's tier from its own assessment of the task
// (SKILL.md, "Choose the agent and model"). Every new task, whichever its agent,
// names its tier with --tier, so that the choice is explicit and leans to the lightest tier that
// does the task as well as the top one. A Claude task recorded before Claude had tiers runs
// `complex` when it gets a follow-up attempt.
// start escalates repeated follow-up failures unless --tier or --no-escalate overrides it.

import { AGENTS, POLICY_PATH, agentName } from "./config.mjs";
// stats.mjs imports this module too. Neither uses the other's exports until a function runs, so
// the cycle is safe.
import { evidenceNote, tierEvidence } from "./stats.mjs";
import { cliVersion, die, readJson, which } from "./util.mjs";

// Not a default for new tasks: the tier of a Claude task recorded before Claude had tiers (which
// ran `complex`, then Opus).
export const CLAUDE_DEFAULT_TIER = "complex";
// Every supported agent: claude, codex, gemini. Claude and Codex need a block of tiers in
// policy.json; Gemini's is optional, so that a policy written before Gemini keeps working, and a
// gemini task is refused until its policy has one.
export const POLICY_AGENTS = Object.keys(AGENTS);
const REQUIRED_AGENTS = ["claude", "codex"];
// The agents `policy` has tiers for: the required ones, and each other one with a block.
export const policyAgents = (policy) => POLICY_AGENTS.filter((key) => REQUIRED_AGENTS.includes(key) || policy?.[key] !== undefined);
// A command task (`start --agent command -- COMMAND...`, scripts/command-relay.mjs) runs a command
// with no model. Its ceiling applies to the agents its command starts.
export const COMMAND_AGENT = "command";
// The model names the relays accept, and an effort level such as "high".
const MODEL_NAME = /^[A-Za-z0-9._:@/[\]-]+$/;
const EFFORT = /^[a-z]+$/;
const DEFAULT_CODING_FIRST_TIERS = ["strong", "complex"];
const RETIRED_ENV_KEYS = new Set([
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
]);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// The three task-sizing dimensions (each 1, 2 or 3): scope, knowledge, ambiguity.
export const SCORE_NAMES = ["scope", "knowledge", "ambiguity"];

// Validate a { scope, knowledge, ambiguity } object (e.g. from plan.json). Returns null when
// valid or absent, else a one-line problem string.
export function scoresProblem(scores) {
  if (scores === undefined) return null;
  if (!isObject(scores)) return "scores must be an object with scope, knowledge and ambiguity (each 1, 2 or 3)";
  const extra = Object.keys(scores).filter((k) => !SCORE_NAMES.includes(k));
  if (extra.length) return `scores has unknown field${extra.length === 1 ? "" : "s"} ${extra.join(", ")} (use scope, knowledge, ambiguity)`;
  const missing = SCORE_NAMES.filter((k) => scores[k] === undefined);
  if (missing.length) return `scores needs scope, knowledge and ambiguity (missing ${missing.join(", ")})`;
  for (const key of SCORE_NAMES) {
    if (!Number.isInteger(scores[key]) || scores[key] < 1 || scores[key] > 3) {
      return `scores.${key} must be 1, 2 or 3`;
    }
  }
  return null;
}

// Return a clean { scope, knowledge, ambiguity } copy when `scores` is valid, else null.
export function validScores(scores) {
  if (!scores || scoresProblem(scores)) return null;
  return { scope: scores.scope, knowledge: scores.knowledge, ambiguity: scores.ambiguity };
}

// Parse --scope, --knowledge, --ambiguity from CLI args (all three or none; each 1, 2 or 3).
// Returns { ok: true, scores } (scores is null when none passed) or { ok: false, error }.
export function parseScoreFlags(args) {
  const present = SCORE_NAMES.filter((k) => args?.[k] !== undefined && args?.[k] !== null);
  if (!present.length) return { ok: true, scores: null };
  const missing = SCORE_NAMES.filter((k) => !present.includes(k));
  if (missing.length) {
    return { ok: false, error: `pass all three score flags (--scope, --knowledge, --ambiguity) or none; missing ${missing.map((k) => `--${k}`).join(", ")}` };
  }
  const scores = {};
  for (const key of SCORE_NAMES) {
    const raw = args[key];
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^[123]$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 3) {
      return { ok: false, error: `--${key} must be 1, 2 or 3 (got ${JSON.stringify(raw)})` };
    }
    scores[key] = n;
  }
  return { ok: true, scores };
}

export const scoresLabel = (scores) => `${scores.scope}/${scores.knowledge}/${scores.ambiguity}`;
export const scoresFlags = (scores) => `--scope ${scores.scope} --knowledge ${scores.knowledge} --ambiguity ${scores.ambiguity}`;

// Map task scores { scope, knowledge, ambiguity } (each 1..3) to a policy tier.
// First guess, not measured: check against recorded outcomes ("By task scores" in stats) once
// enough scored tasks have finished.
export function tierForScores(scores) {
  const bad = scores === undefined ? "scores is required" : scoresProblem(scores);
  if (bad) throw new RangeError(bad);
  const { scope, knowledge, ambiguity } = scores;
  if (ambiguity === 3 && (scope === 3 || knowledge === 3)) return "frontier";
  if (scope === 3 || knowledge === 3 || ambiguity === 3) return "complex";
  if (scope === 1 && knowledge === 1 && ambiguity === 1) return "light";
  const twos = [scope, knowledge, ambiguity].filter((v) => v === 2).length;
  return twos >= 2 ? "strong" : "standard";
}

// One short phrase saying how `scores` gave `tierForScores(scores)`.
export function scoreTierReason(scores) {
  const tier = tierForScores(scores);
  const { scope, knowledge, ambiguity } = scores;
  if (tier === "light") return "all three scores are 1";
  if (tier === "standard") {
    const two = SCORE_NAMES.find((k) => scores[k] === 2);
    return `highest score is 2 (only ${two} is 2)`;
  }
  if (tier === "strong") {
    const twos = SCORE_NAMES.filter((k) => scores[k] === 2);
    return `highest score is 2 with ${twos.length} scores of 2 (${twos.join(", ")})`;
  }
  if (tier === "frontier") {
    const paired = ["scope", "knowledge"].filter((k) => scores[k] === 3);
    return `ambiguity is 3 with ${paired.join(" and ")} 3`;
  }
  const threes = SCORE_NAMES.filter((k) => scores[k] === 3);
  if (threes.length === 1 && threes[0] === "ambiguity") return "ambiguity is 3 (without scope or knowledge 3)";
  return `${threes.join(" and ")} ${threes.length === 1 ? "is" : "are"} 3`;
}

// The fields a tier variant may have: a second model a tier offers as its own `pick` candidate. It
// takes its tier's rank (for ceilings) and budget.
const VARIANT_FIELDS = ["id", "model", "effort", "use", "capability", "timePerTask"];
const SLUG = /^[a-z][a-z0-9-]*$/;

// A tier's variant by id (policy.json `variants`), or null.
export function variantOf(tierSpec, id) {
  if (typeof id !== "string" || !Array.isArray(tierSpec?.variants)) return null;
  return tierSpec.variants.find((v) => v?.id === id) || null;
}

// What is wrong with a parsed policy.json, one entry per problem; [] when it is valid.
export function policyProblems(policy) {
  if (!isObject(policy)) return ["it must be a JSON object"];
  const problems = [];
  const retired = policy.retired;
  const retiredMap = isObject(retired) ? retired : null;
  if (retired !== undefined) {
    if (!retiredMap) {
      problems.push("retired must be an object mapping retired model names to their replacement model names");
    } else {
      for (const [oldModel, nextModel] of Object.entries(retiredMap)) {
        if (!MODEL_NAME.test(oldModel)) problems.push(`retired.${oldModel}: key must be a model name`);
        if (typeof nextModel !== "string" || !MODEL_NAME.test(nextModel)) {
          problems.push(`retired.${oldModel} must map to a replacement model name`);
        } else if (nextModel === oldModel) {
          problems.push(`retired.${oldModel} cannot map a model to itself`);
        } else if (Object.hasOwn(retiredMap, nextModel)) {
          problems.push(`retired.${oldModel} maps to "${nextModel}", which is itself retired`);
        }
      }
    }
  }
  // The fields a tier and its variants share: the model and effort they run, when to use them, and
  // their public scores.
  const runProblems = (at, spec) => {
    if (typeof spec.model !== "string" || !MODEL_NAME.test(spec.model)) problems.push(`${at}.model must be a model name`);
    else if (retiredMap && Object.hasOwn(retiredMap, spec.model)) {
      problems.push(`${at}.model "${spec.model}" is retired (use "${retiredMap[spec.model]}")`);
    }
    if (spec.effort !== undefined && (typeof spec.effort !== "string" || !EFFORT.test(spec.effort))) {
      problems.push(`${at}.effort must be a level such as "high", or left out for the CLI's default`);
    }
    if (spec.use !== undefined && typeof spec.use !== "string") problems.push(`${at}.use must be a string`);
    if (spec.timePerTask !== undefined && !(Number.isFinite(spec.timePerTask) && spec.timePerTask > 0)) {
      problems.push(`${at}.timePerTask must be a positive number of minutes`);
    }
    // A public capability score of the model at its effort (policy.json's capabilityNote names the index).
    // Either one number, or { general, coding }: coding ranks implement, debug and review tasks.
    const score = (v) => typeof v === "number" && v > 0;
    const cap = spec.capability;
    if (cap !== undefined && !(score(cap) || (isObject(cap) && Object.keys(cap).length > 0 && Object.entries(cap).every(([k, v]) => ["general", "coding"].includes(k) && score(v))))) {
      problems.push(`${at}.capability must be a positive number, or { general, coding } with positive numbers`);
    }
  };
  for (const key of policyAgents(policy)) {
    const tiers = policy[key]?.tiers;
    if (!isObject(tiers) || !Object.keys(tiers).length) {
      problems.push(`${key}.tiers must be an object with at least one tier`);
      continue;
    }
    for (const [name, tier] of Object.entries(tiers)) {
      const at = `${key}.tiers.${name}`;
      if (!SLUG.test(name)) problems.push(`${at}: a tier name is one lowercase word`);
      if (!isObject(tier)) {
        problems.push(`${at} must be an object with a model`);
        continue;
      }
      runProblems(at, tier);
      if (tier.efforts !== undefined) {
        // The effort levels `start --effort` may choose for this tier; the tier's own effort is one of them.
        if (!Array.isArray(tier.efforts) || !tier.efforts.length || tier.efforts.some((e) => typeof e !== "string" || !EFFORT.test(e))) {
          problems.push(`${at}.efforts must be a list of levels such as ["medium", "high"]`);
        } else if (tier.effort !== undefined && !tier.efforts.includes(tier.effort)) {
          problems.push(`${at}.effort must be one of ${at}.efforts`);
        }
      }
      if (tier.rank !== undefined && !(Number.isInteger(tier.rank) && tier.rank > 0)) problems.push(`${at}.rank must be a positive whole number`);
      if (tier.budget !== undefined && !(typeof tier.budget === "number" && tier.budget > 0)) problems.push(`${at}.budget must be a positive number of US dollars`);
      if (tier.persistent !== undefined) {
        if (key !== "codex") problems.push(`${at}.persistent is only supported on codex tiers`);
        else if (!isObject(tier.persistent) || typeof tier.persistent.minCli !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(tier.persistent.minCli)) {
          problems.push(`${at}.persistent must be { minCli: "X.Y.Z" }`);
        }
      }
      if (tier.variants !== undefined) {
        if (!Array.isArray(tier.variants) || !tier.variants.length) {
          problems.push(`${at}.variants must be a non-empty list of { id, model, effort, use?, capability?, timePerTask? }`);
          continue;
        }
        const ids = new Set();
        tier.variants.forEach((variant, i) => {
          const vat = `${at}.variants[${i}]`;
          if (!isObject(variant)) return problems.push(`${vat} must be an object with an id and a model`);
          const extra = Object.keys(variant).filter((k) => !VARIANT_FIELDS.includes(k));
          if (extra.length) problems.push(`${vat} has unknown field${extra.length === 1 ? "" : "s"} ${extra.join(", ")} (a variant has ${VARIANT_FIELDS.join(", ")}, and takes its tier's rank and budget)`);
          if (typeof variant.id !== "string" || !SLUG.test(variant.id)) problems.push(`${vat}.id must be one lowercase word, such as "helium-xhigh"`);
          else if (ids.has(variant.id)) problems.push(`${at}.variants names "${variant.id}" more than once`);
          else ids.add(variant.id);
          runProblems(vat, variant);
        });
      }
    }
    if (key === "claude" && !tiers[CLAUDE_DEFAULT_TIER]) {
      problems.push(`claude.tiers needs a "${CLAUDE_DEFAULT_TIER}" tier: that of tasks recorded before tiers`);
    }
  }
  if (policy.prefer !== undefined && !["capability", "cost"].includes(policy.prefer)) problems.push('prefer must be "capability" or "cost"');
  const knownTiers = new Set(policyAgents(policy).flatMap((key) => Object.keys(policy[key]?.tiers || {})));
  const validateFirst = (key, value, defaultTiers, label) => {
    const byTier = new Map();
    if (value === undefined) return byTier;
    const isList = Array.isArray(value);
    if (!isList && !isObject(value)) {
      problems.push(`${key} must be { agent, share } or a list of { agent, share, tiers? } entries`);
      return byTier;
    }
    const entries = isList ? value : [value];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const at = isList ? `${key}[${i}]` : key;
      if (!isObject(entry) || !Object.hasOwn(AGENTS, entry.agent) || typeof entry.share !== "number" || !Number.isFinite(entry.share) || entry.share <= 0 || entry.share >= 100) {
        problems.push(`${at} must be { agent, share${isList ? ", tiers?" : ""} }: an agent's name, and its share of ${label} in percent (above 0, below 100)`);
        continue;
      }
      if (entry.tiers !== undefined) {
        if (!Array.isArray(entry.tiers) || !entry.tiers.length || entry.tiers.some((t) => typeof t !== "string" || !knownTiers.has(t))) {
          problems.push(`${at}.tiers must be a non-empty list of known tier names`);
          continue;
        }
      }
      const tiers = entry.tiers ?? defaultTiers;
      // An entry may pin one of the agent's tier variants instead of the tier's own model. An agent
      // without a policy block is never a candidate, and one without tiers is already reported, so
      // their pins are not checked against them.
      if (entry.variant !== undefined && typeof entry.variant !== "string") {
        problems.push(`${at}.variant must be the id of one of ${entry.agent}'s tier variants`);
        continue;
      }
      const agentTiers = policy[entry.agent]?.tiers;
      if (entry.variant !== undefined && isObject(agentTiers) && Object.keys(agentTiers).length) {
        const missing = tiers.filter((t) => !variantOf(policy[entry.agent]?.tiers?.[t], entry.variant));
        if (missing.length) {
          problems.push(`${at}.variant ${JSON.stringify(entry.variant)} is not a variant of ${entry.agent} at tier${missing.length === 1 ? "" : "s"} ${missing.map((t) => `"${t}"`).join(", ")}`);
          continue;
        }
      }
      const id = entry.variant !== undefined ? `${entry.agent}/${entry.variant}` : entry.agent;
      for (const t of tiers) {
        const state = byTier.get(t) || { agents: new Set(), total: 0 };
        if (state.agents.has(id)) problems.push(`${key} pins ${id} more than once at tier "${t}"`);
        state.agents.add(id);
        state.total += entry.share;
        byTier.set(t, state);
      }
    }
    for (const [t, { total }] of byTier) {
      if (total >= 100) problems.push(`${key} shares at tier "${t}" total ${total}%, which must be below 100`);
    }
    return byTier;
  };
  const codingFirstByTier = validateFirst("codingFirst", policy.codingFirst, DEFAULT_CODING_FIRST_TIERS, "coding tasks");
  const tierFirstByTier = validateFirst("tierFirst", policy.tierFirst, [...knownTiers], "tasks");
  for (const [t, tierState] of tierFirstByTier) {
    const codingState = codingFirstByTier.get(t);
    if (!codingState) continue;
    for (const agent of tierState.agents) {
      if (codingState.agents.has(agent)) problems.push(`codingFirst and tierFirst both pin ${agent} at tier "${t}"`);
    }
    const combined = tierState.total + codingState.total;
    if (combined >= 100) problems.push(`codingFirst and tierFirst shares at tier "${t}" total ${combined}%, which must be below 100`);
  }
  return problems;
}

// Dashboard readers need errors they can catch rather than an exit of the whole worker.
export function readPolicy(file = POLICY_PATH) {
  const policy = readJson(file);
  if (!policy) throw new ModelRefused(`missing or invalid ${file}: it is not readable JSON`);
  const problems = policyProblems(policy);
  if (problems.length) throw new ModelRefused(`invalid ${file}: ${problems.join("; ")}`);
  return policy;
}

export function loadPolicy() {
  try { return readPolicy(); }
  catch (error) { die(error.message); }
}

// Strip a launch context-window suffix such as "[1m]" when comparing models against policy tiers,
// ceilings, and prices; allowed launches keep the suffix.
export const baseModelId = (model) => (typeof model === "string" ? model.replace(/\[[^\]]*\]$/, "") : model);

// Replace a retired model id with its replacement from policy.json's `retired` map.
export function resolveModel(model, policy = loadPolicy()) {
  if (typeof model !== "string" || !isObject(policy?.retired)) return model;
  if (Object.hasOwn(policy.retired, model)) return policy.retired[model];
  const suffixed = /^([^[\]]+)(\[[^\]]*\])$/.exec(model);
  if (suffixed && Object.hasOwn(policy.retired, suffixed[1])) return `${policy.retired[suffixed[1]]}${suffixed[2]}`;
  return model;
}

// Replace any retired model id in inherited ceiling or model environment variables.
export function resolveRetiredEnv(env, policy = loadPolicy()) {
  if (!env || !isObject(policy?.retired)) return env;
  let out = env;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (!key.startsWith("AGENT_ORCH_MAX_MODEL_") && !RETIRED_ENV_KEYS.has(key)) continue;
    const next = resolveModel(value, policy);
    if (next !== value) {
      if (out === env) out = { ...env };
      out[key] = next;
    }
  }
  return out;
}

// A pinned entry as pick uses it: { agent, share }, and { variant } when it pins a tier variant.
const pinOf = ({ agent, share, variant }) => ({ agent, share, ...(variant !== undefined ? { variant } : {}) });

// Pinned coding-first entries that apply to `tier`, in order: [{ agent, share, variant? }].
export function codingFirstFor(policy, tier) {
  const first = policy?.codingFirst;
  if (!first) return [];
  const entries = Array.isArray(first) ? first : isObject(first) ? [first] : [];
  return entries
    .filter((entry) => (Array.isArray(entry?.tiers) ? entry.tiers : DEFAULT_CODING_FIRST_TIERS).includes(tier))
    .map(pinOf);
}

// Pinned all-type entries that apply to `tier`, in order: [{ agent, share, variant? }].
export function tierFirstFor(policy, tier) {
  const first = policy?.tierFirst;
  if (!first) return [];
  const entries = Array.isArray(first) ? first : isObject(first) ? [first] : [];
  return entries
    .filter((entry) => !Array.isArray(entry?.tiers) || entry.tiers.includes(tier))
    .map(pinOf);
}

// An agent's tier names, lightest first; none for an agent the policy has no block for.
export function tierOrder(key) {
  if (key === COMMAND_AGENT) return [];
  return Object.keys(loadPolicy()[key]?.tiers || {});
}

// The refusal for an agent whose block policy.json lacks (only an optional agent's can be missing).
function noPolicy(key) {
  refuse(`${POLICY_PATH} has no ${key} tiers, so ${key} tasks cannot start: add a "${key}" block with its tiers`, 2);
}

function passthroughValue(argv, flag) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) return argv[i + 1] ?? "";
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return null;
}

// A tier's model name, with its effort when another tier of the same agent runs the same model.
export function tierModelLabel(tiers, name) {
  const tier = tierOf(tiers || {}, name);
  if (!tier) return "";
  const shared = Object.values(tiers).filter((t) => t?.model === tier.model).length > 1;
  return shared && tier.effort ? `${tier.model} ${tier.effort}` : tier.model;
}

// "light = claude-sonnet-5-6, standard = ...": an agent's tiers with their models, for messages.
const tierList = (tiers) => Object.entries(tiers).map(([t, v]) => `${t} = ${v.model}`).join(", ");
// One line per tier on when to use it, with how that tier has done on this machine in the last 30
// days (stats.mjs), for the error that asks for --tier. The numbers are read only when the error
// is built, so a start that names its tier never reads them. Without them, a line holds the use only.
const tierUses = (key, policy) => {
  const { tiers } = policy[key];
  const width = Math.max(...Object.keys(tiers).map((t) => t.length));
  const evidence = tierEvidence(policy);
  return Object.entries(tiers).map(([t, v]) => `\n  ${t.padEnd(width)}  ${v.use || v.model}${evidenceNote(evidence, key, t)}`).join("");
};
// A tier by name; never an inherited key such as "constructor".
const tierOf = (tiers, name) => (typeof name === "string" && Object.hasOwn(tiers, name) ? tiers[name] : null);

// A model choice that policy.json or the arguments do not allow: no --tier, an unknown tier, or
// --model/--effort. `code` is the exit status `start` gives.
export class ModelRefused extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

function refuse(message, code = 2) {
  throw new ModelRefused(message, code);
}

// The effort a task runs: its tier's, or the one --effort chose from the tier's `efforts`. A tier
// without `efforts` runs only its own, so --effort is refused there, as is a level the tier lists not.
function effortFor(key, name, tier, wanted) {
  if (wanted === undefined || wanted === null) return tier.effort || null;
  const allowed = Array.isArray(tier.efforts) ? tier.efforts : [];
  if (!allowed.includes(wanted)) {
    refuse(allowed.length
      ? `--effort ${wanted} is not allowed for the ${key} ${name} tier: choose ${allowed.join(" or ")} (never higher)`
      : `the ${key} ${name} tier runs at ${tier.effort || "the CLI's default effort"} only; --effort applies to tiers that list efforts in ${POLICY_PATH}`, 2);
  }
  return wanted;
}

// What tier `name` runs: its own model and effort, or with --variant (args.variant) one of the tier's
// variants, which runs its own model at its own effort (--effort is refused).
function runFor(key, name, tier, args) {
  if (args.variant === undefined || args.variant === null) return { tier: name, model: tier.model, effort: effortFor(key, name, tier, args.effort) };
  const variant = variantOf(tier, args.variant);
  if (!variant) {
    const ids = (Array.isArray(tier.variants) ? tier.variants : []).map((v) => v.id);
    refuse(`unknown --variant "${args.variant}" for the ${key} ${name} tier (${ids.length ? `choose: ${ids.join(", ")}` : "it has no variants"})`, 2);
  }
  if (args.effort !== undefined && args.effort !== null) {
    refuse(`--effort does not apply to a variant: the ${key} ${name} tier's ${variant.id} variant runs at ${variant.effort || "the CLI's default effort"} only`, 2);
  }
  return { tier: name, variant: variant.id, model: variant.model, effort: variant.effort || null };
}

// The tier, model and effort (null: the CLI's default) a task runs. `previousTier` is the tier of
// the task's earlier attempt by the same agent: a Claude follow-up keeps it unless --tier is given.
// A new task needs --tier, for every agent; a follow-up by the same agent keeps its tier (start passes
// it as args.tier for Codex and Gemini). A choice it cannot accept throws ModelRefused, which
// `start` turns into its own refusal: `dispatch` skips that one task and starts the others.
export function modelFor(key, args, previousTier = null) {
  // The words after `--` are the command itself, so a `--model` there is the command's own.
  if (key === COMMAND_AGENT) {
    const given = ["tier", "variant", "model", "effort", ...SCORE_NAMES].filter((name) => args[name] !== undefined && args[name] !== null);
    if (given.length) refuse(`a command task runs no model: drop ${given.map((name) => `--${name}`).join(", ")}`, 2);
    return { tier: null, model: null, effort: null };
  }
  const policy = loadPolicy();
  if (!policy[key]) noPolicy(key);
  const { tiers } = policy[key];
  const override = args.model ?? passthroughValue(args.passthrough, "--model") ?? passthroughValue(args.passthrough, "--effort");
  const subagentModel = passthroughValue(args.passthrough, "--subagent-model");
  if (subagentModel && resolveModel(subagentModel, policy) !== subagentModel) {
    refuse(`--subagent-model "${subagentModel}" is retired; use "${resolveModel(subagentModel, policy)}" instead`, 2);
  }
  if (key === "claude") {
    if (override !== null) {
      refuse(`choose the Claude model with --tier (${tierList(tiers)}), not --model/--effort (edit ${POLICY_PATH} to change the models)`, 2);
    }
    const name = args.tier || (tierOf(tiers, previousTier) ? previousTier : null);
    if (!name) {
      refuse(`--tier is required for a new Claude task: ${tierList(tiers)}. Choose the lightest tier that does the task as well as the top one (see SKILL.md, "Choose the agent and model")${tierUses(key, policy)}`, 2);
    }
    const tier = tierOf(tiers, name) || refuse(`unknown --tier "${args.tier}" for Claude (choose: ${tierList(tiers)})`, 2);
    return runFor(key, name, tier, args);
  }
  // Codex and Gemini: --tier, or the follow-up's previous tier, which start passes as args.tier.
  const names = Object.keys(tiers);
  const name = agentName(key);
  if (override !== null) refuse(`choose the ${name} model with --tier (${names.join(" | ")}), not --model/--effort`, 2);
  if (!args.tier) refuse(`--tier is required for ${name}: ${tierList(tiers)} (see SKILL.md, "Choose the agent and model")${tierUses(key, policy)}`, 2);
  const tier = tierOf(tiers, args.tier) || refuse(`unknown --tier "${args.tier}" (choose: ${names.join(", ")})`, 2);
  return runFor(key, args.tier, tier, args);
}

export function modelLabel(task) {
  if (!task.model) return "-";
  return `${task.model.replace(/^(claude|gpt|gemini)-/, "")} ${task.effort || ""}`.trim();
}

// Persistent mode spec for a tier (e.g. { minCli: "0.177.1" }), or null when the tier has none.
export function persistentTierSpec(key, name, policy = loadPolicy()) {
  const tier = tierOf(policy[key]?.tiers || {}, name);
  return tier?.persistent || null;
}

// Single-line refusal when --persistent is requested for an agent/tier that does not support it.
export function persistentRefusal(key, name, policy = loadPolicy(), subject = null) {
  if (key && name && persistentTierSpec(key, name, policy)) return null;
  const supported = policyAgents(policy).flatMap((a) =>
    Object.entries(policy[a]?.tiers || {})
      .filter(([, spec]) => Boolean(spec.persistent))
      .map(([t, spec]) => `${agentName(a)} ${t} (${spec.model})`),
  );
  const who = subject || (name ? `${key} ${name}` : key || "this task");
  if (!supported.length) return `--persistent is not enabled for any tier in ${POLICY_PATH}; ${who} cannot use it`;
  const list = supported.length === 1
    ? `${supported[0]}, the only tier that enables Persistent mode`
    : supported.join(" or ");
  return `--persistent needs ${list}; ${who} does not`;
}

// Parse the first X.Y.Z semver tuple from CLI version text (e.g. "codex-cli 0.177.1").
export function parseSemver(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// Check the installed CLI meets persistent.minCli. When a CLI binary is installed on PATH and older
// than minCli (or reports no parseable version), refuse with the version needed and found.
export function persistentCliRefusal(key, spec) {
  if (!spec?.minCli) return null;
  const bin = AGENTS[key]?.bin;
  const binPath = bin ? which(bin) : null;
  if (!binPath) return null;
  const raw = cliVersion(binPath);
  const found = parseSemver(raw);
  const needed = parseSemver(spec.minCli);
  if (!found || (needed && compareSemver(found, needed) < 0)) {
    return `--persistent requires ${bin} ${spec.minCli} or newer; found ${raw || "unknown version"}`;
  }
  return null;
}

// How strong a tier's model is, on one scale for every agent: policy.json's `rank`, or, for an agent
// whose tiers have none, the tier's place in its list (lightest first, from 1). null for no tier.
function rankOf(policy, key, name) {
  const tiers = policy[key]?.tiers;
  const tier = tiers && tierOf(tiers, name);
  if (!tier) return null;
  return Number.isInteger(tier.rank) ? tier.rank : Object.keys(tiers).indexOf(name) + 1;
}

// Whether a task that runs `own` ({ agent, tier }) may not start `wanted` ({ agent, tier }): true when
// the wanted tier is stronger. A delegated agent was given its task at a tier chosen for it, so it
// never passes the work to a stronger model. When either tier has no rank, the two compare only
// within one agent, by their order.
export function strongerThan(wanted, own) {
  if (!own?.tier || !wanted?.tier) return false;
  const policy = loadPolicy();
  const ranked = (k, t) => Number.isInteger(tierOf(policy[k]?.tiers || {}, t)?.rank);
  if (wanted.agent !== own.agent && !(ranked(wanted.agent, wanted.tier) && ranked(own.agent, own.tier))) return false;
  const [w, o] = [rankOf(policy, wanted.agent, wanted.tier), rankOf(policy, own.agent, own.tier)];
  return w !== null && o !== null && w > o;
}

// True when more than one tier of `agent` runs the same model and effort (so tables that show
// model and effort still need the tier name to tell them apart).
export function sharedModelEffort(agent, model, effort, policy = null) {
  let tiers = policy?.[agent]?.tiers;
  if (!tiers) { try { tiers = readPolicy()[agent]?.tiers; } catch { return false; } }
  if (!tiers) return false;
  return Object.values(tiers).filter((t) => t?.model === model && (t?.effort ?? null) === (effort ?? null)).length > 1;
}

// "codex strong (gpt-6.3-astra medium)": a tier with its model (and effort when tiers share it).
// With a variant: "gemini strong --variant helium-xhigh (gemini-helium xhigh)", the flags that start it.
export function tierText(key, name, variant = null) {
  const tiers = loadPolicy()[key]?.tiers || {};
  const spec = variant ? variantOf(tierOf(tiers, name), variant) : null;
  if (spec) return `${key} ${name} --variant ${variant} (${spec.effort ? `${spec.model} ${spec.effort}` : spec.model})`;
  const label = tierModelLabel(tiers, name);
  return `${key} ${name}${label ? ` (${label})` : ""}`;
}

// Ceilings use Claude tier names, with policy ranks selecting the strongest model each agent
// may use. They are inherited defaults for CLIs, not a security boundary against explicit flags.
export function ceilingFor(name, policy = loadPolicy()) {
  const ceiling = tierOf(policy.claude.tiers, name);
  if (!ceiling) refuse(`unknown --max-tier "${name}" (choose: ${Object.keys(policy.claude.tiers).join(", ")})`);
  const rank = rankOf(policy, "claude", name);
  const choices = {};
  for (const agent of policyAgents(policy)) {
    const eligible = Object.keys(policy[agent].tiers)
      .filter((tier) => rankOf(policy, agent, tier) <= rank)
      .sort((a, b) => rankOf(policy, agent, b) - rankOf(policy, agent, a));
    if (!eligible.length) refuse(`no ${agent} model is at or below --max-tier ${name}`);
    const tier = eligible[0];
    choices[agent] = { tier, ...policy[agent].tiers[tier] };
  }
  return { tier: name, rank, effort: ceiling.effort || null, ...choices };
}

// Convert a caller on any agent into the nearest Claude ceiling that does not exceed its rank.
export function callerCeiling(own) {
  if (!own?.tier) return null;
  const policy = loadPolicy();
  const rank = rankOf(policy, own.agent, own.tier);
  if (rank === null) refuse(`caller tier ${own.agent} ${own.tier} is missing from policy; refusing an unbounded command`);
  const eligible = Object.keys(policy.claude.tiers)
    .filter((tier) => rankOf(policy, "claude", tier) <= rank)
    .sort((a, b) => rankOf(policy, "claude", b) - rankOf(policy, "claude", a));
  if (!eligible.length) refuse(`no Claude ceiling is at or below caller tier ${own.agent} ${own.tier}`);
  return eligible[0];
}

export function lowerCeiling(...names) {
  return names.filter((name) => name !== undefined && name !== null).map((name) => ceilingFor(name)).sort((a, b) => a.rank - b.rank)[0]?.tier || null;
}

export const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
export const lowerEffort = (wanted, cap) => {
  if (!cap) return wanted;
  if (!EFFORT_LEVELS.includes(cap)) refuse(`unknown effort ceiling "${cap}"`);
  if (!wanted) return cap;
  // A level this list does not know, such as one a newer CLI adds, cannot be shown to be at or
  // below the cap, so the cap replaces it.
  if (!EFFORT_LEVELS.includes(wanted)) return cap;
  return EFFORT_LEVELS.indexOf(wanted) > EFFORT_LEVELS.indexOf(cap) ? cap : wanted;
};

export function boundedModel(key, name, env = process.env) {
  if (!POLICY_AGENTS.includes(key)) refuse(`--agent must be ${POLICY_AGENTS.slice(0, -1).join(", ")} or ${POLICY_AGENTS.at(-1)}`);
  const cap = env.AGENT_ORCH_MAX_TIER ? ceilingFor(env.AGENT_ORCH_MAX_TIER) : null;
  const choice = modelFor(key, { tier: name || cap?.[key]?.tier || "standard", passthrough: [] });
  const policy = loadPolicy();
  if (cap && rankOf(policy, key, choice.tier) > cap.rank) {
    Object.assign(choice, { tier: cap[key].tier, model: cap[key].model, effort: cap[key].effort || null });
  }
  choice.effort = lowerEffort(choice.effort, env.AGENT_ORCH_MAX_EFFORT || cap?.effort);
  return choice;
}

export function modelExceedsCeiling(agent, model, maxTier, policy = loadPolicy(), effort = null) {
  if (!maxTier || !model) return false;
  if (!policy[agent]) return false;
  const resolved = baseModelId(resolveModel(model, policy));
  const tiers = policy[agent].tiers || {};
  // Each tier's own model, then its variants (which take the tier's rank), lightest rank first.
  const matching = Object.keys(tiers)
    .flatMap((tier) => [tiers[tier], ...(Array.isArray(tiers[tier].variants) ? tiers[tier].variants : [])]
      .filter((spec) => spec.model === resolved)
      .map((spec) => ({ tier, rank: rankOf(policy, agent, tier), effort: spec.effort || null, persistent: Boolean(spec.persistent) })))
    .sort((a, b) => a.rank - b.rank);
  if (!matching.length) return false;
  let chosen = matching[0];
  if (effort) {
    const exact = matching.find((m) => m.effort === effort || (effort === "persistent" && m.persistent));
    if (exact) chosen = exact;
    else if (matching.length > 1) {
      const idx = EFFORT_LEVELS.indexOf(effort);
      chosen = idx < 0
        ? matching.at(-1)
        : matching.find((m) => m.effort && EFFORT_LEVELS.indexOf(m.effort) >= idx) || matching.at(-1);
    }
  }
  return chosen.rank > (typeof maxTier === "object" ? maxTier : ceilingFor(maxTier, policy)).rank;
}

export function ceilingEnv(name, env = process.env) {
  if (name === null || name === undefined) return {};
  const policy = loadPolicy();
  const cap = ceilingFor(name, policy);
  const effort = lowerEffort(cap.effort, env.AGENT_ORCH_MAX_EFFORT);
  const rankOfModel = (model) => {
    const resolved = baseModelId(resolveModel(model, policy));
    const tier = Object.keys(policy.claude.tiers).find((t) => {
      const spec = policy.claude.tiers[t];
      return spec.model === resolved || (Array.isArray(spec.variants) && spec.variants.some((v) => v.model === resolved));
    });
    return tier ? rankOf(policy, "claude", tier) : null;
  };
  const aliases = Object.fromEntries(Object.entries({ HAIKU: "light", SONNET: "standard", OPUS: "complex", FABLE: "frontier" })
    .filter(([, tier]) => tierOf(policy.claude.tiers, tier))
    .map(([family, tier]) => {
      const key = `ANTHROPIC_DEFAULT_${family}_MODEL`;
      const pinned = resolveModel(env[key], policy);
      const rank = rankOfModel(pinned);
      return [key, rank !== null && rank <= cap.rank ? pinned
        : boundedModel("claude", tier, { AGENT_ORCH_MAX_TIER: name }).model];
    }));
  const lowered = {};
  // A ceiling does not select a model or effort for a script. Only lower existing choices;
  // leaving effort unset lets a script's --effort and cheaper model defaults keep working.
  for (const key of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) {
    const resolved = resolveModel(env[key], policy);
    const rank = rankOfModel(resolved);
    if (rank !== null && rank > cap.rank) lowered[key] = cap.claude.model;
    else if (env[key] && resolved !== env[key]) lowered[key] = resolved;
  }
  for (const key of ["CLAUDE_CODE_EFFORT_LEVEL", "CLAUDE_CODE_SUBAGENT_EFFORT"]) {
    if (env[key] && lowerEffort(env[key], effort) !== env[key]) lowered[key] = effort;
  }
  return {
    ...aliases,
    AGENT_ORCH_MAX_TIER: name,
    // AGENT_ORCH_MAX_MODEL_CLAUDE, _CODEX, _GEMINI: each agent's strongest model under the ceiling.
    ...Object.fromEntries(policyAgents(policy).map((agent) => [`AGENT_ORCH_MAX_MODEL_${agent.toUpperCase()}`, cap[agent].model])),
    AGENT_ORCH_MAX_EFFORT: effort || "",
    ...lowered,
  };
}

// The agent that reviews an agent's work, or takes over its task, by default: another model. Claude
// and Codex check each other; Codex checks Gemini.
const PEERS = { claude: "codex", codex: "claude", gemini: "codex" };
export const peerAgent = (key) => (Object.hasOwn(PEERS, key) ? PEERS[key] : POLICY_AGENTS.find((agent) => agent !== key));

// `agent`'s tier (by default the peer's) with the same rank as `key`'s `name`; when ranks differ,
// the closest lower tier.
export function peerTier(key, name, agent = peerAgent(key)) {
  const policy = loadPolicy();
  if (!policy[agent]) noPolicy(agent);
  const rank = rankOf(policy, key, name);
  const tiers = Object.keys(policy[agent].tiers);
  const tier = tiers.find((t) => rankOf(policy, agent, t) === rank)
    || tiers.filter((t) => rankOf(policy, agent, t) <= rank).at(-1) || tiers[0];
  return { agent, tier, equalRank: rankOf(policy, agent, tier) === rank };
}
