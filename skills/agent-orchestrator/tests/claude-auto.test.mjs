import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, readJson, writeJson } from "./helpers.mjs";
import { autoBlockedReason } from "../scripts/lib/claude.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CLAUDE_RELAY = path.join(REPO_ROOT, "skills", "claude-delegate", "scripts", "relay.mjs");

const relayArgs = (task) => readJson(path.join(task.outDir, "invocation.json")).argv;

function flagValues(argv, flag) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1] !== undefined) out.push(argv[++i]);
  }
  return out;
}

function multiValues(argv, flag) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== flag) continue;
    while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out.push(argv[++i]);
  }
  return out;
}

function writeFakeClaude(binDir, body) {
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "claude"), `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.1.352 (Claude Code)"); process.exit(0); }
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (process.argv[2] === "agents") { console.log("[]"); process.exit(0); }
${body}
`, { mode: 0o755 });
}

test("real claude relay: default argv/profile byte-identical, --auto switches mode/tools/dirs/settings", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-auto-relay-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  const work = path.join(root, "work");
  for (const d of [home, tmp, work]) fs.mkdirSync(d, { recursive: true });

  writeFakeClaude(bin, `
const fs = require("node:fs");
fs.writeFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "sess-1" }));
`);

  const runRelay = (id, flags) => {
    const out = path.join(root, id);
    const capture = path.join(root, `${id}.json`);
    const child = spawnSync(process.execPath, [CLAUDE_RELAY, "--cd", work, "--out-dir", out, "--model", "claude-haiku-5-5", ...flags], {
      input: "Reply ok.",
      encoding: "utf8",
      timeout: 20000,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), TMPDIR: tmp, CAPTURE: capture },
    });
    assert.equal(child.status, 0, `${id}: ${child.stderr}`);
    return {
      out,
      argv: readJson(capture),
      profile: readJson(path.join(out, "profile.json")),
      result: readJson(path.join(out, "result.json")),
    };
  };

  // 1. Default (non-auto) write invocation must stay byte-identical to today's command line and settings.
  const def = runRelay("default", ["--no-sandbox", "--allow-publish"]);
  const expectedDefaultArgv = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--tools", "Read,Glob,Grep,Edit,Write,Bash,WebSearch,WebFetch",
    "--strict-mcp-config",
    "--disallowedTools", "mcp__*",
    "--disable-slash-commands",
    "--settings", path.join(def.out, "profile.json"),
    "--add-dir", home, tmp,
    "--permission-mode", "acceptEdits",
    "--allowedTools", "WebSearch,WebFetch,Bash",
    "--model", "claude-haiku-5-5",
  ];
  assert.deepEqual(def.argv, expectedDefaultArgv);
  assert.equal(def.profile.autoMode, undefined);
  assert.equal(def.profile.permissions.denyInsteadOfPrompting, undefined);
  assert.deepEqual(def.profile.sandbox, { enabled: false });
  assert.equal(def.result.auto, undefined);
  assert.equal(def.result.permissionDenials, undefined);

  // 2. --auto write invocation: auto mode, --permission-prompts none, no bare Bash in --allowedTools,
  // no $HOME in --add-dir, autoMode.classifyAllShell + $defaults + narrow allow rule, denyInsteadOfPrompting,
  // existing deny rules preserved.
  const allowRule = "running orchestrator CLI commands (node /path/to/orch.mjs inbox/ask/cost)";
  const auto = runRelay("auto", ["--no-sandbox", "--allow-publish", "--auto", "--auto-allow", allowRule]);
  assert.equal(auto.argv[auto.argv.indexOf("--permission-mode") + 1], "auto");
  assert.equal(auto.argv[auto.argv.indexOf("--permission-prompts") + 1], "none");
  assert.equal(auto.argv[auto.argv.indexOf("--tools") + 1], "Read,Glob,Grep,Edit,Write,Bash,WebSearch,WebFetch");
  const autoAllowed = auto.argv[auto.argv.indexOf("--allowedTools") + 1].split(",");
  assert.deepEqual(autoAllowed, ["WebSearch", "WebFetch"]);
  assert.ok(!autoAllowed.includes("Bash"), "bare Bash must not be pre-approved under --auto");
  const autoDirs = multiValues(auto.argv, "--add-dir");
  assert.deepEqual(autoDirs, [tmp]);
  assert.ok(!autoDirs.includes(home), "$HOME must not be in --add-dir under --auto");
  assert.deepEqual(auto.profile.autoMode, {
    classifyAllShell: true,
    allow: ["$defaults", allowRule],
  });
  assert.equal(auto.profile.permissions.denyInsteadOfPrompting, true);
  assert.deepEqual(auto.profile.permissions.deny, def.profile.permissions.deny);
  assert.equal(auto.result.auto, true);

  // 3. --auto without --auto-allow sets classifyAllShell only (omits allow key so user/default lists are untouched).
  const autoBare = runRelay("auto-bare", ["--no-sandbox", "--allow-publish", "--auto"]);
  assert.deepEqual(autoBare.profile.autoMode, { classifyAllShell: true });
  assert.equal(autoBare.profile.autoMode.allow, undefined);

  // 4. --auto with --no-edit keeps outDir alongside $TMPDIR and still omits $HOME.
  const autoNoEdit = runRelay("auto-no-edit", ["--no-sandbox", "--no-edit", "--auto"]);
  const noEditDirs = multiValues(autoNoEdit.argv, "--add-dir");
  assert.deepEqual(noEditDirs, [tmp, autoNoEdit.out]);
  assert.ok(!noEditDirs.includes(home));

  // 5. Sandboxed --auto sets sandbox.autoAllowBashIfSandboxed: false.
  const autoSandbox = runRelay("auto-sandbox", ["--auto"]);
  assert.ok(autoSandbox.profile.permissions.deny.includes("Bash(git commit *)"));
  assert.ok(autoSandbox.profile.permissions.deny.includes("Bash(git push *)"));
  assert.equal(autoSandbox.profile.sandbox.enabled, true);
  assert.equal(autoSandbox.profile.sandbox.autoAllowBashIfSandboxed, false);

  // 6. Direct relay refusals (exit 2).
  for (const [label, badFlags, pattern] of [
    ["auto+read-only", ["--auto", "--read-only"], /--auto and --read-only are mutually exclusive/],
    ["auto+skip", ["--auto", "--dangerously-skip-permissions"], /--auto and --dangerously-skip-permissions are mutually exclusive/],
    ["auto-allow without auto", ["--auto-allow", "rule"], /--auto-allow requires --auto/],
  ]) {
    const out = path.join(root, `bad-${label.replace(/\W+/g, "-")}`);
    const child = spawnSync(process.execPath, [CLAUDE_RELAY, "--cd", work, "--out-dir", out, ...badFlags], {
      input: "Reply ok.",
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp },
    });
    assert.equal(child.status, 2, `${label}: expected exit 2, got ${child.status}: ${child.stderr}`);
    assert.match(child.stderr, pattern, label);
  }
});

