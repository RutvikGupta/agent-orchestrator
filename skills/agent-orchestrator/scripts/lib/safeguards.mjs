// Work that Claude's safeguards flag (references/tiers.md, "Work Claude's safeguards flag"). Claude
// Code re-runs a flagged request on an older Claude model and the session stays there, so a task
// given one of these areas (`--area`) goes to another agent from the start.

// Each area, with the category Claude Code's records name it by.
const CATEGORIES = {
  "security-research": "cyber",
  "biology-research": "bio",
  "cryptography-research": "cryptanalysis",
  "llm-pretraining": "frontier_llm",
};
export const SAFEGUARD_AREAS = Object.keys(CATEGORIES);

// The older model each current model drops to, in the order of SAFEGUARD_AREAS.
const OLDER_MODELS = {
  "claude-opus-5-6": ["Opus 4.8", "Opus 5", "Opus 5.5", "Opus 5.5"],
  "claude-sonnet-5-6": ["Sonnet 5", "Sonnet 5.5", "Sonnet 5.5", "Sonnet 5"],
};

export const validArea = (value) => (SAFEGUARD_AREAS.includes(value) ? value : null);

// What is wrong with an area given as `name` (a flag or a plan field), or null.
export function areaProblem(value, name = "--area") {
  if (value === undefined || value === null || validArea(value)) return null;
  return `unknown ${name} ${JSON.stringify(value)} (choose: ${SAFEGUARD_AREAS.join(", ")})`;
}

// Why Claude is left out of an area's work.
export const leftOutReason = (area) => `its safeguards move ${area} work to an older Claude model`;

export function claudeAreaWarning(model, area) {
  const id = String(model || "").replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
  const older = OLDER_MODELS[id]?.[SAFEGUARD_AREAS.indexOf(area)];
  return `Claude's safeguards flag ${area} work: this session can drop from ${model || "its model"} to ${older ? `Claude ${older}` : "an older Claude model"} and stay there; it starts on Claude because you chose it`;
}

// A name a record gives (a model id or a category), or null when it is missing or not a plain name.
const nameIn = (value) => (typeof value === "string" && /^[\w.:@/[\]-]{1,80}$/.test(value) ? value : null);

// Fold one of the main session's own events into `s.safeguard`; the latest record wins. Claude Code
// writes `model_refusal_fallback` after the refused message it replaces, so a switch clears that
// message's refusal. `scope: "local"` marks a subagent's record: it says nothing about the session.
export function noteSafeguard(s, e) {
  if (e.scope === "local") return;
  if (e.type === "system" && e.subtype === "model_refusal_fallback") {
    if (e.direction === "revert") return;
    s.safeguard = { kind: "switched", category: nameIn(e.api_refusal_category), model: nameIn(e.fallback_model) };
  } else if ((e.type === "system" && e.subtype === "model_refusal_no_fallback")
    || (e.type === "assistant" && e.message?.stop_reason === "refusal")
    || (e.type === "result" && e.stop_reason === "refusal")) {
    s.safeguard = { kind: "declined" };
  }
}

// Whether Claude declined the request in the task's latest Claude attempt (`attempts`: a row's, in
// any order). No text then names another agent for the work: it says this instead.
export const claudeDeclined = (attempts) => Boolean((attempts || []).filter((a) => a.agent === "claude").sort((a, b) => b.n - a.n)[0]?.declined);
export const DECLINED_ADVICE = "Claude declined the request: tell the user and ask how to proceed";

// What `result` and `status` say about a finished Claude session's record, or null: { kind, text }
// with the area, category and model it names. `taskArea` stands in for a category the record lacks.
// Only the four areas are offered to another agent, never a request Claude declined.
export function safeguardFact(record, taskArea = null) {
  if (!record) return null;
  if (record.kind === "declined") return { kind: "declined", text: "Claude declined the request" };
  const { category, model } = record;
  const area = category ? SAFEGUARD_AREAS.find((a) => CATEGORIES[a] === category) || null : validArea(taskArea);
  const redo = area ? `; the work can be redone on another agent with --area ${area}`
    : category ? ""
      : `; work in one of the areas ${SAFEGUARD_AREAS.join(", ")} can be redone on another agent with --area <area>`;
  return {
    kind: "switched",
    ...(area ? { area } : {}),
    ...(category ? { category } : {}),
    ...(model ? { model } : {}),
    text: `a safeguard flagged this task (${area || category || "area not recorded"}) and ${model || "an older Claude model"} continued it${redo}`,
  };
}
