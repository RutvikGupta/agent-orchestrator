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
  const brief = fs.readFileSync(0, "utf8");
  fs.writeFileSync(process.env.FAKE_INVOCATION, JSON.stringify({ args, brief, config: process.env.CURSOR_CONFIG_DIR }));
  const mode = process.env.FAKE_MODE;
  if (mode === "hold") {
    process.on("SIGTERM", () => {
      console.error("fake got SIGTERM");
      process.exit(143);
    });
    fs.writeFileSync(process.env.FAKE_INVOCATION + ".ready", "");
    setInterval(() => {}, 1000);
  } else if (mode === "fail") {
    console.error("first diagnostic\\nHTTP 429: quota exhausted");
    process.exitCode = 7;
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
    if (mode === "shell-error") raw = raw.replace('"exitCode":0', '"exitCode":3');
    if (mode === "turn-error") raw = raw.replace('"is_error":false', '"is_error":true')
      .replace('"result":"pong"', () => '"result":' + JSON.stringify(process.env.FAKE_ERROR || "Resource exhausted"));
    if (mode === "no-result") raw = raw.split("\\n").filter((line) => !line.includes('"type":"result"')).join("\\n");
    if (mode === "two-messages") {
      // Two closing messages, then a result whose text joins them with no separator, as Cursor does.
      const first = "Report one\\n\\n\\u0060\\u0060\\u0060orch-result\\n{}\\n\\u0060\\u0060\\u0060";
      const second = "PARKED: waits for the suite\\n\\nStill waiting.";
      const events = raw.trimEnd().split("\\n").map((line) => JSON.parse(line)).filter((e) => e.type !== "assistant");
      const result = events.pop();
      for (const text of [first, second]) events.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, session_id: result.session_id });
      events.push({ ...result, result: first + second });
      raw = events.map((e) => JSON.stringify(e)).join("\\n") + "\\n";
    }
    if (mode === "glued-message") {
      // One assistant event that holds two closing messages: the second runs into the first one's
      // closing fence, as Cursor joins them.
      const fence = "\\u0060\\u0060\\u0060";
      const text = "Report one\\n\\n" + fence + "orch-result\\n{\\"outcome\\":\\"partial\\"}\\n" + fence
        + "PARKED: waits for the suite\\n\\nStill waiting.\\n\\n" + fence + "orch-result\\n{\\"outcome\\":\\"parked\\"}\\n" + fence;
      const events = raw.trimEnd().split("\\n").map((line) => JSON.parse(line)).filter((e) => e.type !== "assistant");
      const result = events.pop();
      events.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, session_id: result.session_id });
      events.push({ ...result, result: text });
      raw = events.map((e) => JSON.stringify(e)).join("\\n") + "\\n";
    }
    if (mode === "thinking") {
      // Cursor streams a think as deltas, then a completed event; the last think here is cut short.
      const events = raw.trimEnd().split("\\n").map((line) => JSON.parse(line));
      const at = events.findIndex((e) => e.type === "assistant");
      events.splice(at, 0,
        { type: "thinking", subtype: "delta", text: "Reading " },
        { type: "thinking", subtype: "delta", text: "the brief." },
        { type: "thinking", subtype: "completed" },
        { type: "thinking", subtype: "delta", text: "Cut short." });
      raw = events.map((e) => JSON.stringify(e)).join("\\n") + "\\n";
    }
    if (mode === "custom-tools") {
      const events = raw.trimEnd().split("\\n");
      const result = events.pop();
      for (const [callId, key, entry] of [
        ["call-1", "lookup", { args: { term: "example" } }],
        ["call-2", "function", { name: "list_items", arguments: '{"limit":3}' }],
      ]) {
        events.push(JSON.stringify({ type: "tool_call", subtype: "started", call_id: callId, tool_call: { [key]: entry } }));
        events.push(JSON.stringify({ type: "tool_call", subtype: "completed", call_id: callId, tool_call: { [key]: { ...entry, result: { success: { content: "ok" } } } } }));
      }
      raw = [...events, result, ""].join("\\n");
    }
    process.stdout.write(raw);
  }
}
`;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cursor-relay-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const userConfig = path.join(root, "config");
  const out = path.join(root, "out");
  const invocation = path.join(root, "invocation.json");
  const briefFile = path.join(root, "brief.txt");
  for (const dir of [cwd, bin, userConfig]) fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q", cwd]);
  const agent = path.join(bin, "agent");
  fs.writeFileSync(agent, `#!${process.execPath}\n${fake}`, { mode: 0o700 });
  fs.writeFileSync(briefFile, "file brief\n");
  const env = {
    ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    CURSOR_CONFIG_DIR: userConfig, AGENT_ORCH_SKILLS_DIR: path.join(root, "unused-fake-skills"),
    FAKE_INVOCATION: invocation, FAKE_FIXTURES: fixtures,
    // Usage calibration stays in the fixture, never in the user's state folder.
    CURSOR_DELEGATE_STATE: path.join(root, "state"),
  };
  const args = (...extra) => [relay, "--out-dir", out, "--cd", cwd, ...extra];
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
    for (const flag of ["--brief", "--cd", "--out-dir", "--model", "--effort", "--read-only", "--sandbox", "--allow", "--deny", "--session", "--timeout", "--help", "-h"]) {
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

test("rejects unknown permission types and empty rules before launching Cursor", (t) => {
  const f = fixture(t);
  for (const [flag, rule] of [["--deny", "Bash(git push *)"], ["--allow", "Edit(file.txt)"], ["--deny", "Read( )"], ["--allow", "Shell"]]) {
    const run = f.run([flag, rule]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /requires a Cursor rule/);
  }
  assert.equal(fs.existsSync(f.out), false);
  const run = f.run(["--allow", "WebFetch(example.org)", "--deny", "Mcp(*:*)"]);
  assert.equal(run.status, 0, run.stderr);
});

test("dispatches the selected model and writes the raw stream and success artifacts", (t) => {
  const f = fixture(t);
  const run = f.run(["--model", "gemini-4-hydrogen", "--effort", "low", "--sandbox", "disabled", "--brief", f.briefFile]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(f.invocationData().args, ["-p", "--output-format", "stream-json", "--trust", "--workspace", f.cwd,
    "--model", "gemini-4-hydrogen-low", "--sandbox", "disabled", "--force", "--disable-project-configs"]);
  assert.equal(f.invocationData().brief, "file brief\n");
  const result = f.result();
  assert.equal(result.status, "completed");
  assert.equal(result.model, "gemini-4-hydrogen");
  assert.equal(result.cursorModel, "gemini-4-hydrogen-low");
  assert.equal(result.effort, "low");
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.agentVersion, "2026.11.22-fake");
  assert.equal(result.finalMessage, "pong");
  assert.deepEqual(result.touchedFiles, []);
  assert.deepEqual(result.usage, { inputTokens: 10030, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(f.events()[0], { type: "system", subtype: "init", session_id: result.sessionId, model: result.cursorModel });
  assert.equal(f.events()[1].message.content[0].text, "pong");
  assert.equal(f.artifact("cursor-events.jsonl"), fs.readFileSync(path.join(fixtures, "simple-text.jsonl"), "utf8"));
  assert.equal(f.artifact("final.txt"), "pong");
  assert.equal(f.artifact("stderr.txt"), "");
  for (const [key, name] of Object.entries({ eventsPath: "events.jsonl", cursorEventsPath: "cursor-events.jsonl", finalPath: "final.txt", stderrPath: "stderr.txt" })) {
    assert.equal(result[key], path.join(f.out, name));
  }
  assert.match(run.stdout, /--- cursor final report ---\npong\n--- end report ---/);
  assert.equal(fs.readdirSync(f.out).some((name) => name.endsWith(".tmp")), false);
});

test("normalizes read, edit, shell and denied calls plus Cursor's separate cache counters", (t) => {
  for (const name of ["read-edit-shell", "permission-denied"]) {
    const f = fixture(t);
    assert.equal(f.run([], { env: { FAKE_FIXTURE: name } }).status, 0);
    const events = f.events();
    const uses = events.flatMap((e) => e.message?.content || []).filter((b) => b.type === "tool_use");
    const replies = events.flatMap((e) => e.message?.content || []).filter((b) => b.type === "tool_result");
    assert.deepEqual(uses.map((b) => b.name), name === "read-edit-shell" ? ["Read", "Edit", "Bash"] : ["Read", "Bash"]);
    assert.deepEqual(replies.map((b) => b.tool_use_id), uses.map((b) => b.id));
    assert.equal(uses[0].input.file_path, uses[0].input.path);
    assert.ok(uses.at(-1).input.command);
    const final = events.at(-1);
    assert.equal(final.type, "result");
    assert.equal(final.session_id, f.result().sessionId);
    assert.equal(final.is_error, false);
    assert.equal("total_cost_usd" in final, false);
    if (name === "read-edit-shell") {
      assert.equal(uses[1].input.file_path, "/private/tmp/cursor-probe/b.txt");
      assert.equal(replies[0].content, "hello\n");
      assert.match(replies[2].content, /b\.txt/);
      assert.deepEqual(final.usage, { input_tokens: 17261, output_tokens: 228, cache_read_input_tokens: 26428, cache_creation_input_tokens: 0 });
    } else {
      assert.deepEqual(replies.map((b) => b.is_error), [true, true]);
      assert.match(replies[0].content, /Permission denied/i);
      assert.match(replies[1].content, /blocked by permissions/i);
    }
  }
  const f = fixture(t);
  assert.equal(f.run([], { env: { FAKE_FIXTURE: "read-edit-shell", FAKE_MODE: "shell-error" } }).status, 0);
  const bashReply = f.events().filter((e) => e.type === "user").at(-1).message.content[0];
  assert.equal(bashReply.is_error, true);
  assert.match(bashReply.content, /^Exit code 3\n/);
});

test("continues via --resume and merges only permissions into a private config with a shared chats link", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.userConfig, "cli-config.json"), JSON.stringify({
    version: 1, editor: { vimMode: true }, attribution: { attributeCommitsToAgent: true, attributePRsToAgent: true },
    permissions: { allow: ["Read(docs/**)"], deny: ["Write(outside.txt)"] },
  }));
  const session = "c78bd7fd-0026-4ae5-9ecd-4c97615042fc";
  const run = f.run(["--session", session, "--model", "model[effort=high]", "--read-only",
    "--allow", "Shell(git diff *)", "--allow", "Read(test.txt)",
    "--deny", "Read(private/**)", "--deny", "Shell(git push *)"], { input: "continue with only this brief" });
  assert.equal(run.status, 0, run.stderr);
  const invoked = f.invocationData();
  assert.equal(invoked.brief, "continue with only this brief");
  assert.deepEqual(invoked.args.slice(6), ["--model", "model[effort=high]", "--resume", session, "--mode", "plan", "--disable-project-configs"]);
  assert.equal(f.result().sessionId, session);
  assert.equal(f.result().resumed, true);
  assert.equal(f.result().readOnlyViolation, false);
  assert.equal(path.dirname(invoked.config), f.out);
  assert.equal(fs.statSync(invoked.config).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(invoked.config, "cli-config.json"), "utf8")), {
    version: 1,
    permissions: { allow: ["Read(docs/**)", "Shell(git diff *)", "Read(test.txt)"],
      deny: ["Write(outside.txt)", "Read(private/**)", "Shell(git push *)", "Write(**)", "Write(**/*)"] },
    // Delegated commits and pull requests carry no Cursor attribution, whatever the user's config says.
    attribution: { attributeCommitsToAgent: false, attributePRsToAgent: false },
  });
  assert.equal(fs.readlinkSync(path.join(invoked.config, "chats")), path.join(f.userConfig, "chats"));
});