test("real claude relay records multi-turn permission denials and fails on blocking_limit", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-auto-denials-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  const work = path.join(root, "work");
  for (const d of [home, tmp, work]) fs.mkdirSync(d, { recursive: true });

  writeFakeClaude(bin, `
const mode = process.env.SCENARIO;
const emit = (o) => console.log(JSON.stringify(o));
emit({ type: "system", subtype: "init", session_id: "sess-d" });
emit({
  type: "assistant",
  message: {
    content: [
      { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "git push --force origin main" } },
      { type: "tool_use", id: "tu-2", name: "Bash", input: { command: "cat ~/.ssh/id_rsa " + "x".repeat(300) } },
    ],
  },
});
emit({
  type: "system",
  subtype: "permission_denied",
  tool_name: "Bash",
  tool_use_id: "tu-1",
  decision_reason_type: "subcommandResults",
  decision_reason: "Denied by rule Bash(git push --force*)",
  message: "Permission to use Bash has been denied.",
});
emit({
  type: "system",
  subtype: "permission_denied",
  tool_name: "Bash",
  tool_use_id: "tu-2",
  decision_reason_type: "classifier",
  decision_reason: "Blocked by auto mode classifier: reading private SSH key",
  message: "Blocked by auto mode classifier",
});
if (mode === "blocking-limit") {
  emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: false,
    terminal_reason: "blocking_limit",
    result: "",
    session_id: "sess-d",
    permission_denials: [
      { tool_name: "Bash", tool_use_id: "tu-1", tool_input: { command: "git push --force origin main" } },
    ],
  });
} else {
  // Emit two result events (as happens with background tasks) to verify dedup + accumulation.
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    terminal_reason: "completed",
    result: "Still working",
    session_id: "sess-d",
    permission_denials: [
      { tool_name: "Bash", tool_use_id: "tu-1", tool_input: { command: "git push --force origin main" } },
    ],
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    terminal_reason: "completed",
    result: "Stopped after refusal.",
    session_id: "sess-d",
    permission_denials: [
      { tool_name: "Bash", tool_use_id: "tu-2", tool_input: { command: "cat ~/.ssh/id_rsa " + "x".repeat(300) } },
    ],
  });
}
`);

  const runScenario = (scenario, expectedExit) => {
    const out = path.join(root, scenario);
    const child = spawnSync(process.execPath, [CLAUDE_RELAY, "--cd", work, "--out-dir", out, "--no-sandbox", "--auto"], {
      input: "Do the thing.",
      encoding: "utf8",
      timeout: 20000,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, TMPDIR: tmp, SCENARIO: scenario },
    });
    assert.equal(child.status, expectedExit, `${scenario}: ${child.stdout}\n${child.stderr}`);
    return { child, result: readJson(path.join(out, "result.json")) };
  };

  const multi = runScenario("multi-turn", 0);
  assert.equal(multi.result.auto, true);
  assert.equal(multi.result.permissionDenials.length, 2);
  assert.equal(multi.result.permissionDenials[0].tool, "Bash");
  assert.equal(multi.result.permissionDenials[0].input, "git push --force origin main");
  assert.match(multi.result.permissionDenials[0].reason, /Denied by rule/);
  assert.equal(multi.result.permissionDenials[1].reasonType, "classifier");
  assert.ok(multi.result.permissionDenials[1].input.length <= 240, "long commands should be truncated");
  assert.ok(multi.result.permissionDenials[1].input.endsWith("…"));
  assert.match(multi.child.stdout, /auto mode refused 2 actions/);

  const limited = runScenario("blocking-limit", 1);
  assert.equal(limited.result.status, "failed");
  assert.equal(limited.result.terminalReason, "blocking_limit");
  assert.equal(limited.result.permissionDenials.length, 2);
  assert.match(limited.result.error, /auto mode refused 2 actions/);
});

