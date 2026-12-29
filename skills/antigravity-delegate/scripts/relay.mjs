#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { changedPaths, readOnlyVerdict, snapshotReadOnly } from "./tripwire.mjs";
import { checkWriteAllows, settings, translateRule } from "./permissions.mjs";

const HELP = `Usage: node relay.mjs [options]

  --brief FILE                   Read the brief from FILE (default: stdin).
  --cd DIR                       Set the workspace (default: current directory).
  --out-dir DIR                  Write artifacts here (default: fresh temp directory).
  --model ID                     Select an Antigravity model.
  --effort LEVEL                 Append -LEVEL to the model ID when both are supplied.
  --session ID                   Resume an Antigravity session with the new brief.
  --read-only                    Deny file writes and check git status.
  --no-edit                      Keep shell access, deny repo file writes and check git status.
  --sandbox enabled|disabled     Set Antigravity's terminal sandbox mode.
  --strict-allowlist             Under --sandbox enabled, deny read_url(*) unless explicit WebFetch allows are given.
  --untrusted                    Enable terminal sandbox, drop inherited user allow rules, and enforce strict allowlist.
  --allow RULE                   Add a permission allow rule (repeatable).
  --deny RULE                    Add a permission deny rule (repeatable).
  --stop-hook CMD                Register a per-run Stop hook command.
  --timeout DUR                  Stop the run after a duration such as 1h30m or 45s.
  -h, --help                     Show this help.
`;

function parseArgs(argv) {
  const opts = { cd: null, allow: [], deny: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      return value;
    };
    switch (flag) {
      case "-h":
      case "--help": opts.help = true; break;
      case "--brief": opts.brief = next(); break;
      case "--cd":
        if (opts.cd) throw new Error("duplicate --cd");
        opts.cd = path.resolve(next());
        break;
      case "--out-dir":
        if (opts.outDir) throw new Error("duplicate --out-dir");
        opts.outDir = path.resolve(next());
        break;
      case "--model": opts.model = next(); break;
      case "--effort": opts.effort = next(); break;
      case "--session": opts.session = next(); break;
      case "--read-only": opts.readOnly = true; break;
      case "--no-edit": opts.noEdit = true; break;
      case "--sandbox": opts.sandbox = next(); break;
      case "--strict-allowlist": opts.strictAllowlist = true; break;
      case "--untrusted": opts.untrusted = true; break;
      case "--allow": opts.allow.push(next()); break;
      case "--deny": opts.deny.push(next()); break;
      case "--stop-hook": opts.stopHook = next(); break;
      case "--timeout": opts.timeout = next(); break;
      default: throw new Error(`unknown option: ${flag}`);
    }
  }
  opts.cd ??= process.cwd();
  if (opts.noEdit && process.platform === "win32") {
    throw new Error("--no-edit is not supported on Windows yet");
  }
  if (opts.readOnly && opts.noEdit) {
    throw new Error("--read-only and --no-edit are mutually exclusive");
  }
  if (opts.sandbox && !["enabled", "disabled"].includes(opts.sandbox)) {
    throw new Error("--sandbox must be enabled or disabled");
  }
  if (opts.untrusted) {
    if (opts.sandbox === "disabled") throw new Error("--untrusted cannot be combined with --sandbox disabled");
    opts.sandbox = "enabled";
  }
  if (opts.strictAllowlist && opts.sandbox !== "enabled") {
    throw new Error("--strict-allowlist requires --sandbox enabled");
  }
  if (opts.stopHook !== undefined) {
    if (!String(opts.stopHook).trim()) throw new Error("--stop-hook requires a non-empty command");
    if (opts.readOnly) throw new Error("--stop-hook cannot be combined with --read-only");
    if (opts.sandbox === "enabled" || opts.untrusted) {
      throw new Error("--stop-hook cannot be combined with --sandbox enabled or --untrusted: Antigravity Stop hooks run outside the sandbox");
    }
  }
  if (opts.model && !/^[\w][\w.:/@,=\[\]-]*$/.test(opts.model)) throw new Error("invalid --model");
  if (opts.effort && !/^[\w][\w-]*$/.test(opts.effort)) throw new Error("invalid --effort");
  if (opts.session && !/^[\w][\w.:-]*$/.test(opts.session)) throw new Error("invalid --session");
  opts.allow = opts.allow.flatMap((rule) => translateRule(rule, opts.cd, false));
  opts.deny = opts.deny.flatMap((rule) => translateRule(rule, opts.cd, true));
  const strict = Boolean(opts.strictAllowlist || opts.untrusted);
  if (strict && opts.allow.includes("read_url(*)")) {
    throw new Error("--strict-allowlist and --untrusted forbid WebFetch(*)");
  }
  if (strict && opts.allow.includes("execute_url(*)")) {
    throw new Error("--strict-allowlist and --untrusted forbid execute_url(*)");
  }
  if (strict && opts.allow.some((rule) => rule.startsWith("mcp("))) {
    throw new Error("--strict-allowlist and --untrusted forbid Mcp allow rules");
  }
  if (opts.untrusted && opts.allow.some((rule) => !rule.startsWith("read_url(") || rule === "read_url(*)")) {
    throw new Error("--untrusted permits only specific WebFetch(<host>) allow rules");
  }
  if (opts.timeout) {
    const match = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/.exec(opts.timeout);
    const [, hours, minutes, seconds, millis] = match || [];
    opts.timeoutMs = Number(hours || 0) * 3600000 + Number(minutes || 0) * 60000
      + Number(seconds || 0) * 1000 + Number(millis || 0);
    if (opts.timeoutMs < 1 || opts.timeoutMs > 2147483647) {
      throw new Error("invalid --timeout (use a positive h/m/s duration up to about 24 days)");
    }
  }
  return opts;
}

