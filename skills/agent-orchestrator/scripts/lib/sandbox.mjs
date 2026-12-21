// Opt-in sandbox hardening (D4/D5) and path/stop protection (D6):
// domain allowlists, secret-looking environment scrubbing, protected-path matching
// and post-run diff verification, and per-task verify-on-stop configuration.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { SKILL_DIR, nodeBin } from "./config.mjs";

const DOMAIN_RE = /^(\*\.)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

// Validate one --allow-domain entry. Returns { ok, host } or { ok: false, error }.
export function validateAllowDomain(raw, { strict = false } = {}) {
  const host = String(raw ?? "");
  if (!host || /\s/.test(host)) {
    return { ok: false, error: `--allow-domain "${host}" is not a host name${strict ? "" : ' or "*"'}` };
  }
  if (host === "*") {
    if (strict) {
      return { ok: false, error: '--allow-domain "*" cannot be combined with --strict-allowlist or --untrusted' };
    }
    return { ok: true, host: "*" };
  }
  if (!DOMAIN_RE.test(host)) {
    return { ok: false, error: `--allow-domain "${host}" is not a host name (use e.g. github.com or *.npmjs.org)` };
  }
  return { ok: true, host };
}

// Names and value shapes that look like secrets in an inherited shell environment.
// Keep aligned with park.mjs SECRET_NAME / SECRET_SHAPE.
export const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|COOKIE|SESSION_?KEY|AUTHORIZATION|AUTH_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|CLIENT_?SECRET|DATABASE_?URL|DB_?URL|REDIS_?URL|MONGO(?:DB)?_?URI|DSN|CONN(?:ECTION)?_?STRING|NPM_?AUTH|NETRC|SSH_AUTH_SOCK)/i;
const SECRET_VALUE_SHAPE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

const SAFE_ENV_EXACT = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TZ", "TERM",
  "TMPDIR", "TEMP", "TMP", "PWD", "OLDPWD", "SHLVL",
  "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NODE_OPTIONS", "AGY_ADC_AUTH",
  "GIT_TERMINAL_PROMPT", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_COUNT",
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
  "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE",
  "SystemRoot", "SystemDrive", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "COMSPEC",
]);
const SAFE_ENV_PREFIXES = ["AGENT_ORCH_", "LC_", "XDG_", "GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"];

// Environment variables each agent CLI itself may need for API-key authentication.
// On Claude and Codex, these are kept only in the outer CLI process and stripped from
// sandboxed shell subprocesses via sandbox.credentials.envVars / shell_environment_policy.
export const AGENT_PROCESS_AUTH_ENV = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
  codex: ["OPENAI_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
};

// Baseline secret variable names to always deny inside Claude's sandbox.credentials.envVars
// alongside every secret-looking variable detected in the caller's environment.
const CLAUDE_SUBPROCESS_DENY_BASE = [
  "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
  "GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN",
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
];

function isSafeEnvName(name) {
  if (SAFE_ENV_EXACT.has(name)) return true;
  return SAFE_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isSecretEnvVar(name, value = "") {
  if (!name || isSafeEnvName(name)) return false;
  if (SECRET_ENV_NAME.test(name)) return true;
  if (typeof value === "string" && value.length >= 16 && SECRET_VALUE_SHAPE.test(value)) return true;
  return false;
}

// Scrub secret-looking environment variables from `baseEnv`.
// Returns { env, scrubbed, subprocessDeny }.
export function scrubSecretEnv(baseEnv, { agent = null } = {}) {
  const keepForProcess = new Set(AGENT_PROCESS_AUTH_ENV[agent] || []);
  const env = {};
  const scrubbed = [];
  const subprocessDeny = new Set(agent === "claude" ? CLAUDE_SUBPROCESS_DENY_BASE : []);
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue;
    if (isSecretEnvVar(key, String(value))) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) subprocessDeny.add(key);
      if (keepForProcess.has(key)) {
        env[key] = value;
      } else {
        scrubbed.push(key);
      }
      continue;
    }
    env[key] = value;
  }
  scrubbed.sort();
  return { env, scrubbed, subprocessDeny: [...subprocessDeny].sort() };
}