test("keeps named and function-shaped tools in the normalized stream", (t) => {
  const f = fixture(t);
  assert.equal(f.run([], { env: { FAKE_MODE: "custom-tools" } }).status, 0);
  const blocks = f.events().flatMap((event) => event.message?.content ?? []);
  assert.deepEqual(blocks.filter((block) => block.type === "tool_use"), [
    { type: "tool_use", id: "call-1", name: "lookup", input: { term: "example" } },
    { type: "tool_use", id: "call-2", name: "list_items", input: { limit: 3 } },
  ]);
  assert.deepEqual(blocks.filter((block) => block.type === "tool_result"), [
    { type: "tool_result", tool_use_id: "call-1", content: "ok", is_error: false },
    { type: "tool_result", tool_use_id: "call-2", content: "ok", is_error: false },
  ]);
});

test("a reused output directory gets a fresh private config and current result", (t) => {
  const f = fixture(t);
  assert.equal(f.run(["--deny", "Read(first.txt)"]).status, 0);
  const first = f.invocationData().config;
  const secondRun = f.run(["--deny", "Read(second.txt)"], { env: { FAKE_FIXTURE: "read-edit-shell" } });
  assert.equal(secondRun.status, 0, secondRun.stderr);
  const second = f.invocationData().config;
  assert.notEqual(second, first);
  assert.equal(fs.statSync(second).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(second, "cli-config.json"), "utf8")).permissions.deny, ["Read(second.txt)"]);
  assert.equal(fs.readlinkSync(path.join(second, "chats")), path.join(f.userConfig, "chats"));
  assert.equal(f.result().status, "completed");
  assert.match(f.artifact("final.txt"), /b\.txt/);
});

