import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const relay = fileURLToPath(new URL("../scripts/relay.mjs", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

const fake = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("2026.11.22-fake");
} else {
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  fs.writeFileSync(process.env.FAKE_INVOCATION, JSON.stringify({
    args, settings, cwd: process.cwd(), stdin: fs.readFileSync(0, "utf8"),
  }));
  const mode = process.env.FAKE_MODE;
  if (mode === "hold") {
    const partial = fs.readFileSync(path.join(process.env.FAKE_FIXTURES, "read-edit-shell.jsonl"), "utf8").split("\\n").slice(0, 2);
    console.log(partial.join("\\n"));
    const worker = require("node:child_process").spawn(process.execPath, ["-e", process.env.FAKE_WORKER], {
      stdio: "ignore",
    });
    for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
      console.error("fake got " + signal);
      const finish = () => process.exit(signal === "SIGTERM" ? 143 : 130);
      if (worker.exitCode !== null || worker.signalCode !== null) finish();
      else worker.once("exit", finish);
    });
    setInterval(() => {}, 1000);
  } else if (mode === "idle") {
    const worker = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 900)"]);
    console.log(JSON.stringify({ event: "step_update", step_update: {
      step_type: "tool", step_index: 1, tool_name: "run_command", state: "ACTIVE",
    } }));
    worker.once("exit", (code) => {
      if (code !== 0) process.exit(1);
      console.log(JSON.stringify({ event: "step_update", step_update: {
        step_type: "system_message", step_index: 2, state: "DONE",
      } }));
      // Stay alive without a result, even after the command finishes.
      setTimeout(() => process.exit(1), 2500);
    });
  } else if (mode === "fail") {
    console.error("first diagnostic\\nHTTP 429: quota exhausted");
    process.exitCode = 7;
  } else if (mode === "invalid-model") {
    console.error("invalid model selection (adc): model gemini-4-neon-xhigh is not recognized as a known model or custom model in settings");
    process.exit(1);
  } else {
    if (mode === "edit") fs.writeFileSync(process.env.FAKE_EDIT_PATH || "changed.txt", "changed");
    if (mode === "files") for (const [name, content] of JSON.parse(process.env.FAKE_FILES)) {
      if (content === null) fs.rmSync(name);
      else { fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, content); }
    }
    if (mode === "force-add") require("node:child_process").execFileSync("git", ["add", "-f", process.env.FAKE_EDIT_PATH]);
    if (mode === "switch-branch") require("node:child_process").execFileSync("git", ["checkout", "-q", process.env.FAKE_BRANCH]);
    if (mode === "index-only") require("node:child_process").execFileSync("git", [
      "update-index", "--cacheinfo", "100644," + process.env.FAKE_INDEX_BLOB + "," + process.env.FAKE_EDIT_PATH,
    ]);
    const name = process.env.FAKE_FIXTURE || "simple-text";
    let raw = fs.readFileSync(path.join(process.env.FAKE_FIXTURES, name + ".jsonl"), "utf8");
    if (mode === "shell-error") raw = raw.replace("code 0.", "code 3.");
    const events = raw.trim().split("\\n");
    const last = JSON.parse(events.pop());
    if (mode === "turn-error") Object.assign(last.result, { status: "ERROR", error: process.env.FAKE_ERROR });
    if (mode === "resume") Object.assign(last.result, { num_turns: 2, duration_seconds: 1800, usage: { input_tokens: 200, output_tokens: 50, cache_read_tokens: 70 } });
    if (mode !== "no-result") events.push(JSON.stringify(last));
    raw = events.join("\\n");
    process.stdout.write(raw);
  }
}
`;

function fixture(t, isolated = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-relay-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const userConfig = path.join(root, ".gemini", "antigravity-cli");
  const out = path.join(root, "out");
  const invocation = path.join(root, "invocation.json");
  const briefFile = path.join(root, "brief.txt");
  for (const dir of [cwd, bin, userConfig]) fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", cwd]);
  const agent = path.join(bin, "agy");
  fs.writeFileSync(agent, `#!${process.execPath}\n${fake}`, { mode: 0o700 });
  fs.writeFileSync(briefFile, "file brief\n");
  const env = {
    ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: root, AGENT_ORCH_SKILLS_DIR: path.join(root, "unused-fake-skills"),
    AGENT_ORCH_HOME: path.join(root, "state"), CLAUDE_CONFIG_DIR: path.join(root, "claude"), CODEX_HOME: path.join(root, "codex"),
    FAKE_INVOCATION: invocation, FAKE_FIXTURES: fixtures,
    FAKE_WORKER: `
      const fs = require("node:fs");
      for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
        fs.writeFileSync(process.env.FAKE_INVOCATION + ".stopped", signal);
        process.exit(0);
      });
      fs.writeFileSync(process.env.FAKE_INVOCATION + ".ready", "");
      setTimeout(() => {}, 8000);
    `,
  };
  delete env.AGENT_ORCH_RUN;
  delete env.AGENT_ORCH_TASK;
  delete env.AGENT_ORCH_INBOX_HOOK;
  delete env.AGENT_ORCH_COORDINATOR;
  delete env.AGENT_ORCH_COORDINATOR_ATTEMPT;
  delete env.AGENT_ORCH_ALLOW_MERGE;
  delete env.AGENT_ORCH_DENY_ENV;
  const relayPath = isolated ? path.join(root, "antigravity-delegate/scripts/relay.mjs") : relay;
  if (isolated) fs.cpSync(path.dirname(relay), path.dirname(relayPath), { recursive: true });
  const args = (...extra) => [relayPath,
    ...(extra.includes("--out-dir") ? [] : ["--out-dir", out]),
    ...(extra.includes("--cd") ? [] : ["--cd", cwd]), ...extra];
  const run = (extra = [], options = {}) => spawnSync(process.execPath, args(...extra), {
    env: { ...env, ...options.env }, input: options.input ?? "synthetic brief\n", encoding: "utf8", timeout: 10000,
  });
  const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
  const artifact = (file) => fs.readFileSync(path.join(out, file), "utf8");
  return {
    args, run, agent, bin, briefFile, cwd, env, out, userConfig, invocation, artifact, root,
    result: () => readJson(path.join(out, "result.json")),
    invocationData: () => readJson(invocation),
    events: () => artifact("events.jsonl").trim().split("\n").map(JSON.parse),
  };
}

