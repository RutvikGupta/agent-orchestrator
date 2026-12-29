#!/usr/bin/env node
/**
 * delegate-skills · claude-delegate · relay.mjs
 *
 * Dispatch a self-contained brief to a separate Claude Code CLI process
 * (`claude -p`), capture the structured stream, and write a stable result the
 * orchestrator can review.
 *
 * Trust posture: this relay makes no network calls of its own, reads or writes
 * no credentials (except when --api-key-home is passed, where it validates
 * <dir>/api-key and registers api-key-helper.mjs as Claude's apiKeyHelper via
 * profile.json so the key never enters argv, the child environment, logs, or
 * state files), sends no telemetry, and has no dependencies (Node built-ins
 * only). It launches `claude` and uses `git status --porcelain`; on Windows it
 * may also use cmd.exe for an npm .cmd shim and taskkill to terminate a process
 * tree. Claude authenticates and makes its own network calls exactly as it does
 * at the terminal.
 *
 * The relay never commits. Its write-capable profiles use string rules to deny
 * common direct forms of `git commit`, `git push`, nested `claude`, and node
 * commands invoking either delegate's `relay.mjs`. Aliases, scripts, and wrappers can
 * bypass those speed bumps; the brief's no-commit instruction and orchestrator
 * review remain the boundary. The orchestrator re-runs the project gates and
 * lands the work.
 *
 * Normal runs use Claude's `acceptEdits` permission mode with an explicit tool
 * surface (Read, Glob, Grep, Edit, Write, and the platform shell). On macOS,
 * Linux, and WSL2, an inline settings file requires Claude's shell sandbox,
 * disables its unsandboxed escape hatch, and auto-approves commands that stay
 * sandboxed so non-interactive gates can run. That sandbox covers shell
 * processes and their children only; merged local or managed settings can
 * affect its effective boundary, and it is not a universal boundary around
 * Claude Code. Native Windows has no Claude shell sandbox, so the relay
 * pre-approves PowerShell there and documents that it is not OS-isolated.
 *
 * `--read-only` uses plan mode and exposes only Read, Glob, and Grep: no edit,
 * write, shell, MCP, skill, command, or Agent tool. The relay also compares git
 * porcelain before and after, and also fingerprints working-tree and index state for paths
 * that were already dirty, and emits `readOnlyViolation`. This is a tripwire,
 * not an OS boundary: it reports detected Git-visible changes, it does not prevent them. It is
 * three-valued - `null` means coverage was incomplete (git unavailable, a
 * submodule, an unreadable path), never "nothing happened". Git-ignored paths
 * are outside it.
 *
 * Every profile disables configured MCP discovery and Claude.ai connectors,
 * loads only the optional web server on networked runs, and disables skills and commands for the child while
 * preserving normal authentication, CLAUDE.md discovery, hooks, and the rest of
 * the inherited environment. Hooks are outside the tool restriction and can
 * mutate a read-only run; readOnlyViolation is the tripwire. When nested under
 * Claude Code, the child environment removes only CLAUDECODE;
 * CLAUDE_CODE_CHILD_SESSION and credential variables are preserved. The same
 * environment is used for version preflight.
 *
 * Usage:
 *   node relay.mjs --brief <file> [options]
 *   cat brief.txt | node relay.mjs [options]
 *
 * Options:
 *   --brief <file>                    Brief path. Omit to read the brief from stdin.
 *   --cd <dir>                        Child cwd (default: current directory).
 *   --lane <name>           Fleet lane from delegate-setup config (dials apply; explicit flags win).
 *   --out-dir <dir>                   Artifact directory (default: system temp).
 *   --timeout <dur>                   Relay watchdog; off by default. Use h/m/s,
 *                                     such as 30m, 90s, or 1h30m.
 *   --model <name>                    Claude model alias or full name.
 *   --effort <level>                  low | medium | high | xhigh | max | ultracode
 *   --max-turns <n>                   Positive agentic-turn limit.
 *   --max-budget-usd <amount>         Positive decimal spend limit.
 *   --autocompact <auto|tokens>       Set Claude's auto-compact window.
 *                                     Requires claude 2.1.221 or newer.
 *   --resume-last                     Map to Claude's --continue.
 *   --session <id>                    Map to Claude's --resume <id>.
 *                                     Mutually exclusive with --resume-last.
 *   --read-only                       Plan mode with Read, Glob, and Grep only.
 *   --auto                            Opt into Claude's auto permission mode with
 *                                     `--permission-prompts none`, `autoMode.classifyAllShell: true`,
 *                                     `permissions.denyInsteadOfPrompting: true`, no pre-approved
 *                                     bare shell tool, and no `$HOME` in `--add-dir`. Mutually
 *                                     exclusive with `--read-only` and `--dangerously-skip-permissions`.
 *   --auto-allow <rule>               Add a narrow prose exception to `autoMode.allow` alongside
 *                                     `"$defaults"` for this run only (repeatable; requires `--auto`).
 *   --dangerously-skip-permissions    Opt into Claude's bypassPermissions mode.
 *                                     Mutually exclusive with --read-only and --auto.
 *   --allow-domain <host>             Let sandboxed shell commands reach <host>
 *                                     (repeatable; "*.example.com" allowed, and "*"
 *                                     allows every host). The shell sandbox denies
 *                                     every host not listed.
 *   --strict-allowlist                Set sandbox.network.strictAllowlist: true so only
 *                                     listed --allow-domain hosts are allowed (forbids "*").
 *   --deny-env <name>                 Add { name, mode: "deny" } to sandbox.credentials.envVars
 *                                     so sandboxed shell commands cannot read <name> (repeatable).
 *   --deny-write <path>               Add <path> to sandbox.filesystem.denyWrite (repeatable).
 *   --untrusted                       Untrusted-repo isolation: passes --setting-sources user
 *                                     (skips repo .claude/settings*.json and hooks) and enables
 *                                     strict allowlist when sandboxed.
 *   --stop-hook <command>             Register a per-run Stop hook command in profile.json
 *                                     (requires --no-sandbox; forbidden under --untrusted).
 *   --allow-go-tls                    macOS: let Go tools (gh, gcloud, terraform)
 *                                     verify TLS certificates in the sandbox
 *                                     (sandbox.enableWeakerNetworkIsolation).
 *   --deny <rule>                     Extra permission deny rule, such as
 *                                     "Bash(gh pr merge *)" (repeatable).
 *   --allow-write <dir>               Let sandboxed shell commands write <dir>, an
 *                                     absolute path outside --cd (repeatable), such
 *                                     as a worktree's shared git directory.
 *   --allow-publish                   Drop the git commit and git push deny rules,
 *                                     for a session that must land its own work.
 *                                     Add --deny rules for anything still off limits.
 *   --confine                         Keep file tools inside the working directory.
 *   --no-sandbox                      Run shell commands outside Claude's shell
 *                                     sandbox, with full user access, and pre-approve
 *                                     the shell tool; deny rules still apply. Not
 *                                     with --read-only (no shell there).
 *   --no-edit                         Keep the shell (unlike --read-only), arm the
 *                                     git tripwire, and report readOnlyViolation on
 *                                     checkout changes. Pair with --deny rules to
 *                                     block file-edit tools on the checkout. Not with
 *                                     --read-only.
 *   --api-key-home <dir>              Bill this run to the API key stored in <dir>/api-key
 *                                     via Claude's apiKeyHelper setting in profile.json
 *                                     (never passed in argv or the child environment).
 *                                     Refused with --untrusted or if others can read the file.
 *   --allow-account-switch            Pass --allow-account-switch to claude -p when resuming
 *                                     (claude 2.1.341+). Passed automatically when resuming
 *                                     with --api-key-home.
 *   -h, --help                        Show this help.
 *
 * Claude is always launched with:
 *   -p --output-format stream-json --verbose
 * The brief is sent through stdin, never argv. `--bg` and `--bare` are not used.
 *
 * Artifacts:
 *   brief.txt       exact brief sent on stdin
 *   events.jsonl    raw Claude stdout stream
 *   final.txt       final result event's text
 *   stderr.txt      complete Claude stderr
 *   profile.json    inspectable per-run settings passed with --settings
 *   result.json     delegate-relay.result.v1
 *
 * Exit codes: usage errors exit 2 before result.json; a missing `claude` exits
 * 127 with status "claude_unavailable"; otherwise the exit mirrors Claude, with
 * a forced non-zero code for timeout or a terminal error result. Once the brief
 * and artifact directory validate, result.json is written for completed,
 * failed, timeout, aborted, and claude_unavailable outcomes.
 *
 * Native Windows launch behavior supports a directly spawned claude.exe and an
 * npm claude.cmd shim through cmd.exe with strictly serialized arguments. The
 * claude.cmd path has a recorded native-Windows run; a directly spawned
 * claude.exe remains pending native-Windows verification.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  lstatSync,
  readlinkSync,
  openSync,
  readSync,
  closeSync,
  realpathSync,
} from "node:fs";
import {basename, delimiter, join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { TextDecoder } from "node:util";

const MAX_BUFFERED_CHARS = 1_048_576;

const SCHEMA = "delegate-relay.result.v1";
const MAX_BRIEF_BYTES = 10_000_000;
const MAX_TIMER_MS = 2_147_483_647;
const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max", "ultracode"]);
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@\/\[\]-]*$/;
const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const IMPLEMENTER_KEY = "claude";

function makeEventScanner(onObject) {
  let buf = "";
  let index = 0;
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  return (chunk) => {
    if (!chunk) return;
    buf += chunk;
    for (;;) {
      while (index < buf.length) {
        const ch = buf[index];
        // Only track strings inside an object (depth > 0). At depth 0 we are
        // skipping a junk prefix, and an unmatched `"` there must not swallow the
        // real `{...}` that follows in the same chunk.
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
        } else if (ch === '"') {
          if (depth > 0) inString = true;
        } else if (ch === "{") {
          if (depth === 0) start = index;
          depth += 1;
        } else if (ch === "}") {
          if (depth > 0) {
            depth -= 1;
            if (depth === 0 && start !== -1) {
              const slice = buf.slice(start, index + 1);
              try { onObject(JSON.parse(slice)); } catch { /* skip malformed */ }
              start = -1;
            }
          }
        }
        index += 1;
      }
      if (depth === 0 || start === -1 || buf.length - start <= MAX_BUFFERED_CHARS) break;
      // A complete object may exceed the retained-input cap within this chunk.
      // Drop only an oversized partial, then rescan its suffix so a later
      // concatenated event is not lost.
      buf = buf.slice(start + MAX_BUFFERED_CHARS);
      index = 0;
      start = -1;
      depth = 0;
      inString = false;
      escaped = false;
    }
    if (depth > 0 && start !== -1) {
      if (start > 0) {
        buf = buf.slice(start);
        index -= start;
        start = 0;
      }
    } else {
      buf = "";
      index = 0;
      start = -1;
    }
  };
}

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
    if (field === "autonomy" && (flagged.has("autonomy") || flagged.has("sandbox") || flagged.has("readOnly"))) continue;
    if (field === "agent" && (flagged.has("agent") || flagged.has("readOnly"))) continue;
    if (field === "sandbox" && (flagged.has("sandbox") || flagged.has("readOnly"))) continue;
    if (field === "permissionMode" && (flagged.has("permissionMode") || flagged.has("readOnly"))) continue;
    if (field === "planOnly" && (flagged.has("planOnly") || flagged.has("readOnly"))) continue;
    if (
      field === "readOnly" &&
      (flagged.has("readOnly") || flagged.has("dangerouslySkipPermissions") || flagged.has("auto"))
    ) {
      continue;
    }
    if (
      field === "auto" &&
      (flagged.has("auto") || flagged.has("readOnly") || flagged.has("dangerouslySkipPermissions"))
    ) {
      continue;
    }
    if (field === "force" && flagged.has("force")) continue;
    opts[field] = value;
  }
}

