// Small helpers: errors, JSON files, commands on PATH, git, relays, arguments, output, and file tails.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AGENTS, POLICY_PATH, SKILL_ROOTS, relayFolder } from "./config.mjs";

export function die(message, code = 1) {
  process.stderr.write(`orch: ${message}\n`);
  process.exit(code);
}

export function fileStat(file) {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : null;
  } catch {
    return null;
  }
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export const RECORD_MAX_AGE_MS = 30 * 24 * 3600 * 1000; // a record unused for this long is removed

// Removes the files of a folder of per-session records that nobody used for 30 days.
export function pruneRecords(dir, now = Date.now()) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      try {
        if (now - fs.statSync(file).mtimeMs > RECORD_MAX_AGE_MS) fs.rmSync(file, { force: true });
      } catch {}
    }
  } catch {}
}

export function which(bin, env = process.env) {
  const r = spawnSync("sh", ["-c", 'command -v "$1"', "sh", bin], { encoding: "utf8", env });
  return r.status === 0 ? r.stdout.trim() : null;
}

// First line of `<bin> --version` output, or null when unreadable.
export function cliVersion(binPath) {
  if (!binPath) return null;
  const v = spawnSync(binPath, ["--version"], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  return `${v.stdout || ""}${v.stderr || ""}`.trim().split("\n")[0] || null;
}

export function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) {
    if (allowFail) return null;
    die(`git ${args.join(" ")} failed in ${cwd}: ${(r.stderr || "").trim()}`);
  }
  return r.stdout.trim();
}

export function findRelay(key) {
  for (const root of SKILL_ROOTS) {
    const relay = path.join(root, relayFolder(key), "scripts", "relay.mjs");
    if (fs.existsSync(relay)) return fs.realpathSync(relay);
  }
  return null;
}

// The id agy lists for a model at an effort: Antigravity puts the effort in the id (gemini-helium-high).
export const cliModelId = (model, effort) => (effort ? `${model}-${effort}` : model);

// The model ids policy.json's Gemini tiers and their variants run.
export function requiredGeminiModels() {
  const tiers = Object.values(readJson(POLICY_PATH)?.gemini?.tiers || {});
  return tiers
    .flatMap((tier) => [tier, ...(Array.isArray(tier?.variants) ? tier.variants : [])])
    .map((spec) => (spec?.model ? cliModelId(spec.model, spec.effort) : null))
    .filter(Boolean);
}

// Whether an agent's CLI (at `binPath`) is logged in and able to run its models, as { auth,
// missingModels }. auth is "ok", "logged-out", "no-models" (signed in, but its model list failed or
// lacks every policy model), or "unknown" for an agent with no login check. missingModels lists the
// policy model ids, and the extra ids in `models`, that the CLI does not list while it lists others: only the tiers and variants
// that run them are out (pick leaves them out, start refuses them). The output of agy login --status names the account, so
// discard it; capture agy models only to check model ids and never print or store its output.
export function agentAccess(key, binPath, env = process.env, models = []) {
  const meta = AGENTS[key];
  if (!meta?.authCmd) return { auth: "unknown", missingModels: [] };
  const r = spawnSync(binPath, meta.authCmd, { encoding: "utf8", timeout: 20000, env, stdio: meta.authExitOnly ? "ignore" : ["ignore", "pipe", "pipe"] });
  if (meta.authExitOnly) {
    if (r.status !== 0) return { auth: "logged-out", missingModels: [] };
  } else {
    const text = `${r.stdout || ""}${r.stderr || ""}`;
    if (r.status !== 0 || /"loggedIn"\s*:\s*false|not logged in/i.test(text)) return { auth: "logged-out", missingModels: [] };
  }
  if (meta.modelsCmd) {
    const m = spawnSync(binPath, meta.modelsCmd, { encoding: "utf8", timeout: 20000, env, stdio: ["ignore", "pipe", "pipe"] });
    if (m.status !== 0) return { auth: "no-models", missingModels: [] };
    const available = new Set(
      String(m.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/)[0])
        .filter(Boolean),
    );
    const required = [...new Set([...(key === "gemini" ? requiredGeminiModels() : []), ...models])];
    const missingModels = required.filter((id) => !available.has(id));
    if (required.length && missingModels.length === required.length) return { auth: "no-models", missingModels };
    return { auth: "ok", missingModels };
  }
  return { auth: "ok", missingModels: [] };
}

export const agentLogin = (key, binPath, env = process.env) => agentAccess(key, binPath, env).auth;

// Where a task stopped by a usage limit of `limited` (one agent key or several) can go on: "resume it
// on another agent that is ready: codex or gemini". An agent is ready when its CLI and its relay are
// installed and its CLI is logged in (and for Gemini, can list its policy models), as `agents` reports.
// `area`: the task is in an area Claude's safeguards flag (safeguards.mjs), so Claude is not named.
// `declined`: Claude declined the request, so no agent is.
export function handOverText(limited, { area = false, declined = false } = {}) {
  if (declined) return "tell them Claude declined the request";
  const skip = new Set([limited].flat());
  const note = area && !skip.has("claude") ? "; Claude is left out because its safeguards flag this work" : "";
  if (area) skip.add("claude");
  const others = Object.keys(AGENTS).filter((key) => !skip.has(key));
  const ready = others.filter((key) => {
    const bin = which(AGENTS[key].bin);
    if (!bin || !findRelay(key)) return false;
    const auth = agentLogin(key, bin);
    return auth === "ok" || auth === "unknown";
  });
  if (ready.length) return `resume it on another agent that is ready: ${ready.join(" or ")}${note}`;
  return others.length ? `resume it on another agent once one is ready (${others.join(", ")}: none is installed and logged in)${note}` : `resume it once its usage window resets${note}`;
}

export function parseDuration(text) {
  if (text === undefined) return null;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(text).trim());
  if (!m) die(`bad duration "${text}" (use e.g. 90s, 10m, 2h)`, 2);
  const unit = { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || "s"];
  return Number(m[1]) * unit;
}

export function parseArgs(argv, spec) {
  const out = { _: [], passthrough: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      out.passthrough = argv.slice(i + 1);
      break;
    }
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (name === "json" || (spec.bool || []).includes(name)) {
      out[name] = true;
    } else if ((spec.value || []).includes(name)) {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined) die(`--${name} needs a value`, 2);
      out[name] = value;
    } else if ((spec.multi || []).includes(name)) {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined) die(`--${name} needs a value`, 2);
      (out[name] ??= []).push(value);
    } else {
      die(`unknown option --${name}`, 2);
    }
  }
  return out;
}

export function emit(args, value, text) {
  process.stdout.write(args.json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
}

export function tail(file, lines) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.split("\n").slice(-lines - 1).join("\n").trimEnd();
  } catch {
    return "";
  }
}

export function tailBytes(file, bytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, bytes));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// The first `bytes` of a file, or "" when it cannot be read.
export function headText(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(bytes);
    return buf.toString("utf8", 0, fs.readSync(fd, buf, 0, bytes, 0));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The last `bytes` of a JSONL file, starting at a line boundary; 2 MB is enough for a live log.
export function tailText(file, bytes = 2_000_000) {
  try {
    const { size } = fs.statSync(file);
    const start = Math.max(0, size - bytes);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const text = buf.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return null;
  }
}