test("help lists the flags and an unknown flag never launches agent or writes a result", (t) => {
  const f = fixture(t);
  for (const helpFlag of ["--help", "-h"]) {
    const help = f.run([helpFlag]);
    assert.equal(help.status, 0);
    for (const flag of ["--brief", "--cd", "--out-dir", "--model", "--effort", "--read-only", "--no-edit", "--sandbox", "--allow", "--deny", "--stop-hook", "--session", "--timeout", "--help", "-h"]) {
      assert.ok(help.stdout.includes(flag), flag);
    }
  }
  for (const flags of [["--network-access"], ["--web-search", "live"], ["--subagent-model", "foo"], ["--help", "--unknown"], ["--model", "--sandbox"], ["--sandbox", "bad"], ["--timeout", "forever"]]) {
    assert.equal(f.run(flags).status, 2, flags.join(" "));
  }
  assert.equal(f.run([], { input: "\n" }).status, 2);
  assert.equal(fs.existsSync(f.out), false);
  assert.equal(fs.existsSync(f.invocation), false);
});

test("rejects unknown permission types and empty rules before launching Antigravity", (t) => {
  const f = fixture(t);
  for (const [flag, rule] of [["--deny", "Bash(git push *)"], ["--allow", "Edit(file.txt)"], ["--deny", "Read( )"], ["--allow", "Shell"]]) {
    const run = f.run([flag, rule]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /requires a permission rule/);
  }
  assert.equal(fs.existsSync(f.out), false);
  const run = f.run(["--allow", "WebFetch(example.org)", "--deny", "Mcp(*:*)"]);
  assert.equal(run.status, 0, run.stderr);
});

test("dispatches the selected model and writes the raw stream and success artifacts", (t) => {
  const f = fixture(t);
  const run = f.run(["--model", "gemini-4-hydrogen", "--effort", "low", "--sandbox", "disabled", "--brief", f.briefFile]);
  assert.equal(run.status, 0, run.stderr);
  const { args, stdin, cwd, settings } = f.invocationData();
  assert.deepEqual(JSON.parse(stdin), { event: "user", message: { content: "file brief\n" } });
  assert.equal(cwd, f.cwd);
  assert.deepEqual(args, ["--input-format", "stream-json", "--disable-slash-commands", "--output-format", "stream-json", "--mode", "accept-edits",
    "--settings", JSON.stringify(settings), "--model", "gemini-4-hydrogen-low"]);
  const r = f.result();
  assert.equal(r.status, "completed");
  assert.equal(r.model, "gemini-4-hydrogen");
  assert.equal(r.agyModel, "gemini-4-hydrogen-low");
  assert.equal(r.sessionId, "session-one");
  assert.equal(r.finalMessage, "pong");
  assert.equal(f.artifact("final.txt"), "pong");
  assert.equal(f.artifact("agy-events.jsonl"), fs.readFileSync(path.join(fixtures, "simple-text.jsonl"), "utf8").trim());
  assert.equal(f.events()[1].message.content[0].text, "pong");
  assert.equal(f.events().at(-1).duration_ms, 1250);
});

test("a large multiline brief travels as one stdin event and never appears in argv", (t) => {
  const f = fixture(t);
  const input = "a".repeat(1024 * 1024) + '\n{"event":"user"}\n';
  const run = f.run([], { input });
  assert.equal(run.status, 0, run.stderr);
  const { args, stdin } = f.invocationData();
  assert.ok(!args.includes(input));
  assert.equal(stdin, JSON.stringify({ event: "user", message: { content: input } }) + "\n");
});

test("a slash-prefixed brief cannot run CLI commands or expand skills", (t) => {
  const f = fixture(t);
  const input = "/model\nWhat was the first line?";
  assert.equal(f.run([], { input }).status, 0);
  const { args, stdin } = f.invocationData();
  assert.ok(args.includes("--disable-slash-commands"));
  assert.equal(JSON.parse(stdin).message.content, input);
});

test("artifact reviews proceed without waiting for interactive approval", (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  assert.equal(f.invocationData().settings.artifactReviewPolicy, "always-proceed");
});

test("resume passes --conversation and counts this turn only, even with cumulative result usage", (t) => {
  const f = fixture(t);
  assert.equal(f.run(["--session", "session-one"], { env: { FAKE_MODE: "resume" } }).status, 0);
  const { args } = f.invocationData();
  assert.deepEqual(args.slice(-2), ["--conversation", "session-one"]);
  assert.equal(f.result().resumed, true);
  const { startedAt, finishedAt } = f.result();
  assert.equal(f.events().at(-1).duration_ms, Date.parse(finishedAt) - Date.parse(startedAt));
  assert.deepEqual(f.result().usage, { inputTokens: 23, outputTokens: 8, cacheReadTokens: 12, cacheWriteTokens: 0 });
  assert.deepEqual(f.events().at(-1).usage, f.events()[1].message.usage);
});

test("read-only tripwire sees worktree changes without counting relay artifacts", (t) => {
  for (const mode of ["edit", ""]) {
    const f = fixture(t);
    const nestedOut = path.join(f.cwd, "nested", "relay-out");
    const run = f.run(["--read-only", "--out-dir", nestedOut], { env: { FAKE_MODE: mode } });
    assert.equal(run.status, mode === "edit" ? 1 : 0, run.stderr);
    const result = JSON.parse(fs.readFileSync(path.join(nestedOut, "result.json"), "utf8"));
    assert.equal(result.readOnlyViolation, mode === "edit");
    assert.equal(result.status, mode === "edit" ? "failed" : "completed");
    if (mode === "edit") {
      assert.equal(result.terminalReason, "read_only_violation");
      assert.match(result.error, /read-only violation: .*changed\.txt/);
    }
    assert.deepEqual(result.touchedFiles, mode === "edit" ? ["?? changed.txt"] : []);
  }
});

test("the read-only tripwire detects dirty, ignored and index-only edits with unchanged porcelain", (t) => {
  for (const kind of ["dirty", "ignored", "index"]) {
    const f = fixture(t);
    const name = kind === "ignored" ? "cache/file.txt" : "tracked.txt";
    const target = path.join(f.cwd, name);
    fs.writeFileSync(path.join(f.cwd, ".gitignore"), "cache/\n");
    fs.writeFileSync(path.join(f.cwd, "tracked.txt"), "original");
    const git = (...args) => execFileSync("git", ["-C", f.cwd, ...args], { encoding: "utf8" });
    git("add", ".");
    git("-c", "user.name=Relay Test", "-c", "user.email=test@example.org", "commit", "-qm", "Set up fixture");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "dirty");
    let FAKE_INDEX_BLOB = "";
    if (kind === "index") {
      git("add", name);
      fs.writeFileSync(target, "second version");
      FAKE_INDEX_BLOB = git("hash-object", "-w", name).trim();
      fs.writeFileSync(target, "third version");
    }
    const originalStatus = git("status", "--porcelain", "--ignored=traditional", "-uall");
    const mode = kind === "index" ? "index-only" : "edit";
    const run = f.run(["--read-only"], { env: { FAKE_MODE: mode, FAKE_EDIT_PATH: name, FAKE_INDEX_BLOB } });
    assert.equal(git("status", "--porcelain", "--ignored=traditional", "-uall"), originalStatus);
    assert.equal(run.status, 1, kind);
    assert.equal(f.result().readOnlyViolation, true, kind);
    assert.deepEqual(f.result().readOnlyChangedPaths, [name]);
    assert.ok(f.result().error.includes(name), f.result().error);
    assert.equal(f.result().status, "failed");
  }
});

