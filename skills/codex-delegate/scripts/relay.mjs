#!/usr/bin/env node
/**
 * delegate-skills · codex-delegate · relay.mjs
 *
 * Dispatch a self-contained brief to the OpenAI Codex CLI (`codex exec`),
 * capture the run, and write a structured result the orchestrating agent can
 * review. The orchestrator runs this one command and reads the result JSON —
 * every Codex-specific mechanic lives in here, which keeps the skill
 * orchestrator-agnostic. Verified on Claude Code; other shell-capable agents
 * (OpenCode, Cursor, …) are designed-for but not yet verified.
 *
 * Trust posture: relay.mjs itself makes no network calls, writes no
 * credentials, and sends no telemetry; it reads one only when --api-key-home
 * names a Codex home to bill (see that option); it has no dependencies (Node
 * built-ins only). It shells out only to `codex` and `git`. The `codex` process it
 * launches does authenticate — exactly as you do at the terminal. Read this
 * file before you run it.
 *
 * It deliberately does NOT commit. Whether Codex's sandbox can write `.git`
 * varies by Codex version, OS, and execution path, so committing is always the
 * orchestrator's job — after it reviews the diff and re-runs the project gates.
 *
 * Usage:
 *   node relay.mjs --brief <file> [options]
 *   cat brief.txt | node relay.mjs [options]
 *
 * Options:
 *   --brief <file>          Path to the brief. If omitted, the brief is read from stdin.
 *   --cd <dir>              Working root for Codex (default: current directory).
 *   --lane <name>           Fleet lane from delegate-setup config (dials apply; explicit flags win).
 *   --model <name>          Codex model (default: Codex's own configured default).
 *   --effort <level>        Reasoning effort, passed to Codex as
 *                           `-c model_reasoning_effort=<level>` (default: Codex's
 *                           own configured default).
 *   --subagent-model <name> Default model for subagents Codex spawns during the run,
 *                           passed as `-c agents.default_subagent_model=<name>`.
 *   --subagent-effort <level>
 *                           Default reasoning effort for those subagents, passed as
 *                           `-c agents.default_subagent_reasoning_effort=<level>`.
 *                           Without either, subagents follow Codex's own config. A model
 *                           TOML reads as a number (e.g. 5.5) fails at startup; an
 *                           unknown model or unsupported effort fails only the spawn, so
 *                           the run can still exit 0. Pass them again on every resume:
 *                           Codex does not carry them over.
 *   --web-search <mode>     Codex's web search mode, passed as `-c web_search=<mode>`
 *                           (Codex's modes: disabled | cached | indexed | live; default:
 *                           Codex's own configured default). Search is a hosted tool, so
 *                           it works under every sandbox, read-only included. Pass it
 *                           again on every resume: Codex does not carry it over.
 *   --network-access        Allow network access inside the workspace-write sandbox, passed
 *                           to Codex as `-c sandbox_workspace_write.network_access=true`.
 *                           Pass it again on every resume, with the sandbox named by
 *                           --sandbox or a fleet lane: Codex does not carry it over.
 *                           Rejected with a read-only sandbox, which Codex keeps offline.
 *   --allow-domain <host>   Allow outbound domain <host> inside the sandbox via Codex's
 *                           network proxy (`--enable network_proxy`, repeatable).
 *   --strict-allowlist      Allow only --allow-domain hosts (or disable network if none)
 *                           and disable hosted web_search unless --web-search is set.
 *   --deny-read <path>      OS-deny reads of <path> in Codex's filesystem permission profile
 *                           (repeatable).
 *   --protect <path>        OS-mark workspace-relative <path> (literal or trailing `/**`)
 *                           read-only in Codex's filesystem permission profile (repeatable).
 *   --scrub-env             Exclude secret-looking environment variables from Codex shell
 *                           subprocesses via shell_environment_policy.
 *   --untrusted             Untrusted-repo isolation: --ignore-user-config, --ignore-rules,
 *                           project trust_level="untrusted", strict allowlist, and --scrub-env.
 *   --sandbox <mode>        read-only | workspace-write | danger-full-access
 *                           (default: workspace-write).
 *   --read-only             Shortcut for --sandbox read-only (review/diagnosis, no edits).
 *   --no-edit               Keep shell and network, enforce read-only access on the git
 *                           checkout (and its .git directory) via Codex's permission
 *                           profile, and report readOnlyViolation via a git tripwire.
 *                           Pair with --sandbox workspace-write (with or without
 *                           --network-access) to confine writes outside the checkout.
 *   --resume-last           Continue the most recent Codex session; send only the delta brief.
 *                           An explicit --sandbox/--read-only override applies to the resumed turn.
 *   --session <id>          Continue a specific Codex session by thread id (from a prior
 *                           result.json). Safer than --resume-last when other Codex runs
 *                           may have happened since - "last" is global, not per-repo.
 *                           Mutually exclusive with --resume-last.
 *   --clean-env             Launch Codex and its version preflight with only runtime basics.
 *                           Changes inherited variables only; does not protect files or other
 *                           same-user secrets.
 *   --ignore-user-config    Do not load Codex user config. Authentication still uses CODEX_HOME;
 *                           useful for isolated reviews that must not start ambient MCP servers.
 *   --keep-env <name>       Keep one additional variable under --clean-env (repeatable).
 *                           Required for environment-backed auth and other stripped variables.
 *   --api-key-home <dir>    Bill this run to the API key saved in <dir>/auth.json, a second
 *                           Codex home signed in once with
 *                           `CODEX_HOME=<dir> codex login --with-api-key`. The relay gives the
 *                           key to Codex as CODEX_API_KEY in its environment only (never argv,
 *                           result.json or the logs), keeps it out of the shell commands Codex
 *                           runs, and leaves CODEX_HOME alone, so sessions, config, hooks and
 *                           MCP servers stay the same and a resume works. Refused with
 *                           --untrusted.
 *   --skip-git-repo-check   Allow running outside a git repository (passed automatically
 *                           when --cd is not inside a git work tree).
 *   --timeout <dur>         Relay-side watchdog (default: off). Durations use h/m/s
 *                           strings like 30m or 2h. On expiry the codex child is killed
 *                           and result.json gets status "timeout". Codex has no timeout
 *                           flag of its own, so the watchdog is relay-only.
 *   --out-dir <dir>         Where to write run artifacts (default: a fresh dir under
 *                           the system temp dir, so the repo under review stays clean).
 *   -h, --help              Show this help.
 *
 * Result: written to <out-dir>/result.json and summarized on stdout —
 *   status, exitCode, signal, codexVersion, threadId (for a later resume), finalMessage
 *   (Codex's own report), touchedFiles (git porcelain, null if git can't report), stderrTail on a
 *   run that did not succeed, and the paths to events.jsonl, final.txt and stderr.txt. stderr.txt
 *   holds the complete stderr stream; stderrTail is up to 20 nonblank lines from its final
 *   64 KiB, with a partial first line marked as truncated.
 *
 * Exit codes: a pre-run usage error (bad/missing args, empty brief) exits 2
 * before any run and writes no result file; a missing `codex` binary exits 127;
 * otherwise the exit code mirrors Codex's own (0 success, non-zero failure).
 * If the child dies on a signal, the exit code is 128 plus the signal number and
 * `result.json` records the signal.
 * Once the brief validates, `result.json` is written on every outcome —
 * completed, failed, timeout (the --timeout watchdog fired), aborted (the relay
 * itself was killed and forwarded the kill to codex), or codex_unavailable. An
 * orchestrator that polls for the file must therefore also treat a non-zero exit
 * with no file as a usage error.
 *
 * Windows: a sandboxed run (read-only or workspace-write) gets a PATH with every
 * `WindowsApps` entry removed, for the preflight and the dispatch alike. The Microsoft
 * Store installs apps — including PowerShell 7 — under a folder whose ACLs deny
 * execution to the restricted token Codex's sandbox runs commands with, and Codex
 * prefers a `pwsh` found on PATH, so a Store `pwsh` makes every sandboxed command
 * fail with 0xC0070005. Without those entries Codex falls back to System32
 * powershell.exe. `--sandbox danger-full-access` runs without the restricted token
 * and gets PATH unchanged.
 */