function hasGitMarkerInTree(startDir) {
  let dir = startDir;
  for (;;) {
    try {
      fs.lstatSync(path.join(dir, ".git"));
      return true;
    } catch (error) {
      if (error && error.code !== "ENOENT" && error.code !== "ENOTDIR") return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function hasGitMarker(cwd) {
  if (process.env.GIT_DIR) return true;
  const resolved = path.resolve(cwd);
  if (hasGitMarkerInTree(resolved)) return true;
  try {
    const real = fs.realpathSync(resolved);
    if (real !== resolved && hasGitMarkerInTree(real)) return true;
  } catch {
    return true;
  }
  return false;
}

function inspectGitRoot(cwd) {
  const root = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    ...gitOptions(cwd),
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
  if (root.error) {
    return { ok: false, root: null, error: `cannot determine whether ${cwd} is a git checkout (${root.error.message}); refusing --no-edit without a known checkout boundary` };
  }
  if (root.status === 0) {
    const top = root.stdout.trimEnd();
    return top
      ? { ok: true, root: top }
      : { ok: false, root: null, error: `cannot determine git checkout root for ${cwd}; refusing --no-edit without a known checkout boundary` };
  }
  const detail = String(root.stderr || "").trim();
  if (/not a git repository/i.test(detail) && !hasGitMarker(cwd)) return { ok: true, root: null };
  return { ok: false, root: null, error: `cannot determine whether ${cwd} is a git checkout (${detail || `git exited ${root.status}`}); refusing --no-edit without a known checkout boundary` };
}

function gitOptions(cwd) {
  return { cwd, encoding: "utf8", timeout: 5000, windowsHide: true };
}

function gitExcludes(root, dir, artifacts) {
  if (!root) return [];
  // Git may canonicalize the checkout (for example, /var to /private/var on macOS).
  const realDir = fs.realpathSync(dir);
  return artifacts
    .map((file) => path.relative(root, path.join(realDir, path.relative(dir, file))))
    .filter((file) => file && file !== ".." && !file.startsWith(".." + path.sep) && !path.isAbsolute(file))
    .map((file) => `:(top,exclude,literal)${file}`);
}

function gitStatus(cwd, root, excludes) {
  if (!root) return null;
  const status = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all", "--", ...excludes], gitOptions(cwd));
  return status.status === 0 ? status.stdout.split("\n").filter(Boolean) : null;
}

const TOOL_NAMES = {
  run_command: "Bash", read_file: "Read", view_file: "Read", write_file: "Write", write_to_file: "Write",
  replace_file_content: "Edit", multi_replace_file_content: "Edit", edit_file: "Edit", sed_file: "Edit",
  grep_search: "Grep", find_by_name: "Glob", list_dir: "LS",
};

function usageFields(usage) {
  return {
    input_tokens: usage.input_tokens ?? 0, output_tokens: usage.output_tokens ?? 0,
    cache_read_input_tokens: usage.cache_read_tokens ?? 0, cache_creation_input_tokens: 0,
  };
}

// A response may have usage but no text when the model calls a tool.
function stepWriter(result, append) {
  const text = new Map();
  const tools = new Set();
  const usageByStep = new Map();
  return (step) => {
    const { step_index: index, state, step_type: type, tool_info: tool } = step;
    // Resume results include every earlier turn. Only step updates are local to this run.
    if (step.usage) {
      const current = usageFields(step.usage);
      const prior = usageByStep.get(index);
      usageByStep.set(index, current);
      result.usage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      result.usage.inputTokens += current.input_tokens - (prior?.input_tokens ?? 0);
      result.usage.outputTokens += current.output_tokens - (prior?.output_tokens ?? 0);
      result.usage.cacheReadTokens += current.cache_read_input_tokens - (prior?.cache_read_input_tokens ?? 0);
    }
    const session_id = result.sessionId;
    const id = `agy-${index}`;
    const assistant = (content) => append({
      type: "assistant", session_id, message: {
        id, role: "assistant", model: result.agyModel, content,
        ...(step.usage && { usage: usageFields(step.usage) }),
      },
    });
    if (type === "agent_response") {
      const message = (text.get(index) || "") + (step.text_delta || "");
      if (state === "ACTIVE") {
        text.set(index, message);
        if (step.usage) assistant([]);
        return;
      }
      text.delete(index);
      if (message) result.finalMessage = message;
      assistant(message ? [{ type: "text", text: message }] : []);
    } else if (type === "tool") {
      const key = tool?.name || step.tool_name;
      const name = TOOL_NAMES[key] || key;
      if (!tools.has(index)) {
        tools.add(index);
        const input = { ...tool?.parameters };
        if (name === "Bash") input.command = input.CommandLine;
        if (["Read", "Edit", "Write"].includes(name)) input.file_path = input.Path || input.TargetFile || input.AbsolutePath;
        assistant([{ type: "tool_use", id, name, input }]);
      } else if (step.usage) assistant([]);
      if (state === "ACTIVE") return;
      let output = tool?.error?.message || tool?.output || "";
      const exit = name === "Bash" && /^Command exited with code (-?\d+)\./.exec(output);
      const failed = exit && Number(exit[1]) !== 0;
      if (failed) output = `Exit code ${exit[1]}\n${output}`;
      if (tool?.error && /permission denied|permission check failed/i.test(output)) output = `Permission to use ${name} has been denied\n${output}`;
      const content = [{ type: "tool_result", tool_use_id: id, content: output,
        is_error: Boolean(state === "ERROR" || tool?.error || failed) }];
      append({ type: "user", session_id, message: { role: "user", content } });
    } else if (type === "checkpoint") {
      append({ type: "system", subtype: "compact_boundary", session_id });
      if (step.usage) assistant([]);
    } else if (step.usage) assistant([]);
  };
}

function scanEvents(onEvent) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const onLine = (line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (typeof event?.event === "string") onEvent(event);
  };
  return {
    push(chunk) {
      pending += decoder.write(chunk);
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        onLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
    },
    finish() {
      pending += decoder.end();
      if (pending) onLine(pending);
    },
  };
}

function killGroup(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

// agy can buffer all later steps behind a background run_command. Its shell
// runs in a separate process group, so check parentage, not group membership.
function hasLiveChild(pid) {
  const options = { encoding: "utf8", timeout: 5000, windowsHide: true };
  if (process.platform === "win32") {
    const probe = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | Select-Object -ExpandProperty ProcessId`], options);
    return probe.status === 0 && Boolean(probe.stdout.trim());
  }
  const probe = spawnSync("ps", ["-A", "-o", "ppid=,stat="], options);
  return probe.status === 0 && probe.stdout.split("\n").some((line) => {
    const [parent, state] = line.trim().split(/\s+/);
    return Number(parent) === pid && state && !state.startsWith("Z");
  });
}

async function runAgent(args, { cwd, env, brief, stdout, onEvent, stderr, timeout, onTimeout, setStop }) {
  const child = spawn("agy", args, {
    cwd, env, detached: process.platform !== "win32",
    stdio: [brief ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true,
  });
  return new Promise((resolve) => {
    let hardKill;
    let drain;
    let spawnError;
    const closePipes = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const stop = (signal) => {
      killGroup(child, signal);
      if (hardKill) return;
      hardKill = setTimeout(() => {
        killGroup(child, "SIGKILL");
        closePipes();
      }, 1500);
    };
    const timer = timeout ? setTimeout(() => {
      onTimeout();
      stop("SIGTERM");
    }, timeout) : null;
    // Allow a long model turn without output. A live command buys another
    // interval, but never extends the caller's explicit wall-clock timeout.
    const idle = onEvent ? setTimeout(() => {
      if (hasLiveChild(child.pid)) return idle.refresh();
      onTimeout("agy emitted no events for 15m and no live child command was found");
      stop("SIGTERM");
    }, 15 * 60_000) : null;
    const scanner = onEvent && scanEvents((event) => {
      idle.refresh();
      onEvent(event);
    });
    setStop(stop);
    child.stdout.on("data", (chunk) => {
      stdout(chunk);
      scanner?.push(chunk);
    });
    child.stderr.on("data", stderr);
    child.on("error", (error) => { spawnError = error; });
    if (child.stdin) {
      // agy can exit before reading the brief, for example on a bad model.
      child.stdin.on("error", (error) => { spawnError ??= error; });
      child.stdin.end(JSON.stringify({ event: "user", message: { content: brief } }) + "\n");
    }
    child.once("exit", () => {
      // An inherited pipe from a background command can otherwise keep 'close' from firing.
      clearTimeout(timer);
      clearTimeout(idle);
      drain = setTimeout(closePipes, 250);
    });
    child.once("close", (code, signal) => {
      scanner?.finish();
      clearTimeout(idle);
      clearTimeout(timer);
      clearTimeout(drain);
      if (hardKill) {
        clearTimeout(hardKill);
        killGroup(child, "SIGKILL");
      }
      setStop(null);
      resolve({ code, signal, spawnError });
    });
  });
}

function failureText(message) {
  if (/quota|rate[ _-]?limit|resource[ _]exhausted|too many requests|\b429\b/i.test(message)) {
    return `Antigravity usage limit: ${message}`;
  }
  if (/invalid model selection/i.test(message)) {
    return `${message}\nRun \`agy models\` to check available models and your sign-in (for ADC, set a quota project with \`gcloud auth application-default set-quota-project <project>\`; otherwise \`agy login\`).`;
  }
  return message;
}

function assertNoSymlinkDir(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) {
    throw new Error(`refusing to write hook config through symlink or non-directory: ${dir}`);
  }
}

function ensureSafeDir(base, segments) {
  assertNoSymlinkDir(base);
  fs.mkdirSync(base, { recursive: true });
  const baseStat = fs.lstatSync(base);
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`refusing to write hook config through symlink or non-directory: ${base}`);
  }
  let cur = base;
  for (const segment of segments) {
    cur = path.join(cur, segment);
    assertNoSymlinkDir(cur);
    try {
      fs.mkdirSync(cur, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`refusing to write hook config through symlink or non-directory: ${cur}`);
    }
  }
  return cur;
}