// One path per kind of gitignored tool cache.
const toolCaches = ["pkg/__pycache__/mod.cpython-313.pyc", ".pytest_cache/v/cache/lastfailed", ".mypy_cache/3.13/mod.meta.json",
  ".ruff_cache/0.8/x", "node_modules/.cache/vitest/x", ".DS_Store", ".spannercg/spannercg.db-wal", ".spannercg/spannercg.db-shm"];

// A repository whose ignore rules are only its own, so a developer's global excludes cannot hide a case.
function cacheRepo(f, ignore, files = []) {
  execFileSync("git", ["-C", f.cwd, "config", "core.excludesFile", "/dev/null"]);
  for (const [name, content] of [[".gitignore", ignore], ...files.map((name) => [name, "before"])]) {
    fs.mkdirSync(path.dirname(path.join(f.cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(f.cwd, name), content);
  }
}

test("the read-only tripwire ignores gitignored tool cache churn", (t) => {
  for (const flag of ["--read-only", "--no-edit"]) {
    const f = fixture(t);
    cacheRepo(f, "__pycache__/\n.pytest_cache/\n.mypy_cache/\n.ruff_cache/\nnode_modules/\n.DS_Store\n.spannercg/\n",
      toolCaches.flatMap((cache) => [`changed/${cache}`, `deleted/${cache}`]));
    const FAKE_FILES = JSON.stringify(toolCaches.flatMap((cache) => [[cache, "new"], [`changed/${cache}`, "after"], [`deleted/${cache}`, null]]));
    const run = f.run([flag], { env: { FAKE_MODE: "files", FAKE_FILES } });
    assert.equal(run.status, 0, `${flag}: ${run.stderr}`);
    assert.equal(f.result().readOnlyViolation, false, flag);
  }
});

test("the read-only tripwire still fails on real edits beside or inside tool caches", (t) => {
  const churn = [["pkg/__pycache__/mod.cpython-313.pyc", "after"], [".spannercg/spannercg.db-wal", "after"]];
  const ignore = "__pycache__/\n.env\nnode_modules/\n.spannercg/\n";
  for (const [name, exists] of [[".env", true], [".spannercg/spannercg.db", false], ["node_modules/pkg/index.js", true], ["pkg/__pycache__/tracked.txt", true]]) {
    const f = fixture(t);
    cacheRepo(f, ignore, exists ? [name] : []);
    if (name.endsWith("tracked.txt")) {
      execFileSync("git", ["-C", f.cwd, "add", "-f", name, ".gitignore"]);
      execFileSync("git", ["-C", f.cwd, "-c", "user.name=Relay Test", "-c", "user.email=test@example.org", "commit", "-qm", "Set up fixture"]);
    }
    const run = f.run(["--read-only"], { env: { FAKE_MODE: "files", FAKE_FILES: JSON.stringify([...churn, [name, "after"]]) } });
    assert.equal(run.status, 1, name);
    assert.equal(f.result().readOnlyViolation, true, name);
    assert.deepEqual(f.result().readOnlyChangedPaths, [name]);
  }
  // An unignored file under a cache folder, and a force-staged ignored cache file.
  const cache = "pkg/__pycache__/mod.pyc";
  for (const [rules, files, env] of [
    ["", [], { FAKE_MODE: "files", FAKE_FILES: JSON.stringify([[cache, "new"]]) }],
    ["__pycache__/\n", [cache], { FAKE_MODE: "force-add", FAKE_EDIT_PATH: cache }],
  ]) {
    const f = fixture(t);
    cacheRepo(f, rules, files);
    assert.equal(f.run(["--no-edit"], { env }).status, 1, env.FAKE_MODE);
    assert.equal(f.result().readOnlyViolation, true, env.FAKE_MODE);
    assert.deepEqual(f.result().readOnlyChangedPaths, [cache]);
  }
});

test("the read-only tripwire reports unknown for an embedded untracked repository", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, "nested"));
  execFileSync("git", ["-C", path.join(f.cwd, "nested"), "init", "-q"]);
  assert.equal(f.run(["--read-only"]).status, 0);
  assert.equal(f.result().readOnlyViolation, null);
});

test("preserves failure exit codes and records usage-limit errors in both result formats", (t) => {
  const f = fixture(t);
  const run = f.run([], { env: { FAKE_MODE: "fail" } });
  assert.equal(run.status, 7);
  assert.equal(f.result().status, "failed");
  assert.equal(f.result().exitCode, 7);
  assert.match(f.result().error, /Antigravity usage limit/);
  assert.match(f.events().at(-1).result, /Antigravity usage limit/);
  assert.equal(f.events().at(-1).is_error, true);
  assert.deepEqual(f.result().stderrTail, ["first diagnostic", "HTTP 429: quota exhausted"]);
  assert.equal(f.artifact("stderr.txt"), "first diagnostic\nHTTP 429: quota exhausted\n");
});

test("invalid model selection appends a one-line agy models and sign-in hint to result", (t) => {
  const f = fixture(t);
  const run = f.run(["--model", "gemini-4-neon", "--effort", "xhigh"], { env: { FAKE_MODE: "invalid-model" } });
  assert.equal(run.status, 1);
  const r = f.result();
  assert.equal(r.status, "failed");
  const lines = r.error.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /invalid model selection/);
  assert.match(lines[1], /agy models/);
  assert.match(lines[1], /agy login/);
  assert.match(lines[1], /gcloud auth application-default set-quota-project <project>/);
  assert.equal(f.events().at(-1).result, r.error);
});

test("an Antigravity error result marks the relay failed even when the CLI exits zero", (t) => {
  const f = fixture(t);
  for (const FAKE_ERROR of ["Resource exhausted", "rate limits exceeded", "rate limited", "quotas exhausted"]) {
    assert.equal(f.run([], { env: { FAKE_MODE: "turn-error", FAKE_ERROR } }).status, 1);
    assert.equal(f.result().status, "failed");
    assert.equal(f.result().exitCode, 1);
    assert.equal(f.result().finalMessage, FAKE_ERROR);
    assert.match(f.result().error, /Antigravity usage limit/);
    assert.equal(f.events().at(-1).is_error, true);
  }
});