test("preserves both project and relay rules when Cursor is launched from a project subdirectory", (t) => {
  const f = fixture(t);
  const child = path.join(f.cwd, "outer", "inner");
  const rootConfig = path.join(f.cwd, ".cursor", "cli.json");
  const parentConfig = path.join(f.cwd, "outer", ".cursor", "cli.json");
  fs.mkdirSync(child, { recursive: true });
  for (const [file, permissions] of [
    [rootConfig, { allow: ["Shell(git status)"], deny: ["Read(root-private.txt)"] }],
    [parentConfig, { allow: [], deny: ["Write(parent-private.txt)"] }],
  ]) {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ permissions, editor: { vimMode: true } }));
  }
  const run = f.run(["--cd", child, "--deny", "Shell(git push *)"]);
  assert.equal(run.status, 0, run.stderr);
  const invocation = f.invocationData();
  assert.ok(invocation.args.includes("--disable-project-configs"));
  assert.deepEqual(f.result().projectConfigPaths, [rootConfig, parentConfig]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(invocation.config, "cli-config.json"), "utf8")), {
    version: 1,
    permissions: { allow: ["Shell(git status)"], deny: ["Read(root-private.txt)", "Write(parent-private.txt)", "Shell(git push *)"] },
    attribution: { attributeCommitsToAgent: false, attributePRsToAgent: false },
  });
});

