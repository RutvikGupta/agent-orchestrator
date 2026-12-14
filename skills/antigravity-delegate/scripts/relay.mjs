#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { constants, homedir, tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { readOnlyVerdict, snapshotReadOnly } from "./tripwire.mjs";
const HELP = `Usage: node relay.mjs [options]

  --brief FILE                   Read the brief from FILE (default: stdin).
  --cd DIR                       Set the workspace (default: current directory).
  --out-dir DIR                  Write artifacts here (default: fresh temp directory).
  --model ID                     Select a Antigravity model.
  --effort LEVEL                 Append -LEVEL to the model ID when both are supplied.
  --session ID                   Resume a Antigravity session with the new brief.
  --read-only                    Deny file writes and check git status.
  --no-edit                      Keep shell access, deny repo file writes and check git status.
  --sandbox enabled|disabled     Set Antigravity's terminal sandbox mode.
  --allow RULE                   Add a permission allow rule (repeatable).
  --deny RULE                    Add a permission deny rule (repeatable).
  --timeout DUR                  Stop the run after a duration such as 1h30m or 45s.
  -h, --help                     Show this help.
`;

function parseArgs(argv) {
  const opts = { cd: process.cwd(), allow: [], deny: [] };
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
      case "--cd": opts.cd = path.resolve(next()); break;
      case "--out-dir": opts.outDir = path.resolve(next()); break;
      case "--model": opts.model = next(); break;
      case "--effort": opts.effort = next(); break;
      case "--session": opts.session = next(); break;
      case "--read-only": opts.readOnly = true; break;
      case "--no-edit": opts.noEdit = true; break;
      case "--sandbox": opts.sandbox = next(); break;
      case "--allow": opts.allow.push(next()); break;
      case "--deny": opts.deny.push(next()); break;
      case "--timeout": opts.timeout = next(); break;
      default: throw new Error(`unknown option: ${flag}`);
    }
  }
  if (opts.noEdit && process.platform === "win32") {
    throw new Error("--no-edit is not supported on Windows yet");
  }
  if (opts.readOnly && opts.noEdit) {
    throw new Error("--read-only and --no-edit are mutually exclusive");
  }
  if (opts.sandbox && !["enabled", "disabled"].includes(opts.sandbox)) {
    throw new Error("--sandbox must be enabled or disabled");
  }
  if (opts.model && !/^[\w][\w.:/@,=\[\]-]*$/.test(opts.model)) throw new Error("invalid --model");
  if (opts.effort && !/^[\w][\w-]*$/.test(opts.effort)) throw new Error("invalid --effort");
  if (opts.session && !/^[\w][\w.:-]*$/.test(opts.session)) throw new Error("invalid --session");
  for (const [flag, rules] of [["--allow", opts.allow], ["--deny", opts.deny]]) {
    for (const rule of rules) {
      const match = /^(?:Shell|Read|Write|WebFetch|Mcp)\(([^\r\n\0]*)\)$/.exec(rule);
      if (match?.[0] !== rule || !match[1].trim()) {
        throw new Error(`${flag} requires a permission rule: Shell(...), Read(...), Write(...), WebFetch(...) or Mcp(...)`);
      }
    }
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

function readConfig(file, label) {
  try {
    if (!fs.statSync(file).isFile()) throw new Error("expected a regular file");
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    if (config === null || typeof config !== "object" || Array.isArray(config)) throw new Error("expected an object");
    return config;
  } catch (error) {
    if (error.code === "ENOENT") {
      // Treat a dangling config symlink as an unreadable file, not a missing config.
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    }
    // A JSON syntax error can include private config values.
    throw new Error(`could not read or parse ${label} Antigravity config at ${file}`);
  }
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

function settings(opts, root) {
  const file = path.join(homedir(), ".gemini", "antigravity-cli", "settings.json");
  const saved = readConfig(file, "user")?.permissions ?? {};
  const sandbox = opts.sandbox === "enabled";
  const deny = [...(saved.deny || []), "execute_url(*)"];
  if (opts.readOnly) deny.push("write_file(*)");
  if (opts.noEdit && root) deny.push(`write_file(${root})`);
  if (sandbox) deny.push("unsandboxed(*)");
  if (opts.allow.length || opts.deny.length) throw new Error("permission translation unavailable");
  return {
    agentMode: "accept-edits", enableTerminalSandbox: sandbox,
    toolPermission: sandbox ? "proceed-in-sandbox" : "always-proceed",
    permissions: { ...saved, deny },
  };
}

function gitOptions(cwd) {
  return { cwd, encoding: "utf8", timeout: 5000, windowsHide: true };
}

function gitExcludes(root, artifacts) {
  if (!root) return [];
  // Git may canonicalize the checkout (for example, /var to /private/var on macOS).
  const realDir = fs.realpathSync(path.dirname(artifacts[0]));
  return artifacts
    .map((file) => path.relative(root, path.join(realDir, path.basename(file))))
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
  return (step) => {
    const { step_index: index, state, step_type: type, tool_info: tool } = step;
    const session_id = result.sessionId;
    const id = `agy-${index}`;
    const assistant = (content) => append({
      type: "assistant", session_id, message: {
        id, role: "assistant", model: result.cursorModel, content,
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
      }
      if (state === "ACTIVE") return;
      let output = tool?.error?.message || tool?.output || "";
      const exit = name === "Bash" && /^Command exited with code (-?\d+)\./.exec(output);
      const failed = exit && Number(exit[1]) !== 0;
      if (failed) output = `Exit code ${exit[1]}\n${output}`;
      if (/permission denied|permission check failed/i.test(output)) output = `Permission to use ${name} has been denied\n${output}`;
      const content = [{ type: "tool_result", tool_use_id: id, content: output,
        is_error: Boolean(state === "ERROR" || tool?.error || failed) }];
      append({ type: "user", session_id, message: { role: "user", content } });
    }
  };
}

function scanLines(onLine) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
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

async function runAgent(args, { cwd, env, stdout, stderr, timeout, onTimeout, setStop }) {
  const child = spawn("agy", args, {
    cwd, env, detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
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
    setStop(stop);
    child.stdout.on("data", stdout);
    child.stderr.on("data", stderr);
    child.on("error", (error) => { spawnError = error; });
    child.once("exit", () => {
      // An inherited pipe from a background command can otherwise keep 'close' from firing.
      clearTimeout(timer);
      drain = setTimeout(closePipes, 250);
    });
    child.once("close", (code, signal) => {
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
  return message;
}

async function relay(opts, brief) {
  const dir = opts.outDir || fs.mkdtempSync(path.join(tmpdir(), "antigravity-relay-"));
  fs.mkdirSync(dir, { recursive: true });
  const files = {
    eventsPath: path.join(dir, "events.jsonl"),
    cursorEventsPath: path.join(dir, "cursor-events.jsonl"),
    finalPath: path.join(dir, "final.txt"),
    stderrPath: path.join(dir, "stderr.txt"),
  };
  const resultPath = path.join(dir, "result.json");
  const tempResult = `${resultPath}.${process.pid}.tmp`;
  const artifacts = [...Object.values(files), resultPath, tempResult];
  fs.rmSync(resultPath, { force: true });
  for (const file of Object.values(files)) fs.writeFileSync(file, "", { mode: 0o600 });

  const startedAt = new Date().toISOString();
  const started = Date.now();
  const cursorModel = opts.model && opts.effort ? `${opts.model}-${opts.effort}` : opts.model;
  const result = {
    schema: "delegate-relay.result.v1",
    tool: "antigravity", workdir: opts.cd, startedAt, model: opts.model ?? null, cursorModel: cursorModel ?? null, effort: opts.effort ?? null,
    noEdit: Boolean(opts.noEdit), readOnly: Boolean(opts.readOnly), sandbox: opts.sandbox || "disabled",
    session: opts.session ?? null, resumed: Boolean(opts.session), sessionId: opts.session ?? null,
    agentVersion: null, finalMessage: "", usage: null, usageEstimate: null, projectConfigPaths: [], ...files,
  };
  const appendEvent = (event) => fs.appendFileSync(files.eventsPath, JSON.stringify(event) + "\n");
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

  const gitChecked = inspectGitRoot(opts.cd);
  const root = gitChecked.ok ? gitChecked.root : null;
  const excludes = gitExcludes(root, artifacts);
  const tripwire = Boolean(opts.readOnly || opts.noEdit);
  const before = tripwire ? gitStatus(opts.cd, root, excludes) : null;
  const beforeSnapshot = tripwire ? snapshotReadOnly(root, excludes) : null;
  let stderrTail = Buffer.alloc(0);
  const recordStderr = (chunk) => {
    fs.appendFileSync(files.stderrPath, chunk);
    process.stderr.write(chunk);
    stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-16384);
  };
  const scanner = scanLines((line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event !== "object") return;
    if (event.event === "init") {
      sawInit = true;
      result.sessionId = event.conversation_id || result.sessionId;
      result.cursorModel ??= event.init?.model ?? null;
      appendEvent({ type: "system", subtype: "init", session_id: result.sessionId, model: result.cursorModel });
    } else if (event.event === "step_update" && event.step_update) {
      writeStep(event.step_update);
    } else if (event.event === "result") {
      vendorResult = event.result;
    }
  });

  let status = "failed";
  let exitCode = 1;
  let signal = null;
  let error;
  try {
    if (opts.noEdit && !gitChecked.ok) throw new Error(gitChecked.error);
    const env = process.env;
    const args = ["-p", brief, "--output-format", "stream-json", "--mode", "accept-edits",
      "--settings", JSON.stringify(settings(opts, root))];
    if (cursorModel) args.push("--model", cursorModel);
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
        cwd: opts.cd, env, stderr: recordStderr, setStop, timeout: opts.timeoutMs,
        onTimeout: () => timeout(`agy timed out after ${opts.timeout}`),
        stdout(chunk) {
          fs.appendFileSync(files.cursorEventsPath, chunk);
          scanner.push(chunk);
        },
      });
      scanner.finish();
      signal = child.signal;
      exitCode = child.code ?? (signal ? 128 + constants.signals[signal] : 1);
      if (child.spawnError?.code === "ENOENT") {
        status = "agent_unavailable";
        exitCode = 127;
        error = "agy was not found on PATH";
      } else if (exitCode === 0 && vendorResult?.status === "SUCCESS") {
        status = "completed";
      } else {
        error = child.spawnError?.message
          || vendorResult?.error || vendorResult?.status
          || stderrTail.toString().trim()
          || (signal ? `agy terminated by ${signal}` : `agy exited ${exitCode} without a successful result`);
      }
    }
  } catch (caught) {
    error = caught.message;
  }

  if (vendorResult) {
    result.sessionId = vendorResult.conversation_id || result.sessionId;
    result.finalMessage = vendorResult.error || vendorResult.response || result.finalMessage;
    if (vendorResult.usage) {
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
    result.readOnlyViolation = readOnlyVerdict(beforeSnapshot, snapshotReadOnly(root, excludes), before, after);
    if (result.readOnlyViolation && status === "completed") {
      status = "failed";
      error = opts.noEdit
        ? "no-edit violation: the worktree or index changed during the Antigravity run"
        : "read-only violation: the worktree or index changed during the Antigravity run";
    }
  }
  if (status !== "completed" && exitCode === 0) exitCode = 1;
  Object.assign(result, {
    status, exitCode, signal, touchedFiles: after, finishedAt: new Date().toISOString(),
  });
  if (status !== "completed") {
    result.error = failureText(String(error || "agy failed"));
    result.stderrTail = stderrTail.toString().trimEnd().split(/\r?\n/).filter(Boolean).slice(-20);
  }
  if (!sawInit && result.sessionId) appendEvent({ type: "system", subtype: "init", session_id: result.sessionId, model: result.cursorModel });
  const usage = result.usage;
  appendEvent({
    type: "result", subtype: status === "completed" ? "success" : "error_during_execution",
    session_id: result.sessionId, is_error: status !== "completed",
    result: result.error ?? result.finalMessage, duration_ms: vendorResult?.duration_seconds != null ? Math.round(vendorResult.duration_seconds * 1000) : Date.now() - started,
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
try {
  opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    process.exit(0);
  }
  brief = fs.readFileSync(opts.brief ?? 0, "utf8");
  if (!brief.trim()) throw new Error("empty brief (pass --brief FILE or pipe the brief on stdin)");
} catch (error) {
  console.error(`antigravity relay: ${error.message}`);
  process.exit(2);
}

try {
  process.exitCode = await relay(opts, brief);
} catch (error) {
  console.error(`antigravity relay: ${error.message}`);
  process.exitCode = 1;
}