test("start --auto refusals, AGENT_ORCH_CLAUDE_AUTO=1, --no-auto, and resume carry-over", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const brief = f.brief("auto-check");

  // Refusals (exit 2) for non-Claude agents, --read-only, --dangerously-skip-permissions, --auto + --no-auto.
  for (const [label, extra, pattern] of [
    ["codex", ["--agent", "codex", "--tier", "standard", "--auto"], /--auto applies to Claude tasks only/],
    ["gemini", ["--agent", "gemini", "--tier", "standard", "--auto"], /--auto applies to Claude tasks only/],
    ["command", ["--agent", "command", "--auto", "--", "echo", "hi"], /--auto applies to Claude tasks only/],
    ["read-only", ["--agent", "claude", "--tier", "light", "--read-only", "--auto"], /cannot combine --auto and --read-only/],
    ["skip-perms", ["--agent", "claude", "--tier", "light", "--auto", "--", "--dangerously-skip-permissions"], /cannot combine --auto and --dangerously-skip-permissions/],
    ["both", ["--agent", "claude", "--tier", "light", "--auto", "--no-auto"], /cannot combine --auto and --no-auto/],
  ]) {
    const argv = extra.includes("command")
      ? ["start", run.id, `bad-${label}`, "--why", "test", ...extra]
      : ["start", run.id, `bad-${label}`, "--why", "test", "--brief", brief, ...extra];
    const res = await f.command(argv, { code: 2 });
    assert.match(res.stderr, pattern, label);
  }

  // Default start without --auto passes neither --auto nor --auto-allow.
  const defTask = await f.start(run, "def-write", { agent: "claude", flags: ["--tier", "light"] });
  await f.ready(defTask);
  const defArgv = relayArgs(defTask);
  assert.ok(!defArgv.includes("--auto"));
  assert.ok(!defArgv.includes("--auto-allow"));
  await f.finished(run, "def-write");

  // Explicit --auto passes --auto and narrow --auto-allow naming orch.mjs.
  const autoTask = await f.start(run, "exp-auto", { agent: "claude", flags: ["--tier", "light", "--auto"] });
  await f.ready(autoTask);
  const autoArgv = relayArgs(autoTask);
  assert.ok(autoArgv.includes("--auto"));
  const allows = flagValues(autoArgv, "--auto-allow");
  assert.equal(allows.length, 1);
  assert.match(allows[0], /orch\.mjs/);
  assert.match(allows[0], /inbox/);
  assert.match(allows[0], /start/);
  await f.finished(run, "exp-auto");

  // Resume of an --auto task carries --auto forward; --no-auto turns it off.
  const resumedAuto = await f.start(run, "exp-auto");
  await f.ready(resumedAuto);
  assert.ok(relayArgs(resumedAuto).includes("--auto"));
  await f.finished(run, "exp-auto");

  const resumedOff = await f.start(run, "exp-auto", { flags: ["--no-auto"] });
  await f.ready(resumedOff);
  assert.ok(!relayArgs(resumedOff).includes("--auto"));
  await f.finished(run, "exp-auto");

  // Sandboxed --auto cannot delegate, so its --auto-allow omits start/wait/result.
  const sbAuto = await f.start(run, "sb-auto", { agent: "claude", flags: ["--tier", "light", "--sandbox", "--auto"] });
  await f.ready(sbAuto);
  const sbAllows = flagValues(relayArgs(sbAuto), "--auto-allow");
  assert.equal(sbAllows.length, 1);
  assert.ok(flagValues(relayArgs(sbAuto), "--deny").includes("Bash(gh pr create)"));
  assert.match(sbAllows[0], /inbox/);
  assert.doesNotMatch(sbAllows[0], /\bstart\b/);
  await f.finished(run, "sb-auto");

  // AGENT_ORCH_CLAUDE_AUTO=1 enables --auto for Claude write tasks only, not codex / read-only / no-edit / --no-auto.
  const env = { AGENT_ORCH_CLAUDE_AUTO: "1" };
  const envWrite = await f.start(run, "env-write", { agent: "claude", flags: ["--tier", "light"], env });
  await f.ready(envWrite);
  assert.ok(relayArgs(envWrite).includes("--auto"));
  await f.finished(run, "env-write");

  const envNoAuto = await f.start(run, "env-no-auto", { agent: "claude", flags: ["--tier", "light", "--no-auto"], env });
  await f.ready(envNoAuto);
  assert.ok(!relayArgs(envNoAuto).includes("--auto"));
  await f.finished(run, "env-no-auto");

  // Follow-up resume under AGENT_ORCH_CLAUDE_AUTO=1 keeps the explicit --no-auto choice.
  const envNoAutoResume = await f.start(run, "env-no-auto", { env });
  await f.ready(envNoAutoResume);
  assert.ok(!relayArgs(envNoAutoResume).includes("--auto"));
  await f.finished(run, "env-no-auto");

  const envRo = await f.start(run, "env-ro", { agent: "claude", flags: ["--tier", "light", "--read-only"], env });
  await f.ready(envRo);
  assert.ok(!relayArgs(envRo).includes("--auto"));
  await f.finished(run, "env-ro");

  const envNe = await f.start(run, "env-ne", { agent: "claude", flags: ["--tier", "light", "--no-edit"], env });
  await f.ready(envNe);
  assert.ok(!relayArgs(envNe).includes("--auto"));
  await f.finished(run, "env-ne");

  const envCodex = await f.start(run, "env-codex", { agent: "codex", flags: ["--tier", "standard"], env });
  await f.ready(envCodex);
  assert.ok(!relayArgs(envCodex).includes("--auto"));
  await f.finished(run, "env-codex");

  // Finding 1: AGENT_ORCH_CLAUDE_AUTO=1 + --dangerously-skip-permissions is refused (exit 2),
  // rather than silently dropping auto mode; explicit --no-auto still overrides the env var.
  const envSkip = await f.command(
    ["start", run.id, "env-skip", "--agent", "claude", "--tier", "light", "--why", "test", "--brief", brief, "--", "--dangerously-skip-permissions"],
    { code: 2, env },
  );
  assert.match(envSkip.stderr, /cannot combine --auto and --dangerously-skip-permissions/);

  const envNoAutoSkip = await f.start(run, "env-no-auto-skip", {
    agent: "claude",
    flags: ["--tier", "light", "--no-auto", "--", "--dangerously-skip-permissions"],
    env,
  });
  await f.ready(envNoAutoSkip);
  assert.ok(!relayArgs(envNoAutoSkip).includes("--auto"));
  assert.ok(relayArgs(envNoAutoSkip).includes("--dangerously-skip-permissions"));
  await f.finished(run, "env-no-auto-skip");
});