function writeFileNoFollow(file, content, mode = 0o600) {
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`refusing to write hook config through symlink or non-file: ${file}`);
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(file, flags, mode);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function prepareInboxHooks(dir, opts = {}) {
  const quote = (value) => (process.platform === "win32"
    ? `"${value.replaceAll('"', '\\"')}"`
    : `'${value.replaceAll("'", "'\\''")}'`);
  const hookScript = (name) => {
    // Prefer sibling hooks beside AGENT_ORCH_INBOX_HOOK when relocated, falling back to this repo layout.
    const fromInbox = process.env.AGENT_ORCH_INBOX_HOOK
      ? path.join(path.dirname(process.env.AGENT_ORCH_INBOX_HOOK), name)
      : null;
    if (fromInbox && fs.existsSync(fromInbox)) return fromInbox;
    const sibling = fileURLToPath(new URL(`../../agent-orchestrator/scripts/hooks/${name}`, import.meta.url));
    return fs.existsSync(sibling) ? sibling : null;
  };
  const hooks = {};
  if (process.env.AGENT_ORCH_RUN && process.env.AGENT_ORCH_TASK) {
    const sh = process.platform !== "win32"
      ? (process.env.AGENT_ORCH_INBOX_HOOK?.endsWith(".sh")
        ? process.env.AGENT_ORCH_INBOX_HOOK
        : fileURLToPath(new URL("../../../integrations/claude/hooks/orch-inbox.sh", import.meta.url)))
      : null;
    if (sh && fs.existsSync(sh)) {
      hooks["agent-orchestrator-relay-inbox"] = {
        PreInvocation: [{ type: "command", command: `AGENT_ORCH_NODE=${quote(process.execPath)} bash ${quote(sh)} PreInvocation`, timeout: 10 }],
      };
    } else {
      const inbox = process.env.AGENT_ORCH_INBOX_HOOK
        || fileURLToPath(new URL("../../agent-orchestrator/scripts/hooks/orch-inbox.mjs", import.meta.url));
      if (inbox && fs.existsSync(inbox)) {
        hooks["agent-orchestrator-relay-inbox"] = {
          PreInvocation: [{ type: "command", command: `${quote(process.execPath)} ${quote(inbox)} PreInvocation`, timeout: 10 }],
        };
      }
    }
    // Hold a Gemini lead back once while worker results or questions wait, as a Claude lead is.
    if (process.env.AGENT_ORCH_COORDINATOR === "1") {
      const stop = hookScript("orch-stop.mjs");
      if (stop) {
        hooks["agent-orchestrator-relay-stop"] = {
          Stop: [{ type: "command", command: `${quote(process.execPath)} ${quote(stop)}`, timeout: 10 }],
        };
      }
    }
  }
  // Gemini keeps run_command in every mode (including --read-only), so always guard delegated shells.
  if (process.env.AGENT_ORCH_TASK) {
    const deny = hookScript("orch-deny.mjs");
    if (deny) {
      hooks["agent-orchestrator-relay-deny"] = {
        PreToolUse: [{
          matcher: "run_command",
          hooks: [{ type: "command", command: `${quote(process.execPath)} ${quote(deny)}`, timeout: 10 }],
        }],
      };
    }
  }
  if (opts.stopHook) {
    // Allow grace past orch-verify-stop's 120s check timeout so timeout errors are reported cleanly.
    hooks["agent-orchestrator-relay-verify-stop"] = {
      Stop: [{ type: "command", command: opts.stopHook, timeout: 130 }],
    };
  }
  if (!Object.keys(hooks).length) return null;
  const agentsDir = ensureSafeDir(dir, [".agy-hooks", ".agents"]);
  const hookDir = path.join(dir, ".agy-hooks");
  const hookFile = path.join(agentsDir, "hooks.json");
  writeFileNoFollow(hookFile, JSON.stringify(hooks, null, 2) + "\n", 0o600);
  return { hookDir, hookFile };
}