function fail(message, code = 2) {
  process.stderr.write(`relay: ${message}\n`);
  process.exit(code);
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

function parseArgs(argv) {
  const flagged = new Set();
  const opts = {
    lane: null,
    laneSource: null,
    brief: null,
    cd: null,
    outDir: null,
    timeout: null,
    model: null,
    effort: null,
    maxTurns: null,
    maxBudgetUsd: null,
    autocompact: null,
    resumeLast: false,
    session: null,
    readOnly: false,
    auto: false,
    autoAllow: [],
    dangerouslySkipPermissions: false,
    allowDomains: [],
    strictAllowlist: false,
    denyEnv: [],
    denyWrite: [],
    untrusted: false,
    stopHook: null,
    allowGoTls: false,
    extraDeny: [],
    allowWrite: [],
    allowPublish: false,
    noSandbox: false,
    noEdit: false,
    confine: false,
    apiKeyHome: null,
    allowAccountSwitch: false,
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
      case "--out-dir":
        if (opts.outDir) fail("duplicate --out-dir");
        opts.outDir = resolve(next());
        break;
      case "--timeout": opts.timeout = next(); flagged.add("timeout"); break;
      case "--model": opts.model = next(); flagged.add("model"); break;
      case "--effort": opts.effort = next(); flagged.add("effort"); break;
      case "--max-turns": opts.maxTurns = next(); break;
      case "--max-budget-usd": opts.maxBudgetUsd = next(); break;
      case "--autocompact": opts.autocompact = next(); break;
      case "--resume-last": opts.resumeLast = true; break;
      case "--session": opts.session = next(); break;
      case "--read-only": opts.readOnly = true; flagged.add("readOnly"); break;
      case "--auto": opts.auto = true; flagged.add("auto"); break;
      case "--auto-allow": opts.autoAllow.push(next()); break;
      case "--dangerously-skip-permissions":
        opts.dangerouslySkipPermissions = true;
        flagged.add("dangerouslySkipPermissions");
        break;
      case "--allow-domain": opts.allowDomains.push(next()); break;
      case "--strict-allowlist": opts.strictAllowlist = true; break;
      case "--deny-env": opts.denyEnv.push(next()); break;
      case "--deny-write": opts.denyWrite.push(next()); break;
      case "--untrusted": opts.untrusted = true; break;
      case "--stop-hook": opts.stopHook = next(); break;
      case "--allow-go-tls": opts.allowGoTls = true; break;
      case "--deny": opts.extraDeny.push(next()); break;
      case "--allow-write": opts.allowWrite.push(resolve(next())); break;
      case "--allow-publish": opts.allowPublish = true; break;
      case "--confine": opts.confine = true; break;
      case "--no-sandbox": opts.noSandbox = true; break;
      case "--no-edit": opts.noEdit = true; flagged.add("noEdit"); break;
      case "--api-key-home":
        if (opts.apiKeyHome) fail("duplicate --api-key-home");
        opts.apiKeyHome = resolve(next());
        break;
      case "--allow-account-switch": opts.allowAccountSwitch = true; break;
      default:
        fail(`unknown option: ${arg}`);
    }
  }
  opts.cd ??= process.cwd();
  applyFleetLane(opts, flagged);

  if (opts.resumeLast && opts.session) {
    fail("--resume-last and --session are mutually exclusive; pass only one");
  }
  if (opts.noEdit && process.platform === "win32") {
    fail("--no-edit is not supported on Windows yet");
  }
  if (opts.readOnly && opts.noEdit) {
    fail("--read-only and --no-edit are mutually exclusive");
  }
  if (opts.readOnly && opts.dangerouslySkipPermissions) {
    fail("--read-only and --dangerously-skip-permissions are mutually exclusive");
  }
  if (opts.auto && opts.readOnly) {
    fail("--auto and --read-only are mutually exclusive; --read-only stays in plan mode");
  }
  if (opts.auto && opts.dangerouslySkipPermissions) {
    fail("--auto and --dangerously-skip-permissions are mutually exclusive");
  }
  if (opts.autoAllow.length && !opts.auto) {
    fail("--auto-allow requires --auto");
  }
  for (const rule of opts.autoAllow) {
    if (!String(rule).trim()) fail("--auto-allow requires a non-empty rule");
  }
  if (opts.readOnly && (opts.allowDomains.length || opts.strictAllowlist || opts.denyEnv.length || opts.denyWrite.length || opts.allowGoTls || opts.allowWrite.length || opts.allowPublish || opts.noSandbox || opts.stopHook !== null)) {
    fail("--allow-domain, --strict-allowlist, --deny-env, --deny-write, --allow-go-tls, --allow-write, --allow-publish, --no-sandbox, and --stop-hook configure the shell or hooks; --read-only has no shell");
  }
  if (opts.noSandbox && (opts.strictAllowlist || opts.untrusted || opts.denyEnv.length || opts.denyWrite.length)) {
    fail("--strict-allowlist, --untrusted, --deny-env, and --deny-write require the shell sandbox (cannot be combined with --no-sandbox)");
  }
  if (opts.untrusted && opts.dangerouslySkipPermissions) {
    fail("--untrusted and --dangerously-skip-permissions are mutually exclusive");
  }
  if (opts.untrusted && opts.allowPublish) {
    fail("--untrusted cannot be combined with --allow-publish");
  }
  if (opts.untrusted && opts.allowWrite.length) {
    fail("--untrusted cannot be combined with --allow-write");
  }
  if (opts.apiKeyHome && opts.untrusted) {
    fail("--api-key-home cannot be combined with --untrusted");
  }
  if (opts.noEdit && opts.allowPublish) {
    fail("--no-edit cannot be combined with --allow-publish");
  }
  if ((opts.untrusted || opts.strictAllowlist) && opts.allowGoTls) {
    fail("--allow-go-tls cannot be combined with --strict-allowlist or --untrusted");
  }
  if (opts.stopHook !== null) {
    if (!String(opts.stopHook).trim()) fail("--stop-hook requires a non-empty command");
    if (!opts.noSandbox || opts.untrusted) {
      fail("--stop-hook cannot be combined with the shell sandbox or --untrusted: Claude Stop hooks run outside the sandbox");
    }
  }
  for (const host of opts.allowDomains) {
    if (host !== "*" && !/^(\*\.)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(host)) fail(`--allow-domain "${host}" is not a host name or "*"`);
    if (host === "*" && (opts.strictAllowlist || opts.untrusted)) fail('--allow-domain "*" cannot be combined with --strict-allowlist or --untrusted');
  }
  for (const name of opts.denyEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`--deny-env "${name}" is not a valid environment variable name`);
  }
  for (const rule of opts.extraDeny) {
    if (!/^[A-Za-z][A-Za-z0-9_]*(\(.+\))?$/.test(rule)) fail(`--deny "${rule}" is not a permission rule such as Bash(gh pr merge *)`);
  }
  if (opts.timeout !== null && parseDuration(opts.timeout) === null) {
    fail(`--timeout "${opts.timeout}" is invalid or too long; use a positive h/m/s duration no longer than about 24 days`);
  }
  if (opts.model !== null && !SAFE_MODEL.test(opts.model)) {
    fail("--model contains unsupported characters (allowed: letters, digits, . _ : @ / [ ] -)");
  }
  if (opts.session !== null && !SAFE_SESSION.test(opts.session)) {
    fail("--session contains unsupported characters (allowed: letters, digits, . _ : -)");
  }
  if (opts.effort !== null && !EFFORT_LEVELS.has(opts.effort)) {
    fail(`invalid --effort "${opts.effort}" (expected: ${[...EFFORT_LEVELS].join(", ")})`);
  }
  if (opts.maxTurns !== null) {
    const turns = Number(opts.maxTurns);
    if (!/^[1-9]\d*$/.test(opts.maxTurns) || !Number.isSafeInteger(turns)) {
      fail("--max-turns must be a positive safe integer");
    }
  }
  if (opts.maxBudgetUsd !== null) {
    const budget = Number(opts.maxBudgetUsd);
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(opts.maxBudgetUsd) || !Number.isFinite(budget) || budget <= 0) {
      fail("--max-budget-usd must be a positive decimal number");
    }
  }
  if (opts.autocompact !== null && !/^(?:auto|[1-9]\d*[km]?)$/i.test(opts.autocompact)) {
    fail('--autocompact must be "auto" or a positive integer optionally followed by k or m');
  }
  try {
    if (!statSync(opts.cd).isDirectory()) fail(`--cd is not a directory: ${opts.cd}`);
  } catch {
    fail(`--cd directory not found: ${opts.cd}`);
  }
  if (opts.outDir && existsSync(opts.outDir)) {
    try {
      if (!statSync(opts.outDir).isDirectory()) fail(`--out-dir is not a directory: ${opts.outDir}`);
    } catch {
      fail(`cannot inspect --out-dir: ${opts.outDir}`);
    }
  }
  return opts;
}