test("plan --check validates auto field and dispatch passes --auto / --no-auto", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const makePlan = (name, tasks) => {
    const file = path.join(run.dir, `${name}.json`);
    for (const task of tasks) {
      const bf = path.join(run.dir, task.brief);
      fs.mkdirSync(path.dirname(bf), { recursive: true });
      fs.writeFileSync(bf, `# ${task.id}\n\nDo the work.\n`);
    }
    fs.writeFileSync(file, JSON.stringify({ goal: "test auto plan", tasks }));
    return file;
  };

  // Invalid plans refused by plan --check.
  for (const [name, patch, pattern] of [
    ["non-bool", { auto: "yes" }, /auto must be true or false/],
    ["wrong-agent", { agent: "codex", tier: "standard", auto: true }, /auto applies to Claude tasks only/],
    ["read-only", { readOnly: true, owns: [], auto: true }, /cannot set both auto and readOnly/],
  ]) {
    const badFile = makePlan(`bad-${name}`, [{
      id: "t1", goal: "test", agent: "claude", tier: "light", why: "test",
      owns: ["a.txt"], uses: [], produces: [], dependsOn: [], brief: "briefs/t1.md",
      ...patch,
    }]);
    const res = await f.command(["plan", run.id, badFile, "--check"], { code: 1 });
    assert.match(res.stderr, pattern, name);
  }

  // Valid plan with auto: true and auto: false.
  const goodFile = makePlan("good", [
    {
      id: "t-on", goal: "auto on", agent: "claude", tier: "light", why: "test",
      auto: true, owns: ["a.txt"], uses: [], produces: [], dependsOn: [], brief: "briefs/t-on.md",
    },
    {
      id: "t-off", goal: "auto off", agent: "claude", tier: "light", why: "test",
      auto: false, owns: ["b.txt"], uses: [], produces: [], dependsOn: [], brief: "briefs/t-off.md",
    },
  ]);
  const checked = await f.command(["plan", run.id, goodFile, "--check"]);
  assert.match(checked.stdout, /write\+auto/);
  await f.command(["plan", run.id, goodFile]);

  const dry = await f.command(["dispatch", run.id, "--dry-run"]);
  assert.match(dry.stdout, /t-on.*auto/);

  // Dispatch under AGENT_ORCH_CLAUDE_AUTO=1: t-on gets --auto, t-off explicitly overrides env with --no-auto.
  await f.command(["dispatch", run.id], { env: { AGENT_ORCH_CLAUDE_AUTO: "1" } });
  await f.finished(run, "t-on");
  await f.finished(run, "t-off");

  const onTask = readJson(path.join(run.dir, "tasks", "t-on", "task.json"));
  const offTask = readJson(path.join(run.dir, "tasks", "t-off", "task.json"));
  assert.equal(onTask.auto, true);
  assert.equal(offTask.auto, false);
  assert.ok(relayArgs(onTask).includes("--auto"));
  assert.ok(!relayArgs(offTask).includes("--auto"));
});