test("a zero exit without an Antigravity result fails with exit code 1", (t) => {
  const f = fixture(t);
  assert.equal(f.run([], { env: { FAKE_MODE: "no-result" } }).status, 1);
  assert.equal(f.result().status, "failed");
  assert.equal(f.result().exitCode, 1);
  assert.match(f.result().error, /without a successful result/);
});

test("silence is allowed during a live command but bounded after it exits without a result", (t) => {
  const f = fixture(t);
  // Speed up only the relay's idle timer, leaving the fake command and kill grace alone.
  const clock = path.join(f.root, "clock.cjs");
  fs.writeFileSync(clock, `
    const schedule = global.setTimeout;
    global.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 15 * 60_000 ? 400 : ms, ...args);
  `);
  const run = f.run([], { env: { FAKE_MODE: "idle", NODE_OPTIONS: `--require="${clock}"` } });
  assert.match(f.artifact("agy-events.jsonl"), /system_message/);
  assert.equal(f.result().status, "timeout");
  assert.match(f.result().error, /no events.*15m/);
  assert.equal(run.status, 143);
  assert.equal(f.events().at(-1).is_error, true);
});

test("watchdog stops the agent and produces a timeout result", (t) => {
  const f = fixture(t);
  const run = f.run(["--timeout", "1s"], { env: { FAKE_MODE: "hold" } });
  assert.equal(run.status, 143, run.stderr);
  assert.equal(f.result().status, "timeout");
  assert.equal(f.result().exitCode, 143);
  assert.match(f.result().error, /timed out after 1s/);
  assert.match(f.artifact("stderr.txt"), /fake got SIGTERM/);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} stops agy and its child and preserves live usage`, async (t) => {
    const f = fixture(t);
    const child = spawn(process.execPath, f.args(), {
      env: { ...f.env, FAKE_MODE: "hold" }, stdio: ["pipe", "ignore", "ignore"],
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); });
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    child.stdin.end("synthetic brief");
    for (let i = 0; i < 100 && !fs.existsSync(f.invocation + ".ready"); i++) await delay(20);
    assert.ok(fs.existsSync(f.invocation + ".ready"), "agent never became ready");
    assert.equal(f.events()[1].message.usage.input_tokens, 12);
    assert.ok(!fs.existsSync(path.join(f.out, "result.json")));
    child.kill(signal);
    assert.equal(await closed, signal === "SIGTERM" ? 143 : 130);
    assert.equal(fs.readFileSync(f.invocation + ".stopped", "utf8"), signal);
    assert.equal(f.result().usage.inputTokens, 12);
    assert.equal(f.result().status, "aborted");
    assert.equal(f.result().signal, signal);
    assert.ok(f.artifact("stderr.txt").includes("fake got " + signal));
  });
}

test("missing agent exits 127 and still publishes artifacts", (t) => {
  const f = fixture(t);
  fs.unlinkSync(f.agent);
  const run = f.run([], { env: { PATH: f.bin } });
  assert.equal(run.status, 127, run.stderr);
  assert.equal(f.result().status, "agent_unavailable");
  assert.equal(f.result().exitCode, 127);
  assert.equal(f.result().touchedFiles, null);
  assert.equal(f.events().at(-1).is_error, true);
});

test("no-edit trips on a clean revision switch and refuses launch on git lookup errors", (t) => {
  // Clean branch switch leaves git status empty, but changes HEAD^{tree}.
  const f = fixture(t);
  execFileSync("git", ["-C", f.cwd, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", f.cwd, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(f.cwd, "tracked.txt"), "base content\n");
  execFileSync("git", ["-C", f.cwd, "add", "tracked.txt"]);
  execFileSync("git", ["-C", f.cwd, "commit", "-q", "-m", "base"]);
  const baseBranch = execFileSync("git", ["-C", f.cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", f.cwd, "checkout", "-q", "-b", "other"]);
  fs.writeFileSync(path.join(f.cwd, "tracked.txt"), "different content\n");
  execFileSync("git", ["-C", f.cwd, "add", "tracked.txt"]);
  execFileSync("git", ["-C", f.cwd, "commit", "-q", "-m", "other"]);
  execFileSync("git", ["-C", f.cwd, "checkout", "-q", baseBranch]);

  const switched = f.run(["--no-edit", "--sandbox", "disabled"], {
    env: { FAKE_MODE: "switch-branch", FAKE_BRANCH: "other" },
  });
  assert.equal(switched.status, 1);
  assert.equal(f.result().status, "failed");
  assert.equal(f.result().readOnlyViolation, true);
  assert.match(f.result().error, /tracked\.txt/);
  assert.equal(execFileSync("git", ["-C", f.cwd, "status", "--porcelain"], { encoding: "utf8" }), "");

  // A git lookup error (e.g. dubious ownership) must refuse --no-edit before launching Antigravity.
  const g = fixture(t);
  const badBin = path.join(g.root, "bad-git-bin");
  fs.mkdirSync(badBin);
  fs.writeFileSync(
    path.join(badBin, "git"),
    "#!/bin/sh\necho 'fatal: detected dubious ownership in repository at /repo' >&2\nexit 128\n",
    { mode: 0o755 },
  );
  const lookupPath = `${badBin}${path.delimiter}${g.bin}`;
  const agyBin = lookupPath.split(path.delimiter).find((dir) => fs.existsSync(path.join(dir, "agy")));
  assert.equal(agyBin, g.bin, "the git failure fixture must resolve the fake agy");
  const refused = g.run(["--no-edit", "--sandbox", "disabled"], { env: { PATH: lookupPath } });
  assert.notEqual(refused.status, 0);
  assert.equal(fs.existsSync(g.invocation), false, "agent must not launch when checkout boundary is unknown");
  assert.equal(g.result().status, "failed");
  assert.match(g.result().error, /dubious ownership|checkout boundary/i);

  // A worktree-style .git file pointing to a missing path also prints "not a git repository",
  // and must still be refused because the .git marker exists.
  const h = fixture(t);
  const brokenWt = path.join(h.root, "broken-worktree");
  const brokenSub = path.join(brokenWt, "sub");
  fs.mkdirSync(brokenSub, { recursive: true });
  fs.writeFileSync(path.join(brokenWt, ".git"), `gitdir: ${path.join(h.root, "missing-gitdir")}\n`);
  const brokenRes = h.run(["--cd", brokenSub, "--no-edit", "--sandbox", "disabled"]);
  assert.notEqual(brokenRes.status, 0);
  assert.equal(fs.existsSync(h.invocation), false, "agent must not launch when .git points to a missing path");
  assert.equal(h.result().status, "failed");
  assert.match(h.result().error, /not a git repository|checkout boundary/i);
});

// agy parses backslashes as shell quoting and matches one whole token per
// regex. A successful prefix match applies to any remaining arguments.
function deniedBy(rules) {
  const commands = rules.filter((r) => r.startsWith("command(")).map((r) => {
    const pattern = r.slice(8, -1);
    if (pattern === "*") return [];
    if (!pattern.startsWith("regex:")) return pattern.split(" ");
    return pattern.slice(6).split(" ").map((token) => new RegExp(`^(?:${token.replace(/\\(.)/g, "$1")})$`));
  });
  return (line) => {
    const args = line.split(/\s+/);
    return commands.some((parts) => parts.length <= args.length &&
      parts.every((p, i) => typeof p === "string" ? p === args[i] : p.test(args[i])));
  };
}

test("literal plus refspec and flags after multiple words are denied without blocking a normal push", (t) => {
  const f = fixture(t);
  const run = f.run(["--deny", "Shell(git push *+*)", "--deny", "Shell(git * push * --force*)",
    "--deny", "Shell(gh api *--method=*)"]);
  assert.equal(run.status, 0, run.stderr);
  const denied = deniedBy(f.invocationData().settings.permissions.deny);
  for (const cmd of ["git push --dry-run origin +main", "git push +main", "git -C repo push origin main --force-with-lease",
    "gh api repos/example --method=POST", "gh api --method=PATCH", "git status" + " path".repeat(15)]) {
    assert.equal(denied(cmd), true, cmd);
  }
  for (const cmd of ["git push origin main", "git -C repo push origin main", "git status" + " path".repeat(14),
    "gh api repos/example", "gh api --methods=GET", "echo git push +main"]) {
    assert.equal(denied(cmd), false, cmd);
  }
});

test("deny templates consume one word without adding a long-command fallback", (t) => {
  const f = fixture(t);
  const repo = "Shell(gh -R <arg> pr merge)";
  const run = f.run(["--deny", repo, "--deny", "Shell(git clean -e<arg> -fd)"]);
  assert.equal(run.status, 0, run.stderr);
  const denied = deniedBy(f.invocationData().settings.permissions.deny);
  assert.equal(denied("gh -R o/r pr merge 42"), true);
  assert.equal(denied("gh -R o/r pr list --search pr merge"), false);
  assert.equal(denied("gh -R o/r pr list" + " word".repeat(30)), false);
  assert.equal(denied("git clean -e.env -fd"), true);
  assert.equal(denied("git clean -e -fd"), false);
  assert.equal(f.run(["--allow", repo]).status, 2);
});

test("the actual orchestrator policies translate in every mode", (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.env.CLAUDE_CONFIG_DIR);
  fs.writeFileSync(path.join(f.env.CLAUDE_CONFIG_DIR, ".credentials-extra"), "fixture");
  const lib = new URL("../../agent-orchestrator/scripts/lib/permissions.mjs", import.meta.url);
  const policies = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { relaySafetyArgs } from ${JSON.stringify(lib.href)};
    console.log(JSON.stringify([{}, {publish:false}, {noEdit:true}, {readOnly:true}, {sandbox:true},
      {readOnly:true, sandbox:true}].map(mode => ({
        mode, args: relaySafetyArgs({key:"gemini", cd:process.cwd(), ...mode}).args
      }))));
  `], { cwd: f.cwd, env: f.env, encoding: "utf8" }));
  for (const { mode, args } of policies) {
    const extra = mode.noEdit ? ["--no-edit"] : mode.readOnly ? ["--read-only"] : [];
    const run = f.run([...extra, ...args]);
    assert.equal(run.status, 0, run.stderr);
    const inv = f.invocationData();
    const { settings } = inv;
    const { deny } = settings.permissions;
    const denied = deniedBy(deny);
    assert.equal(inv.args.includes("--sandbox"), Boolean(mode.sandbox));
    assert.equal(settings.enableTerminalSandbox, Boolean(mode.sandbox));
    assert.equal(settings.toolPermission, mode.sandbox ? "proceed-in-sandbox" : "always-proceed");
    assert.equal(settings.agentMode, "accept-edits");
    assert.equal(deny.includes("unsandboxed(*)"), Boolean(mode.sandbox));
    assert.equal(deny.includes("write_file(*)"), Boolean(mode.readOnly));
    assert.equal(deny.includes(`write_file(${f.cwd})`), Boolean(mode.noEdit));
    assert.equal(f.result().sandbox, mode.sandbox ? "enabled" : "disabled");
    if (mode.noEdit || mode.readOnly) assert.equal(f.result().readOnlyViolation, false);
    assert.equal(denied("git status --short"), false);
    assert.equal(denied("git push origin main"), Boolean(mode.sandbox || mode.readOnly || mode.noEdit || mode.publish === false));
    assert.equal(denied("gh pr comment 1"), Boolean(mode.sandbox || mode.readOnly || mode.publish === false));
    for (const rule of args.filter((_, i) => args[i - 1] === "--deny")) {
      const [, action, target] = /^(\w+)\((.*)\)$/.exec(rule);
      if (action === "Shell") {
        for (const expansion of ["one", "one two three", "many ".repeat(18).trim()]) {
          const line = target.replaceAll("*", expansion);
          assert.ok(denied(line), `${rule} should deny ${line}`);
        }
      } else {
        const name = action === "Read" ? "read_file" : "write_file";
        const file = target.replace(/\/\*\*$/, "").replace(/\.credentials\*$/, ".credentials.json");
        assert.ok(deny.includes(`${name}(${file})`), rule);
      }
    }
    for (const name of ["read_file", "write_file"]) {
      assert.ok(deny.includes(`${name}(${f.env.CLAUDE_CONFIG_DIR}/.credentials-extra)`));
      assert.ok(!deny.includes(`${name}(${f.env.CLAUDE_CONFIG_DIR})`));
    }
  }
});