import {spawn, execSync, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync, appendFileSync, openSync, fstatSync, readSync, closeSync, realpathSync, lstatSync, readlinkSync, constants as fsConstants } from "node:fs";
import {join, resolve, basename, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { constants, homedir, tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_STDERR_TAIL_BYTES = 64 * 1024;
const SANDBOX_MODES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Model reaches cmd.exe on win32 (shell:true for the codex.cmd shim) — same shell-safe
// family as grok/pi. Keep in lockstep with delegate-setup MODEL_TOKEN.shellSafe.
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
// Effort and web search modes are Codex-owned enums that vary by version; the relay
// checks only for a bare token, which also keeps them inert in cmd.exe on win32.
const BARE_TOKEN = /^[a-z][a-z0-9-]*$/i;
const SAFE_DOMAIN = /^(\*\.)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const SCRUB_ENV_FILTERS = [
  "*PASSWORD*", "*PASSWD*", "*PASSPHRASE*", "*CREDENTIAL*", "*AUTHORIZATION*", "*COOKIE*",
  "*DATABASE_URL*", "*DB_URL*", "*REDIS_URL*", "*MONGODB_URI*", "*MONGO_URI*",
  "*CONNECTION_STRING*", "*CONN_STRING*", "*DSN*", "AWS_*", "GH_*", "GITHUB_*", "NPM_*", "SSH_AUTH_SOCK",
];

const IMPLEMENTER_KEY = "codex";

function applyFleetLane(opts, flagged) {
  if (!opts.lane) return;
  const script = join(dirname(fileURLToPath(import.meta.url)), "../../delegate-setup/scripts/lane.mjs");
  if (!existsSync(script)) {
    fail("--lane requires the delegate-setup skill installed beside this relay");
  }
  const r = spawnSync(
    process.execPath,
    [script, "resolve", "--cwd", opts.cd, "--lane", opts.lane, "--implementer", IMPLEMENTER_KEY],
    { encoding: "utf8", env: process.env },
  );
  if (r.error) fail(`lane resolve failed: ${r.error.message}`);
  if (r.status !== 0) {
    fail((r.stderr || "lane resolve failed").trim().replace(/^lane\.mjs:\s*/, ""));
  }
  let resolved;
  try {
    const lines = (r.stdout || "").trim().split("\n").filter(Boolean);
    resolved = JSON.parse(lines[lines.length - 1]);
  } catch {
    fail("lane resolve returned invalid JSON");
  }
  opts.laneSource = resolved.source;
  for (const [field, value] of Object.entries(resolved.dials || {})) {
    if (flagged.has(field)) continue;
    if (field === "autonomy" && (flagged.has("autonomy") || flagged.has("sandbox") || flagged.has("readOnly") || flagged.has("noEdit"))) continue;
    if (field === "agent" && (flagged.has("agent") || flagged.has("readOnly") || flagged.has("noEdit"))) continue;
    if (field === "sandbox" && (flagged.has("sandbox") || flagged.has("readOnly") || flagged.has("noEdit"))) continue;
    if (field === "permissionMode" && (flagged.has("permissionMode") || flagged.has("readOnly") || flagged.has("noEdit"))) continue;
    if (field === "planOnly" && (flagged.has("planOnly") || flagged.has("readOnly") || flagged.has("noEdit"))) continue;
    if (field === "readOnly" && (flagged.has("readOnly") || flagged.has("noEdit"))) continue;
    if (field === "noEdit" && flagged.has("noEdit")) continue;
    if (field === "force" && flagged.has("force")) continue;
    opts[field] = value;
    if (field === "sandbox") opts.sandboxConfigured = true;
  }
}

function fail(message, code = 2) {
  process.stderr.write(`relay: ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const flagged = new Set();
  const opts = {
    lane: null,
    laneSource: null,
    brief: null,
    cd: null,
    model: null,
    effort: null,
    subagentModel: null,
    subagentEffort: null,
    webSearch: null,
    networkAccess: false,
    allowDomains: [],
    strictAllowlist: false,
    denyRead: [],
    protect: [],
    scrubEnv: false,
    untrusted: false,
    ignoreRules: false,
    noEdit: false,
    sandbox: "workspace-write",
    sandboxConfigured: false,
    resumeLast: false,
    session: null,
    cleanEnv: false,
    ignoreUserConfig: false,
    keepEnv: [],
    apiKeyHome: null,
    skipGitRepoCheck: false,
    timeout: null,
    outDir: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) fail(`${arg} requires a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case "-h":
      case "--help":
        process.stdout.write(headerComment());
        process.exit(0);
        break;
      case "--brief": opts.brief = next(); break;
      case "--cd":
        if (opts.cd) fail("duplicate --cd");
        opts.cd = resolve(next());
        break;
      case "--lane": opts.lane = next(); break;
      case "--model": opts.model = next(); flagged.add("model"); break;
      case "--effort": opts.effort = next(); flagged.add("effort"); break;
      case "--subagent-model": opts.subagentModel = next(); break;
      case "--subagent-effort": opts.subagentEffort = next(); break;
      case "--web-search": opts.webSearch = next(); break;
      case "--network-access": opts.networkAccess = true; break;
      case "--allow-domain": opts.allowDomains.push(next()); break;
      case "--strict-allowlist": opts.strictAllowlist = true; break;
      case "--deny-read": opts.denyRead.push(next()); break;
      case "--protect": opts.protect.push(next()); break;
      case "--scrub-env": opts.scrubEnv = true; break;
      case "--untrusted": opts.untrusted = true; opts.ignoreUserConfig = true; opts.ignoreRules = true; opts.scrubEnv = true; break;
      case "--sandbox": opts.sandbox = next(); opts.sandboxConfigured = true; flagged.add("sandbox"); break;
      case "--read-only": opts.sandbox = "read-only"; opts.sandboxConfigured = true; flagged.add("sandbox"); flagged.add("readOnly"); break;
      case "--no-edit": opts.noEdit = true; flagged.add("noEdit"); break;
      case "--resume-last": opts.resumeLast = true; break;
      case "--session": opts.session = next(); break;
      case "--clean-env": opts.cleanEnv = true; break;
      case "--ignore-user-config": opts.ignoreUserConfig = true; break;
      case "--keep-env": opts.keepEnv.push(next()); break;
      case "--api-key-home":
        if (opts.apiKeyHome) fail("duplicate --api-key-home");
        opts.apiKeyHome = resolve(next());
        break;
      case "--skip-git-repo-check": opts.skipGitRepoCheck = true; break;
      case "--timeout": opts.timeout = next(); flagged.add("timeout"); break;
      case "--out-dir":
        if (opts.outDir) fail("duplicate --out-dir");
        opts.outDir = resolve(next());
        break;
      default:
        fail(`unknown option: ${arg}`);
    }
  }
  opts.cd ??= process.cwd();
  applyFleetLane(opts, flagged);
  if (!SANDBOX_MODES.has(opts.sandbox)) {
    fail(`invalid --sandbox "${opts.sandbox}" (expected: ${[...SANDBOX_MODES].join(", ")})`);
  }
  if (opts.noEdit && process.platform === "win32") {
    fail("--no-edit is not supported on Windows yet");
  }
  if (opts.noEdit && opts.sandbox === "read-only") {
    fail("--no-edit cannot be combined with --read-only or --sandbox read-only");
  }
  // Codex ignores the workspace-write network key under read-only and the run stays
  // offline without a word, so refuse the pair rather than record access that never happened.
  if (opts.networkAccess && opts.sandbox === "read-only") {
    fail("--network-access cannot be combined with a read-only sandbox: Codex keeps read-only offline");
  }
  if (opts.untrusted && opts.sandbox === "danger-full-access") {
    fail("--untrusted cannot be combined with --sandbox danger-full-access");
  }
  if ((opts.allowDomains.length || opts.strictAllowlist) && (opts.sandbox === "read-only" || opts.sandbox === "danger-full-access")) {
    fail("--allow-domain and --strict-allowlist require the workspace-write sandbox (not read-only or danger-full-access)");
  }
  for (const host of opts.allowDomains) {
    if (host !== "*" && !SAFE_DOMAIN.test(host)) fail(`--allow-domain "${host}" is not a host name or "*"`);
    if (host === "*" && (opts.strictAllowlist || opts.untrusted)) fail('--allow-domain "*" cannot be combined with --strict-allowlist or --untrusted');
  }
  if ((opts.untrusted || opts.strictAllowlist || (opts.allowDomains.length && !opts.allowDomains.includes("*"))) && opts.webSearch !== null && opts.webSearch !== "disabled") {
    fail("--web-search must be disabled under --strict-allowlist, --untrusted, or restricted --allow-domain hosts");
  }
  if ((opts.untrusted || opts.strictAllowlist) && opts.networkAccess) {
    fail("--network-access cannot be combined with --strict-allowlist or --untrusted; use --allow-domain <host> instead");
  }
  if (opts.allowDomains.length && !opts.allowDomains.includes("*") && opts.networkAccess) {
    fail("--network-access cannot be combined with restricted --allow-domain hosts");
  }
  if (opts.untrusted && opts.keepEnv.length) {
    fail("--keep-env cannot be combined with --untrusted");
  }
  // An untrusted repository's run gets no credential it would not otherwise have.
  if (opts.untrusted && opts.apiKeyHome) {
    fail("--api-key-home cannot be combined with --untrusted");
  }
  // An unqualified resume runs under Codex's configured sandbox, which may be read-only
  // and drop the override without a word; require the sandbox named so the record holds.
  if (opts.networkAccess && (opts.session || opts.resumeLast) && !opts.sandboxConfigured && !opts.noEdit) {
    fail("--network-access on a resumed run needs the sandbox named by --sandbox (e.g. --sandbox workspace-write) or a fleet lane");
  }
  if (opts.effort !== null && !BARE_TOKEN.test(opts.effort)) {
    fail(`invalid --effort "${opts.effort}" (expected a non-empty bare token)`);
  }
  if (opts.webSearch !== null && !BARE_TOKEN.test(opts.webSearch)) {
    fail(`invalid --web-search "${opts.webSearch}" (expected a non-empty bare token)`);
  }
  if (opts.model !== null && !SAFE_MODEL.test(opts.model)) {
    fail("--model contains unsupported characters (allowed: letters, digits, . _ : / -)");
  }
  if (opts.subagentModel !== null && !SAFE_MODEL.test(opts.subagentModel)) {
    fail("--subagent-model contains unsupported characters (allowed: letters, digits, . _ : / -)");
  }
  if (opts.subagentEffort !== null && !BARE_TOKEN.test(opts.subagentEffort)) {
    fail(`invalid --subagent-effort "${opts.subagentEffort}" (expected a non-empty bare token)`);
  }
  if (opts.keepEnv.length && !opts.cleanEnv) {
    fail("--keep-env requires --clean-env");
  }
  const invalidEnvName = opts.keepEnv.find((name) => !SAFE_ENV_NAME.test(name));
  if (invalidEnvName) {
    fail(`invalid --keep-env "${invalidEnvName}" (expected an environment variable name)`);
  }
  const missingEnvName = opts.keepEnv.find((name) => process.env[name] === undefined);
  if (missingEnvName) {
    fail(`--keep-env "${missingEnvName}" is not set`);
  }
  // The watchdog is relay-only (codex has no timeout flag), so a malformed
  // --timeout must fail loudly here - a silent no-watchdog fallback would be wrong.
  if (opts.timeout !== null && parseDuration(opts.timeout) === null) {
    fail(`--timeout "${opts.timeout}" is invalid or too long; use a positive h/m/s duration no longer than about 24 days`);
  }
  if (opts.session !== null && opts.resumeLast) {
    fail("--session and --resume-last are mutually exclusive; pass only one");
  }
  // This value reaches cmd.exe on win32 (shell:true for the codex.cmd shim), so
  // accept only the same shell-safe session token shape used by sibling relays.
  if (opts.session !== null && !SAFE_SESSION.test(opts.session)) {
    fail("--session must be a shell-safe thread id (letters, digits, . _ : -)");
  }
  return opts;
}

function parseDuration(duration) {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(duration);
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  try {
    const seconds =
      BigInt(match[1] || 0) * 3600n +
      BigInt(match[2] || 0) * 60n +
      BigInt(match[3] || 0);
    const milliseconds = seconds * 1000n;
    if (milliseconds <= 0n || milliseconds > BigInt(MAX_TIMER_MS)) return null;
    return Number(milliseconds);
  } catch {
    return null;
  }
}

function killChild(child, signal = "SIGTERM") {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    if (signal !== "SIGTERM") return;
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: ["ignore", "ignore", "inherit"],
      });
    } catch {
      // The process tree already exited.
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process group already exited.
    }
  }
}

