// Shared agent readiness check (`which`, relay, login state) and its short-lived disk cache.
// Used by `agents`, `pick`, and `start` so all three agree on who is ready without running agent
// CLIs repeatedly when the cache is fresh.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { AGENTS, READINESS_CACHE, STATE_ROOT, relayFolder } from "./config.mjs";
import { agentLogin, findRelay, readJson, which, writeJson } from "./util.mjs";

export const READINESS_TTL_MS = 5 * 60 * 1000;
const CACHE_VERSION = 1;
const ENV_KEY = /^(PATH|HOME|XDG_CONFIG_HOME|XDG_STATE_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME|CODEX_API_KEY|CODEX_ACCESS_TOKEN|AGENT_ORCH_SKILLS_DIR|AGY_|ANTIGRAVITY_|ANTHROPIC_|OPENAI_|GOOGLE_)/;

function envFingerprint(env = process.env) {
  const entries = Object.entries(env)
    .filter(([k, v]) => v !== undefined && ENV_KEY.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function formatStatus(key, { bin, relay, auth, probed }) {
  const meta = AGENTS[key];
  const ok = Boolean(bin && relay && auth !== "logged-out");
  const missing = [!bin && `install ${meta.bin}`, !relay && `install ${relayFolder(key)}`, auth === "logged-out" && "log in"]
    .filter(Boolean)
    .join(", ");
  const reason = [!bin && `missing ${meta.bin} CLI`, !relay && `missing ${relayFolder(key)} relay`, auth === "logged-out" && "logged out"]
    .filter(Boolean)
    .join(", ");
  return {
    key,
    vendor: meta.vendor || "-",
    bin: bin || null,
    relay: relay || null,
    auth,
    ok,
    missing,
    ready: ok ? "yes" : `no (${missing})`,
    reason,
    probed,
  };
}

function isFresh(entry, relay, now) {
  if (!entry || typeof entry.checkedAt !== "number") return false;
  const age = now - entry.checkedAt;
  if (age < 0 || age >= READINESS_TTL_MS) return false;
  if (entry.relay !== (relay || null)) return false;
  if (entry.bin && !isExecutable(entry.bin)) return false;
  return true;
}

function readCache() {
  const raw = readJson(READINESS_CACHE);
  return raw?.version === CACHE_VERSION && raw.envs && typeof raw.envs === "object" ? raw : { version: CACHE_VERSION, envs: {} };
}

function writeCache(cache, now) {
  const pruned = {};
  for (const [hash, agents] of Object.entries(cache.envs || {})) {
    if (!agents || typeof agents !== "object") continue;
    const kept = {};
    for (const [key, entry] of Object.entries(agents)) {
      if (entry && typeof entry.checkedAt === "number" && now - entry.checkedAt >= 0 && now - entry.checkedAt < READINESS_TTL_MS) {
        kept[key] = entry;
      }
    }
    if (Object.keys(kept).length) pruned[hash] = kept;
  }
  try {
    fs.mkdirSync(STATE_ROOT, { recursive: true });
    writeJson(READINESS_CACHE, { version: CACHE_VERSION, envs: pruned });
  } catch {
    // Best-effort cache: a read-only state directory must not block commands.
  }
}

export function agentReadiness(keys = Object.keys(AGENTS), { refresh = false, env = process.env } = {}) {
  const now = Date.now();
  const hash = envFingerprint(env);
  const cache = readCache();
  const cachedEnv = cache.envs[hash] || {};
  const nextEnv = {};
  for (const [k, entry] of Object.entries(cachedEnv)) {
    if (entry && typeof entry.checkedAt === "number" && now - entry.checkedAt >= 0 && now - entry.checkedAt < READINESS_TTL_MS) {
      nextEnv[k] = entry;
    }
  }
  const out = {};
  let dirty = false;
  for (const key of keys) {
    if (!Object.hasOwn(AGENTS, key)) continue;
    const relay = findRelay(key);
    const cached = !refresh ? cachedEnv[key] : null;
    if (isFresh(cached, relay, now)) {
      out[key] = formatStatus(key, { bin: cached.bin, relay, auth: cached.auth, probed: false });
      continue;
    }
    const bin = which(AGENTS[key].bin);
    const auth = bin ? agentLogin(key, bin) : "-";
    nextEnv[key] = { checkedAt: now, bin: bin || null, relay: relay || null, auth };
    dirty = true;
    out[key] = formatStatus(key, { bin, relay, auth, probed: true });
  }
  if (dirty) {
    cache.envs[hash] = nextEnv;
    writeCache(cache, now);
  }
  return out;
}

export function checkAgentReady(key, { env = process.env } = {}) {
  const status = agentReadiness([key], { refresh: false, env })[key];
  // A cached "not ready" may reflect a login performed moments ago; re-probe once before refusing.
  if (status && !status.ok && !status.probed) {
    return agentReadiness([key], { refresh: true, env })[key];
  }
  return status;
}
