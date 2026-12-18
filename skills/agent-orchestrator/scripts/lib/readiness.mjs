// Shared agent readiness check (`which`, relay, login state) and its short-lived per-agent disk
// cache. Used by `agents` and `pick` so both agree on who is ready without running agent CLIs
// repeatedly when the cache is fresh.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENTS, STATE_ROOT, relayFolder } from "./config.mjs";
import { agentAccess, findRelay, readJson, requiredGeminiModels, which, writeJson } from "./util.mjs";

export const READINESS_TTL_MS = 5 * 60 * 1000;
const CACHE_DIR = () => path.join(STATE_ROOT, "cache", "readiness");
const COMMON_ENV = /^(?:PATH|HOME|XDG_CONFIG_HOME)$/;
const AGENT_ENV = {
  claude: /^(?:CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_API_KEY_HELPER|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY))$|^ANTHROPIC_/,
  codex: /^(?:CODEX_HOME|CODEX_API_KEY|CODEX_ACCESS_TOKEN)$|^OPENAI_/,
  gemini: /^GEMINI_API_KEY$|^(?:AGY_|ANTIGRAVITY_|GOOGLE_)/,
};
const RESERVED_AGENT_ENV = new Set(["XDG_STATE_HOME", "HOME", "PATH", "NODE_OPTIONS"]);

// Shell environment overlaid with valid non-reserved entries from agent-env.json, matching what
// start.mjs passes to a relay.
export function effectiveAgentEnv(baseEnv = process.env) {
  const envFile = path.join(baseEnv.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "agent-orchestrator", "agent-env.json");
  const values = readJson(envFile);
  if (!values || Array.isArray(values) || typeof values !== "object") return baseEnv;
  const entries = Object.entries(values);
  if (entries.some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || !["string", "number", "boolean"].includes(typeof v) || String(v).includes("\0"))) {
    return baseEnv;
  }
  const merged = { ...baseEnv };
  for (const [k, v] of entries) {
    if (!k.startsWith("AGENT_ORCH_") && !RESERVED_AGENT_ENV.has(k)) merged[k] = String(v);
  }
  return merged;
}

function envFingerprint(key, env = process.env, models = []) {
  const agentRe = AGENT_ENV[key];
  const entries = Object.entries(env)
    .filter(([k, v]) => v !== undefined && (COMMON_ENV.test(k) || (agentRe && agentRe.test(k))))
    .sort(([a], [b]) => a.localeCompare(b));
  const payload = key === "gemini"
    ? { env: entries, models: [...new Set([...requiredGeminiModels(), ...models])].sort() }
    : entries;
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function formatStatus(key, { bin, relay, auth, probed, missingModels = [] }) {
  const meta = AGENTS[key];
  const ok = Boolean(bin && relay && (auth === "ok" || auth === "unknown"));
  // A CLI that lists some of the policy's models but not all: ready, except for the tiers and
  // variants that run the missing ones (pick leaves those out).
  const partial = ok && missingModels.length ? missingModels : [];
  const authMissing = auth === "logged-out"
    ? "log in"
    : auth === "no-models"
      ? "for application-default credentials: gcloud auth application-default set-quota-project <project>; otherwise agy login"
      : null;
  const authReason = auth === "logged-out"
    ? "logged out"
    : auth === "no-models"
      ? "models unavailable"
      : null;
  const missing = [!bin && `install ${meta.bin}`, !relay && `install ${relayFolder(key)}`, authMissing]
    .filter(Boolean)
    .join(", ");
  const reason = [!bin && `missing ${meta.bin} CLI`, !relay && `missing ${relayFolder(key)} relay`, authReason]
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
    ready: ok ? (partial.length ? `yes, except ${partial.join(", ")} (not listed by ${meta.bin})` : "yes") : `no (${missing})`,
    reason,
    ...(partial.length ? { missingModels: partial } : {}),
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

function writeAgentEntry(file, entry, refresh) {
  try {
    const prev = readJson(file);
    const prevStamp = prev && typeof prev.checkedAt === "number" ? (prev.startedAt ?? prev.checkedAt) : -1;
    const newer = refresh ? entry.startedAt >= prevStamp : entry.startedAt > prevStamp;
    if (prev && !newer) return;
    fs.mkdirSync(CACHE_DIR(), { recursive: true });
    writeJson(file, entry);
  } catch {
    // Best-effort cache: a read-only state directory must not block commands.
  }
}

// `models`: model ids to check besides policy.json's, such as the one a start is about to run.
export function agentReadiness(keys = Object.keys(AGENTS), { refresh = false, env = process.env, models = [] } = {}) {
  const now = Date.now();
  const out = {};
  for (const key of keys) {
    if (!Object.hasOwn(AGENTS, key)) continue;
    const relay = findRelay(key);
    const file = path.join(CACHE_DIR(), `${key}-${envFingerprint(key, env, models)}.json`);
    const cached = !refresh ? readJson(file) : null;
    if (isFresh(cached, relay, now)) {
      out[key] = formatStatus(key, { bin: cached.bin, relay, auth: cached.auth, probed: false, missingModels: Array.isArray(cached.missingModels) ? cached.missingModels : [] });
      continue;
    }
    const startedAt = Date.now();
    const bin = which(AGENTS[key].bin, env);
    const { auth, missingModels } = bin ? agentAccess(key, bin, env, models) : { auth: "-", missingModels: [] };
    const checkedAt = Date.now();
    writeAgentEntry(file, { startedAt, checkedAt, bin: bin || null, relay: relay || null, auth, ...(missingModels.length ? { missingModels } : {}) }, refresh);
    out[key] = formatStatus(key, { bin, relay, auth, probed: true, missingModels });
  }
  return out;
}