function headerComment() {
  // The leading block comment doubles as --help text.
  const src = readFileSync(new URL(import.meta.url), "utf8");
  const match = src.match(/\/\*\*([\s\S]*?)\*\//);
  if (!match) return "relay.mjs — dispatch a brief to codex exec\n";
  return match[1].replace(/^\s*\* ?/gm, "").trim() + "\n";
}

function readBrief(opts) {
  if (opts.brief) {
    if (!existsSync(opts.brief)) fail(`brief file not found: ${opts.brief}`);
    return readFileSync(opts.brief, "utf8");
  }
  // No --brief: read from stdin (fd 0). Empty stdin is an error.
  if (process.stdin.isTTY) {
    fail("no --brief given and stdin is a TTY; pass --brief <file> or pipe the brief on stdin");
  }
  let stdin = "";
  try {
    stdin = readFileSync(0, "utf8");
  } catch {
    stdin = "";
  }
  return stdin;
}

function versionProbeTimeout(opts) {
  // The watchdog is only armed once codex is running, so the preflight needs a bound of
  // its own: a `codex --version` that never returns would wedge the relay here, before
  // any result.json exists, and --timeout could not reach it.
  const timeoutMs = opts.timeout === null ? null : parseDuration(opts.timeout);
  return timeoutMs === null ? VERSION_PROBE_TIMEOUT_MS : Math.min(timeoutMs, VERSION_PROBE_TIMEOUT_MS);
}

function codexEnv(opts) {
  const env = opts.cleanEnv ? cleanEnvironment(opts) : { ...process.env };
  if (process.platform === "win32" && opts.sandbox !== "danger-full-access") removeWindowsAppsFromPath(env);
  // `codex exec` bills a run to CODEX_API_KEY ahead of the login in CODEX_HOME.
  if (opts.apiKeyHome) env.CODEX_API_KEY = savedApiKey(opts.apiKeyHome);
  return env;
}

// The API key a Codex home's `codex login --with-api-key` saved. Nothing here prints the key or
// the file's contents, parse errors included.
function savedApiKey(home) {
  let key = null;
  try {
    key = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))?.OPENAI_API_KEY;
  } catch {
    key = null;
  }
  if (typeof key !== "string" || !key.trim()) {
    fail(`--api-key-home ${home} holds no API-key login; sign it in with: printenv OPENAI_API_KEY | CODEX_HOME=${home} codex login --with-api-key`);
  }
  return key.trim();
}