test("no-edit protects the checkout and caller paths and reports a shell edit", (t) => {
  const f = fixture(t);
  assert.equal(f.run(["--read-only", "--no-edit"]).status, 2);
  const run = f.run(["--no-edit", "--deny", "Write(other/**)"], { env: { FAKE_MODE: "edit" } });
  assert.equal(run.status, 1);
  const { settings } = f.invocationData();
  assert.ok(settings.permissions.deny.includes(`write_file(${f.cwd})`));
  assert.ok(settings.permissions.deny.includes(`write_file(${f.cwd}/other)`));
  assert.equal(settings.toolPermission, "always-proceed");
  assert.equal(f.result().noEdit, true);
  assert.equal(f.result().readOnlyViolation, true);
  assert.match(f.result().error, /no-edit violation/);
  assert.match(f.result().error, /changed\.txt/);
});

test("settings preserve user restrictions, deny browsers by default and never change the saved file", (t) => {
  const f = fixture(t);
  const file = path.join(f.userConfig, "settings.json");
  const original = JSON.stringify({ model: "default", permissions: {
    ask: ["mcp(example/*)"], deny: ["command(saved)"],
    allow: ["execute_url(*)", "unsandboxed(*)", "read_url(*)", "mcp(firecrawl/*)", "mcp(firecrawl/firecrawl_search)"],
  } });
  fs.writeFileSync(file, original);
  const run = f.run(["--sandbox", "enabled", "--allow", "WebFetch(example.org)", "--allow", "Shell(git status)",
    "--deny", "Mcp(example/tool)", "--deny", "Read(file.txt)", "--allow", "Write(out/**)"]);
  assert.equal(run.status, 0, run.stderr);
  const { allow, ask, deny } = f.invocationData().settings.permissions;
  assert.deepEqual(ask, ["mcp(example/*)"]);
  assert.ok(deny.includes("command(saved)"));
  assert.ok(deny.includes("execute_url(*)"));
  assert.ok(deny.includes("mcp(example/tool)"));
  assert.ok(deny.includes("mcp(*)"));
  assert.ok(deny.includes(`read_file(${f.cwd}/file.txt)`));
  assert.ok(allow.includes(`write_file(${f.cwd}/out)`));
  assert.ok(allow.includes("read_url(example.org)"));
  assert.ok(!allow.some(rule => rule.startsWith("mcp(")));
  assert.ok(!allow.includes("read_url(*)") && !allow.includes("unsandboxed(*)"));
  assert.ok(allow.includes("command(git status)"));
  assert.equal(f.run(["--allow", "execute_url(*)"]).status, 0);
  assert.ok(!f.invocationData().settings.permissions.deny.includes("execute_url(*)"));
  assert.ok(f.invocationData().settings.permissions.allow.includes("mcp(firecrawl/*)"));
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

test("untranslatable rules and invalid settings stop dispatch before agy", (t) => {
  const f = fixture(t);
  for (const rule of ["Write(dir/*.txt)", "Read(*/foo)", "Shell(regex:foo)", "Shell(abc*xyz)", "Mcp(*/tool)", "WebFetch(a/b)"]) {
    assert.equal(f.run(["--deny", rule]).status, 2, rule);
  }
  const file = path.join(f.userConfig, "settings.json");
  for (const data of ["bad private value", '{"permissions":{"deny":[false]}}', '{"permissions":null}']) {
    fs.writeFileSync(file, data);
    assert.equal(f.run().status, 1);
    assert.doesNotMatch(f.result().error, /private value/);
    assert.equal(f.result().agentVersion, null);
  }
  assert.equal(fs.existsSync(f.invocation), false);
});

test("known .env* prefix expands for Read/Write deny rules and refuses allow widening", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.cwd, ".env.staging.local"), "SECRET=1\n");
  const envRun = f.run(["--deny", "Read(.env*)", "--deny", "Write(.env*)"]);
  assert.equal(envRun.status, 0, envRun.stderr);
  const envDeny = f.invocationData().settings.permissions.deny;
  for (const name of [".env", ".env.local", ".env.production", ".envrc", ".env.staging.local"]) {
    assert.ok(envDeny.includes(`read_file(${f.cwd}/${name})`), name);
    assert.ok(envDeny.includes(`write_file(${f.cwd}/${name})`), name);
  }
  assert.equal(f.run(["--allow", "Read(.env*)"]).status, 2, "allow must not widen .env*");
});

