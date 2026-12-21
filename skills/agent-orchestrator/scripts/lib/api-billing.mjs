// API-billing fallback for Codex and Claude. Both can sign in with a subscription plan (ChatGPT
// plan for Codex, claude.ai plan for Claude); when the plan's allowance runs out, a delegated task
// continues billed to an API key instead of stopping.
//
// - Codex: the key comes from a second Codex home signed in once with `codex login --with-api-key`
//   (by default ~/.codex-api, or AGENT_ORCH_CODEX_API_HOME). The codex-delegate relay
//   (`--api-key-home`) passes it to Codex as CODEX_API_KEY in its environment only (filtered out of
//   Codex's shells) while keeping the user's CODEX_HOME. AGENT_ORCH_CODEX_API_FALLBACK=0 turns it off.
// - Claude: the key lives in a mode-0600 file `<home>/api-key` (by default ~/.claude-api/api-key,
//   or AGENT_ORCH_CLAUDE_API_HOME/api-key). Only active when `claude auth status --json` shows a
//   plan sign-in (`authMethod: "claude.ai"`, a `subscriptionType`, or a `CLAUDE_CODE_OAUTH_TOKEN`
//   subscription token); while Claude is on API billing (Console profile, API key, apiKeyHelper, or
//   third-party cloud provider), the fallback is inert. The claude-delegate relay (`--api-key-home`)
//   passes an `apiKeyHelper` script through per-run `--settings` so the key never enters argv, the
//   child environment, or task shells, and adds `--allow-account-switch` when resuming across sign-ins.
//   A group- or world-readable key file is refused. AGENT_ORCH_CLAUDE_API_FALLBACK=0 turns it off.
//
// This module never returns, prints or stores any key, and no error here quotes a key file.
//
// Which attempts bill the API key: the one that continues a task stopped by the plan's limit
// (retry.mjs), that task's later attempts until the plan's window resets, and any attempt of the
// same agent that starts soon after a plan limit (planLimitFile), so a fan-out does not hit the
// limit once per task. Never a coordinator's, and never an --untrusted task's.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOME, STATE_ROOT, USAGE_CACHE, agentName, claudeApiHome, codexApiHome } from "./config.mjs";
import { codexLimits } from "./limits.mjs";
import { readJson, which, writeJson } from "./util.mjs";

// Agents that support continuing a plan usage-limit stop on API billing.
export const BILLING_AGENTS = new Set(["codex", "claude"]);

// How long after a plan limit new attempts of that agent skip the plan, unless the window resets sooner.
export const PLAN_LIMIT_COOLDOWN_MS = 30 * 60_000;

// The latest plan limit for `agent`: { at, resetsAt, run, task, attempt }.
export const planLimitFile = (agent) => path.join(STATE_ROOT, `${agent}-plan-limit.json`);

const displayPath = (file) => (file.startsWith(`${HOME}${path.sep}`) ? `~/${path.relative(HOME, file)}` : file);