function headerComment() {
  const src = readFileSync(new URL(import.meta.url), "utf8");
  const match = src.match(/\/\*\*([\s\S]*?)\*\//);
  if (!match) return "relay.mjs — dispatch a brief to a separate claude -p session\n";
  return `${match[1].replace(/^\s*\* ?/gm, "").trim()}\n`;
}

function readBrief(opts) {
  if (opts.brief) {
    if (!existsSync(opts.brief)) fail(`brief file not found: ${opts.brief}`);
    try {
      return readFileSync(opts.brief, "utf8");
    } catch (error) {
      fail(`cannot read brief file: ${error && error.message ? error.message : String(error)}`);
    }
  }
  if (process.stdin.isTTY) {
    fail("no --brief given and stdin is a TTY; pass --brief <file> or pipe the brief on stdin");
  }
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function childEnvironment(opts) {
  const env = { ...process.env };
  const drop = opts?.apiKeyHome
    ? new Set(["CLAUDECODE", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"])
    : new Set(["CLAUDECODE"]);
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      if (drop.has(key.toUpperCase())) delete env[key];
    }
  } else {
    for (const key of drop) delete env[key];
  }
  return env;
}

// Validate `<home>/api-key` before preparing artifacts or launching Claude. Refuses symlinks,
// non-regular files, and files readable by group or others on POSIX. Never returns or prints the key.
function validateApiKeyHome(home) {
  const file = join(home, "api-key");
  const setup = `printenv ANTHROPIC_API_KEY | (umask 077 && mkdir -p ${home} && chmod 700 ${home} && cat > ${file} && chmod 600 ${file})`;
  let fd;
  try {
    const lst = lstatSync(file);
    if (!lst.isFile()) fail(`--api-key-home ${home}: ${file} must be a regular file (not a symlink or directory)`);
    if (process.platform !== "win32" && (lst.mode & 0o077) !== 0) {
      fail(`--api-key-home ${home}: refusing ${file} (mode 0${(lst.mode & 0o777).toString(8)}) because others can read it; run: chmod 600 ${file}`);
    }
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const st = fstatSync(fd);
    if (!st.isFile()) fail(`--api-key-home ${home}: ${file} must be a regular file`);
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      fail(`--api-key-home ${home}: refusing ${file} (mode 0${(st.mode & 0o777).toString(8)}) because others can read it; run: chmod 600 ${file}`);
    }
    if (st.size === 0 || st.size > 16384) {
      fail(`--api-key-home ${home} holds no valid API key (${file}); set up: ${setup}`);
    }
    const key = readFileSync(fd, "utf8").trim();
    if (!/^[\x21-\x7e]{1,16384}$/.test(key)) {
      fail(`--api-key-home ${home} holds no valid API key (${file}); set up: ${setup}`);
    }
  } catch (error) {
    if (error?.code === "ENOENT") fail(`--api-key-home ${home} holds no API key (${file}); set up: ${setup}`);
    fail(`--api-key-home ${home}: cannot read ${file} (${error?.code || "error"})`);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function apiKeyHelperCommand(apiKeyHome) {
  const helper = fileURLToPath(new URL("./api-key-helper.mjs", import.meta.url));
  if (process.platform === "win32") {
    return [process.execPath, helper, apiKeyHome].map(quoteCmdArgument).join(" ");
  }
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  return `${quote(process.execPath)} ${quote(helper)} ${quote(apiKeyHome)}`;
}

function apiKeyFilePaths(apiKeyHome) {
  const file = join(apiKeyHome, "api-key");
  const out = [file];
  try {
    const real = join(realpathSync(apiKeyHome), "api-key");
    if (real !== file) out.push(real);
  } catch {}
  return out;
}

function supportsAllowAccountSwitch(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)\b/.exec(String(version || "").trim());
  if (!m) return false;
  const [major, minor, patch] = m.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 341)));
}

function environmentValue(env, name) {
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  if (process.platform !== "win32") return undefined;
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key ? env[key] : undefined;
}

function resolveClaudeLauncher(env, cwd) {
  const pathValue = environmentValue(env, "PATH");
  if (!pathValue) return null;
  const pathEntries = pathValue.split(delimiter).map((entry) => entry.replace(/^"(.*)"$/, "$1"));

  if (process.platform === "win32") {
    const pathExt = (environmentValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    for (const entry of pathEntries) {
      const directory = resolve(cwd, entry || ".");
      for (const extension of pathExt) {
        const candidate = join(directory, `claude${extension}`);
        try {
          if (!statSync(candidate).isFile()) continue;
          const kind = extension === ".cmd" || extension === ".bat" ? "cmd" : "direct";
          return { path: candidate, kind };
        } catch {
          // Keep searching PATH.
        }
      }
    }
    return null;
  }

  for (const entry of pathEntries) {
    const candidate = join(resolve(cwd, entry || "."), "claude");
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return { path: candidate, kind: "direct" };
    } catch {
      // Keep searching PATH.
    }
  }
  return null;
}