test("tool steps, shell errors, refusals and usage normalize to stream-json", (t) => {
  const f = fixture(t);
  for (const mode of ["", "shell-error"]) {
    const run = f.run([], { env: { FAKE_FIXTURE: "read-edit-shell", FAKE_MODE: mode } });
    assert.equal(run.status, 0);
    const events = f.events();
    for (const event of events) {
      assert.equal(typeof event.timestamp, "string", "every normalized event carries an ISO timestamp");
      assert.ok(Number.isFinite(Date.parse(event.timestamp)), event.timestamp);
    }
    const calls = events.flatMap((e) => e.message?.content || []).filter((b) => b.type === "tool_use");
    const results = events.flatMap((e) => e.message?.content || []).filter((b) => b.type === "tool_result");
    assert.deepEqual(calls.map((b) => b.name), ["Read", "Edit", "Bash"]);
    assert.deepEqual(results.map((b) => b.tool_use_id), calls.map((b) => b.id));
    assert.equal(calls[0].input.file_path, "/repo/a.txt");
    assert.equal(calls[1].input.file_path, "/repo/a.txt");
    assert.equal(calls[2].input.command, "echo done");
    assert.equal(results[2].is_error, Boolean(mode));
    if (mode) assert.match(results[2].content, /Exit code 3/);
    assert.equal(events[1].message.usage.input_tokens, 12);
    assert.equal(events.at(-1).usage.cache_read_input_tokens, 11);
  }
  assert.equal(f.run([], { env: { FAKE_FIXTURE: "permission-denied" } }).status, 0);
  const denied = f.events()[2].message.content[0];
  assert.equal(denied.is_error, true);
  assert.match(denied.content, /Permission to use Write has been denied/);
  assert.equal(f.events().at(-2).message.content[0].text, "blocked");
});

test("web permissions approve only configured reads and preserve user restrictions", (t) => {
  for (const [server, override] of [["pages"], [""], ["pages", true], ["", true]]) {
    const f = fixture(t, true);
    const policy = path.join(f.root, "agent-orchestrator/policy.json");
    fs.mkdirSync(path.dirname(policy));
    const firecrawl = { server, tools: ["firecrawl_search", "firecrawl_scrape"] };
    fs.writeFileSync(policy, JSON.stringify({ firecrawl: override ? { server: "other", tools: ["other"] } : firecrawl }));
    const env = { AGENT_ORCH_FIRECRAWL: override ? JSON.stringify(firecrawl) : undefined };
    const result = f.run(["--read-only", "--deny", "Mcp(pages/firecrawl_scrape)"], { env });
    assert.equal(result.status, 0, result.stderr);
    const { allow, deny } = f.invocationData().settings.permissions;
    assert.deepEqual(allow, server ? ["mcp(pages/firecrawl_search)", "mcp(pages/firecrawl_scrape)"] : []);
    assert.ok(deny.includes("mcp(pages/firecrawl_scrape)") && deny.includes("write_file(*)"));
  }
});