function cleanEnvironment(opts) {
  // Preserve orchestrator identity and non-secret policy variables so PreToolUse hooks keep
  // enforcing delegated deny rules (D2/D3) when Codex runs with --clean-env.
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM",
    "TMPDIR", "CODEX_HOME", "SystemRoot", "SystemDrive", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
    "TEMP", "TMP", "PATHEXT", "COMSPEC",
    "AGENT_ORCH_RUN", "AGENT_ORCH_TASK", "AGENT_ORCH_DEPTH", "AGENT_ORCH_ALLOW_MERGE", "AGENT_ORCH_DENY_ENV",
    ...opts.keepEnv];
  return Object.fromEntries(keep.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
}

// Both Store roots: "C:\Program Files\WindowsApps\<package>" and the per-user alias
// folder "%LOCALAPPDATA%\Microsoft\WindowsApps" (a symlink into the same protected tree).
const WINDOWS_APPS_PATH_ENTRY = /(^|[\\/])WindowsApps([\\/]|$)/i;

function removeWindowsAppsFromPath(env) {
  // process.env is case-insensitive on win32, but a spread copy keeps the original key
  // casing ("Path"), and a caller-built env may carry both spellings — rewrite every one.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== "PATH") continue;
    env[key] = env[key].split(";").filter((entry) => !WINDOWS_APPS_PATH_ENTRY.test(entry)).join(";");
  }
}

function codexVersion(probeTimeoutMs, env) {
  try {
    // On Windows, npm installs `codex` as a .cmd shim; Node's CreateProcess only
    // auto-appends .exe, never .cmd, so launching it needs shell:true there or it
    // ENOENTs on a working install. POSIX is unaffected. (git installs a real
    // git.exe and must NOT get this flag — see gitTouchedFiles.)
    const options = {
      encoding: "utf8",
      shell: process.platform === "win32",
      timeout: probeTimeoutMs,
      killSignal: "SIGKILL",
      env,
    };
    const version = (process.platform === "win32"
      ? execSync("codex --version", options)
      : execFileSync("codex", ["--version"], options)).trim();
    return { version: version || "unknown", error: null };
  } catch (error) {
    if (error?.code === "ENOENT") return { version: null, error: null };
    // shell:true routes a missing binary through cmd.exe, which reports it as a non-zero
    // exit rather than ENOENT; that is still "not installed", not a broken install.
    if (process.platform === "win32" &&
        /not recognized as an internal or external command/i.test(String(error?.stderr || ""))) {
      return { version: null, error: null };
    }
    // Anything else — a hung probe we killed, or a real non-zero exit — means codex is
    // installed but not usable. Reporting that as "unavailable" would send the caller
    // off to reinstall a binary that is already there.
    return { version: null, error };
  }
}

function gitTouchedFiles(cwd) {
  try {
    const output = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return output.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  } catch {
    return null;
  }
}