// Checks whether Claude's fallback key file (<home>/api-key) exists, is a regular file readable
// only by the user (mode & 0o077 === 0 on POSIX), and holds a single-token ASCII key. Never returns
// the key or quotes the file's contents.
export function claudeKeyStatus(home) {
  const file = path.join(home, "api-key");
  let fd;
  try {
    const lst = fs.lstatSync(file);
    if (!lst.isFile()) return { configured: false, insecure: false, mode: null };
    if (process.platform !== "win32" && (lst.mode & 0o077) !== 0) {
      return { configured: false, insecure: true, mode: `0${(lst.mode & 0o777).toString(8)}` };
    }
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { configured: false, insecure: false, mode: null };
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      return { configured: false, insecure: true, mode: `0${(st.mode & 0o777).toString(8)}` };
    }
    if (st.size === 0 || st.size > 16384) return { configured: false, insecure: false, mode: null };
    const key = fs.readFileSync(fd, "utf8").trim();
    return { configured: /^[\x21-\x7e]{1,16384}$/.test(key), insecure: false, mode: null };
  } catch {
    return { configured: false, insecure: false, mode: null };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// Brief in-process cache and bounded timeout for `claude auth status --json`, so a command such as
// `wait` or `status` probes at most once even across multiple tasks or poll ticks.
export const CLAUDE_SIGN_IN_CACHE_MS = 30_000;
const CLAUDE_AUTH_TIMEOUT_MS = 5_000;
const signInCache = new Map();
const hasEnv = (env, key) => typeof env?.[key] === "string" && env[key].trim() !== "";

// How Claude Code is signed in, from `claude auth status --json`:
// - "plan": a Claude subscription plan (`authMethod: "claude.ai"`, a `subscriptionType`, or a
//   `CLAUDE_CODE_OAUTH_TOKEN` subscription token from `claude setup-token`).
// - "api": API/Console/third-party billing (`api_key`, `api_key_helper`, `third_party`, or
//   `oauth_token` without `CLAUDE_CODE_OAUTH_TOKEN` — i.e. Console keyless OAuth profile or
//   `ANTHROPIC_AUTH_TOKEN`). Known API/third-party env credentials return "api" without probing.
// - "logged-out": not signed in.
// - "unknown": CLI missing, failed/timed-out probe, unreadable, or status JSON without `authMethod`.
// Account fields (email, orgId, orgName, etc.) are never read, returned, or stored.
export function claudeSignIn(env = process.env, { timeoutMs = CLAUDE_AUTH_TIMEOUT_MS, ttlMs = CLAUDE_SIGN_IN_CACHE_MS, fresh = false } = {}) {
  const bin = which("claude", env);
  if (!bin) return "unknown";
  // Known API and third-party env credentials always outrank a claude.ai plan; avoid probing.
  if (env.CLAUDE_CODE_USE_BEDROCK === "1" || env.CLAUDE_CODE_USE_VERTEX === "1" || env.CLAUDE_CODE_USE_FOUNDRY === "1"
      || hasEnv(env, "ANTHROPIC_AUTH_TOKEN") || hasEnv(env, "ANTHROPIC_API_KEY")) {
    return "api";
  }
  const cacheKey = createHash("sha256")
    .update(JSON.stringify([bin, env.HOME || "", env.CLAUDE_CONFIG_DIR || "", env.CLAUDE_CODE_OAUTH_TOKEN || "", env.CLAUDE_CODE_API_KEY_HELPER || ""]))
    .digest("hex");
  const now = Date.now();
  if (!fresh && ttlMs > 0) {
    const hit = signInCache.get(cacheKey);
    if (hit && now - hit.at >= 0 && now - hit.at < ttlMs) return hit.value;
  }
  const remember = (value) => {
    if (ttlMs > 0) {
      if (signInCache.size >= 64) signInCache.delete(signInCache.keys().next().value);
      signInCache.set(cacheKey, { at: Date.now(), value });
    }
    return value;
  };
  const cleanEnv = { ...env };
  delete cleanEnv.CLAUDECODE;
  const r = spawnSync(bin, ["auth", "status", "--json"], {
    encoding: "utf8",
    timeout: timeoutMs,
    env: cleanEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // A timed-out, signalled, or errored probe is never trusted as a plan sign-in.
  if (r.error || r.signal) return remember("unknown");
  let parsed = null;
  try {
    parsed = JSON.parse(String(r.stdout || ""));
  } catch {
    parsed = null;
  }
  if (r.status !== 0) {
    if (parsed && (parsed.loggedIn === false || parsed.authMethod === "none")) return remember("logged-out");
    return remember(!parsed && /not logged in/i.test(`${r.stdout || ""}${r.stderr || ""}`) ? "logged-out" : "unknown");
  }
  if (!parsed || typeof parsed !== "object") return remember("unknown");
  if (parsed.loggedIn === false || parsed.authMethod === "none") return remember("logged-out");
  if (parsed.loggedIn !== true) return remember("unknown");
  const method = typeof parsed.authMethod === "string" ? parsed.authMethod : null;
  const sub = typeof parsed.subscriptionType === "string" && parsed.subscriptionType.trim() !== "";
  // Explicit API/third-party methods override any cached plan metadata.
  if (method === "api_key" || method === "api_key_helper" || method === "third_party") return remember("api");
  if (method === "claude.ai") return remember("plan");
  if (method === "oauth_token") {
    const hasSetupToken = hasEnv(env, "CLAUDE_CODE_OAUTH_TOKEN");
    const hasAuthToken = hasEnv(env, "ANTHROPIC_AUTH_TOKEN");
    return remember(hasSetupToken && !hasAuthToken ? "plan" : "api");
  }
  return remember(sub ? "plan" : "unknown");
}

// The fallback configuration for `agent` ("codex" or "claude"). Never returns the key, and no error
// here quotes a key file. For Claude, pass `needSignIn: false` when only `ready` is needed so a
// missing or disabled key avoids spawning `claude auth status`.
export function apiFallback(agent, env = process.env, { needSignIn = true } = {}) {
  if (agent === "codex") {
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
  if (agent === "claude") {
    const home = claudeApiHome(env);
    const off = env.AGENT_ORCH_CLAUDE_API_FALLBACK === "0";
    const { configured, insecure, mode } = claudeKeyStatus(home);
    if (!needSignIn && (off || !configured)) {
      return { home, configured, off, insecure, mode, signIn: null, ready: false };
    }
    const signIn = claudeSignIn(env);
    return { home, configured, off, insecure, mode, signIn, ready: signIn === "plan" && configured && !off };
  }
  return { home: null, configured: false, off: false, ready: false };
}

// Exact pipe-only setup command for Claude's fallback key file (never through argv or shell history).
export const claudeSetupCommand = (where) => {
  const keyPath = `${where}/api-key`;
  return `printenv ANTHROPIC_API_KEY | (umask 077 && mkdir -p ${where} && chmod 700 ${where} && cat > ${keyPath} && chmod 600 ${keyPath})`;
};

// One line for `agents`: whether the fallback can run, never the key.
export function apiFallbackText(agent, env = process.env, fallback = apiFallback(agent, env)) {
  const where = displayPath(fallback.home);
  if (agent === "codex") {
    if (!fallback.configured) return `Codex API-billing fallback: absent (no API-key login in ${where}; set up: mkdir -p ${where} && printenv OPENAI_API_KEY | CODEX_HOME=${where} codex login --with-api-key)`;
    return `Codex API-billing fallback: ${fallback.off ? "off (AGENT_ORCH_CODEX_API_FALLBACK=0)" : "configured"} (API-key login in ${where})`;
  }
  if (agent === "claude") {
    const keyPath = `${where}/api-key`;
    if (fallback.signIn === "api") {
      if (fallback.insecure) return `Claude API-billing fallback: not needed: Claude is on API billing (${keyPath} has mode ${fallback.mode}, readable by others; run: chmod 600 ${keyPath})`;
      if (fallback.configured) return `Claude API-billing fallback: not needed: Claude is on API billing (API key in ${keyPath})`;
      return "Claude API-billing fallback: not needed: Claude is on API billing";
    }
    if (fallback.insecure) return `Claude API-billing fallback: absent (${keyPath} has mode ${fallback.mode}, readable by others — refused; run: chmod 600 ${keyPath})`;
    if (!fallback.configured) return `Claude API-billing fallback: absent (no API key in ${keyPath}; set up: ${claudeSetupCommand(where)})`;
    if (fallback.off) return `Claude API-billing fallback: off (AGENT_ORCH_CLAUDE_API_FALLBACK=0) (API key in ${keyPath})`;
    if (fallback.signIn === "plan") return `Claude API-billing fallback: configured (API key in ${keyPath})`;
    return `Claude API-billing fallback: absent (Claude is not signed in with a plan; API key in ${keyPath})`;
  }
  return "";
}

// Whether `task`'s relay runs untrusted: the task's own --untrusted, --untrusted passed only to
// the relay after `--` (`relayUntrusted`), or `--untrusted` in its saved relay arguments.
export const untrustedTask = (task) => Boolean(
  task?.untrusted || task?.relayUntrusted || (Array.isArray(task?.argv) && task.argv.includes("--untrusted")),
);

// When `agent`'s binding plan window resets, as its latest limits record reports at the limit:
// the latest reset of a full window (or rejected status for Claude), read since the attempt
// started; null when nothing newer is known.
function planResetsAt(agent, since) {
  try {
    const limits = agent === "codex" ? codexLimits() : agent === "claude" ? readJson(USAGE_CACHE)?.claude || null : null;
    if (!limits || Date.parse(limits.observedAt) < Date.parse(since || 0)) return null;
    const times = (limits.windows || [])
      .map((w) => (w.usedPct >= 100 ? Date.parse(w.resetsAt) : NaN))
      .filter((ms) => ms > Date.now());
    if (agent === "claude" && limits.status === "rejected" && limits.resetsAt) {
      const ms = Date.parse(limits.resetsAt);
      if (ms > Date.now()) times.push(ms);
    }
    return times.length ? new Date(Math.max(...times)).toISOString() : null;
  } catch {
    return null;
  }
}

// Records a plan limit that stopped attempt `attempt` of task `task` (started at `since`) on
// `agent`, and returns the record.
export function notePlanLimit(agent, run, task, attempt, since) {
  const record = { at: new Date().toISOString(), resetsAt: planResetsAt(agent, since), run: run.id, task, attempt };
  fs.mkdirSync(STATE_ROOT, { recursive: true });
  writeJson(planLimitFile(agent), record);
  return record;
}

// Until when a plan limit `record` ({ at, resetsAt }) holds, in ms. A task stays on API billing
// until the window resets (`untilReset`); new tasks skip the plan for at most the cooldown. Without
// a reported reset, both use the cooldown.
const until = (record, untilReset) => {
  const at = Date.parse(record?.at);
  if (!Number.isFinite(at)) return 0;
  const reset = Date.parse(record.resetsAt);
  const cooldown = at + PLAN_LIMIT_COOLDOWN_MS;
  if (!Number.isFinite(reset)) return cooldown;
  return untilReset ? reset : Math.min(cooldown, reset);
};

// Whether an attempt of `task` on `agent` (its record before the attempt) starts on API billing,
// and why: "limit" (continues a plan limit stop), "task" (the task went on API billing on this
// agent and the plan's window has not reset since), "recent" (a plan limit for this agent came in
// the last PLAN_LIMIT_COOLDOWN_MS); null for the plan (or when Claude is on API billing already).
export function apiBillingFor(agent, task, { continues = false, untrusted = false, env = process.env, now = Date.now() } = {}) {
  if (!BILLING_AGENTS.has(agent) || untrusted) return null;
  // Legacy records before Claude support omitted `agent` and belonged to Codex.
  const taskLimit = task?.apiBilling && (task.apiBilling.agent || "codex") === agent ? task.apiBilling : null;
  const reason = continues ? "limit"
    : taskLimit && now < until(taskLimit, true) ? "task"
      : now < until(readJson(planLimitFile(agent)), false) ? "recent"
        : null;
  if (!reason) return null;
  return apiFallback(agent, env, { needSignIn: false }).ready ? reason : null;
}

// The note `start` prints for an attempt on API billing, by apiBillingFor's reason.
export function billingNote(agent, reason, home) {
  const name = agentName(agent);
  const source = agent === "codex" ? `the API-key login in ${home}` : `the API key in ${path.join(home, "api-key")}`;
  if (reason === "limit") return `billing: ${name}'s plan allowance ran out, so this attempt continues on API billing (${source})`;
  if (reason === "task") return `billing: this task stays on API billing until ${name}'s plan window resets`;
  if (reason === "recent") return `billing: ${name}'s plan allowance ran out recently, so this attempt starts on API billing`;
  return `billing: API key from ${home}`;
}

// The record of what retry.mjs decided for the limit stop of attempt `n`: { at, refused } once it
// declined to continue on API billing (or `start` refused it), { at, continued } once it started
// attempt `continued`, or { at, claimed } while it starts that attempt.
export const apiClaimFile = (dir, n) => path.join(dir, `api-billing-${n}.json`);

// The attempt that continued the limit stop of attempt `n` on API billing, or null.
export function continuedAttempt(dir, n) {
  const continued = readJson(apiClaimFile(dir, n))?.continued;
  return Number.isSafeInteger(continued) ? continued : null;
}

// What follows a usage-limit stop of `row` (a describe() row of a task in folder `dir`):
// "continue" (the next `wait` or `dispatch` continues it on API billing), "api-failed" (the attempt
// ran on API billing and that stopped too), { refused } (the fallback declined it or `start`
// refused it), or null (no fallback: today's stop).
export function limitNext(row, dir, { untrusted = false, env = process.env } = {}) {
  if (!row?.limitHit || row.coordinator || !BILLING_AGENTS.has(row.agent)) return null;
  if (row.billing === "api") return "api-failed";
  if (untrusted || !apiFallback(row.agent, env, { needSignIn: false }).ready) return null;
  const claim = readJson(apiClaimFile(dir, row.attempt));
  return claim?.refused ? { refused: claim.refused } : "continue";
}

// The USAGE LIMIT line of `result` for a stop with the fallback in play, or null for today's.
export function limitLine(agent, next, handOver) {
  const name = agentName(agent);
  if (next === "continue") return `USAGE LIMIT: ${name}'s plan allowance ran out. The API-billing fallback is set up, so your next \`wait\` continues the task on API billing; you need not ask the user (references/monitor.md, "Usage limits")`;
  if (next === "api-failed") return `USAGE LIMIT: ${name} stopped on API billing too (the API key's quota or billing). Tell the user, and ${handOver} (SKILL.md, "Usage limits")`;
  if (next?.refused) return `USAGE LIMIT: ${name}'s plan allowance ran out and the task was not continued on API billing: ${next.refused}. Ping the user once, and ${handOver} (SKILL.md, "Usage limits")`;
  return null;
}

// The one line that `status`, `result` and `wait` show for a task with attempts on API billing.
export function billingLine(row) {
  const api = (row.attempts || []).filter((a) => a.billing === "api").sort((a, b) => a.n - b.n);
  if (!api.length) return null;
  const agents = [...new Set(api.map((a) => agentName(a.agent || row.agent)))];
  const nums = api.map((a) => a.n);
  return `${agents.join("/")} plan allowance ran out, continued on API billing (attempt${nums.length > 1 ? "s" : ""} ${nums.join(", ")})`;
}