test("orchestrated runs pass a per-run PreInvocation orch-inbox hook via --add-dir and deny edits to it", (t) => {
  const f = fixture(t);
  const hookScript = fileURLToPath(new URL("../../agent-orchestrator/scripts/hooks/orch-inbox.mjs", import.meta.url));
  const taskEnv = { AGENT_ORCH_RUN: "run-1", AGENT_ORCH_TASK: "worker", AGENT_ORCH_INBOX_HOOK: hookScript };
  const run = f.run(["--model", "gemini-4-hydrogen", "--effort", "low"], { env: taskEnv });
  assert.equal(run.status, 0, run.stderr);
  const { args, settings } = f.invocationData();
  const addDirIdx = args.indexOf("--add-dir");
  assert.ok(addDirIdx >= 0, "expected --add-dir in agy args");
  const hookDir = args[addDirIdx + 1];
  assert.equal(hookDir, path.join(f.out, ".agy-hooks"));
  assert.ok(settings.permissions.deny.includes(`write_file(${hookDir})`));
  const hooksFile = path.join(hookDir, ".agents", "hooks.json");
  const denied = deniedBy(settings.permissions.deny);
  for (const prefix of ["rm", "rm -rf", "mv", "mv -f", "tee", "tee -a"]) {
    const suffix = prefix.startsWith("mv") ? " destination" : "";
    const command = (target) => `${prefix} ${target}${suffix}`;
    if (!prefix.startsWith("tee")) assert.ok(denied(command(hookDir)), prefix);
    assert.ok(denied(command(hooksFile)), prefix);
    assert.ok(!denied(command(hooksFile.replace(".agy-hooks", "xagy-hooks"))), prefix);
    assert.ok(!denied(command(hookDir + "-backup/file")), prefix);
  }
  const config = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  const handlers = config["agent-orchestrator-relay-inbox"]?.PreInvocation;
  assert.ok(Array.isArray(handlers) && handlers.length === 1);
  assert.equal(handlers[0].type, "command");
  assert.ok(handlers[0].command.includes("orch-inbox.sh"));
  assert.ok(handlers[0].command.includes("PreInvocation"));

  // Execute the generated hook command against a real unread message in the isolated state root,
  // even with a minimal PATH that lacks node (AGENT_ORCH_NODE is passed by the relay).
  const taskDir = path.join(f.env.AGENT_ORCH_HOME, "runs", "run-1", "tasks", "worker");
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, "inbox.jsonl"), `${JSON.stringify({ id: "aaaa1111", time: new Date().toISOString(), attempt: 1, text: "Stop editing that file.", logOffset: 0 })}\n`);
  const exec = spawnSync("/bin/sh", ["-c", handlers[0].command], {
    env: { ...f.env, ...taskEnv, PATH: "/usr/bin:/bin" },
    input: JSON.stringify({ hookEventName: "PreInvocation", invocationNum: 2 }),
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(exec.status, 0, exec.stderr);
  const injected = JSON.parse(exec.stdout);
  assert.match(injected.injectSteps[0].systemMessage.systemMessage, /Stop editing that file\./);

  // When outDir sits inside the git repo under --read-only, the hook file does not trip readOnlyViolation.
  const innerOut = path.join(f.cwd, "inner-out");
  const ro = spawnSync(process.execPath, [relay, "--out-dir", innerOut, "--cd", f.cwd, "--read-only"], {
    env: { ...f.env, ...taskEnv },
    input: "read-only brief\n",
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(ro.status, 0, ro.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(innerOut, "result.json"), "utf8")).readOnlyViolation, false);
});

test("prepareInboxHooks refuses to follow symlinks at outDir, .agy-hooks, .agents, or hooks.json", (t) => {
  const f = fixture(t);
  const hookScript = fileURLToPath(new URL("../../agent-orchestrator/scripts/hooks/orch-inbox.mjs", import.meta.url));
  const taskEnv = { AGENT_ORCH_RUN: "run-1", AGENT_ORCH_TASK: "worker", AGENT_ORCH_INBOX_HOOK: hookScript };
  const outsideDir = path.join(f.root, "outside");
  const outsideFile = path.join(f.root, "outside-hooks.json");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(outsideFile, "untouched\n");

  // 1. Symlink at .agy-hooks/.agents pointing outside.
  const out1 = path.join(f.root, "out-sym-agents");
  fs.mkdirSync(path.join(out1, ".agy-hooks"), { recursive: true });
  fs.symlinkSync(outsideDir, path.join(out1, ".agy-hooks", ".agents"));
  const r1 = spawnSync(process.execPath, [relay, "--out-dir", out1, "--cd", f.cwd], {
    env: { ...f.env, ...taskEnv }, input: "brief\n", encoding: "utf8", timeout: 10000,
  });
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /symlink/i);
  assert.equal(fs.existsSync(path.join(outsideDir, "hooks.json")), false);

  // 2. Symlink at .agy-hooks itself.
  const out2 = path.join(f.root, "out-sym-hookdir");
  fs.mkdirSync(out2, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(out2, ".agy-hooks"));
  const r2 = spawnSync(process.execPath, [relay, "--out-dir", out2, "--cd", f.cwd], {
    env: { ...f.env, ...taskEnv }, input: "brief\n", encoding: "utf8", timeout: 10000,
  });
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /symlink/i);

  // 3. Symlink at .agy-hooks/.agents/hooks.json pointing to an outside file.
  const out3 = path.join(f.root, "out-sym-file");
  fs.mkdirSync(path.join(out3, ".agy-hooks", ".agents"), { recursive: true });
  fs.symlinkSync(outsideFile, path.join(out3, ".agy-hooks", ".agents", "hooks.json"));
  const r3 = spawnSync(process.execPath, [relay, "--out-dir", out3, "--cd", f.cwd], {
    env: { ...f.env, ...taskEnv }, input: "brief\n", encoding: "utf8", timeout: 10000,
  });
  assert.notEqual(r3.status, 0);
  assert.match(r3.stderr, /symlink/i);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "untouched\n");

  // 4. Symlink at outDir itself.
  const out4 = path.join(f.root, "out-sym-root");
  fs.symlinkSync(outsideDir, out4);
  const r4 = spawnSync(process.execPath, [relay, "--out-dir", out4, "--cd", f.cwd], {
    env: { ...f.env, ...taskEnv }, input: "brief\n", encoding: "utf8", timeout: 10000,
  });
  assert.notEqual(r4.status, 0);
  assert.match(r4.stderr, /symlink/i);
  assert.equal(fs.existsSync(path.join(outsideDir, ".agy-hooks")), false);
});