function safeRealpath(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function hasGitMarkerInTree(startDir) {
  let dir = startDir;
  for (;;) {
    try {
      lstatSync(join(dir, ".git"));
      return true;
    } catch (error) {
      if (error && error.code !== "ENOENT" && error.code !== "ENOTDIR") return true;
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function hasGitMarker(cwd, env = process.env) {
  if (env.GIT_DIR) return true;
  const resolved = resolve(cwd);
  if (hasGitMarkerInTree(resolved)) return true;
  try {
    const real = realpathSync(resolved);
    if (real !== resolved && hasGitMarkerInTree(real)) return true;
  } catch {
    return true;
  }
  return false;
}

function gitCheckoutPaths(cwd, env = process.env) {
  const gitEnv = { ...env, LC_ALL: "C", LANG: "C" };
  const revParse = (...args) => spawnSync("git", ["rev-parse", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    env: gitEnv,
  });
  const metaPath = (flag) => {
    const r = revParse(flag);
    if (r.error || r.status !== 0 || !r.stdout.trim()) {
      fail(`cannot determine git ${flag} for ${cwd} (${r.error?.message || String(r.stderr || "").trim() || `git exited ${r.status}`}); refusing --no-edit without a known checkout boundary`);
    }
    return safeRealpath(resolve(cwd, r.stdout.trim()));
  };
  const topRes = revParse("--show-toplevel");
  if (topRes.error) {
    fail(`cannot determine whether ${cwd} is a git checkout (${topRes.error.message}); refusing --no-edit without a known checkout boundary`);
  }
  if (topRes.status !== 0) {
    const detail = String(topRes.stderr || "").trim();
    if (/not a git repository/i.test(detail) && !hasGitMarker(cwd, env)) return { inRepo: false, root: null, readonlyDirs: [] };
    if (/must be run in a work tree/i.test(detail)) {
      const dirs = [...new Set([metaPath("--git-dir"), metaPath("--git-common-dir")])];
      return { inRepo: false, root: null, readonlyDirs: dirs };
    }
    fail(`cannot determine whether ${cwd} is a git checkout (${detail || `git exited ${topRes.status}`}); refusing --no-edit without a known checkout boundary`);
  }
  const top = topRes.stdout.trim();
  if (!top) fail(`cannot determine git checkout root for ${cwd}; refusing --no-edit without a known checkout boundary`);
  const root = safeRealpath(top);
  const extra = [metaPath("--git-dir"), metaPath("--git-common-dir")]
    .filter((p) => p !== root && !p.startsWith(`${root}${sep}`));
  return { inRepo: true, root, readonlyDirs: [...new Set([root, ...extra])] };
}

function usesCustomPermissionProfile(opts) {
  return Boolean(
    opts.noEdit
    || opts.denyRead.length
    || opts.protect.length
    || opts.allowDomains.length
    || opts.strictAllowlist
    || opts.untrusted,
  );
}

function normalizeCodexDenyPath(raw) {
  const expanded = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  const resolved = resolve(expanded);
  return resolved.endsWith("/**") ? resolved.slice(0, -3) : resolved;
}

function noEditConfigArgs(opts, outDir, git) {
  const confined = opts.sandboxConfigured && opts.sandbox === "workspace-write";
  const hasHardening = Boolean(
    opts.denyRead.length || opts.protect.length || opts.allowDomains.length || opts.strictAllowlist || opts.untrusted,
  );
  if (opts.noEdit && !hasHardening) {
    const networkEnabled = confined ? Boolean(opts.networkAccess) : true;
    const fsMap = new Map();
    if (confined) {
      fsMap.set("/", "read");
      const writable = [tmpdir(), process.env.TMPDIR, outDir, !git.inRepo && !git.readonlyDirs.length ? opts.cd : null].filter(Boolean).map(safeRealpath);
      for (const dir of writable) fsMap.set(dir, "write");
    } else {
      fsMap.set("/", "write");
    }
    for (const dir of git.readonlyDirs) fsMap.set(dir, "read");
    const pairs = [...fsMap.entries()].map(([dir, perm]) => `${JSON.stringify(dir)} = "${perm}"`);
    return [
      "-c", 'default_permissions="noedit"',
      "-c", `permissions.noedit.network.enabled=${networkEnabled}`,
      "-c", `permissions.noedit.filesystem={ ${pairs.join(", ")} }`,
    ];
  }

  const name = opts.noEdit ? "noedit" : opts.sandbox === "danger-full-access" ? "orch" : "sandbox";
  const fsMap = new Map();
  if (opts.noEdit) {
    if (confined || opts.untrusted || opts.strictAllowlist || opts.allowDomains.length) {
      fsMap.set("/", "read");
      const writable = [tmpdir(), process.env.TMPDIR, outDir, !git?.inRepo && !git?.readonlyDirs?.length ? opts.cd : null].filter(Boolean).map(safeRealpath);
      for (const dir of writable) fsMap.set(dir, "write");
    } else {
      fsMap.set("/", "write");
    }
    for (const dir of git?.readonlyDirs || []) fsMap.set(dir, "read");
  } else if (opts.sandbox === "read-only") {
    fsMap.set("/", "read");
  } else if (opts.sandbox === "danger-full-access") {
    fsMap.set("/", "write");
  } else {
    fsMap.set("/", "read");
    for (const dir of [opts.cd, tmpdir(), process.env.TMPDIR, outDir].filter(Boolean).map(safeRealpath)) {
      fsMap.set(dir, "write");
    }
  }
  for (const raw of opts.denyRead) fsMap.set(normalizeCodexDenyPath(raw), "deny");

  const fsEntries = [...fsMap.entries()].map(([dir, perm]) => `${JSON.stringify(dir)} = "${perm}"`);
  if (opts.protect.length) {
    const protectedPairs = [...new Set(opts.protect)].map((p) => `${JSON.stringify(p)} = "read"`);
    fsEntries.push(`":workspace_roots" = { ${protectedPairs.join(", ")} }`);
  }

  const domains = [...new Set(opts.allowDomains)];
  const strict = Boolean(opts.strictAllowlist || (opts.untrusted && opts.sandbox !== "read-only"));
  const domainRestricted = domains.length > 0 && !domains.includes("*");
  let networkEnabled;
  if (opts.sandbox === "read-only" || (strict && !domains.length)) {
    networkEnabled = false;
  } else if (domainRestricted) {
    networkEnabled = true;
  } else {
    networkEnabled = Boolean(opts.sandbox === "danger-full-access" || opts.networkAccess || (opts.noEdit && !confined && !opts.untrusted));
  }

  const out = [];
  if (domainRestricted && networkEnabled) out.push("--enable", "network_proxy");
  out.push(
    "-c", `default_permissions="${name}"`,
    "-c", `permissions.${name}.network.enabled=${networkEnabled}`,
  );
  if (domainRestricted && networkEnabled) {
    const domainPairs = domains.map((host) => `${JSON.stringify(host)} = "allow"`);
    out.push("-c", `permissions.${name}.network.domains={ ${domainPairs.join(", ")} }`);
  }
  out.push("-c", `permissions.${name}.filesystem={ ${fsEntries.join(", ")} }`);
  return out;
}

const MAX_TRIPWIRE_GIT_OUTPUT = 16 * 1024 * 1024;
const MAX_TRIPWIRE_HASH_BYTES = 128 * 1024 * 1024;
const MAX_TRIPWIRE_HASH_MS = 5000;

function gitTripwireFields(root, args) {
  const r = spawnSync("git", args, { cwd: root, timeout: 5000, maxBuffer: MAX_TRIPWIRE_GIT_OUTPUT });
  if (r.status !== 0) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(r.stdout).split("\0").slice(0, -1);
  } catch {
    return null;
  }
}

function gitTripwireExcludes(root, artifacts) {
  if (!root || !artifacts.length) return [];
  const realDir = safeRealpath(dirname(artifacts[0]));
  return artifacts
    .map((file) => relative(root, join(realDir, basename(file))))
    .filter((file) => file && file !== ".." && !file.startsWith(`..${sep}`) && !file.startsWith("/") && !/^[A-Za-z]:/.test(file))
    .map((file) => `:(top,exclude,literal)${file}`);
}

function gitTripwireStatus(cwd, root, excludes) {
  if (!root) return null;
  const r = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all", "--", ...excludes], { cwd, encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : null;
}

function fingerprintFile(file, budget) {
  if (Date.now() >= budget.deadline) return null;
  let fd;
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) return `symlink:${readlinkSync(file, { encoding: "buffer" }).toString("hex")}`;
    if (!stat.isFile() || stat.size > budget.bytes) return null;
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) return null;
    const hash = createHash("sha256");
    let count;
    do {
      if (Date.now() >= budget.deadline) return null;
      count = readSync(fd, budget.buffer, 0, budget.buffer.length, null);
      budget.bytes -= count;
      if (budget.bytes < 0) return null;
      hash.update(budget.buffer.subarray(0, count));
    } while (count > 0);
    const after = fstatSync(fd);
    if (opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs) return null;
    return `file:${opened.mode & 0o7777}:${hash.digest("hex")}`;
  } catch (error) {
    return error?.code === "ENOENT" ? "absent" : null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function gitHeadTree(root) {
  const tree = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD^{tree}"], { cwd: root, encoding: "utf8", timeout: 5000 });
  if (tree.status === 0 && tree.stdout.trim()) return `tree:${tree.stdout.trim()}`;
  const sym = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: root, encoding: "utf8", timeout: 5000 });
  const head = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: root, encoding: "utf8", timeout: 5000 });
  if (sym.status === 0 && head.status === 1 && !String(head.stderr || "").trim()) return "unborn";
  return null;
}

// Sidecars that tools rewrite just by reading code. Skipped only when gitignored.
const IGNORED_CACHE_PATH =
  /(^|\/)(?:(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|node_modules\/\.cache)(?:\/|$)|\.DS_Store$|\.spannercg\/[^/]+\.(?:db|sqlite3?)-(?:wal|shm)$)/;

function snapshotNoEdit(root, excludes) {
  if (!root) return null;
  const headTree = gitHeadTree(root);
  const fields = gitTripwireFields(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=traditional", "--", ...excludes]);
  if (fields === null) return null;
  const entries = [];
  const paths = new Set();
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field.length < 4 || field[2] !== " ") return null;
    const status = field.slice(0, 2), file = field.slice(3);
    if (status === "!!" && IGNORED_CACHE_PATH.test(file)) continue;
    entries.push(field);
    paths.add(file);
    if (/[RC]/.test(status)) {
      const origin = fields[++i];
      if (!origin) return null;
      entries.push(origin);
      paths.add(origin);
    }
  }
  const index = new Map();
  if (paths.size > 0) {
    const staged = gitTripwireFields(root, ["ls-files", "--stage", "-z"]);
    if (staged === null) return { headTree, entries, index: null, files: new Map() };
    for (const field of staged) {
      const sepIdx = field.indexOf("\t");
      if (sepIdx < 0) return { headTree, entries, index: null, files: new Map() };
      const file = field.slice(sepIdx + 1);
      if (!paths.has(file)) continue;
      index.set(file, (index.get(file) || "") + field.slice(0, sepIdx) + "\n");
    }
  }
  const budget = { deadline: Date.now() + MAX_TRIPWIRE_HASH_MS, bytes: MAX_TRIPWIRE_HASH_BYTES, buffer: Buffer.allocUnsafe(64 * 1024) };
  const files = new Map([...paths].map((file) => [file, fingerprintFile(join(root, file), budget)]));
  return { headTree, entries, index, files };
}