test("fails before launching agent on malformed or unreadable project config", (t) => {
  for (const [contents, diagnostic] of [
    ["{", /could not read or parse project Cursor config/],
    ['{"permissions":{"deny":[]}}', /invalid Cursor permissions.allow/],
    ['{"permissions":{"allow":[],"deny":[false]}}', /invalid Cursor permissions.deny/],
    [null, /could not read or parse project Cursor config/],
  ]) {
    const f = fixture(t);
    const dir = path.join(f.cwd, ".cursor");
    fs.mkdirSync(dir);
    const file = path.join(dir, "cli.json");
    if (contents === null) fs.symlinkSync("missing.json", file);
    else fs.writeFileSync(file, contents);
    assert.equal(f.run().status, 1);
    const result = f.result();
    assert.equal(result.status, "failed");
    assert.match(result.error, diagnostic);
    assert.match(result.error, /\.cursor\/cli\.json/);
    assert.equal(result.agentVersion, null);
    assert.equal(fs.existsSync(f.invocation), false);
  }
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
  const cache = "pkg/__pycache__/mod.pyc";
  const files = (name) => ({ FAKE_MODE: "files", FAKE_FILES: JSON.stringify([[name, "after"]]) });
  for (const [label, rules, existing, env] of [
    ["ignored .env", ".env\n", [".env"], files(".env")],
    ["ignored database", ".spannercg/\n", [], files(".spannercg/spannercg.db")],
    ["ignored package", "node_modules/\n", ["node_modules/pkg/index.js"], files("node_modules/pkg/index.js")],
    ["tracked file", "", [cache], files(cache)],
    ["unignored file", "", [], files(cache)],
    ["force-staged cache", "__pycache__/\n", [cache], { FAKE_MODE: "force-add", FAKE_EDIT_PATH: cache }],
  ]) {
    const f = fixture(t);
    cacheRepo(f, rules, existing);
    if (label === "tracked file") execFileSync("git", ["-C", f.cwd, "add", "."]);
    assert.equal(f.run(["--read-only"], { env }).status, 1, label);
    assert.equal(f.result().readOnlyViolation, true, label);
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
  assert.match(f.result().error, /Cursor usage limit/);
  assert.match(f.events().at(-1).result, /Cursor usage limit/);
  assert.equal(f.events().at(-1).is_error, true);
  assert.deepEqual(f.result().stderrTail, ["first diagnostic", "HTTP 429: quota exhausted"]);
  assert.equal(f.artifact("stderr.txt"), "first diagnostic\nHTTP 429: quota exhausted\n");
});

test("a Cursor error result marks the relay failed even when the CLI exits zero", (t) => {
  const f = fixture(t);
  for (const FAKE_ERROR of ["Resource exhausted", "rate limits exceeded", "rate limited", "quotas exhausted"]) {
    assert.equal(f.run([], { env: { FAKE_MODE: "turn-error", FAKE_ERROR } }).status, 1);
    assert.equal(f.result().status, "failed");
    assert.equal(f.result().exitCode, 1);
    assert.equal(f.result().finalMessage, FAKE_ERROR);
    assert.match(f.result().error, /Cursor usage limit/);
    assert.equal(f.events().at(-1).is_error, true);
  }
});

test("a zero exit without a Cursor result fails with exit code 1", (t) => {
  const f = fixture(t);
  assert.equal(f.run([], { env: { FAKE_MODE: "no-result" } }).status, 1);
  assert.equal(f.result().status, "failed");
  assert.equal(f.result().exitCode, 1);
  assert.match(f.result().error, /without a successful result/);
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

test("SIGTERM to the relay reaches agent and produces an aborted result", async (t) => {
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
  child.kill("SIGTERM");
  assert.equal(await closed, 143);
  assert.equal(f.result().status, "aborted");
  assert.equal(f.result().signal, "SIGTERM");
  assert.match(f.artifact("stderr.txt"), /fake got SIGTERM/);
});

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

test("estimates each model call's usage while running, then the exact totals replace it and calibrate the next run", (t) => {
  const f = fixture(t);
  assert.equal(f.run(["--model", "gemini-4-neon", "--effort", "low"], { env: { FAKE_FIXTURE: "read-edit-shell" } }).status, 0);
  const events = f.events();
  const calls = events.filter((e) => e.type === "assistant" && e.message.usage);
  // Three model calls made the read, edit and shell calls; one more wrote the final text.
  assert.equal(new Set(calls.map((e) => e.message.id)).size, 4);
  for (const e of calls) {
    assert.equal(e.message.model, "gemini-4-neon-low");
    for (const key of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"]) {
      assert.equal(Number.isInteger(e.message.usage[key]), true, key);
    }
  }
  // Each later call reads the context before it from the cache, and reads more than the call before.
  const firsts = [...new Map(calls.map((e) => [e.message.id, e.message.usage])).values()];
  assert.equal(firsts[0].cache_read_input_tokens, 0);
  for (let i = 1; i < firsts.length; i++) {
    assert.ok(firsts[i].cache_read_input_tokens > 0);
    const read = (u) => u.input_tokens + u.cache_read_input_tokens;
    assert.ok(read(firsts[i]) > read(firsts[i - 1]));
  }
  // The final event carries Cursor's exact totals, which replace the estimate.
  const result = f.result();
  assert.deepEqual(result.usage, { inputTokens: 17261, outputTokens: 228, cacheReadTokens: 26428, cacheWriteTokens: 0 });
  assert.ok(result.usageEstimate.inputTokens + result.usageEstimate.cacheReadTokens > 0);
  // The run taught the next estimate for this model.
  const file = path.join(f.root, "state", "usage-calibration.json");
  const learned = JSON.parse(fs.readFileSync(file, "utf8"))["gemini-4-neon"];
  assert.equal(learned.runs, 1);
  const actualIn = 17261 + 26428;
  const first = result.usageEstimate.inputTokens + result.usageEstimate.cacheReadTokens;
  assert.equal(f.run(["--model", "gemini-4-neon", "--effort", "low"], { env: { FAKE_FIXTURE: "read-edit-shell" } }).status, 0);
  const second = f.result().usageEstimate.inputTokens + f.result().usageEstimate.cacheReadTokens;
  assert.ok(Math.abs(second - actualIn) < Math.abs(first - actualIn), `calibrated ${second} is nearer ${actualIn} than ${first}`);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))["gemini-4-neon"].runs, 2);
});