test("denials show in status/result, stop-dead becomes failed (not hanging/completed), and stats prints auto table only when present", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  // Stats with no auto tasks omits byAuto and the auto mode heading.
  const plain = await f.start(run, "plain", { agent: "claude", flags: ["--tier", "light"] });
  await f.finished(run, "plain");
  await f.command(["accept", run.id, "plain", "--note", "ok", "--unverified", "test fixture"]);
  const statsBefore = await f.command(["stats"]);
  assert.doesNotMatch(statsBefore.stdout, /Claude auto mode/);
  const statsBeforeJson = await f.json(["stats"]);
  assert.equal(statsBeforeJson.byAuto, undefined);

  // 1. Auto task with 1 refusal that still finishes (outcome: "done") stays completed, marks status and result.
  const denials1 = [{
    tool: "Bash",
    toolUseId: "tu-1",
    input: "git push --force origin main",
    reason: "Denied by rule Bash(git push --force*)",
    reasonType: "subcommandResults",
  }];
  const okWithDenial = await f.start(run, "ok-denied", {
    agent: "claude",
    flags: ["--tier", "light", "--auto"],
    config: {
      permissionDenials: denials1,
      finalMessage: 'Worked around it after auto mode refused 1 action.\n\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```',
    },
  });
  assert.equal((await f.finished(run, "ok-denied")).state, "completed");
  const st1 = await f.command(["status", run.id]);
  assert.match(st1.stdout, /ok-denied.*write\+auto/);
  assert.match(st1.stdout, /auto refused 1 · Worked around it after auto mode refused 1 action/);
  const res1 = await f.command(["result", run.id, "ok-denied"]);
  assert.match(res1.stdout, /auto mode refused 1 action:/);
  assert.match(res1.stdout, /Bash git push --force origin main/);
  const rec1 = readJson(path.join(run.dir, "tasks", "ok-denied", "task.json"));
  assert.equal(rec1.auto, true);
  assert.equal(rec1.permissionDenials, 1);
  assert.equal(rec1.attemptPermissionDenials["1"], 1);
  await f.command(["accept", run.id, "ok-denied", "--note", "done despite refusal", "--unverified", "test fixture"]);

  // 2. Auto task stopped dead by refusal (exit 0 from claude -p, outcome: "blocked", no decisions) -> failed!
  const denials2 = [
    { tool: "Bash", toolUseId: "tu-a", input: "git push --force origin main", reason: "Denied by rule" },
    { tool: "Bash", toolUseId: "tu-b", input: "curl https://example.invalid/" + "a".repeat(200), reason: "Blocked by classifier" },
  ];
  const deadTask = await f.start(run, "dead-stop", {
    agent: "claude",
    flags: ["--tier", "light", "--auto"],
    config: {
      hold: true,
      permissionDenials: denials2,
      finalMessage: 'Cannot finish because push was refused.\n\n```orch-result\n{"outcome":"blocked","changed":[],"checks":[],"decisions":[],"unresolved":["force push refused"]}\n```',
    },
  });
  await f.ready(deadTask);
  // Transitioning to stopped-dead wakes `wait` with attention (exit 5) and prints the refusal reason.
  const waited = await f.waitAfterPoll(
    [run.id, "dead-stop", "--timeout", "20s"],
    () => f.release(deadTask),
    { code: 5 },
  );
  assert.match(waited.stdout, /auto mode refused 2 actions/);
  const statusJson = await f.json(["status", run.id]);
  const deadRow = statusJson.tasks.find((r) => r.id === "dead-stop");
  assert.equal(deadRow.state, "failed");
  assert.equal(deadRow.phase, "failed");
  assert.equal(deadRow.health, "ok", "auto refusal must not be misclassified as a transient-error");
  assert.match(deadRow.autoBlocked, /auto mode refused 2 actions/);
  assert.equal(deadRow.permissionDenials.length, 2);
  // `accept` must refuse a stopped-dead task, even with --unverified.
  await f.command(["accept", run.id, "dead-stop", "--note", "should fail"], { code: 1 });
  await f.command(["accept", run.id, "dead-stop", "--note", "should fail", "--unverified", "override must not bypass failed"], { code: 1 });
  const deadRes = await f.command(["result", run.id, "dead-stop"]);
  assert.match(deadRes.stdout, /auto mode refused 2 actions:/);
  assert.match(deadRes.stdout, /Bash git push --force origin main/);
  assert.match(deadRes.stdout, /curl https:\/\/example\.invalid\/a+…/);

  // A decision request cannot turn a denied, blocked attempt into a pending task.
  await f.start(run, "ask-stop", {
    agent: "claude",
    flags: ["--tier", "standard", "--auto"],
    config: {
      permissionDenials: denials1,
      finalMessage: 'NEEDS DECISION: push was refused; should I skip pushing?\n\n```orch-result\n{"outcome":"blocked","changed":[],"checks":[],"decisions":[{"question":"Skip push?","options":["yes","no"],"recommendation":"yes"}],"unresolved":[]}\n```',
    },
  });
  await f.finished(run, "ask-stop");
  const askStatus = await f.json(["status", run.id]);
  const askRow = askStatus.tasks.find((r) => r.id === "ask-stop");
  assert.equal(askRow.state, "failed");
  assert.equal(askRow.phase, "failed");
  assert.equal(askRow.report.decisions[0].question, "Skip push?");
  assert.equal(askRow.permissionDenials.length, 1);
  const askRes = await f.command(["result", run.id, "ask-stop"]);
  assert.match(askRes.stdout, /auto mode refused 1 action:/);

  // 4. Stats now prints per-tier auto mode table with tasks, refusals, refusals/task, and first-try rate.
  // First resume ok-denied? No, add a 2-attempt light auto task accepted on attempt 2 to exercise firstAttemptAcceptance = 0.5.
  await f.start(run, "two-try", { agent: "claude", flags: ["--tier", "light", "--auto"], config: { status: "failed" } });
  await f.finished(run, "two-try");
  await f.start(run, "two-try", {
    config: { finalMessage: 'Fixed on try 2.\n\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```' },
  });
  await f.finished(run, "two-try");
  await f.command(["accept", run.id, "two-try", "--note", "accepted on attempt 2", "--unverified", "test fixture"]);

  const statsAfter = await f.command(["stats"]);
  assert.match(statsAfter.stdout, /Claude auto mode \(by tier\)/);
  assert.match(statsAfter.stdout, /light/);
  assert.match(statsAfter.stdout, /standard/);
  const statsAfterJson = await f.json(["stats"]);
  const lightRow = statsAfterJson.byAuto.find((r) => r.tier === "light");
  assert.equal(lightRow.tasks, 3);
  assert.equal(lightRow.accepted, 2);
  assert.equal(lightRow.firstAttemptAccepted, 1);
  assert.equal(lightRow.failed, 1);
  assert.equal(lightRow.refusals, 3);
  assert.equal(lightRow.refusalsPerTask, 1);
  assert.equal(lightRow.firstAttemptAcceptance, 0.5);
  const stdRow = statsAfterJson.byAuto.find((r) => r.tier === "standard");
  assert.equal(stdRow.tasks, 1);
  assert.equal(stdRow.failed, 1);
  assert.equal(stdRow.refusals, 1);
});