function readOnlyVerdict(before, after, originalStatus, currentStatus) {
  if (originalStatus && currentStatus && JSON.stringify(originalStatus) !== JSON.stringify(currentStatus)) return true;
  if (!before || !after) return null;
  if (before.headTree !== null && after.headTree !== null && before.headTree !== after.headTree) return true;
  if (JSON.stringify(before.entries) !== JSON.stringify(after.entries)) return true;
  let complete = Boolean(originalStatus && currentStatus && before.headTree !== null && after.headTree !== null && before.index && after.index);
  for (const [file, original] of before.files) {
    const current = after.files.get(file);
    if (original === null || current === null) complete = false;
    else if (original !== current) return true;
    if (before.index && after.index && before.index.get(file) !== after.index.get(file)) return true;
  }
  return complete ? false : null;
}

function timestamp() {
  // Local script (not a workflow): Date is available and fine here.
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function isOutsideGitWorkTree(cwd, env = process.env) {
  const gitEnv = { ...env, LC_ALL: "C", LANG: "C" };
  const r = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    env: gitEnv,
  });
  if (r.error) return false;
  if (r.status === 0) return r.stdout.trim() !== "true";
  const detail = String(r.stderr || "").trim();
  return /not a git repository/i.test(detail) && !hasGitMarker(cwd, env);
}

function buildArgv(opts, finalPath, outDir, noEditGit = null, outsideGit = null, env = process.env) {
  const argv = ["exec"];
  const useProfile = usesCustomPermissionProfile(opts);
  if (opts.ignoreUserConfig) argv.push("--ignore-user-config");
  if (opts.ignoreRules) argv.push("--ignore-rules");
  const resuming = Boolean(opts.session || opts.resumeLast);
  // Codex accepts shared exec options before the resume subcommand. Reapply only
  // an explicitly selected sandbox; otherwise leave the active Codex config alone.
  if (resuming && opts.sandboxConfigured && !useProfile) argv.push("-s", opts.sandbox);
  if (opts.session) argv.push("resume", opts.session);
  else if (opts.resumeLast) argv.push("resume", "--last");
  // ponytail: shell:true on win32 (needed for the codex.cmd shim) doesn't quote
  // args, so a temp path with spaces (C:\Users\First Last\...) splits and the
  // trailing "-" misparses (issue #3). Quote the only spaceable arg in argv.
  // Ceiling: if quoting proves too blunt, drop shell:true and resolve the shim.
  const outPath = process.platform === "win32" ? `"${finalPath}"` : finalPath;
  argv.push("--json", "-o", outPath);
  if (!resuming && !useProfile) {
    argv.push("-s", opts.sandbox);
  }
  if (opts.model) argv.push("-m", opts.model);
  // `-c` is accepted by the resume subcommand, so the effort, subagent, web search and network overrides
  // apply to fresh and resumed runs alike. Keep every `-c` after `resume`: once one
  // follows it, Codex drops any placed before it.
  if (opts.effort !== null) argv.push("-c", `model_reasoning_effort=${opts.effort}`);
  if (opts.subagentModel !== null) argv.push("-c", `agents.default_subagent_model=${opts.subagentModel}`);
  if (opts.subagentEffort !== null) argv.push("-c", `agents.default_subagent_reasoning_effort=${opts.subagentEffort}`);
  const effectiveWebSearch = opts.webSearch ?? (opts.strictAllowlist || opts.untrusted || (opts.allowDomains.length && !opts.allowDomains.includes("*")) ? "disabled" : null);
  if (effectiveWebSearch !== null) argv.push("-c", `web_search=${effectiveWebSearch}`);
  if (useProfile) argv.push(...noEditConfigArgs(opts, outDir, opts.noEdit ? (noEditGit || gitCheckoutPaths(opts.cd, env)) : null));
  else if (opts.networkAccess) argv.push("-c", "sandbox_workspace_write.network_access=true");
  if (opts.scrubEnv) {
    const filterPairs = SCRUB_ENV_FILTERS.map((pat) => `${JSON.stringify(pat)} = "exclude"`).join(", ");
    argv.push("-c", "shell_environment_policy.ignore_default_excludes=false");
    argv.push("-c", `shell_environment_policy.filters={ ${filterPairs} }`);
  }
  // Codex passes its own environment to the shell commands it runs; keep the billing key out of
  // them, so an `env` an agent runs never copies it into a log. After the table above, so it adds to it.
  if (opts.apiKeyHome) argv.push("-c", 'shell_environment_policy.filters.CODEX_API_KEY="exclude"');
  // A user's `shell_environment_policy.inherit = "core"` keeps the orchestrator's variables out of
  // the agent's shells, and orch.mjs then refuses its `ask`, `inbox` and `start` as a stranger's.
  // They hold a task's name, depth and ceilings, no secret, so set them whatever the policy says.
  // Not on Windows, where cmd.exe strips the quotes and Codex refuses `DEPTH=1` as a number.
  const named = (name) => /^AGENT_ORCH_[A-Z0-9_]+$/.test(name) && !/TOKEN|SECRET|PASS|KEY|CREDENTIAL|URL/.test(name);
  for (const key of process.platform === "win32" ? [] : Object.keys(env).filter(named).sort()) {
    argv.push("-c", `shell_environment_policy.set.${key}=${JSON.stringify(env[key])}`);
  }
  if (opts.untrusted) {
    argv.push("-c", `projects.${JSON.stringify(safeRealpath(opts.cd))}.trust_level="untrusted"`);
  }
  const skipGit = opts.skipGitRepoCheck || (outsideGit ?? (noEditGit ? !noEditGit.inRepo : isOutsideGitWorkTree(opts.cd, env)));
  if (skipGit) argv.push("--skip-git-repo-check");
  argv.push("-"); // read the prompt from stdin
  return argv;
}

function extractThreadId(event) {
  return (
    event.thread_id ??
    event.threadId ??
    (event.thread && (event.thread.thread_id ?? event.thread.id)) ??
    null
  );
}

function recordEventLine(eventsPath, line) {
  // Append one stdout line to the event log and pull a thread id from it when the
  // line is a JSON event. Non-JSON progress lines (and a newline-less final line)
  // are preserved in events.jsonl regardless; they just carry no thread id.
  appendFileSync(eventsPath, `${line}\n`, "utf8");
  try {
    return extractThreadId(JSON.parse(line));
  } catch {
    return null;
  }
}

function prepareRunDir(opts, brief) {
  const startedAt = new Date().toISOString();
  // Default the run dir to system temp so the repo under review stays pristine —
  // the touched-files report must show only Codex's edits, not relay's artifacts.
  const outDir = opts.outDir || join(tmpdir(), "delegate-relay", `${basename(opts.cd) || "repo"}-${timestamp()}`);
  mkdirSync(outDir, { recursive: true });
  const run = {
    startedAt,
    outDir,
    eventsPath: join(outDir, "events.jsonl"),
    finalPath: join(outDir, "final.txt"),
    briefPath: join(outDir, "brief.txt"),
    stderrPath: join(outDir, "stderr.txt"),
    resultPath: join(outDir, "result.json"),
  };
  writeFileSync(run.briefPath, brief, "utf8");
  writeFileSync(run.eventsPath, "", "utf8");
  writeFileSync(run.stderrPath, "", "utf8");
  return run;
}