test("a run that ends without Cursor's totals keeps its estimate and teaches nothing", (t) => {
  const f = fixture(t);
  f.run(["--model", "gemini-4-neon"], { env: { FAKE_FIXTURE: "read-edit-shell", FAKE_MODE: "no-result" } });
  const result = f.result();
  assert.equal(result.usage, null);
  assert.ok(result.usageEstimate.cacheReadTokens > 0);
  assert.ok(f.events().some((e) => e.type === "assistant" && e.message.usage?.input_tokens > 0));
  assert.equal(fs.existsSync(path.join(f.root, "state", "usage-calibration.json")), false);
});

test("the final message is Cursor's last message, not its result text that joins every message", (t) => {
  const f = fixture(t);
  assert.equal(f.run([], { env: { FAKE_MODE: "two-messages" } }).status, 0);
  const last = "PARKED: waits for the suite\n\nStill waiting.";
  assert.equal(f.result().finalMessage, last);
  assert.equal(f.artifact("final.txt"), last);
  assert.equal(f.events().at(-1).result, last);
  // Both messages are still in the event log, in order.
  const texts = f.events().filter((e) => e.type === "assistant").flatMap((e) => e.message.content).filter((b) => b.type === "text").map((b) => b.text);
  assert.equal(texts.length, 2);
  assert.match(texts[0], /^Report one/);
});