test("end-to-end orch start --auto with real claude relay and fake claude binary on blocking_limit", async (t) => {
  const f = await fixture(t);
  // Swap the claude-delegate relay in this fixture's skills dir for the real relay.mjs,
  // and place a fake claude binary on PATH that emits permission_denied + blocking_limit.
  const bin = path.join(f.root, "real-claude-bin");
  writeFakeClaude(bin, `
const emit = (o) => console.log(JSON.stringify(o));
emit({ type: "system", subtype: "init", session_id: "sess-e2e" });
emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-9", name: "Bash", input: { command: "git push --force origin main" } }] } });
emit({
  type: "system",
  subtype: "permission_denied",
  tool_name: "Bash",
  tool_use_id: "tu-9",
  decision_reason_type: "classifier",
  decision_reason: "Blocked by classifier",
  message: "Blocked by classifier",
});
emit({
  type: "result",
  subtype: "error_during_execution",
  is_error: false,
  terminal_reason: "blocking_limit",
  result: "",
  session_id: "sess-e2e",
  permission_denials: [{ tool_name: "Bash", tool_use_id: "tu-9", tool_input: { command: "git push --force origin main" } }],
});
`);
  fs.copyFileSync(CLAUDE_RELAY, path.join(f.root, "skills", "claude-delegate", "scripts", "relay.mjs"));

  const run = await f.newRun();
  const env = { PATH: `${bin}${path.delimiter}${f.env.PATH}` };
  await f.start(run, "e2e-limit", { agent: "claude", flags: ["--tier", "light", "--auto"], env });
  const row = await f.finished(run, "e2e-limit");
  assert.equal(row.state, "failed");
  assert.equal(row.health, "ok");
  assert.equal(row.permissionDenials.length, 1);
  assert.match(row.now, /auto mode refused 1 action/);
  const res = await f.command(["result", run.id, "e2e-limit"], { env });
  assert.match(res.stdout, /auto mode refused 1 action:/);
  assert.match(res.stdout, /Bash git push --force origin main/);
});

test("Finding 2: real claude relay adds $defaults to autoMode.allow only when effective user settings retain defaults", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-auto-defaults-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const tmp = path.join(root, "tmp");
  const work = path.join(root, "work");
  for (const d of [tmp, work]) fs.mkdirSync(d, { recursive: true });

  writeFakeClaude(bin, `
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-cfg" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "sess-cfg" }));
`);

  // Redirect the system-wide managed settings reads to this fixture only.
  const preload = path.join(root, "managed.cjs");
  fs.writeFileSync(preload, `
const fs = require("node:fs");
const path = require("node:path");
for (const method of ["readFileSync", "readdirSync"]) {
  const original = fs[method];
  fs[method] = (file, ...args) => {
    if (typeof file === "string") {
      const base = path.basename(file);
      if (base === "managed-settings.json" || base === "managed-settings.d") file = path.join(process.env.HOME, base);
      else if (path.basename(path.dirname(file)) === "managed-settings.d") file = path.join(process.env.HOME, "managed-settings.d", base);
    }
    return original(file, ...args);
  };
}
require("node:module").syncBuiltinESMExports();
`);
  const allowRule = "Agent Orchestrator CLI allow rule";
  const cases = [
    ["hidden", {}, ["$defaults", allowRule], ".backup.json"],
    ["visible", {}, [allowRule], "policy.json"],
    ["custom-only", { autoMode: { allow: ["USER_CUSTOM_ONLY"] } }, [allowRule]],
    ["empty-allow", { autoMode: { allow: [] } }, [allowRule]],
    ["keeps-defaults", { autoMode: { allow: ["$defaults", "USER_A"] } }, ["$defaults", allowRule]],
    ["no-allow-key", { autoMode: { environment: ["local"] } }, ["$defaults", allowRule]],
  ];

  for (const [label, userSettings, expectedAllow, dropIn] of cases) {
    const home = path.join(root, `home-${label}`);
    const cfgDir = label === "custom-only" ? path.join(home, ".claude") : path.join(root, `cfg-${label}`);
    fs.mkdirSync(cfgDir, { recursive: true });
    if (dropIn) writeJson(path.join(home, "managed-settings.d", dropIn), { autoMode: { allow: [] } });
    const settingsPath = path.join(cfgDir, "settings.json");
    const rawBefore = JSON.stringify(userSettings);
    fs.writeFileSync(settingsPath, rawBefore);
    const out = path.join(root, `out-${label}`);
    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      HOME: home,
      TMPDIR: tmp,
    };
    if (label === "custom-only") delete env.CLAUDE_CONFIG_DIR;
    else env.CLAUDE_CONFIG_DIR = cfgDir;
    const child = spawnSync(
      process.execPath,
      ["--require", preload, CLAUDE_RELAY, "--cd", work, "--out-dir", out, "--no-sandbox", "--auto", "--auto-allow", allowRule],
      { input: "Reply ok.", encoding: "utf8", timeout: 20000, env },
    );
    assert.equal(child.status, 0, `${label}: ${child.stderr}`);
    const profile = readJson(path.join(out, "profile.json"));
    assert.deepEqual(profile.autoMode.allow, expectedAllow, label);
    if (dropIn) assert.deepEqual(readJson(path.join(home, "managed-settings.d", dropIn)), { autoMode: { allow: [] } });
    assert.equal(fs.readFileSync(settingsPath, "utf8"), rawBefore, `${label}: user settings must not be modified`);
  }
});