function makeResultWriter(opts, version, run, tripwire) {
  // Returns writeResult(extra): merges the per-outcome fields onto the run's
  // standing metadata, persists result.json, and returns the object it just
  // wrote so the caller can hand it straight to printSummary.
  return (extra) => {
    const resuming = Boolean(opts.resumeLast || opts.session);
    const result = {
      schema: "delegate-relay.result.v1",
      lane: opts.lane,
      laneSource: opts.laneSource,
      workdir: opts.cd,
      sandbox: opts.noEdit ? "no-edit" : !resuming || opts.sandboxConfigured ? opts.sandbox : "(Codex config on resume)",
      noEdit: opts.noEdit,
      model: opts.model,
      effort: opts.effort,
      subagentModel: opts.subagentModel,
      subagentEffort: opts.subagentEffort,
      webSearch: opts.webSearch,
      networkAccess: opts.networkAccess,
      ...(opts.allowDomains.length ? { allowedDomains: opts.allowDomains } : {}),
      ...(opts.strictAllowlist || opts.untrusted ? { strictAllowlist: true } : {}),
      ...(opts.scrubEnv ? { scrubEnv: true } : {}),
      ...(opts.untrusted ? { untrusted: true } : {}),
      resumeLast: opts.resumeLast,
      session: opts.session,
      cleanEnv: opts.cleanEnv,
      ignoreUserConfig: opts.ignoreUserConfig,
      keepEnv: opts.keepEnv,
      ...(opts.apiKeyHome ? { billing: "api", apiKeyHome: opts.apiKeyHome } : {}),
      codexVersion: version,
      startedAt: run.startedAt,
      finishedAt: new Date().toISOString(),
      briefPath: run.briefPath,
      eventsPath: run.eventsPath,
      finalPath: existsSync(run.finalPath) ? run.finalPath : null,
      stderrPath: run.stderrPath,
      ...extra,
    };
    if (opts.noEdit && tripwire) {
      const afterStatus = gitTripwireStatus(opts.cd, tripwire.root, tripwire.excludes);
      const afterSnapshot = snapshotNoEdit(tripwire.root, tripwire.excludes);
      result.readOnlyViolation = readOnlyVerdict(tripwire.beforeSnapshot, afterSnapshot, tripwire.beforeStatus, afterStatus);
    }
    // Publish atomically so a polling orchestrator never reads a half-written file
    // (same idiom as claude-delegate's writeJsonAtomic and qoder-delegate).
    const temporary = `${run.resultPath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    renameSync(temporary, run.resultPath);
    return result;
  };
}

function reportUnavailable(writeResult, resultPath) {
  const result = writeResult({ status: "codex_unavailable", exitCode: 127, signal: null, threadId: null, finalMessage: "", touchedFiles: null });
  printSummary(result, resultPath);
  process.stderr.write("relay: `codex` not found on PATH. Install it (npm i -g @openai/codex) and run `codex login`.\n");
  process.exit(127);
}

// ponytail: bound the summary to the final 64 KiB; read stderrPath for longer diagnostics.
// Reading the whole log here can exhaust memory before publishing a failure or forwarding an abort.
function stderrTail(stderrPath) {
  let fd;
  try {
    fd = openSync(stderrPath, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - MAX_STDERR_TAIL_BYTES);
    const readStart = Math.max(0, start - 1);
    const buffer = Buffer.alloc(size - readStart);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, readStart + bytesRead);
      if (count === 0) break;
      bytesRead += count;
    }
    let offset = start - readStart;
    // The preceding byte distinguishes a cut line from a line starting at the window boundary.
    const partialLine = offset > 0 && buffer[0] !== 0x0a;
    while (partialLine && offset < bytesRead && (buffer[offset] & 0xc0) === 0x80) offset += 1;
    const lines = buffer.subarray(offset, bytesRead).toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trimEnd());
    if (partialLine && lines[0]?.trim()) lines[0] = `[truncated; read stderrPath] ${lines[0]}`;
    return lines.filter((line) => line.trim()).slice(-20);
  } catch {
    // A missing or unreadable diagnostic must not prevent the run result from being published.
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function reportVersionFailure(opts, writeResult, run, error, probeTimeoutMs) {
  const timedOut = error?.code === "ETIMEDOUT";
  const stderr = String(error?.stderr || "").trim();
  if (stderr) writeFileSync(run.stderrPath, `${stderr}\n`, "utf8");
  const message = timedOut
    ? `codex --version preflight timed out after ${probeTimeoutMs}ms; Codex was not dispatched`
    : `codex --version preflight failed${Number.isInteger(error?.status) ? ` with exit ${error.status}` : ""}; Codex was not dispatched`;
  const result = writeResult({
    status: timedOut ? "timeout" : "failed",
    exitCode: timedOut ? 124 : Number.isInteger(error?.status) ? error.status : 1,
    signal: null,
    threadId: null,
    finalMessage: "",
    touchedFiles: gitTouchedFiles(opts.cd),
    stderrTail: stderrTail(run.stderrPath),
    error: message,
  });
  printSummary(result, run.resultPath);
  process.stderr.write(`relay: ${message}\n`);
  process.exit(result.exitCode);
}

function spawnShellLaunch(binary, argv, options, useShell) {
  if (!useShell) return spawn(binary, argv, options);
  // Node 24 warns when shell:true is paired with an args array. The args here
  // are already token-validated or quoted for cmd.exe, so serialize them once.
  return spawn([binary, ...argv].join(" "), { ...options, shell: true });
}

function dispatchToCodex(opts, brief, run, writeResult, env, noEditGit = null, outsideGit = null) {
  const argv = buildArgv(opts, run.finalPath, run.outDir, noEditGit, outsideGit, env);
  // shell:true on Windows so the codex.cmd shim resolves (see codexVersion). Safe:
  // the brief is fed via child.stdin below — never argv — and argv holds only
  // sandbox enums, model names (including subagents), pattern-checked efforts
  // and web search modes, the fixed network override, and file paths.
  // detached on POSIX: the child leads a new process group so killChild can fell the whole tree
  const child = spawnShellLaunch("codex", argv, { cwd: opts.cd, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", env }, process.platform === "win32");

  let threadId = null;
  let stdoutBuf = "";

  // Decode across chunk boundaries: a multibyte UTF-8 character split between
  // two data events would otherwise decode as U+FFFD and corrupt the report.
  const stdoutDecoder = new StringDecoder("utf8");

  child.stdout.on("data", (chunk) => {
    stdoutBuf += stdoutDecoder.write(chunk);
    let nl;
    while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line.trim()) continue;
      const tid = recordEventLine(run.eventsPath, line);
      if (tid) threadId = tid;
    }
  });

  child.stderr.on("data", (chunk) => {
    process.stderr.write(chunk); // surface Codex progress live for the orchestrator
    appendFileSync(run.stderrPath, chunk);
  });

  let settled = false;
  let watchdogFired = false;
  let watchdogTimer = null;
  let sigkillTimer = null;
  const timeoutMs = opts.timeout === null ? null : parseDuration(opts.timeout);
  if (timeoutMs !== null) {
    watchdogTimer = setTimeout(() => {
      watchdogFired = true;
      child.once("exit", () => {
        child.stdout.destroy();
        child.stderr.destroy();
      });
      killChild(child);
      sigkillTimer = setTimeout(() => {
        if (!settled) killChild(child, "SIGKILL");
      }, 10_000);
    }, timeoutMs);
  }

  const clearWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (sigkillTimer) clearTimeout(sigkillTimer);
  };

  // The relay's own death must still produce a result: without this, a kill from the
  // orchestrator's side (its command timeout, a stopped task, a closed terminal) writes
  // no result.json and leaves the codex child running or dying mid-edit with nothing
  // recording why. SIGTERM/SIGHUP registration is a no-op on Windows; SIGINT works there.
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(sig, () => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      const finalMessage = existsSync(run.finalPath) ? readFileSync(run.finalPath, "utf8").trim() : "";
      const abortedFields = {
        status: "aborted",
        exitCode: 128 + (constants.signals[sig] || 15),
        signal: sig,
        threadId,
        finalMessage,
        touchedFiles: gitTouchedFiles(opts.cd),
        stderrTail: stderrTail(run.stderrPath),
        error: `the relay was killed by ${sig}; codex was terminated with it — inspect the working tree before re-dispatching`,
      };
      const result = writeResult(abortedFields);
      printSummary(result, run.resultPath);
      killChild(child);
      setTimeout(() => {
        killChild(child, "SIGKILL");
        // the child may flush files during the grace window; refresh the snapshot so the
        // artifact matches the tree the orchestrator will actually find
        writeResult({ ...abortedFields, touchedFiles: gitTouchedFiles(opts.cd) });
        process.exit(result.exitCode);
      }, 2000);
    });
  }

  // A grandchild that outlives codex and inherited the pipes keeps stdout/stderr open, so
  // "close" never fires and the relay waits forever, writing no result. Once codex itself is
  // gone the pipes hold nothing we still need — finalMessage is read from the -o file, and the
  // stderr log is appended synchronously as it arrives — so drop them after a short drain
  // grace and let "close" run. This is the normal-exit twin of the stream teardown the
  // watchdog already does on the timeout path.
  child.once("exit", () => {
    // The implementer already exited. Leaving the watchdog armed lets a drain that
    // overlaps the remaining budget fire, set watchdogFired, and report timeout.
    if (!watchdogFired) clearWatchdog();
    const drain = setTimeout(() => {
      if (settled) return;
      child.stdout.destroy();
      child.stderr.destroy();
    }, 500);
    if (typeof drain.unref === "function") drain.unref();
  });

  child.on("error", (err) => {
    if (settled) return;
    settled = true;
    clearWatchdog();
    const result = writeResult({ status: "failed", exitCode: 1, signal: null, threadId, finalMessage: "", touchedFiles: gitTouchedFiles(opts.cd), error: String(err && err.message ? err.message : err) });
    printSummary(result, run.resultPath);
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    if (settled) return;
    settled = true;
    clearWatchdog();
    // a descendant that ignored SIGTERM must not outlive the timeout report: once the
    // parent is down, sweep the group (no-op where taskkill already felled the tree)
    if (watchdogFired) killChild(child, "SIGKILL");
    if (stdoutBuf.trim()) {
      const tid = recordEventLine(run.eventsPath, stdoutBuf);
      if (tid) threadId = tid;
    }
    const finalMessage = existsSync(run.finalPath) ? readFileSync(run.finalPath, "utf8").trim() : "";
    // A timed-out run is never a success even if codex handles SIGTERM by exiting 0 -
    // orchestrators key off status and the relay exit code.
    const succeeded = code === 0 && !watchdogFired;
    const mapped = code ?? (constants.signals[signal] ? 128 + constants.signals[signal] : 1);
    const result = writeResult({
      status: succeeded ? "completed" : watchdogFired ? "timeout" : "failed",
      exitCode: succeeded ? 0 : mapped === 0 ? 1 : mapped,
      signal: signal ?? null,
      threadId,
      finalMessage,
      touchedFiles: gitTouchedFiles(opts.cd),
      ...(succeeded ? {} : { stderrTail: stderrTail(run.stderrPath) }),
      ...(watchdogFired ? { error: `codex did not finish within --timeout ${opts.timeout}; killed by the relay watchdog` } : {}),
    });
    printSummary(result, run.resultPath);
    process.exit(result.exitCode);
  });

  // If the child failed to launch, writing to its stdin can emit a stray 'error'
  // on the pipe; the 'error' handler above owns that outcome, so swallow it here.
  child.stdin.on("error", () => {});
  child.stdin.write(brief);
  child.stdin.end();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const brief = readBrief(opts);
  if (!brief.trim()) fail("empty brief (pass --brief <file> or pipe the brief on stdin)");

  // Probe git using the effective child environment so --clean-env matches what Codex sees.
  const env = codexEnv(opts);
  // Validate --no-edit git checkout boundary before preparing artifacts or launching Codex.
  const noEditGit = opts.noEdit ? gitCheckoutPaths(opts.cd, env) : null;
  const outsideGit = noEditGit ? !noEditGit.inRepo : isOutsideGitWorkTree(opts.cd, env);

  // Prepare the run dir before probing, so a preflight that times out or fails still has
  // somewhere to publish result.json rather than exiting silently.
  const run = prepareRunDir(opts, brief);
  let tripwire = null;
  if (opts.noEdit) {
    const { root } = noEditGit;
    const artifacts = [run.briefPath, run.eventsPath, run.finalPath, run.stderrPath, run.resultPath, `${run.resultPath}.${process.pid}.tmp`];
    const excludes = gitTripwireExcludes(root, artifacts);
    tripwire = {
      root,
      excludes,
      beforeStatus: gitTripwireStatus(opts.cd, root, excludes),
      beforeSnapshot: snapshotNoEdit(root, excludes),
    };
  }
  const probeTimeoutMs = versionProbeTimeout(opts);
  const probe = codexVersion(probeTimeoutMs, env);
  const writeResult = makeResultWriter(opts, probe.version, run, tripwire);

  if (!probe.version && !probe.error) {
    reportUnavailable(writeResult, run.resultPath);
    return;
  }
  if (probe.error) {
    reportVersionFailure(opts, writeResult, run, probe.error, probeTimeoutMs);
    return;
  }

  dispatchToCodex(opts, brief, run, writeResult, env, noEditGit, outsideGit);
}

function printSummary(result, resultPath) {
  const lines = [];
  lines.push("");
  lines.push(`relay: ${result.status} (exit ${result.exitCode}${result.signal ? `, killed by ${result.signal}` : ""})  ·  codex ${result.codexVersion ?? "?"}`);
  if (result.signal === "SIGKILL" && result.status === "failed") lines.push("hint: the host killed the process (commonly the OOM killer or a supervisor timeout) — this is not a codex error; check host memory and re-dispatch, or split the task into smaller briefs.");
  if (result.signal === "SIGTERM" && result.status === "failed") lines.push("hint: something outside the relay terminated codex (a supervisor, the session ending, or a manual kill) — when the relay itself does the killing it reports status \"timeout\" or \"aborted\" instead; inspect the working tree before re-dispatching.");
  if (result.resumeLast) lines.push("mode: resumed most recent session");
  if (result.session) lines.push(`mode: resumed session ${result.session}`);
  if (result.billing === "api") lines.push(`billing: API key from ${result.apiKeyHome}`);
  if (result.threadId) lines.push(`thread id (resume with: --session ${result.threadId}): ${result.threadId}`);
  if (result.readOnlyViolation === true) {
    lines.push("warning: a git-visible change was detected during this --no-edit run; inspect the working tree immediately.");
  } else if (result.readOnlyViolation === null) {
    lines.push("warning: this --no-edit tripwire had incomplete coverage; inspect the working tree directly.");
  }
  const touched = result.touchedFiles;
  if (touched === null) {
    lines.push("touched files: git unavailable — inspect the working tree directly");
  } else {
    lines.push(`touched files: ${touched.length}`);
    for (const file of touched.slice(0, 40)) lines.push(`  ${file}`);
    if (touched.length > 40) lines.push(`  … and ${touched.length - 40} more`);
  }
  if (result.stderrTail && result.stderrTail.length) {
    lines.push("last stderr:");
    for (const line of result.stderrTail.slice(-8)) lines.push(`  ${line}`);
  }
  lines.push("");
  lines.push("--- codex final report ---");
  lines.push(result.finalMessage || "(no final message captured)");
  lines.push("--- end report ---");
  lines.push("");
  lines.push(`result: ${resultPath}`);
  lines.push("relay does not commit. Review the diff, re-run the project gates yourself, then commit from the orchestrator.");
  process.stdout.write(`${lines.join("\n")}\n`);
}

main();