async function relay(opts, brief, gitChecked) {
  const dir = opts.outDir || fs.mkdtempSync(path.join(tmpdir(), "antigravity-relay-"));
  assertNoSymlinkDir(dir);
  fs.mkdirSync(dir, { recursive: true });
  const inboxHooks = prepareInboxHooks(dir, opts);
  const files = {
    eventsPath: path.join(dir, "events.jsonl"),
    agyEventsPath: path.join(dir, "agy-events.jsonl"),
    finalPath: path.join(dir, "final.txt"),
    stderrPath: path.join(dir, "stderr.txt"),
  };
  const resultPath = path.join(dir, "result.json");
  const tempResult = `${resultPath}.${process.pid}.tmp`;
  const artifacts = [...Object.values(files), resultPath, tempResult, ...(inboxHooks ? [inboxHooks.hookFile] : [])];
  fs.rmSync(resultPath, { force: true });
  for (const file of Object.values(files)) fs.writeFileSync(file, "", { mode: 0o600 });

  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const agyModel = opts.model && opts.effort ? `${opts.model}-${opts.effort}` : opts.model;
  const result = {
    schema: "delegate-relay.result.v1",
    tool: "antigravity", workdir: opts.cd, startedAt, model: opts.model ?? null, agyModel: agyModel ?? null, effort: opts.effort ?? null,
    noEdit: Boolean(opts.noEdit), readOnly: Boolean(opts.readOnly), sandbox: opts.sandbox || "disabled",
    ...(opts.strictAllowlist || opts.untrusted ? { strictAllowlist: true } : {}),
    ...(opts.untrusted ? { untrusted: true } : {}),
    session: opts.session ?? null, resumed: Boolean(opts.session), sessionId: opts.session ?? null,
    agentVersion: null, finalMessage: "", usage: null, usageEstimate: null, projectConfigPaths: [], ...files,
  };
  // Stamp each normalized event so commandTimes (`slow`) and stuck detection have start/end times.
  const appendEvent = (event) => fs.appendFileSync(
    files.eventsPath,
    JSON.stringify({ ...event, timestamp: new Date().toISOString() }) + "\n",
  );
  const writeStep = stepWriter(result, appendEvent);
  let vendorResult;
  let stopChild;
  let interruption;
  let sawInit = false;
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
  const handlers = signals.map((signal) => () => {
    if (interruption?.status === "aborted") return;
    interruption = { status: "aborted", signal, error: `the relay received ${signal}` };
    stopChild?.(signal);
  });
  signals.forEach((signal, i) => process.on(signal, handlers[i]));
  const setStop = (stop) => { stopChild = stop; };

  const root = gitChecked.ok ? gitChecked.root : null;
  const excludes = gitExcludes(root, dir, artifacts);
  const tripwire = Boolean(opts.readOnly || opts.noEdit);
  const before = tripwire ? gitStatus(opts.cd, root, excludes) : null;
  const beforeSnapshot = tripwire ? snapshotReadOnly(root, excludes) : null;
  let stderrTail = Buffer.alloc(0);
  const recordStderr = (chunk) => {
    fs.appendFileSync(files.stderrPath, chunk);
    process.stderr.write(chunk);
    stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-16384);
  };
  const onEvent = (event) => {
    if (event.event === "init") {
      sawInit = true;
      result.sessionId = event.conversation_id || result.sessionId;
      result.agyModel ??= event.init?.model ?? null;
      appendEvent({ type: "system", subtype: "init", session_id: result.sessionId, model: result.agyModel });
    } else if (event.event === "step_update" && event.step_update) {
      writeStep(event.step_update);
    } else if (event.event === "result") {
      vendorResult = event.result;
    }
  };

  let status = "failed";
  let exitCode = 1;
  let signal = null;
  let error;
  try {
    if (opts.noEdit && !gitChecked.ok) throw new Error(gitChecked.error);
    const env = process.env;
    const args = ["--input-format", "stream-json", "--disable-slash-commands",
      "--output-format", "stream-json", "--mode", "accept-edits",
      "--settings", JSON.stringify(settings(opts, root, { hookDir: inboxHooks?.hookDir }))];
    if (inboxHooks) args.push("--add-dir", inboxHooks.hookDir);
    if (agyModel) args.push("--model", agyModel);
    if (opts.session) args.push("--conversation", opts.session);
    if (opts.sandbox === "enabled") args.push("--sandbox");

    const timeout = (error) => { interruption ??= { status: "timeout", error }; };
    let version = "";
    const probe = await runAgent(["--version"], {
      cwd: opts.cd, env, setStop, timeout: 10000, onTimeout: () => timeout("agy --version timed out"),
      stdout: (chunk) => { version += chunk.toString(); }, stderr: recordStderr,
    });
    if (probe.spawnError?.code === "ENOENT") {
      status = "agent_unavailable";
      exitCode = 127;
      error = "agy was not found on PATH";
    } else if (!interruption && (probe.spawnError || probe.code !== 0)) {
      signal = probe.signal;
      exitCode = probe.code ?? (signal ? 128 + constants.signals[signal] : 1);
      error = probe.spawnError?.message || stderrTail.toString().trim() || "agy --version failed";
    } else if (!interruption) {
      result.agentVersion = version.trim() || null;
      const child = await runAgent(args, {
        cwd: opts.cd, env, brief, stderr: recordStderr, setStop, timeout: opts.timeoutMs,
        onTimeout: (reason) => timeout(reason || `agy timed out after ${opts.timeout}`),
        onEvent, stdout: (chunk) => fs.appendFileSync(files.agyEventsPath, chunk),
      });
      signal = child.signal;
      exitCode = child.code ?? (signal ? 128 + constants.signals[signal] : 1);
      if (child.spawnError?.code === "ENOENT") {
        status = "agent_unavailable";
        exitCode = 127;
        error = "agy was not found on PATH";
      } else if (exitCode === 0 && vendorResult?.status === "SUCCESS") {
        status = "completed";
      } else {
        error = vendorResult?.error || vendorResult?.status
          || stderrTail.toString().trim()
          || child.spawnError?.message
          || (signal ? `agy terminated by ${signal}` : `agy exited ${exitCode} without a successful result`);
      }
    }
  } catch (caught) {
    error = caught.message;
  }

  if (vendorResult) {
    result.sessionId = vendorResult.conversation_id || result.sessionId;
    const { response } = vendorResult;
    if (response && response !== result.finalMessage) {
      appendEvent({ type: "assistant", session_id: result.sessionId, message: {
        role: "assistant", model: result.agyModel, content: [{ type: "text", text: response }],
      } });
    }
    result.finalMessage = vendorResult.error || response || result.finalMessage;
    if (vendorResult.usage && !opts.session) {
      const usage = usageFields(vendorResult.usage);
      result.usage = { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
        cacheReadTokens: usage.cache_read_input_tokens, cacheWriteTokens: usage.cache_creation_input_tokens };
    }
  }
  if (interruption) {
    status = interruption.status;
    error = interruption.error;
    signal = interruption.signal || signal;
    if (signal) exitCode = 128 + constants.signals[signal];
    else if (exitCode === 0 || !result.agentVersion) exitCode = 124;
  }
  const after = gitStatus(opts.cd, root, excludes);
  if (tripwire) {
    const afterSnapshot = snapshotReadOnly(root, excludes);
    result.readOnlyViolation = readOnlyVerdict(beforeSnapshot, afterSnapshot, before, after);
    if (result.readOnlyViolation && status === "completed") {
      status = "failed";
      const paths = changedPaths(root, beforeSnapshot, afterSnapshot, before, after);
      result.readOnlyChangedPaths = paths;
      const detail = paths.length ? paths.slice(0, 20).map((file) => JSON.stringify(file)).join(", ") : "paths unavailable";
      const more = paths.length > 20 ? ` and ${paths.length - 20} more (see result.json)` : "";
      result.terminalReason = opts.noEdit ? "no_edit_violation" : "read_only_violation";
      result.error = `${opts.noEdit ? "no-edit" : "read-only"} violation: the worktree or index changed during the Antigravity run: ${detail}${more}`;
    }
  }
  if (status !== "completed" && exitCode === 0) exitCode = 1;
  const finished = Date.now();
  Object.assign(result, {
    status, exitCode, signal, touchedFiles: after, finishedAt: new Date(finished).toISOString(),
  });
  if (status !== "completed") {
    result.error ??= failureText(String(error || "agy failed"));
    result.stderrTail = stderrTail.toString().trimEnd().split(/\r?\n/).filter(Boolean).slice(-20);
  }
  if (!sawInit && result.sessionId) appendEvent({ type: "system", subtype: "init", session_id: result.sessionId, model: result.agyModel });
  const usage = result.usage;
  appendEvent({
    type: "result", subtype: status === "completed" ? "success" : "error_during_execution",
    session_id: result.sessionId, is_error: status !== "completed",
    result: result.error ?? result.finalMessage,
    // Like usage, agy's reported duration includes earlier turns on resume.
    duration_ms: opts.session || vendorResult?.duration_seconds == null
      ? finished - started : Math.round(vendorResult.duration_seconds * 1000),
    ...(usage && { usage: {
      input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
      cache_read_input_tokens: usage.cacheReadTokens, cache_creation_input_tokens: usage.cacheWriteTokens,
    } }),
  });
  fs.writeFileSync(files.finalPath, result.finalMessage);
  fs.writeFileSync(tempResult, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tempResult, resultPath);
  signals.forEach((name, i) => process.off(name, handlers[i]));
  process.stdout.write([
    "--- antigravity final report ---", result.finalMessage || "(no final message captured)", "--- end report ---", "",
    `relay: ${status} (exit ${exitCode}${signal ? `, ${signal}` : ""}) · agy ${result.agentVersion ?? "?"}`,
    ...(result.sessionId ? [`session id (resume with --session): ${result.sessionId}`] : []),
    ...(result.error ? [result.error] : []), `result: ${resultPath}`, "",
  ].join("\n"));
  return exitCode;
}

let opts;
let brief;
let gitChecked;
try {
  opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  gitChecked = inspectGitRoot(opts.cd);
  checkWriteAllows(opts, gitChecked.root);
  brief = fs.readFileSync(opts.brief ?? 0, "utf8");
  if (!brief.trim()) throw new Error("empty brief (pass --brief FILE or pipe the brief on stdin)");
} catch (error) {
  console.error(`antigravity relay: ${error.message}`);
  process.exit(2);
}

try {
  process.exitCode = await relay(opts, brief, gitChecked);
} catch (error) {
  console.error(`antigravity relay: ${error.message}`);
  process.exitCode = 1;
}