test("auto denials require an explicit done outcome regardless of prose or touched files", async (t) => {
  const denial = [{ tool: "Bash", toolUseId: "tu-p", input: "git push --force origin main" }];
  for (const finalMessage of [
    "Push denied. I cannot proceed.",
    "First push was denied. I pushed the correct branch successfully.",
    "Tests passed, then force-push was refused so I cannot proceed.",
    "First push was denied; I could not push to main, but I worked around it and pushed the feature branch successfully.",
  ]) {
    const result = { finalMessage, touchedFiles: ["notes.txt"] };
    for (const report of [null, { invalid: true }, {}, { outcome: "partial" }, { outcome: "parked" }, { outcome: "blocked" }]) {
      assert.match(autoBlockedReason({ auto: true }, result, report, denial), /auto mode refused 1 action/, finalMessage);
    }
    assert.equal(autoBlockedReason({ auto: true }, result, { outcome: "done" }, denial), null);
    assert.equal(autoBlockedReason({ auto: false }, result, null, denial), null);
    assert.equal(autoBlockedReason({ auto: true }, result, null, []), null);
  }

  // End-to-end through orch status.
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, "dirty-blocked", {
    agent: "claude",
    flags: ["--tier", "light", "--auto"],
    config: {
      permissionDenials: denial,
      touchedFiles: ["notes.txt"],
      finalMessage: "Push denied. I cannot proceed.",
    },
  });
  await f.finished(run, "dirty-blocked");

  await f.start(run, "clean-recovered", {
    agent: "claude",
    flags: ["--tier", "light", "--auto"],
    config: {
      permissionDenials: denial,
      touchedFiles: [],
      finalMessage: "First push was denied. I pushed the correct branch successfully.",
    },
  });
  await f.finished(run, "clean-recovered");

  const status = await f.json(["status", run.id]);
  const blockedRow = status.tasks.find((r) => r.id === "dirty-blocked");
  const recoveredRow = status.tasks.find((r) => r.id === "clean-recovered");
  assert.equal(blockedRow.state, "failed");
  assert.equal(blockedRow.phase, "failed");
  assert.match(blockedRow.autoBlocked, /auto mode refused 1 action/);
  assert.equal(recoveredRow.state, "failed");
  assert.equal(recoveredRow.phase, "failed");
  assert.match(recoveredRow.autoBlocked, /auto mode refused 1 action/);
  const missing = await f.command(["result", run.id, "clean-recovered"]);
  assert.match(missing.stdout, /Bash git push --force origin main/);

  await f.start(run, "clean-recovered", {
    config: { permissionDenials: denial, finalMessage: 'Tests passed.\n```orch-result\n{"outcome":"partial"}\n```' },
  });
  const partial = await f.finished(run, "clean-recovered");
  assert.equal(partial.state, "failed");
  assert.equal(partial.attempts.find((a) => a.n === 1).state, "failed");
  const text = await f.command(["status", run.id]);
  assert.match(text.stdout, /clean-recovered.*auto mode refused 1 action/);
  assert.doesNotMatch(text.stdout, /auto refused 1 · auto mode refused/);
});