function quoteCmdArgument(value) {
  // cmd expands %VAR% even inside quotes, and embedded quotes/newlines can break
  // the /c command boundary. Reject those rare path characters instead of
  // pretending an npm .cmd launch is safe. All user-selectable token values are
  // independently restricted by parseArgs.
  if (/[\0\r\n"%!]/.test(value)) {
    throw new Error("the npm claude.cmd launch cannot safely serialize an argument containing %, !, a quote, or a newline; use the native claude.exe or a safe artifact path");
  }
  return `"${value}"`;
}

function launchSpec(launcher, argv, env) {
  if (launcher.kind === "direct") {
    return { command: launcher.path, argv, windowsVerbatimArguments: false };
  }
  const commandLine = [launcher.path, ...argv].map(quoteCmdArgument).join(" ");
  const commandProcessor = environmentValue(env, "COMSPEC") || "cmd.exe";
  return {
    command: commandProcessor,
    argv: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`],
    // The final argv element is an intentionally serialized cmd /c program.
    // Letting libuv quote it again would change cmd's nested-quote boundary.
    windowsVerbatimArguments: true,
  };
}

function preflightVersion(launcher, env, cwd) {
  try {
    const spec = launchSpec(launcher, ["--version"], env);
    const probe = spawnSync(spec.command, spec.argv, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    if (probe.error && probe.error.code === "ENOENT") return null;
    if (probe.status !== 0) return "unknown";
    return String(probe.stdout || "").trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function shellTool() {
  return process.platform === "win32" ? "PowerShell" : "Bash";
}

function selectedPermissionMode(opts) {
  if (opts.readOnly) return "plan";
  if (opts.dangerouslySkipPermissions) return "bypassPermissions";
  if (opts.auto) return "auto";
  return "acceptEdits";
}

function toolSurface(opts) {
  if (opts.readOnly) return "Read,Glob,Grep";
  return `Read,Glob,Grep,Edit,Write,${shellTool()}`;
}

const CREDENTIAL_PATHS = [
  "~/.ssh/**", "~/.aws/**", "~/.config/gcloud/**", "~/.docker/config.json",
  "~/.netrc", "~/.git-credentials", "~/.claude/.credentials*", "~/.codex/auth.json",
  "~/.local/state/agent-orchestrator/dashboard-token",
  "~/.config/gh/**", "~/.config/graphite/**", "~/.config/github-copilot/**",
  "~/.boto", "~/.kube/**", "~/.fly/**", "~/.gnupg/**", "~/.npmrc", "~/.claude.json",
];

function fileDirectories(opts) {
  if (opts.confine || (!opts.noSandbox && !opts.readOnly)) return [];
  const base = opts.auto ? [process.env.TMPDIR] : [homedir(), process.env.TMPDIR];
  return [...new Set([...base, ...(opts.noEdit && opts.outDir ? [opts.outDir] : [])])]
    .filter((dir) => dir && existsSync(dir));
}

// --allowedTools preapproves calls but does not restrict other MCP tools.
// A blocking hook checks the full name even when user settings allow a server.
function mcpGuard(allowed) {
  const names = allowed.map(name => `'${name}'`).join(",");
  // Claude blocks only on exit 2, including when Node cannot start or parse the input.
  const node = `'${process.execPath.replaceAll("'", "'\\''")}'`;
  const command = `${node} -e "const {tool_name}=JSON.parse(require('node:fs').readFileSync(0,'utf8')); if (![${names}].includes(tool_name)) { console.error('MCP tool denied by relay policy'); process.exit(2) }" || exit 2`;
  return { PreToolUse: [{ matcher: "^mcp__", hooks: [{ type: "command", command }] }] };
}

function inboxHooks() {
  if (!process.env.AGENT_ORCH_RUN || !process.env.AGENT_ORCH_TASK) return null;
  const quote = (value) => (process.platform === "win32"
    ? `"${value.replaceAll('"', '\\"')}"`
    : `'${value.replaceAll("'", "'\\''")}'`);
  if (process.platform !== "win32") {
    const sh = process.env.AGENT_ORCH_INBOX_HOOK?.endsWith(".sh")
      ? process.env.AGENT_ORCH_INBOX_HOOK
      : fileURLToPath(new URL("../../../integrations/claude/hooks/orch-inbox.sh", import.meta.url));
    if (sh && existsSync(sh)) {
      const base = `AGENT_ORCH_NODE=${quote(process.execPath)} bash ${quote(sh)}`;
      const entry = (suffix = "") => [{ matcher: "*", hooks: [{ type: "command", command: `${base}${suffix}`, timeout: 10 }] }];
      return { PostToolUse: entry(), PostToolUseFailure: entry(" PostToolUseFailure") };
    }
  }
  const candidate = process.env.AGENT_ORCH_INBOX_HOOK
    || fileURLToPath(new URL("../../agent-orchestrator/scripts/hooks/orch-inbox.mjs", import.meta.url));
  if (!candidate || !existsSync(candidate)) return null;
  const base = `${quote(process.execPath)} ${quote(candidate)}`;
  const entry = (suffix = "") => [{ matcher: "*", hooks: [{ type: "command", command: `${base}${suffix}`, timeout: 10 }] }];
  return { PostToolUse: entry(), PostToolUseFailure: entry(" PostToolUseFailure") };
}

function managedSettingsPaths() {
  const base = process.platform === "darwin"
    ? "/Library/Application Support/ClaudeCode"
    : process.platform === "win32"
      ? join(process.env.ProgramFiles || "C:\\Program Files", "ClaudeCode")
      : "/etc/claude-code";
  const paths = [join(base, "managed-settings.json")];
  const dropIn = join(base, "managed-settings.d");
  try {
    for (const name of readdirSync(dropIn).filter((n) => !n.startsWith(".") && n.endsWith(".json")).sort()) {
      paths.push(join(dropIn, name));
    }
  } catch {
    // Managed drop-in directory is optional.
  }
  return paths;
}

// Read-only check of whether the user's (and managed) effective autoMode.allow still keeps
// Claude's built-in "$defaults". Claude ignores autoMode in project .claude/settings*.json,
// and drops built-in defaults as soon as any merged settings layer sets autoMode.allow without
// "$defaults", so we include "$defaults" only when the effective config retains them.
function autoModeRetainsDefaults() {
  const userDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const files = [join(userDir, "settings.json"), ...managedSettingsPaths()];
  let sawAllow = false;
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const allow = parsed?.autoMode?.allow;
    if (!Array.isArray(allow)) continue;
    sawAllow = true;
    if (allow.includes("$defaults")) return true;
  }
  return !sawAllow;
}

// Plugins that only the user's own settings enable, so workers can turn them off in profile.json
// (workers have no terminal and no slash commands). A plugin the repository enables stays on,
// because the repository may rely on its hooks; an untrusted run does not load repository settings.
function disabledPlugins(opts) {
  const enabledIn = (dir) => ["settings.json", "settings.local.json"].flatMap((name) => {
    try {
      const plugins = JSON.parse(readFileSync(join(dir, name), "utf8"))?.enabledPlugins;
      return Object.entries(plugins ?? {}).filter(([, on]) => on).map(([plugin]) => plugin);
    } catch {
      return [];
    }
  });
  const repo = new Set(opts.untrusted ? [] : enabledIn(join(opts.cd, ".claude")));
  const user = enabledIn(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  const off = user.filter((plugin) => !repo.has(plugin));
  return off.length ? Object.fromEntries(off.map((plugin) => [plugin, false])) : null;
}

function profileSettings(opts, mcp, settingsPath = null) {
  const shell = shellTool();
  const shellSandboxEnabled = !opts.readOnly && process.platform !== "win32" && !opts.noSandbox;
  const inbox = inboxHooks();
  const hooks = { ...(mcp ? mcpGuard(mcp.allowed) : {}), ...(inbox || {}) };
  // Bash globs span spaces. Delegate option-sensitive checks to the shared
  // parser in this run's settings, without requiring a user-installed hook.
  if (process.env.AGENT_ORCH_TASK && !opts.readOnly && shell === "Bash") {
    const guard = fileURLToPath(new URL("../../agent-orchestrator/scripts/hooks/orch-deny.mjs", import.meta.url));
    if (existsSync(guard)) {
      const command = [process.execPath, guard].map(part => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
      (hooks.PreToolUse ??= []).push({ matcher: "^Bash$", hooks: [{ type: "command", command }] });
    }
  }
  const autoAllow = opts.auto && opts.autoAllow.length
    ? (autoModeRetainsDefaults() ? ["$defaults", ...opts.autoAllow] : [...opts.autoAllow])
    : null;
  const strict = Boolean(opts.strictAllowlist || opts.untrusted);
  if (opts.stopHook) hooks.Stop = [{ hooks: [{ type: "command", command: opts.stopHook, timeout: 120 }] }];
  const profilePaths = [];
  if (settingsPath && (inbox || opts.apiKeyHome)) {
    profilePaths.push(settingsPath);
    try {
      const realDir = realpathSync(dirname(settingsPath));
      const realPath = join(realDir, basename(settingsPath));
      if (realPath !== settingsPath) profilePaths.push(realPath);
    } catch {}
  }
  const profileDeny = profilePaths.flatMap((p) => {
    const norm = `//${p.replaceAll("\\", "/").replace(/^\/+/, "")}`;
    return [`Edit(${norm})`, `Write(${norm})`, `${shell}(*${p}*)`];
  });
  const apiKeyPaths = opts.apiKeyHome ? apiKeyFilePaths(opts.apiKeyHome) : [];
  const apiKeyDeny = apiKeyPaths.flatMap((p) => {
    const norm = `//${p.replaceAll("\\", "/").replace(/^\/+/, "")}`;
    return ["Read", "Edit", "Write"].map((tool) => `${tool}(${norm})`);
  });
  const enabledPlugins = disabledPlugins(opts);
  const sandboxDenyRead = [...new Set([...(mcp ? mcp.dirs : []), ...apiKeyPaths])];
  const sandboxDenyWrite = [...new Set([...(mcp ? mcp.dirs : []), ...profilePaths, ...opts.denyWrite])];
  return {
    disableClaudeAiConnectors: true,
    ...(enabledPlugins ? { enabledPlugins } : {}),
    ...(opts.apiKeyHome ? { apiKeyHelper: apiKeyHelperCommand(opts.apiKeyHome) } : {}),
    ...(Object.keys(hooks).length ? { hooks } : {}),
    ...(process.platform === "win32"
      ? { env: { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" } }
      : {}),
    ...(opts.auto
      ? {
          autoMode: {
            classifyAllShell: true,
            ...(autoAllow ? { allow: autoAllow } : {}),
          },
        }
      : {}),
    permissions: {
      ...(opts.auto ? { denyInsteadOfPrompting: true } : {}),
      deny: [
        ...(mcp ? mcp.dirs.flatMap(dir => ["Read", "Edit", "Write"].map(tool =>
          `${tool}(//${dir.replaceAll("\\", "/").replace(/^\/+/, "")}/**)`)) : []),
        ...profileDeny,
        ...apiKeyDeny,
        ...CREDENTIAL_PATHS.flatMap((p) => ["Read", "Edit", "Write"].map((tool) => `${tool}(${p})`)),
        // Git wildcard forms cover `git -C <dir> push` too. Match relay execution,
        // rather than a skill directory name, so shell reads remain allowed.
        ...(opts.allowPublish ? [] : [
          `${shell}(git commit *)`, `${shell}(git * commit *)`, `${shell}(git * commit)`,
          `${shell}(git push *)`, `${shell}(git * push *)`, `${shell}(git * push)`,
        ]),
        `${shell}(claude *)`,
        `${shell}(*node *relay.mjs*)`,
        ...opts.extraDeny,
      ],
    },
    ...(shellSandboxEnabled
      ? {
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            autoAllowBashIfSandboxed: !opts.auto,
            allowUnsandboxedCommands: false,
            excludedCommands: [],
            filesystem: {
              disabled: false,
              ...(sandboxDenyRead.length ? { denyRead: sandboxDenyRead } : {}),
              ...(sandboxDenyWrite.length ? { denyWrite: sandboxDenyWrite } : {}),
              ...(opts.allowWrite.length ? { allowWrite: [...new Set(opts.allowWrite)] } : {}),
            },
            // This block replaces any sandbox settings from the user or project, so a
            // network allowlist must be set here to take effect.
            ...(opts.allowGoTls ? { enableWeakerNetworkIsolation: true } : {}),
            ...(opts.allowDomains.length || strict
              ? {
                  network: {
                    allowedDomains: [...new Set(opts.allowDomains)],
                    ...(strict ? { strictAllowlist: true } : {}),
                  },
                }
              : {}),
            ...(opts.denyEnv.length
              ? {
                  credentials: {
                    envVars: [...new Set(opts.denyEnv)].map((name) => ({ name, mode: "deny" })),
                  },
                }
              : {}),
          },
        }
      : opts.noSandbox
        ? { sandbox: { enabled: false } } // explicit, so user or project settings cannot re-enable it
        : {}),
  };
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function prepareRun(opts, brief) {
  const web = !opts.readOnly && (opts.noSandbox || opts.allowDomains.includes("*"));
  const mcp = web && !opts.dangerouslySkipPermissions && webServer();
  const outDir =
    opts.outDir ||
    join(tmpdir(), "delegate-relay", `${basename(opts.cd) || "repo"}-${timestamp()}-${process.pid}`);
  const existingOut = lstatSync(outDir, { throwIfNoEntry: false });
  if (existingOut && (existingOut.isSymbolicLink() || !existingOut.isDirectory())) {
    throw new Error(`refusing to write profile through symlink or non-directory: ${outDir}`);
  }
  mkdirSync(outDir, { recursive: true });
  const outStat = lstatSync(outDir);
  if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
    throw new Error(`refusing to write profile through symlink or non-directory: ${outDir}`);
  }
  const run = {
    web, mcp,
    startedAt: new Date().toISOString(),
    outDir,
    briefPath: join(outDir, "brief.txt"),
    eventsPath: join(outDir, "events.jsonl"),
    finalPath: join(outDir, "final.txt"),
    stderrPath: join(outDir, "stderr.txt"),
    settingsPath: join(outDir, "profile.json"),
    resultPath: join(outDir, "result.json"),
  };
  writeFileSync(run.briefPath, brief, "utf8");
  writeFileSync(run.eventsPath, "", "utf8");
  writeFileSync(run.finalPath, "", "utf8");
  writeFileSync(run.stderrPath, "", "utf8");
  const existingSettings = lstatSync(run.settingsPath, { throwIfNoEntry: false });
  if (existingSettings && (existingSettings.isSymbolicLink() || !existingSettings.isFile())) {
    throw new Error(`refusing to write profile through symlink or non-file: ${run.settingsPath}`);
  }
  const settingsFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0);
  const settingsFd = openSync(run.settingsPath, settingsFlags, 0o600);
  try {
    writeFileSync(settingsFd, `${JSON.stringify(profileSettings(opts, mcp, run.settingsPath), null, 2)}\n`, "utf8");
  } finally {
    closeSync(settingsFd);
  }
  return run;
}