test("a closing message glued to the previous one's closing fence becomes the final message on its own", (t) => {
  const f = fixture(t);
  assert.equal(f.run([], { env: { FAKE_MODE: "glued-message" } }).status, 0);
  const final = f.result().finalMessage;
  assert.equal(final.split("\n")[0], "PARKED: waits for the suite");
  assert.equal((final.match(/```orch-result/g) || []).length, 1);
  assert.match(final, /"outcome":"parked"/);
  assert.equal(f.artifact("final.txt"), final);
  // A message whose fences are all ordinary keeps every line.
  const g = fixture(t);
  assert.equal(g.run([], { env: { FAKE_FIXTURE: "simple-text" } }).status, 0);
  assert.equal(g.result().finalMessage, "pong");
});

test("thinking is written as activity, without an id or usage of its own", (t) => {
  const f = fixture(t);
  assert.equal(f.run(["--model", "gemini-4-neon"], { env: { FAKE_MODE: "thinking" } }).status, 0);
  const events = f.events().filter((e) => e.type === "assistant");
  const thoughts = events.filter((e) => e.message.content[0].type === "thinking");
  assert.deepEqual(thoughts.map((e) => e.message.content[0].thinking), ["Reading the brief.", "Cut short."]);
  for (const e of thoughts) {
    assert.equal(e.message.id, undefined);
    assert.equal(e.message.usage, undefined);
  }
  // The thinking comes before the text it led to, and the final message is still the text.
  assert.equal(events.at(-1).message.content[0].type, "text");
  assert.equal(f.result().finalMessage, events.at(-1).message.content[0].text);
});

test("no-edit runs with --force, denies repo writes, trips on checkout edits, and refuses --read-only", (t) => {
  const f = fixture(t);
  const bad = f.run(["--read-only", "--no-edit"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--read-only.*--no-edit|--no-edit.*--read-only/);

  // Clean --no-edit run keeps --force (not --mode plan), denies repo Write(<cwd>/**), and passes.
  assert.equal(f.run(["--no-edit", "--sandbox", "disabled"]).status, 0);
  const inv = f.invocationData();
  assert.ok(inv.args.includes("--force"));
  assert.ok(!inv.args.includes("plan"));
  const cfg = JSON.parse(fs.readFileSync(path.join(inv.config, "cli-config.json"), "utf8"));
  assert.ok(cfg.permissions.deny.includes(`Write(${f.cwd}/**)`));
  assert.ok(!cfg.permissions.deny.includes("Write(**)"));
  assert.equal(f.result().status, "completed");
  assert.equal(f.result().noEdit, true);
  assert.equal(f.result().readOnlyViolation, false);

  // A checkout edit during --no-edit fails the run with readOnlyViolation=true.
  const dirty = f.run(["--no-edit", "--sandbox", "disabled"], { env: { FAKE_MODE: "edit" } });
  assert.equal(dirty.status, 1);
  assert.equal(f.result().status, "failed");
  assert.equal(f.result().readOnlyViolation, true);
  assert.match(f.result().error, /no-edit violation/);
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
  assert.equal(execFileSync("git", ["-C", f.cwd, "status", "--porcelain"], { encoding: "utf8" }), "");

  // A git lookup error (e.g. dubious ownership) must refuse --no-edit before launching Cursor.
  const g = fixture(t);
  const badBin = path.join(g.root, "bad-git-bin");
  fs.mkdirSync(badBin);
  fs.writeFileSync(
    path.join(badBin, "git"),
    "#!/bin/sh\necho 'fatal: detected dubious ownership in repository at /repo' >&2\nexit 128\n",
    { mode: 0o755 },
  );
  const refused = g.run(["--no-edit", "--sandbox", "disabled"], {
    env: { PATH: `${badBin}${path.delimiter}${process.env.PATH}` },
  });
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