// Normalize and validate a repository-relative protected path or glob.
// Returns { ok, pattern, hadTrailingSlash } or { ok: false, error }.
export function normalizeProtectGlob(raw) {
  if (typeof raw !== "string") return { ok: false, error: "protected path must be a non-empty string" };
  if (/[\0\r\n]/.test(raw)) return { ok: false, error: `protected path contains invalid control characters: ${JSON.stringify(raw)}` };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "protected path cannot be empty" };
  const slash = trimmed.replaceAll("\\", "/");
  if (slash.startsWith("/") || /^[A-Za-z]:\//.test(slash)) {
    return { ok: false, error: `protected path must be repository-relative, not absolute: "${raw}"` };
  }
  const hadTrailingSlash = slash.endsWith("/");
  const stripped = slash.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!stripped || stripped === ".") {
    return { ok: false, error: `protected path "${raw}" cannot name the repository root; use --no-edit or --read-only instead` };
  }
  const parts = stripped.split("/");
  if (parts.some((seg) => seg === "..")) {
    return { ok: false, error: `protected path "${raw}" cannot contain ".." segments` };
  }
  const normalized = parts.filter((seg) => seg && seg !== ".").join("/");
  if (!normalized) return { ok: false, error: `protected path "${raw}" is empty after normalization` };
  return { ok: true, pattern: hadTrailingSlash ? `${normalized}/**` : normalized, hadTrailingSlash };
}

export function normalizeProtectList(values) {
  const seen = new Set();
  const patterns = [];
  for (const raw of values || []) {
    const res = normalizeProtectGlob(raw);
    if (!res.ok) return { ok: false, error: res.error };
    if (!seen.has(res.pattern)) {
      seen.add(res.pattern);
      patterns.push(res.pattern);
    }
  }
  return { ok: true, patterns };
}

// Convert a normalized repo-relative glob into a RegExp matching POSIX repo-relative file paths.
export function globToRegExp(pattern) {
  const hasWildcard = /[*?[]/.test(pattern);
  let src = "^";
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.startsWith("**/", i)) {
      src += "(?:.*/)?";
      i += 2;
    } else if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      src += "(?:/.*)?";
      i += 2;
    } else if (pattern.startsWith("**", i)) {
      src += ".*";
      i += 1;
    } else if (pattern[i] === "*") {
      src += "[^/]*";
    } else if (pattern[i] === "?") {
      src += "[^/]";
    } else if (pattern[i] === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close > i + 1) {
        let body = pattern.slice(i + 1, close);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        src += `[${body.replace(/\\/g, "\\\\")}]`;
        i = close;
      } else {
        src += "\\[";
      }
    } else {
      src += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  if (!hasWildcard) src += "(?:/.*)?";
  src += "$";
  return new RegExp(src);
}

export function matchesProtected(file, patterns) {
  if (!file || !patterns?.length) return false;
  const rel = String(file).replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!rel || rel === ".." || rel.startsWith("../")) return false;
  return patterns.some((p) => globToRegExp(p).test(rel));
}