test("delegated workers get PreToolUse orch-deny on run_command (even --read-only) without Stop, while leads get orch-stop too", (t) => {
  const f = fixture(t);
  const workerEnv = { AGENT_ORCH_RUN: "run-1", AGENT_ORCH_TASK: "worker" };

  // Worker in write, --read-only, and --sandbox enabled modes: gets inbox + deny, never orch-stop.
  for (const [label, extraFlags] of [["write", []], ["read-only", ["--read-only"]], ["sandbox", ["--sandbox", "enabled"]]]) {
    const out = path.join(f.root, `out-${label}`);
    const run = f.run(["--out-dir", out, ...extraFlags], { env: workerEnv });
    assert.equal(run.status, 0, `${label}: ${run.stderr}`);
    const hooksFile = path.join(out, ".agy-hooks", ".agents", "hooks.json");
    const config = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
    assert.ok(config["agent-orchestrator-relay-inbox"]?.PreInvocation?.length === 1, label);
    assert.equal(config["agent-orchestrator-relay-stop"], undefined, `${label}: worker must not get orch-stop`);
    const denyGroups = config["agent-orchestrator-relay-deny"]?.PreToolUse;
    assert.ok(Array.isArray(denyGroups) && denyGroups.length === 1, label);
    assert.equal(denyGroups[0].matcher, "run_command");
    assert.match(denyGroups[0].hooks[0].command, /orch-deny\.mjs/);

    if (label === "write") {
      const runDeny = (cmd, extraEnv = {}) => spawnSync("/bin/sh", ["-c", denyGroups[0].hooks[0].command], {
        env: { ...f.env, ...workerEnv, ...extraEnv },
        input: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { id: "t1", name: "run_command", args: { CommandLine: cmd } } }),
        encoding: "utf8",
        timeout: 10000,
      });
      for (const blocked of ["git reset --hard", "sh -c 'git clean -fd'", "npm --workspace=pkg publish", "gh pr merge 42"]) {
        const res = runDeny(blocked);
        assert.equal(res.status, 0, blocked);
        assert.equal(JSON.parse(res.stdout).decision, "deny", blocked);
      }
      assert.equal(runDeny("gh pr merge 42", { AGENT_ORCH_ALLOW_MERGE: "1" }).stdout, "");
      assert.equal(JSON.parse(runDeny("gh pr merge 42 --admin", { AGENT_ORCH_ALLOW_MERGE: "1" }).stdout).decision, "deny");
      assert.equal(runDeny("cat .env").stdout, "");
      assert.equal(JSON.parse(runDeny("cat .env", { AGENT_ORCH_DENY_ENV: "1" }).stdout).decision, "deny");
      assert.equal(runDeny("git status").stdout, "");
    }
  }

  // Gemini lead (AGENT_ORCH_COORDINATOR=1): gets inbox + deny + orch-stop.
  const leadOut = path.join(f.root, "out-lead");
  const leadRun = f.run(["--out-dir", leadOut], { env: { ...workerEnv, AGENT_ORCH_COORDINATOR: "1", AGENT_ORCH_COORDINATOR_ATTEMPT: "1" } });
  assert.equal(leadRun.status, 0, leadRun.stderr);
  const leadHooks = JSON.parse(fs.readFileSync(path.join(leadOut, ".agy-hooks", ".agents", "hooks.json"), "utf8"));
  assert.ok(leadHooks["agent-orchestrator-relay-inbox"]?.PreInvocation?.length === 1);
  assert.ok(leadHooks["agent-orchestrator-relay-deny"]?.PreToolUse?.length === 1);
  const stopHandlers = leadHooks["agent-orchestrator-relay-stop"]?.Stop;
  assert.ok(Array.isArray(stopHandlers) && stopHandlers.length === 1);
  assert.equal(stopHandlers[0].type, "command");
  assert.match(stopHandlers[0].command, /orch-stop\.mjs/);
});

test("--stop-hook registers a per-run Stop hook via --add-dir and refuses read-only, sandbox, untrusted, or empty values", (t) => {
  const f = fixture(t);
  for (const bad of [
    ["--stop-hook", "   "],
    ["--read-only", "--stop-hook", "true"],
    ["--sandbox", "enabled", "--stop-hook", "true"],
    ["--untrusted", "--stop-hook", "true"],
  ]) {
    const res = f.run(bad);
    assert.equal(res.status, 2, bad.join(" "));
    assert.equal(fs.existsSync(f.invocation), false, bad.join(" "));
  }

  // Works standalone (even without AGENT_ORCH_TASK) and protects .agy-hooks.
  const standaloneOut = path.join(f.root, "out-stop-standalone");
  const standalone = f.run(["--out-dir", standaloneOut, "--stop-hook", "node verify.mjs"], {});
  assert.equal(standalone.status, 0, standalone.stderr);
  const inv = f.invocationData();
  const hookDir = path.join(standaloneOut, ".agy-hooks");
  assert.equal(inv.args[inv.args.indexOf("--add-dir") + 1], hookDir);
  assert.ok(inv.settings.permissions.deny.includes(`write_file(${hookDir})`));
  const standaloneHooks = JSON.parse(fs.readFileSync(path.join(hookDir, ".agents", "hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(standaloneHooks), ["agent-orchestrator-relay-verify-stop"]);
  assert.equal(standaloneHooks["agent-orchestrator-relay-verify-stop"].Stop[0].command, "node verify.mjs");

  // Coexists with lead Stop, inbox, and deny hooks when all are active.
  const leadOut = path.join(f.root, "out-stop-lead");
  const lead = f.run(["--out-dir", leadOut, "--stop-hook", "node verify.mjs"], {
    env: { AGENT_ORCH_RUN: "run-1", AGENT_ORCH_TASK: "lead", AGENT_ORCH_COORDINATOR: "1" },
  });
  assert.equal(lead.status, 0, lead.stderr);
  const leadHooks = JSON.parse(fs.readFileSync(path.join(leadOut, ".agy-hooks", ".agents", "hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(leadHooks).sort(), [
    "agent-orchestrator-relay-deny",
    "agent-orchestrator-relay-inbox",
    "agent-orchestrator-relay-stop",
    "agent-orchestrator-relay-verify-stop",
  ]);
});

test("normalized events carry timestamps that commandTimes reads for Gemini slow metrics", async (t) => {
  const f = fixture(t);
  const run = f.run([], { env: { FAKE_FIXTURE: "read-edit-shell" } });
  assert.equal(run.status, 0, run.stderr);
  const { commandTimes } = await import("../../agent-orchestrator/scripts/lib/events.mjs");
  const times = commandTimes("gemini", path.join(f.out, "events.jsonl"));
  assert.equal(times.length, 1);
  assert.equal(times[0].cmd, "echo done");
  assert.equal(typeof times[0].atMs, "number");
  assert.equal(typeof times[0].endMs, "number");
  assert.ok(times[0].endMs >= times[0].atMs);
});
