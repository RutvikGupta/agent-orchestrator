// Codex's API-billing fallback. Codex signs in with a ChatGPT plan; when the plan's allowance runs out,
// a task goes on billed to an API key instead of stopping. The key comes from a second Codex home that
// the user signed in once with `codex login --with-api-key` (by default ~/.codex-api, or
// AGENT_ORCH_CODEX_API_HOME). This file only checks that the login holds a key, and never returns,
// prints or stores it: the codex-delegate relay (`--api-key-home`) hands it to its Codex child as
// CODEX_API_KEY, so it never reaches an argument, a log or a state file, and Codex keeps the user's
// own home, with its sessions (a resume works), config, hooks and MCP servers.
// AGENT_ORCH_CODEX_API_FALLBACK=0 turns it off.
//
// Which attempts bill the API key: the one that continues a task stopped by the plan's limit
// (retry.mjs), that task's later attempts until the plan's window resets, and any Codex attempt that
// starts soon after a plan limit (PLAN_LIMIT_FILE), so a fan-out does not hit the limit once per task.
// Never an --untrusted task's: it gets no credential it would not otherwise have.
import fs from "node:fs";
import path from "node:path";
import { HOME, STATE_ROOT, codexApiHome } from "./config.mjs";
import { codexLimits } from "./limits.mjs";
import { readJson, writeJson } from "./util.mjs";

// How long after a plan limit new Codex attempts skip the plan, unless the window resets sooner.
export const PLAN_LIMIT_COOLDOWN_MS = 30 * 60_000;
// The latest plan limit: { at, resetsAt, run, task, attempt }.
export const PLAN_LIMIT_FILE = path.join(STATE_ROOT, "codex-plan-limit.json");

// The fallback login: { home, configured, off, ready }. `configured` says whether `home` holds an
// API-key login; the key itself is never returned, and no error here quotes the file.
export function apiFallback(env = process.env) {
  const home = codexApiHome(env);
  let configured = false;
  try {
    const key = JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8"))?.OPENAI_API_KEY;
    configured = typeof key === "string" && key.trim() !== "";
  } catch {
    configured = false;
  }
  const off = env.AGENT_ORCH_CODEX_API_FALLBACK === "0";
  return { home, configured, off, ready: configured && !off };
}

// One line for `agents`: whether the fallback can run, never the key.
export function apiFallbackText(env = process.env) {
  const f = apiFallback(env);
  const where = f.home.startsWith(`${HOME}${path.sep}`) ? `~/${path.relative(HOME, f.home)}` : f.home;
  if (!f.configured) return `Codex API-billing fallback: absent (no API-key login in ${where}; set up: mkdir -p ${where} && printenv OPENAI_API_KEY | CODEX_HOME=${where} codex login --with-api-key)`;
  return `Codex API-billing fallback: ${f.off ? "off (AGENT_ORCH_CODEX_API_FALLBACK=0)" : "configured"} (API-key login in ${where})`;
}

// Whether `task`'s relay runs untrusted: the task's own --untrusted, or --untrusted passed to the
// relay itself (after `--`), which its saved relay arguments keep.
export const untrustedTask = (task) => Boolean(task?.untrusted || (Array.isArray(task?.argv) && task.argv.includes("--untrusted")));

// When the plan's binding window resets, as Codex's session logs record it at the limit: the latest
// reset of a window that is full, read since the attempt started; null when they say nothing.
function planResetsAt(since) {
  try {
    const limits = codexLimits();
    if (!limits || Date.parse(limits.observedAt) < Date.parse(since || 0)) return null;
    const full = limits.windows.map((w) => (w.usedPct >= 100 ? Date.parse(w.resetsAt) : NaN)).filter((ms) => ms > Date.now());
    return full.length ? new Date(Math.max(...full)).toISOString() : null;
  } catch {
    return null;
  }
}

// Records a plan limit that stopped attempt `attempt` of task `task` (started at `since`), and
// returns the record.
export function notePlanLimit(run, task, attempt, since) {
  const record = { at: new Date().toISOString(), resetsAt: planResetsAt(since), run: run.id, task, attempt };
  fs.mkdirSync(STATE_ROOT, { recursive: true });
  writeJson(PLAN_LIMIT_FILE, record);
  return record;
}