// Classify a protected pattern for agents whose rules only take literal paths or trailing /**.
// Returns { kind: "exact" | "subtree" | "glob", rel, matches }.
export function expandProtectedPattern(cwd, pattern, { maxFiles = 200, maxWalk = 5000 } = {}) {
  const trailingSubtree = pattern.endsWith("/**") ? pattern.slice(0, -3) : null;
  if (trailingSubtree && !/[*?[]/.test(trailingSubtree)) {
    return { kind: "subtree", rel: trailingSubtree, matches: [] };
  }
  if (!/[*?[]/.test(pattern)) {
    let isDir = false;
    try { isDir = fs.statSync(path.join(cwd, pattern)).isDirectory(); } catch {}
    return { kind: isDir ? "subtree" : "exact", rel: pattern, matches: [] };
  }
  const re = globToRegExp(pattern);
  const matches = [];
  let visited = 0;
  const walk = (dir, prefix) => {
    if (visited >= maxWalk || matches.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (visited >= maxWalk || matches.length >= maxFiles) return;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      visited += 1;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (re.test(rel)) matches.push(rel);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(path.join(dir, entry.name), rel);
    }
  };
  if (cwd && fs.existsSync(cwd)) walk(cwd, "");
  return { kind: "glob", rel: pattern, matches };
}

function unquoteGit(file) {
  if (!file.startsWith('"') || !file.endsWith('"')) return file;
  const escapes = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
  const parts = [];
  for (const token of file.slice(1, -1).matchAll(/\\([0-7]{1,3}|.)|([^\\]+)/gs)) {
    parts.push(token[2] !== undefined ? Buffer.from(token[2])
      : /^[0-7]+$/.test(token[1]) ? Buffer.from([parseInt(token[1], 8)])
        : Buffer.from(escapes[token[1]] ?? token[1]));
  }
  return Buffer.concat(parts).toString("utf8");
}

export function porcelainPaths(entry) {
  if (typeof entry !== "string") return [];
  const status = /^[ MADRCU?!T]{2} /.exec(entry);
  const file = status ? entry.slice(3) : entry;
  if (status && /[RC]/.test(status[0])) {
    let quoted = false;
    for (let i = 0; i < file.length; i++) {
      if (file[i] === "\\" && quoted) { i++; continue; }
      if (file[i] === '"') quoted = !quoted;
      if (!quoted && file.startsWith(" -> ", i)) return [unquoteGit(file.slice(0, i)), unquoteGit(file.slice(i + 4))];
    }
  }
  return [unquoteGit(file)];
}

// Whether a task runs under a sandbox, offline, or untrusted restriction.
// Sandboxed and untrusted tasks may not schedule external wake commands on the host.
export function isSandboxedOrUntrusted(task) {
  if (!task || typeof task !== "object") return false;
  if (task.sandboxed || task.sandboxRequested || task.offline || task.untrusted) return true;
  const argv = Array.isArray(task.argv) ? task.argv : [];
  const agent = task.attemptAgents?.[task.attempt] || task.agent;
  if (agent === "codex") {
    let mode = null;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--sandbox" && argv[i + 1]) mode = argv[i + 1];
      else if (argv[i].startsWith("--sandbox=")) mode = argv[i].slice("--sandbox=".length);
    }
    if (mode && mode !== "danger-full-access") return true;
    if (argv.includes("--untrusted")) return true;
  } else if (agent === "gemini") {
    let mode = null;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--sandbox" && argv[i + 1]) mode = argv[i + 1];
      else if (argv[i].startsWith("--sandbox=")) mode = argv[i].slice("--sandbox=".length);
    }
    if (mode === "enabled" || argv.includes("--untrusted")) return true;
  } else if (agent === "claude") {
    if (argv.includes("--untrusted")) return true;
  }
  return false;
}

export function checkoutRoot(cwd) {
  const probe = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000 });
  return probe.status === 0 ? probe.stdout.trimEnd() : null;
}

// The main checkout of the repository that holds `cwd`, also from a linked worktree. A checkout whose
// git directory is elsewhere (a submodule, a bare repository's worktree) is its own; outside git, `cwd`.
export function mainCheckout(cwd) {
  const probe = spawnSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], { encoding: "utf8", timeout: 5000 });
  if (probe.status !== 0) return path.resolve(cwd);
  let common = path.resolve(cwd, probe.stdout.trimEnd());
  try { common = fs.realpathSync(common); } catch {}
  return path.basename(common) === ".git" ? path.dirname(common) : checkoutRoot(cwd) || path.resolve(cwd);
}

// Files changed in commits between `base` and `head` (both sides of renames/copies).
export function committedDiffFiles(gitDir, base, head) {
  if (!gitDir || !base || !head || !fs.existsSync(gitDir)) return { ok: false, files: [] };
  const r = spawnSync("git", ["-C", gitDir, "diff", "--no-relative", "--name-status", "-z", base, head, "--"], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0) return { ok: false, files: [] };
  if (!r.stdout) return { ok: true, files: [] };
  const tokens = r.stdout.split("\0");
  const files = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (!status) continue;
    const first = tokens[++i];
    if (first) files.push(first);
    if (/^[RC]/.test(status)) {
      const second = tokens[++i];
      if (second) files.push(second);
    }
  }
  return { ok: true, files };
}