// Keep strict discovery. Never copy unrelated servers, put credentials in argv,
// or execute a local server command just because it has the configured name.
function webServer() {
  try {
    const { server, tools } = process.env.AGENT_ORCH_FIRECRAWL !== undefined
      ? JSON.parse(process.env.AGENT_ORCH_FIRECRAWL)
      : JSON.parse(readFileSync(new URL("../../agent-orchestrator/policy.json", import.meta.url), "utf8")).firecrawl;
    if (!server || !/^[\w-]+$/.test(server) || !tools.length || !tools.every(t => /^[\w-]+$/.test(t))) return;
    const file = join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
    const config = JSON.parse(readFileSync(file, "utf8")).mcpServers?.[server];
    if (!["http", "sse"].includes(config?.type) || !["http:", "https:"].includes(new URL(config.url).protocol)) return;
    const dir = mkdtempSync(join(tmpdir(), "relay-mcp-"));
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    const configPath = join(dir, "server.json");
    writeFileSync(configPath, JSON.stringify({ mcpServers: { [server]: config } }), { mode: 0o600 });
    return { server, dirs: [...new Set([dir, realpathSync(dir)])], configPath, allowed: tools.map(t => `mcp__${server}__${t}`) };
  } catch {
    // The orchestrator policy and user MCP configuration are both optional.
  }
}

// The server's tools outside the policy, remembered from earlier runs' init events. Hiding them keeps
// their descriptions out of the context; the PreToolUse hook is what blocks them. Only tool names are
// stored, and any problem with the file means nothing is hidden.
const MAX_HIDDEN_TOOLS = 100;

function hiddenToolsFile(server) {
  const dir = process.env.AGENT_ORCH_HOME
    || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "claude-delegate");
  return join(dir, `claude-mcp-tools-${server}.json`);
}

function toolNames(server, value) {
  const name = new RegExp(`^mcp__${server}__[\\w-]+$`);
  return Array.isArray(value) ? value.filter((t) => typeof t === "string" && t.length <= 128 && name.test(t)) : [];
}

function rememberedTools(server) {
  try {
    return [...new Set(toolNames(server, JSON.parse(readFileSync(hiddenToolsFile(server), "utf8"))))].slice(0, MAX_HIDDEN_TOOLS);
  } catch {
    return [];
  }
}

// A run that hid tools does not list them in its init event, so add to the file, never replace it.
function rememberTools({ server, allowed }, tools) {
  try {
    const known = rememberedTools(server);
    const merged = [...new Set([...known, ...toolNames(server, tools).filter((t) => !allowed.includes(t))])].slice(0, MAX_HIDDEN_TOOLS);
    if (merged.length === known.length) return;
    const file = hiddenToolsFile(server);
    mkdirSync(dirname(file), { recursive: true });
    writeJsonAtomic(file, merged);
  } catch {
    // The next run loads the full tool list again.
  }
}

function buildArgv(opts, run, version = null) {
  const { mcp } = run;
  const hidden = mcp ? rememberedTools(mcp.server).filter((t) => !mcp.allowed.includes(t)) : ["mcp__*"];
  const allowed = run.web ? ["WebSearch", "WebFetch", ...(mcp?.allowed || [])] : [];
  const argv = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--tools", [toolSurface(opts), ...allowed].join(","),
    "--strict-mcp-config",
    ...(mcp ? ["--mcp-config", mcp.configPath] : []),
    ...(hidden.length ? ["--disallowedTools", hidden.join(",")] : []),
    "--disable-slash-commands",
    ...(opts.untrusted ? ["--setting-sources", "user"] : []),
    "--settings", run.settingsPath,
  ];

  const directories = fileDirectories(opts);
  if (directories.length) argv.push("--add-dir", ...directories);

  if (opts.readOnly) {
    argv.push("--permission-mode", "plan");
  } else if (opts.dangerouslySkipPermissions) {
    argv.push("--dangerously-skip-permissions");
  } else if (opts.auto) {
    argv.push("--permission-mode", "auto", "--permission-prompts", "none");
  } else {
    argv.push("--permission-mode", "acceptEdits");
    // Supported platforms auto-approve only commands that remain inside
    // Claude's sandbox. Native Windows has no shell sandbox, so approving its
    // selected shell is the explicit tradeoff that keeps print mode headless;
    // --no-sandbox makes the same tradeoff on every platform.
    if (process.platform === "win32" || opts.noSandbox) allowed.push(shellTool());
  }
  if (allowed.length) argv.push("--allowedTools", allowed.join(","));

  // The selected permission profile is passed on every invocation, including
  // --continue/--resume, rather than assuming a session remembers it.
  if (opts.resumeLast) argv.push("--continue");
  else if (opts.session) argv.push("--resume", opts.session);
  if ((opts.resumeLast || opts.session) && (opts.apiKeyHome || opts.allowAccountSwitch) && supportsAllowAccountSwitch(version)) {
    argv.push("--allow-account-switch");
  }
  if (opts.model) argv.push("--model", opts.model);
  if (opts.effort) argv.push("--effort", opts.effort);
  if (opts.maxTurns) argv.push("--max-turns", opts.maxTurns);
  if (opts.maxBudgetUsd) argv.push("--max-budget-usd", opts.maxBudgetUsd);
  if (opts.autocompact) argv.push("--autocompact", opts.autocompact);
  return argv;
}

function eventSessionId(event) {
  return (
    event.session_id ??
    event.sessionId ??
    (event.session && (event.session.id ?? event.session.session_id)) ??
    null
  );
}

const MAX_TOOL_INPUTS = 512;

function truncateText(value, max = 240) {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function summarizeToolInput(tool, input) {
  if (typeof input === "string") return truncateText(input, 240);
  if (!input || typeof input !== "object") return "";
  for (const key of ["command", "file_path", "path", "notebook_path", "url", "pattern", "query"]) {
    if (typeof input[key] === "string" && input[key].trim()) return truncateText(input[key], 240);
  }
  const keys = Object.keys(input);
  if (!keys.length) return "";
  try {
    return truncateText(JSON.stringify(input), 240);
  } catch {
    return "";
  }
}

function recordDenial(state, entry) {
  const tool = typeof entry.tool === "string" && entry.tool ? entry.tool : "unknown";
  const toolUseId = typeof entry.toolUseId === "string" && entry.toolUseId ? entry.toolUseId : null;
  const normalized = {
    tool,
    ...(toolUseId ? { toolUseId } : {}),
    ...(entry.input ? { input: entry.input } : {}),
    ...(entry.reasonType ? { reasonType: entry.reasonType } : {}),
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.message ? { message: entry.message } : {}),
    ...(entry.unchecked ? { unchecked: entry.unchecked } : {}),
  };
  if (!toolUseId) {
    state.anonymousDenials.push(normalized);
    return;
  }
  const prev = state.denialsById.get(toolUseId);
  state.denialsById.set(toolUseId, prev ? {
    tool: normalized.tool !== "unknown" ? normalized.tool : prev.tool,
    toolUseId,
    ...(normalized.input || prev.input ? { input: normalized.input || prev.input } : {}),
    ...(normalized.reasonType || prev.reasonType ? { reasonType: normalized.reasonType || prev.reasonType } : {}),
    ...(normalized.reason || prev.reason ? { reason: normalized.reason || prev.reason } : {}),
    ...(normalized.message || prev.message ? { message: normalized.message || prev.message } : {}),
    ...(normalized.unchecked || prev.unchecked ? { unchecked: normalized.unchecked || prev.unchecked } : {}),
  } : normalized);
}