// Until when a plan limit `record` ({ at, resetsAt }) holds, in ms. A task stays on API billing until
// the window resets (`untilReset`); new tasks skip the plan for at most the cooldown. Without a
// reported reset, both use the cooldown.
const until = (record, untilReset) => {
  const at = Date.parse(record?.at);
  if (!Number.isFinite(at)) return 0;
  const reset = Date.parse(record.resetsAt);
  const cooldown = at + PLAN_LIMIT_COOLDOWN_MS;
  if (!Number.isFinite(reset)) return cooldown;
  return untilReset ? reset : Math.min(cooldown, reset);
};

// Whether a Codex attempt of `task` (its record before the attempt) starts on API billing, and why:
// "limit" (it continues a plan limit stop), "task" (the task went on API billing and the plan's window
// has not reset since), "recent" (a plan limit came in the last PLAN_LIMIT_COOLDOWN_MS); null for the
// plan. `continues` marks the attempt that continues a limit stop.
export function apiBillingFor(task, { continues = false, untrusted = false, env = process.env, now = Date.now() } = {}) {
  if (untrusted || !apiFallback(env).ready) return null;
  if (continues) return "limit";
  if (task?.apiBilling && now < until(task.apiBilling, true)) return "task";
  if (now < until(readJson(PLAN_LIMIT_FILE), false)) return "recent";
  return null;
}

// The note `start` prints for an attempt on API billing, by apiBillingFor's reason.
export function billingNote(reason, home) {
  if (reason === "limit") return `billing: Codex's plan allowance ran out, so this attempt continues on API billing (the API-key login in ${home})`;
  if (reason === "task") return "billing: this task stays on API billing until Codex's plan window resets";
  if (reason === "recent") return "billing: Codex's plan allowance ran out recently, so this attempt starts on API billing";
  return `billing: API key from ${home}`;
}

// The record of what retry.mjs decided for the limit stop of attempt `n`: { at, refused } once it
// declined to continue on API billing, { at, continued } once it started attempt `continued`, or
// { at, claimed } while it starts that attempt.
export const apiClaimFile = (dir, n) => path.join(dir, `api-billing-${n}.json`);

// The attempt that continued the limit stop of attempt `n` on API billing, or null.
export function continuedAttempt(dir, n) {
  const continued = readJson(apiClaimFile(dir, n))?.continued;
  return Number.isSafeInteger(continued) ? continued : null;
}

// What follows a usage-limit stop of `row` (a describe() row of a task in folder `dir`):
// "continue" (the next `wait` or `dispatch` continues it on API billing), "api-failed" (the attempt
// ran on API billing and that stopped too), { refused } (the fallback declined it, for example for
// its budget), or null (no fallback: today's stop).
export function limitNext(row, dir, { untrusted = false, env = process.env } = {}) {
  if (!row?.limitHit || row.agent !== "codex") return null;
  if (row.billing === "api") return "api-failed";
  if (untrusted || !apiFallback(env).ready) return null;
  const claim = readJson(apiClaimFile(dir, row.attempt));
  return claim?.refused ? { refused: claim.refused } : "continue";
}

// The USAGE LIMIT line of `result` for a Codex stop with the fallback in play, or null for today's.
export function limitLine(next, handOver) {
  if (next === "continue") return "USAGE LIMIT: Codex's plan allowance ran out. The API-billing fallback is set up, so your next `wait` continues the task on API billing; you need not ask the user (references/monitor.md, \"Usage limits\")";
  if (next === "api-failed") return `USAGE LIMIT: Codex stopped on API billing too (the API key's quota or billing). Tell the user, and ${handOver} (SKILL.md, "Usage limits")`;
  if (next?.refused) return `USAGE LIMIT: Codex's plan allowance ran out and the task was not continued on API billing: ${next.refused}. Ping the user once, and ${handOver} (SKILL.md, "Usage limits")`;
  return null;
}

// The one line that `status`, `result` and `wait` show for a task with attempts on API billing.
export function billingLine(row) {
  const api = (row.attempts || []).filter((a) => a.billing === "api").map((a) => a.n).sort((a, b) => a - b);
  if (!api.length) return null;
  return `Codex plan allowance ran out, continued on API billing (attempt${api.length > 1 ? "s" : ""} ${api.join(", ")})`;
}