// Post-run check for edits to protected paths: inspects reported changed files,
// relay touchedFiles, current uncommitted git status, and committed branch diff.
// accept supplies the selected diff, which may differ from HEAD. It never replaces
// other evidence, in particular ignored files reported by the agent or relay.
export function protectedViolations(run, task, row, report, selectedFiles = null) {
  const patterns = Array.isArray(task?.protect) ? task.protect.filter((p) => typeof p === "string" && p.length) : [];
  if (!patterns.length) return [];
  const cwd = task.cd || task.worktree?.path || run?.repo || "/";
  const root = checkoutRoot(cwd);
  const gitPaths = Array.isArray(row?.result?.touchedFiles) ? row.result.touchedFiles.flatMap(porcelainPaths) : [];
  if (root) {
    const st = spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8", timeout: 5000 });
    if (st.status === 0) {
      for (const line of st.stdout.split("\n").filter(Boolean)) gitPaths.push(...porcelainPaths(line));
    }
  }
  const base = task.worktree?.from || run?.baseCommit;
  if (selectedFiles) {
    gitPaths.push(...selectedFiles);
  } else if (base) {
    const branch = task.worktree?.branch || task.removedWorktree?.branch || `orch/${run.id}/${task.id}`;
    gitPaths.push(...committedDiffFiles(root || run.repo, base, root ? "HEAD" : `refs/heads/${branch}`).files);
  }

  const violations = new Set();
  const check = (file, from) => {
    if (typeof file !== "string" || !file) return;
    const absolute = path.resolve(from, file);
    // Git uses checkout-relative paths even under --cd. The task reports paths
    // from its working directory, where relay protection rules are also rooted.
    for (const dir of new Set([root || cwd, cwd])) {
      const relative = path.relative(dir, absolute).replaceAll("\\", "/");
      if (matchesProtected(relative, patterns)) {
        violations.add(relative);
        break;
      }
    }
    if (root && file.endsWith("/")) {
      const listed = spawnSync("git", ["--literal-pathspecs", "-C", root, "ls-files", "--others", "--exclude-standard", "-z", "--", absolute], { encoding: "utf8", timeout: 5000 });
      if (listed.status === 0) for (const child of listed.stdout.split("\0")) check(child, root);
    }
  };
  for (const file of gitPaths) check(file, root || cwd);
  if (Array.isArray(report?.changed)) for (const file of report.changed) check(file, cwd);
  return [...violations].sort();
}

export const VERIFY_STOP_HOOK_PATH = path.join(SKILL_DIR, "scripts", "hooks", "orch-verify-stop.mjs");

// Shell-quote one argument with single quotes for POSIX sh -c hook execution.
function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

// Write <outDir>/verify-on-stop.json and return the Stop hook shell command string.
export function writeVerifyOnStopConfig({ outDir, cmd, cwd, agent, maxTries = 3, timeoutMs = 120_000 }) {
  const configPath = path.join(outDir, "verify-on-stop.json");
  fs.writeFileSync(configPath, `${JSON.stringify({ cmd, cwd, outDir, agent, maxTries, timeoutMs }, null, 2)}\n`);
  return `${shQuote(nodeBin())} ${shQuote(VERIFY_STOP_HOOK_PATH)} ${shQuote(configPath)}`;
}

// Brief guidance appended by `start` when opt-in untrusted/protected/verify-on-stop flags are active.
export function protectionBriefNote({ protect = [], untrusted = false, strictAllowlist = false, allowDomains = [], scrubEnv = false, verifyOnStop = null, verifyOnStopSkipped = null } = {}) {
  const sections = [];
  if (untrusted) {
    const net = allowDomains.length ? `outbound hosts limited strictly to: ${allowDomains.join(", ")}` : "outbound network disabled (strict allowlist with no allowed domains)";
    sections.push(`## Untrusted mode\n\nThis task runs with \`--untrusted\`: OS sandbox enabled, ${net}, secret-looking environment variables scrubbed, publishing denied, and repository hook/config isolation enabled where supported.`);
  } else if (strictAllowlist || allowDomains.length) {
    const net = allowDomains.length
      ? `outbound hosts ${strictAllowlist ? "strictly " : ""}limited to: ${allowDomains.join(", ")}`
      : "outbound network disabled (`--strict-allowlist` with no `--allow-domain` entries)";
    sections.push(`## Network allowlist\n\n${net}${scrubEnv ? "; secret-looking environment variables scrubbed" : ""}.`);
  }
  if (protect.length) {
    sections.push(`## Protected paths\n\nDo not create, edit, rename, or delete any file matching:\n${protect.map((p) => `- \`${p}\``).join("\n")}\n\nAny edit to a protected path is a scope violation checked after the run and blocks acceptance.`);
  }
  if (verifyOnStop) {
    sections.push(verifyOnStopSkipped
      ? `## Verify on stop\n\n\`--verify-on-stop\` (\`${verifyOnStop}\`) was ${verifyOnStopSkipped}. Run the check yourself before finishing.`
      : `## Verify on stop\n\nA per-task Stop hook runs \`${verifyOnStop}\` when you try to finish and sends failures back up to 3 times.`);
  }
  return sections.length ? `\n\n---\n\n${sections.join("\n\n")}\n` : "";
}