function collectDenials(state) {
  return [...state.denialsById.values(), ...state.anonymousDenials];
}

function denialSummaryText(denials, isAuto) {
  if (!denials.length) return "";
  const lead = isAuto ? "auto mode" : "permissions";
  const head = `${lead} refused ${denials.length} action${denials.length === 1 ? "" : "s"}`;
  const first = denials[0];
  const detail = `${first.tool}${first.input ? ` \`${truncateText(first.input, 80)}\`` : ""}`;
  return denials.length === 1 ? `${head}: ${detail}` : `${head} (first: ${detail})`;
}

function handleEvent(event, state, run) {
  if (!event || typeof event !== "object") return;
  const sessionId = eventSessionId(event);
  if (typeof sessionId === "string" && sessionId) state.sessionId = sessionId;

  if (event.type === "assistant" && Array.isArray(event.message?.content)) {
    for (const block of event.message.content) {
      if (block?.type !== "tool_use" || typeof block.id !== "string" || !block.id) continue;
      state.toolInputs.set(block.id, { tool: block.name || "", toolInput: block.input ?? null });
      if (state.toolInputs.size > MAX_TOOL_INPUTS) {
        state.toolInputs.delete(state.toolInputs.keys().next().value);
      }
    }
  }

  if (event.type === "system" && event.subtype === "init") {
    const mode = event.permissionMode ?? event.permission_mode;
    if (typeof mode === "string" && mode) state.permissionMode = mode;
    if (run.mcp) rememberTools(run.mcp, event.tools);
  }

  if (event.type === "system" && event.subtype === "permission_denied") {
    const id = typeof event.tool_use_id === "string" ? event.tool_use_id : null;
    const known = id ? state.toolInputs.get(id) : null;
    const tool = (typeof event.tool_name === "string" && event.tool_name) || known?.tool || "unknown";
    recordDenial(state, {
      tool,
      toolUseId: id,
      input: summarizeToolInput(tool, known?.toolInput),
      reasonType: typeof event.decision_reason_type === "string" ? event.decision_reason_type : null,
      reason: typeof event.decision_reason === "string" ? truncateText(event.decision_reason, 240) : null,
      message: typeof event.message === "string" ? truncateText(event.message, 240) : null,
    });
  }

  if (event.type !== "result") return;
  state.sawResult = true;
  state.resultSubtype = typeof event.subtype === "string" ? event.subtype : null;
  state.terminalReason = typeof event.terminal_reason === "string" ? event.terminal_reason : null;
  state.resultIsError =
    event.is_error === true ||
    (state.resultSubtype !== null && /^error(?:_|$)/i.test(state.resultSubtype));
  state.finalMessage = typeof event.result === "string" ? event.result : "";
  state.usage = event.usage && typeof event.usage === "object" ? event.usage : null;
  if (Array.isArray(event.permission_denials)) {
    for (const denial of event.permission_denials) {
      if (!denial || typeof denial !== "object") continue;
      const id = typeof denial.tool_use_id === "string" ? denial.tool_use_id : null;
      const known = id ? state.toolInputs.get(id) : null;
      const tool = (typeof denial.tool_name === "string" && denial.tool_name) || known?.tool || "unknown";
      recordDenial(state, {
        tool,
        toolUseId: id,
        input: summarizeToolInput(tool, denial.tool_input ?? known?.toolInput),
        unchecked: typeof denial.auto_mode_unchecked === "string" ? denial.auto_mode_unchecked : null,
      });
    }
  }

  const cost = event.total_cost_usd ?? event.cost_usd;
  state.totalCostUsd = typeof cost === "number" && Number.isFinite(cost) ? cost : null;
  const turns = event.num_turns ?? event.numTurns;
  state.numTurns = typeof turns === "number" && Number.isFinite(turns) ? turns : null;
  writeFileSync(run.finalPath, state.finalMessage, "utf8");
}

// Porcelain status alone cannot see every write. A path that is " M file" before a run and
// " M file" after it produces an identical line, so comparing status lines proves nothing about
// its contents — which is why the read-only tripwire below fingerprints the already-dirty paths
// as well. Two sentinels stand for "could not fingerprint"; they are never treated as unchanged.
const FINGERPRINT_UNREADABLE = "<unreadable>";
const FINGERPRINT_DIRECTORY = "<directory>";

function gitRepoRoot(cwd) {
  // Porcelain paths are relative to the repository ROOT, not to the directory git ran in
  // (--porcelain forces status.relativePaths off). Joining them against a --cd that is a
  // subdirectory would look for <repo>/src/src/file and find nothing at either end.
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
    }).replace(/\n$/, "") || null;
  } catch {
    return null;
  }
}

function gitStatusEntries(cwd) {
  // -z so a path containing a space, a quote, or a newline stays one field rather than being
  // quoted and escaped; -uall so an untracked directory is expanded into its files, because a
  // collapsed "?? dir/" line never changes when a file inside it does.
  try {
    const output = execFileSync("git", ["status", "--porcelain", "-z", "-uall"], {
      cwd,
      timeout: 10_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
    const fields = new TextDecoder("utf-8", { fatal: true }).decode(output)
      .split("\0").filter((field) => field.length > 0);
    const entries = [];
    for (let i = 0; i < fields.length; i += 1) {
      const entry = fields[i];
      const status = entry.slice(0, 2);
      const path = entry.slice(3);
      // R and C can sit in EITHER status column, and under -z such an entry is followed by its
      // origin path as its own unprefixed field. Consume that field in both cases. A rename
      // origin belongs in the dirty set (the file moved away from it); a copy origin does not,
      // since a copy source can be a perfectly clean file.
      const renamed = status.includes("R");
      const copied = status.includes("C");
      let origin = null;
      if (renamed || copied) {
        i += 1;
        origin = fields[i] ?? null;
      }
      entries.push({ status, path, origin });
    }
    return entries;
  } catch {
    return null;
  }
}

function dirtyPaths(cwd) {
  const entries = gitStatusEntries(cwd);
  if (entries === null) return null;
  const paths = [];
  for (const entry of entries) {
    paths.push(entry.path);
    if (entry.status.includes("R") && entry.origin !== null) paths.push(entry.origin);
  }
  return paths;
}

function asciiFold(value) {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function canonicalFilePath(path) {
  const absolute = resolve(path);
  let parent;
  try { parent = realpathSync.native(dirname(absolute)); } catch { return absolute; }
  const leaf = basename(absolute);
  const canonical = join(parent, leaf);
  try { lstatSync(canonical); } catch { return canonical; }
  try {
    const entries = readdirSync(parent);
    if (entries.includes(leaf)) return canonical;
    const matches = entries.filter((entry) => asciiFold(entry) === asciiFold(leaf));
    return join(parent, matches.length === 1 ? matches[0] : leaf);
  } catch {
    return canonical;
  }
}

function gitPathKey(root, path) {
  let canonicalRoot;
  try { canonicalRoot = realpathSync.native(root); } catch { canonicalRoot = resolve(root); }
  const key = relative(canonicalRoot, canonicalFilePath(path));
  return process.platform === "win32" ? key.replaceAll("\\", "/") : key;
}

function gitPathIsExcluded(root, path, excluded, foldedExcluded) {
  return excluded.has(path) ||
    (foldedExcluded.has(asciiFold(path)) && excluded.has(gitPathKey(root, join(root, path))));
}

function gitHeadTree(cwd) {
  const tree = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD^{tree}"], {
    cwd, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", windowsHide: true,
  });
  if (tree.status === 0 && tree.stdout.trim()) return `tree:${tree.stdout.trim()}`;
  const sym = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], {
    cwd, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", windowsHide: true,
  });
  const head = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], {
    cwd, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", windowsHide: true,
  });
  if (sym.status === 0 && head.status === 1 && !String(head.stderr || "").trim()) return "unborn";
  return null;
}

function gitTripwireState(cwd, excludedPaths) {
  const root = gitRepoRoot(cwd);
  if (root === null) return null;
  const entries = gitStatusEntries(cwd);
  if (entries === null) return null;
  const excluded = new Set(excludedPaths.map((path) => gitPathKey(root, path)));
  const foldedExcluded = new Set([...excluded].map(asciiFold));
  return {
    headTree: gitHeadTree(cwd),
    entries: entries.flatMap((entry) => [
      [entry.status, "path", entry.path],
      ...(entry.origin === null ? [] : [[entry.status.replace(/[^RC]/g, " "), "origin", entry.origin]]),
    ]
      .filter(([, , path]) => !gitPathIsExcluded(root, path, excluded, foldedExcluded))),
  };
}

function pathFingerprint(absolutePath) {
  // Identity, not just bytes: a retargeted symlink, a flipped mode bit, or a file replaced by a
  // directory are all writes, and none of them change file contents.
  let stats;
  try {
    stats = lstatSync(absolutePath);
  } catch (error) {
    // Absence is a state, not a failure - it differs from every real fingerprint, so a deletion
    // or a re-creation still registers. Any other errno means we genuinely cannot tell.
    return error && error.code === "ENOENT" ? "absent" : FINGERPRINT_UNREADABLE;
  }
  if (stats.isSymbolicLink()) {
    try {
      return `symlink:${readlinkSync(absolutePath, { encoding: "buffer" }).toString("hex")}`;
    } catch {
      return FINGERPRINT_UNREADABLE;
    }
  }
  // A directory in the dirty set is a submodule, whose contents belong to another repository.
  // Reported as unknown coverage rather than silently passed off as unchanged.
  if (stats.isDirectory()) return FINGERPRINT_DIRECTORY;
  if (!stats.isFile()) return FINGERPRINT_UNREADABLE;
  let fd;
  try {
    // Streamed rather than read whole: an unignored multi-gigabyte artifact must not be pulled
    // into memory just to answer whether it changed.
    const hash = createHash("sha256");
    fd = openSync(absolutePath, "r");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
    return `file:${(stats.mode & 0o7777).toString(8)}:${hash.digest("hex")}`;
  } catch {
    return FINGERPRINT_UNREADABLE;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function gitIndexFingerprints(root, paths) {
  if (paths.length === 0) return new Map();
  try {
    const output = execFileSync("git", ["ls-files", "--stage", "-z"], {
      cwd: root,
      timeout: 10_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
    const wanted = new Set(paths);
    const prints = new Map(paths.map((path) => [path, []]));
    for (const field of new TextDecoder("utf-8", { fatal: true }).decode(output).split("\0")) {
      if (!field) continue;
      const separator = field.indexOf("\t");
      if (separator === -1) return null;
      const path = field.slice(separator + 1);
      if (wanted.has(path)) prints.get(path).push(field.slice(0, separator));
    }
    return prints;
  } catch {
    return null;
  }
}

function fingerprintPaths(root, paths) {
  // `complete` goes false the moment one path cannot be fingerprinted, so the caller reports
  // "unknown" instead of an unearned clean bill of health.
  const indexPrints = gitIndexFingerprints(root, paths);
  const prints = new Map();
  let complete = indexPrints !== null;
  for (const path of paths) {
    const file = pathFingerprint(join(root, path));
    if (file === FINGERPRINT_UNREADABLE || file === FINGERPRINT_DIRECTORY) complete = false;
    prints.set(path, { file, index: indexPrints?.get(path) ?? null });
  }
  return { prints, complete };
}

function fingerprintDirtyPaths(cwd, excludedPaths) {
  // Only the already-dirty set is covered. A path that is clean at dispatch and gets written
  // surfaces as a brand-new porcelain line anyway, and fingerprinting a whole repository per run
  // would cost far more than the case it covers.
  const root = gitRepoRoot(cwd);
  if (root === null) return null;
  const paths = dirtyPaths(cwd);
  if (paths === null) return null;
  const excluded = new Set(excludedPaths.map((path) => gitPathKey(root, path)));
  const foldedExcluded = new Set([...excluded].map(asciiFold));
  return {
    root,
    ...fingerprintPaths(root, paths.filter((path) => !gitPathIsExcluded(root, path, excluded, foldedExcluded))),
  };
}

function changedDirtyPaths(before) {
  // Re-fingerprint exactly the baseline paths, not whatever happens to be dirty now: a path the
  // run newly dirtied is already reported by the porcelain comparison, and letting an unreadable
  // one of those blind this signal would be a regression, not caution.
  if (!before) return { changed: [], complete: false };
  const now = fingerprintPaths(before.root, [...before.prints.keys()]);
  const changed = [];
  for (const [path, print] of before.prints) {
    const current = now.prints.get(path);
    const fileKnown = print.file !== FINGERPRINT_UNREADABLE && current.file !== FINGERPRINT_UNREADABLE;
    const fileChanged = fileKnown &&
      !(print.file === FINGERPRINT_DIRECTORY && current.file === FINGERPRINT_DIRECTORY) &&
      current.file !== print.file;
    const indexChanged = print.index !== null && current.index !== null &&
      JSON.stringify(current.index) !== JSON.stringify(print.index);
    if (fileChanged || indexChanged) changed.push(path);
  }
  return { changed: changed.sort(), complete: before.complete && now.complete };
}

function readOnlyVerdict(beforeTree, afterTree, beforeFingerprints) {
  // Three-valued on purpose. Proof of a write settles it even when the other signal is unknown;
  // only when nothing is proven AND coverage is incomplete is the answer genuinely unknown.
  // Collapsing that last case to false is the false assurance a tripwire must never give.
  const changed = changedDirtyPaths(beforeFingerprints);
  const headMoved =
    beforeTree !== null && afterTree !== null &&
    beforeTree.headTree !== null && afterTree.headTree !== null &&
    beforeTree.headTree !== afterTree.headTree;
  const porcelainMoved =
    beforeTree !== null && afterTree !== null && JSON.stringify(beforeTree.entries) !== JSON.stringify(afterTree.entries);
  if (headMoved || porcelainMoved || changed.changed.length > 0) return true;
  if (beforeTree === null || afterTree === null || beforeTree.headTree === null || afterTree.headTree === null || !changed.complete) return null;
  return false;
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

function stderrTail(stderrPath) {
  try {
    return readFileSync(stderrPath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim())
      .slice(-20);
  } catch {
    return [];
  }
}

function writeJsonAtomic(path, value) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

function makeResultWriter(opts, version, run, state, beforeTree, beforeFingerprints) {
  return (extra) => {
    const permissionDenials = collectDenials(state);
    const result = {
      schema: SCHEMA,
      lane: opts.lane,
      laneSource: opts.laneSource,
      tool: "claude",
      workdir: opts.cd,
      model: opts.model,
      effort: opts.effort,
      maxTurns: opts.maxTurns === null ? null : Number(opts.maxTurns),
      maxBudgetUsd: opts.maxBudgetUsd === null ? null : Number(opts.maxBudgetUsd),
      ...(opts.autocompact === null ? {} : { autocompact: opts.autocompact }),
      timeout: opts.timeout,
      readOnly: opts.readOnly,
      noEdit: opts.noEdit,
      ...(opts.auto ? { auto: true } : {}),
      ...(opts.strictAllowlist || opts.untrusted ? { strictAllowlist: true } : {}),
      ...(opts.untrusted ? { untrusted: true } : {}),
      allowedDomains: opts.allowDomains,
      allowGoTls: opts.allowGoTls,
      allowWrite: opts.allowWrite,
      allowPublish: opts.allowPublish,
      resumed: Boolean(opts.resumeLast || opts.session),
      resumeLast: opts.resumeLast,
      ...(opts.apiKeyHome ? { billing: "api", apiKeyHome: opts.apiKeyHome } : {}),
      permissionMode: state.permissionMode || selectedPermissionMode(opts),
      ...(opts.auto || permissionDenials.length ? { permissionDenials } : {}),
      ...(state.terminalReason ? { terminalReason: state.terminalReason } : {}),
      toolSurface: toolSurface(opts).split(","),
      shellSandbox: opts.readOnly
        ? "not-applicable"
        : opts.noSandbox
          ? "off"
          : process.platform === "win32"
            ? "unsupported-on-native-windows"
            : "strict",
      dangerouslySkipPermissions: opts.dangerouslySkipPermissions,
      claudeVersion: version,
      sessionId: state.sessionId,
      resultSubtype: state.resultSubtype,
      numTurns: state.numTurns,
      usage: state.usage,
      totalCostUsd: state.totalCostUsd,
      startedAt: run.startedAt,
      finishedAt: new Date().toISOString(),
      briefPath: run.briefPath,
      eventsPath: run.eventsPath,
      finalPath: run.finalPath,
      stderrPath: run.stderrPath,
      settingsPath: run.settingsPath,
      ...extra,
    };
    if (opts.readOnly || opts.noEdit) {
      result.readOnlyViolation = readOnlyVerdict(
        beforeTree,
        gitTripwireState(opts.cd, [run.briefPath, run.eventsPath, run.finalPath, run.stderrPath, run.settingsPath, run.resultPath]),
        beforeFingerprints,
      );
    }
    writeJsonAtomic(run.resultPath, result);
    return result;
  };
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

function reportUnavailable(writeResult, opts, run) {
  const result = writeResult({
    status: "claude_unavailable",
    exitCode: 127,
    signal: null,
    finalMessage: "",
    touchedFiles: gitTouchedFiles(opts.cd),
  });
  printSummary(result, run.resultPath);
  process.stderr.write("relay: `claude` not found on PATH. Install Claude Code and run `claude auth login`.\n");
  process.exit(127);
}

function dispatch(opts, brief, launcher, env, run, state, writeResult, version) {
  let child;
  try {
    const spec = launchSpec(launcher, buildArgv(opts, run, version), env);
    child = spawn(spec.command, spec.argv, {
      cwd: opts.cd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
  } catch (error) {
    const result = writeResult({
      status: "failed",
      exitCode: 1,
      signal: null,
      finalMessage: state.finalMessage,
      touchedFiles: gitTouchedFiles(opts.cd),
      error: error && error.message ? error.message : String(error),
    });
    printSummary(result, run.resultPath);
    process.exit(1);
    return;
  }

  const stdoutDecoder = new StringDecoder("utf8");
  const scan = makeEventScanner((event) => handleEvent(event, state, run));
  child.stdout.on("data", (chunk) => {
    appendFileSync(run.eventsPath, chunk);
    scan(stdoutDecoder.write(chunk));
  });
  child.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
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

  for (const signalName of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signalName, () => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      child.once("exit", () => {
        child.stdout.destroy();
        child.stderr.destroy();
      });
      killChild(child);
      const exitCode = 128 + (osConstants.signals[signalName] || 15);
      const fields = () => ({
        status: "aborted",
        exitCode,
        signal: signalName,
        finalMessage: state.finalMessage,
        touchedFiles: gitTouchedFiles(opts.cd),
        stderrTail: stderrTail(run.stderrPath),
        error: `the relay was killed by ${signalName}; claude was terminated with it — inspect the working tree before re-dispatching`,
      });
      const result = writeResult(fields());
      printSummary(result, run.resultPath);
      setTimeout(() => {
        killChild(child, "SIGKILL");
        // Claude may flush files and terminal metadata while handling SIGTERM.
        // Rebuild every dynamic field, especially touchedFiles/readOnlyViolation.
        writeResult(fields());
        process.exit(exitCode);
      }, 2000);
    });
  }

  // A grandchild that outlives claude and inherited the pipes keeps stdout/stderr open, so
  // "close" never fires and the relay waits forever, writing no result. Once claude itself is
  // gone the pipes hold nothing we still need, so drop them after a short drain grace and let
  // "close" run. This is the normal-exit twin of the stream teardown the watchdog already
  // does on the timeout path.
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

  child.on("error", (error) => {
    if (settled) return;
    settled = true;
    clearWatchdog();
    const unavailable = error && error.code === "ENOENT";
    const result = writeResult({
      status: unavailable ? "claude_unavailable" : "failed",
      exitCode: unavailable ? 127 : 1,
      signal: null,
      finalMessage: state.finalMessage,
      touchedFiles: gitTouchedFiles(opts.cd),
      ...(unavailable ? {} : { stderrTail: stderrTail(run.stderrPath) }),
      error: error && error.message ? error.message : String(error),
    });
    printSummary(result, run.resultPath);
    process.exit(result.exitCode);
  });

  child.on("close", (code, signalName) => {
    if (settled) return;
    settled = true;
    clearWatchdog();
    scan(stdoutDecoder.end());
    if (watchdogFired) killChild(child, "SIGKILL");

    const permissionDenials = collectDenials(state);
    const missingResult = !state.sawResult;
    const blockingLimit = state.terminalReason === "blocking_limit";
    const terminalError = state.resultIsError || missingResult || blockingLimit;
    const succeeded = code === 0 && !watchdogFired && !terminalError;
    const mapped =
      code ??
      (signalName && osConstants.signals[signalName]
        ? 128 + osConstants.signals[signalName]
        : 1);
    const exitCode = succeeded ? 0 : mapped === 0 ? 1 : mapped;
    const status = succeeded ? "completed" : watchdogFired ? "timeout" : "failed";
    const isAuto = opts.auto || state.permissionMode === "auto";
    let error = null;
    if (watchdogFired) {
      error = `claude did not finish within --timeout ${opts.timeout}; killed by the relay watchdog`;
    } else if (missingResult) {
      error = "claude exited without a terminal result event; inspect events.jsonl and stderr.txt";
    } else if (blockingLimit) {
      const summary = denialSummaryText(permissionDenials, isAuto);
      error = summary ? `${summary} (blocking_limit)` : "claude stopped after repeated permission refusals (blocking_limit)";
    } else if (state.resultIsError) {
      const summary = denialSummaryText(permissionDenials, isAuto);
      error = `claude returned an error result${state.resultSubtype ? ` (${state.resultSubtype})` : ""}${summary ? `; ${summary}` : ""}`;
    }
    const result = writeResult({
      status,
      exitCode,
      signal: signalName ?? null,
      finalMessage: state.finalMessage,
      touchedFiles: gitTouchedFiles(opts.cd),
      ...(succeeded ? {} : { stderrTail: stderrTail(run.stderrPath) }),
      ...(error ? { error } : {}),
    });
    printSummary(result, run.resultPath);
    process.exit(result.exitCode);
  });

  // A launch failure can surface on child and on its stdin. The child error
  // handler owns the outcome, so the pipe error is intentionally swallowed.
  child.stdin.on("error", () => {});
  child.stdin.end(brief);
}

function printSummary(result, resultPath) {
  const lines = [];
  lines.push("");
  lines.push(
    `relay: ${result.status} (exit ${result.exitCode}${result.signal ? `, killed by ${result.signal}` : ""})  ·  claude ${result.claudeVersion ?? "?"}`,
  );
  lines.push(`permission mode: ${result.permissionMode}  ·  shell sandbox: ${result.shellSandbox}`);
  if (result.dangerouslySkipPermissions) {
    lines.push("warning: bypassPermissions was explicitly enabled; direct file tools can reach beyond normal permission boundaries.");
  }
  const tripwireMode = result.readOnly ? "--read-only" : "--no-edit";
  if (result.readOnlyViolation === true) {
    lines.push(`warning: a git-visible change was detected during this ${tripwireMode} run; inspect the working tree immediately.`);
  } else if (result.readOnlyViolation === null) {
    lines.push(`warning: this ${tripwireMode} tripwire had incomplete coverage; inspect the working tree directly.`);
  }
  if (result.signal === "SIGKILL" && result.status === "failed") {
    lines.push("hint: the host killed claude (commonly an OOM killer or supervisor timeout); inspect the tree and host resources.");
  }
  if (result.resumed) lines.push("mode: resumed an existing Claude session");
  if (result.billing === "api") lines.push(`billing: API key from ${result.apiKeyHome}`);
  if (result.sessionId) lines.push(`session id (resume with: --session ${result.sessionId}): ${result.sessionId}`);
  if (result.resultSubtype) lines.push(`result subtype: ${result.resultSubtype}`);
  if (typeof result.numTurns === "number") lines.push(`turns: ${result.numTurns}`);
  if (typeof result.totalCostUsd === "number") lines.push(`cost: $${result.totalCostUsd}`);
  if (result.usage) {
    const input = result.usage.input_tokens ?? result.usage.inputTokens ?? "?";
    const output = result.usage.output_tokens ?? result.usage.outputTokens ?? "?";
    lines.push(`tokens: in ${input}, out ${output}`);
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
  if (Array.isArray(result.permissionDenials) && result.permissionDenials.length) {
    const lead = result.permissionMode === "auto" || result.auto ? "auto mode" : "permissions";
    lines.push(`${lead} refused ${result.permissionDenials.length} action${result.permissionDenials.length === 1 ? "" : "s"}:`);
    for (const d of result.permissionDenials.slice(0, 20)) {
      lines.push(`  - ${d.tool}${d.input ? ` ${truncateText(d.input, 100)}` : ""}${d.reason ? ` (${truncateText(d.reason, 80)})` : ""}`);
    }
    if (result.permissionDenials.length > 20) lines.push(`  … and ${result.permissionDenials.length - 20} more`);
  }
  lines.push("");
  lines.push("--- claude final report ---");
  lines.push(result.finalMessage || "(no final result text captured)");
  lines.push("--- end report ---");
  lines.push("");
  lines.push(`result: ${resultPath}`);
  lines.push("relay does not commit. Review the diff, re-run the project gates yourself, then land it from the orchestrator.");
  process.stdout.write(`${lines.join("\n")}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.apiKeyHome) validateApiKeyHome(opts.apiKeyHome);
  const brief = readBrief(opts);
  if (!brief.trim()) fail("empty brief (pass --brief <file> or pipe the brief on stdin)");
  const briefBytes = Buffer.byteLength(brief, "utf8");
  if (briefBytes > MAX_BRIEF_BYTES) {
    fail(`brief is ${Math.ceil(briefBytes / 1_000_000)}MB; Claude Code caps piped stdin at 10MB. Put large context in the workspace and reference it from a smaller brief.`);
  }

  const env = childEnvironment(opts);
  const launcher = resolveClaudeLauncher(env, opts.cd);
  let run;
  try {
    run = prepareRun(opts, brief);
  } catch (error) {
    fail(`cannot prepare run artifacts: ${error && error.message ? error.message : String(error)}`);
  }
  // Capture after relay artifacts exist so an --out-dir inside the worktree does
  // not make the relay itself look like a read-only violation.
  const relayArtifacts = [run.briefPath, run.eventsPath, run.finalPath, run.stderrPath, run.settingsPath, run.resultPath];
  const tripwire = opts.readOnly || opts.noEdit;
  const beforeTree = tripwire ? gitTripwireState(opts.cd, relayArtifacts) : null;
  // Working-tree and index state for paths that are ALREADY dirty. Their porcelain lines will not
  // move if the run edits them, so the line comparison above cannot see those writes on its own.
  const beforeFingerprints = tripwire ? fingerprintDirtyPaths(opts.cd, relayArtifacts) : null;
  const version = launcher ? preflightVersion(launcher, env, opts.cd) : null;
  const state = {
    sessionId: opts.session,
    permissionMode: selectedPermissionMode(opts),
    sawResult: false,
    resultSubtype: null,
    terminalReason: null,
    resultIsError: false,
    finalMessage: "",
    numTurns: null,
    usage: null,
    totalCostUsd: null,
    toolInputs: new Map(),
    denialsById: new Map(),
    anonymousDenials: [],
  };
  const writeResult = makeResultWriter(opts, version, run, state, beforeTree, beforeFingerprints);

  if (!launcher || version === null) {
    reportUnavailable(writeResult, opts, run);
    return;
  }
  dispatch(opts, brief, launcher, env, run, state, writeResult, version);
}

main();