test("Finding 4: live reported turn blocked by auto mode is phase failed and accept rejects it", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const denials = [{ tool: "Bash", toolUseId: "tu-live", input: "git push --force origin main" }];
  const blockedMsg = 'Push was refused.\n\n```orch-result\n{"outcome":"blocked","changed":[],"checks":[],"decisions":[],"unresolved":["force push refused"]}\n```';
  const task = await f.start(run, "live-blocked", {
    agent: "claude",
    flags: ["--tier", "light", "--auto"],
    config: {
      hold: true,
      reportWhileHeld: true,
      permissionDenials: denials,
      finalMessage: blockedMsg,
      shell: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
      extraEvents: [
        { type: "assistant", message: { id: "start-bg", content: [{ type: "tool_use", id: "bg-1", name: "Bash", input: { command: "node server.mjs", run_in_background: true } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bg-1", content: "Command running in background with ID: b1" }] }, tool_use_result: { backgroundTaskId: "b1" } },
      ],
    },
  });
  await f.ready(task);
  try {
    const status = await f.json(["status", run.id]);
    const row = status.tasks.find((r) => r.id === "live-blocked");
    assert.equal(row.state, "running");
    assert.ok(row.reported, "expected live reported turn");
    assert.equal(row.phase, "failed", "blocked live reported turn must not be awaiting-review");
    assert.match(row.autoBlocked, /auto mode refused 1 action/);
    assert.match(row.now, /reported · auto mode refused 1 action/);

    const text = await f.command(["status", run.id]);
    assert.match(text.stdout, /reported · auto mode refused 1 action/);
    assert.doesNotMatch(text.stdout, /auto refused 1 · reported/);
    const live = await f.command(["result", run.id, "live-blocked"]);
    assert.match(live.stdout, /auto mode refused 1 action/);
    assert.equal(readJson(f.taskFile(run, "live-blocked")).attemptPermissionDenials, undefined);

    const badAccept = await f.command(["accept", run.id, "live-blocked", "--note", "should be rejected"], { code: 1 });
    assert.match(badAccept.stderr, /blocked on its reported turn/);
    const badUnverified = await f.command(["accept", run.id, "live-blocked", "--unverified", "override must not bypass auto-blocked"], { code: 1 });
    assert.match(badUnverified.stderr, /blocked on its reported turn/);
    const saved = readJson(f.taskFile(run, "live-blocked"));
    assert.equal(saved.acceptedAt, undefined);
  } finally {
    f.release(task);
    await f.finished(run, "live-blocked");
  }
});

test("final relay denials override a saved live snapshot in stats and result", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const denials = [{ tool: "Bash", input: "first" }, { tool: "Bash", input: "second" }];
  await f.start(run, "snapshot", {
    agent: "claude", flags: ["--tier", "light", "--auto"],
    config: { permissionDenials: denials, finalMessage: 'Done.\n```orch-result\n{"outcome":"done"}\n```' },
  });
  await f.finished(run, "snapshot");
  // Older versions saved a count when result read the first live turn.
  const file = f.taskFile(run, "snapshot");
  writeJson(file, { ...readJson(file), permissionDenials: 1, attemptPermissionDenials: { 1: 1 } });
  assert.equal((await f.json(["stats"])).byAuto[0].refusals, 2);
  const result = await f.command(["result", run.id, "snapshot"]);
  assert.match(result.stdout, /auto mode refused 2 actions:/);
  assert.equal(readJson(file).permissionDenials, 2);
  assert.equal(readJson(file).attemptPermissionDenials[1], 2);
});

test("Finding 5: stats attributes mixed-mode retries per attempt and by applicable auto tier", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const makeDenials = (prefix, count) => Array.from({ length: count }, (_, i) => ({
    tool: "Bash",
    toolUseId: `${prefix}-${i}`,
    input: `cmd-${i}`,
  }));
  const doneMsg = 'Done.\n\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';

  // Case A: default attempt 1 (light, 2 denials, failed) -> --auto attempt 2 (standard, 1 denial, accepted).
  // Must appear under tier `standard` with only attempt 2's 1 refusal (not 3).
  await f.start(run, "def-then-auto", {
    agent: "claude",
    flags: ["--tier", "light"],
    config: { status: "failed", permissionDenials: makeDenials("da1", 2) },
  });
  await f.finished(run, "def-then-auto");
  await f.start(run, "def-then-auto", {
    agent: "claude",
    flags: ["--tier", "standard", "--auto"],
    config: { permissionDenials: makeDenials("da2", 1), finalMessage: doneMsg },
  });
  await f.finished(run, "def-then-auto");
  await f.command(["accept", run.id, "def-then-auto", "--note", "accepted under auto", "--unverified", "test fixture"]);

  // Case B: --auto attempt 1 (light, 2 denials, failed) -> --no-auto attempt 2 (standard, 3 denials, accepted).
  // Must appear under tier `light` with only attempt 1's 2 refusals (not 5), and accepted=0 (non-auto attempt won).
  await f.start(run, "auto-then-def", {
    agent: "claude",
    flags: ["--tier", "light", "--auto"],
    config: { status: "failed", permissionDenials: makeDenials("ad1", 2) },
  });
  await f.finished(run, "auto-then-def");
  await f.start(run, "auto-then-def", {
    agent: "claude",
    flags: ["--tier", "standard", "--no-auto"],
    config: { permissionDenials: makeDenials("ad2", 3), finalMessage: doneMsg },
  });
  await f.finished(run, "auto-then-def");
  await f.command(["accept", run.id, "auto-then-def", "--note", "accepted under default", "--unverified", "test fixture"]);

  const stats = await f.json(["stats"]);
  const stdRow = stats.byAuto.find((r) => r.tier === "standard");
  const lightRow = stats.byAuto.find((r) => r.tier === "light");
  assert.ok(stdRow, "default->auto task must appear in byAuto under its auto attempt tier (standard)");
  assert.equal(stdRow.tasks, 1);
  assert.equal(stdRow.refusals, 1);
  assert.equal(stdRow.refusalsPerTask, 1);
  assert.equal(stdRow.accepted, 1);
  assert.equal(stdRow.firstAttemptAccepted, 1);
  assert.equal(stdRow.failed, 0);

  assert.ok(lightRow, "auto->default task must appear in byAuto under its auto attempt tier (light)");
  assert.equal(lightRow.tasks, 1);
  assert.equal(lightRow.refusals, 2);
  assert.equal(lightRow.refusalsPerTask, 2);
  assert.equal(lightRow.accepted, 0);
  assert.equal(lightRow.firstAttemptAccepted, 0);
  assert.equal(lightRow.failed, 1);
});
