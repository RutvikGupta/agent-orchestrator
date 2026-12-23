import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, readJson } from "./helpers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CLAUDE_RELAY = path.join(REPO_ROOT, "skills", "claude-delegate", "scripts", "relay.mjs");
const CODEX_RELAY = path.join(REPO_ROOT, "skills", "codex-delegate", "scripts", "relay.mjs");
const ANTIGRAVITY_RELAY = path.join(REPO_ROOT, "skills", "antigravity-delegate", "scripts", "relay.mjs");

const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
const relayArgs = (task) => readJson(path.join(task.outDir, "invocation.json")).argv;
const briefOf = (task) => fs.readFileSync(path.join(task.outDir, "orch-brief.md"), "utf8");

function denyRules(argv) {
  const rules = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--deny" && argv[i + 1] !== undefined) rules.push(argv[++i]);
  }
  return rules;
}

function addDirs(argv) {
  const dirs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--add-dir") continue;
    while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) dirs.push(argv[++i]);
  }
  return dirs;
}

test("--no-edit relay argv and brief per agent (claude, codex, gemini), plus --no-publish and non-git cd", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const realRepo = fs.realpathSync(f.repo);
  const claudeRepoRulePath = `//${realRepo.replaceAll("\\", "/").replace(/^\/+/, "")}/**`;

  // Claude --no-edit: shell + network on, edit tools denied on checkout, commit/push denied via no --allow-publish,
  // gh pr create/merge denied, gh pr edit/comment still allowed.
  const claude = await f.start(run, "cl-ne", { agent: "claude", flags: ["--no-edit"] });
  await f.ready(claude);
  const clArgs = relayArgs(claude);
  const clDeny = denyRules(clArgs);
  assert.ok(clArgs.includes("--no-edit"));
  assert.ok(clArgs.includes("--no-sandbox"), "no-edit keeps shell and network like write mode");
  assert.ok(!clArgs.includes("--read-only"));
  assert.ok(!clArgs.includes("--allow-publish"), "omitting --allow-publish denies git commit and git push");
  for (const tool of ["Edit", "Write", "NotebookEdit"]) {
    assert.ok(clDeny.includes(`${tool}(${claudeRepoRulePath})`), `expected ${tool}(${claudeRepoRulePath}) in ${JSON.stringify(clDeny)}`);
  }
  assert.ok(clDeny.includes("Bash(gh pr create)"));
  assert.ok(clDeny.includes("Bash(gh pr merge)"));
  assert.ok(!clDeny.includes("Bash(gh pr edit)"), "gh pr edit stays allowed without --no-publish");
  assert.ok(!clDeny.includes("Bash(gh pr comment)"), "gh pr comment stays allowed without --no-publish");
  const clBrief = briefOf(claude);
  assert.match(clBrief, /## No-edit mode/);
  assert.match(clBrief, /gh pr edit/);
  assert.doesNotMatch(clBrief, /## Delegating further/);
  await f.finished(run, "cl-ne");

  // Claude --no-edit --no-publish also denies gh pr edit / comment.
  const clNp = await f.start(run, "cl-ne-np", { agent: "claude", flags: ["--no-edit", "--no-publish"] });
  await f.ready(clNp);
  const clNpDeny = denyRules(relayArgs(clNp));
  assert.ok(clNpDeny.includes("Bash(gh pr edit)"));
  assert.ok(clNpDeny.includes("Bash(gh pr comment)"));
  assert.match(briefOf(clNp), /all GitHub writes/);
  await f.finished(run, "cl-ne-np");

  // Non-git --cd (e.g. a screenshots folder) gets no repo Edit/Write/NotebookEdit deny rules.
  const shots = path.join(f.root, "screenshots");
  fs.mkdirSync(shots);
  const shotsRulePath = `//${fs.realpathSync(shots).replaceAll("\\", "/").replace(/^\/+/, "")}`;
  const clOutside = await f.start(run, "cl-outside", { agent: "claude", flags: ["--no-edit", "--cd", shots] });
  await f.ready(clOutside);
  const outArgs = relayArgs(clOutside);
  const outDeny = denyRules(outArgs);
  assert.ok(!outDeny.some((r) => r.startsWith(`Edit(${shotsRulePath}`)));
  assert.ok(!outDeny.some((r) => r.startsWith(`Write(${shotsRulePath}`)));
  assert.ok(!outArgs.includes("--allow-publish"));
  assert.ok(outDeny.includes("Bash(gh pr create)"));
  await f.finished(run, "cl-outside");

  // Codex --no-edit: passes --no-edit and --sandbox danger-full-access (shell + network on).
  const codex = await f.start(run, "cx-ne", { agent: "codex", flags: ["--no-edit"] });
  await f.ready(codex);
  const cxArgs = relayArgs(codex);
  assert.ok(cxArgs.includes("--no-edit"));
  assert.ok(!cxArgs.includes("--read-only"));
  assert.equal(cxArgs[cxArgs.indexOf("--sandbox") + 1], "danger-full-access");
  assert.match(briefOf(codex), /Codex cannot block `git push` or `gh` writes/);
  await f.finished(run, "cx-ne");

  // Gemini --no-edit: sandbox disabled, repo Write denied, commit/push/pr create/pr merge denied,
  // gh pr edit/comment stay allowed unless --no-publish is passed.
  const gemini = await f.start(run, "gm-ne", { agent: "gemini", flags: ["--no-edit"] });
  await f.ready(gemini);
  const gmArgs = relayArgs(gemini);
  const gmDeny = denyRules(gmArgs);
  assert.ok(gmArgs.includes("--no-edit"));
  assert.ok(!gmArgs.includes("--read-only"));
  assert.equal(gmArgs[gmArgs.indexOf("--sandbox") + 1], "disabled");
  assert.ok(gmDeny.includes(`Write(${realRepo}/**)`));
  assert.ok(gmDeny.includes("Shell(git commit*)"));
  assert.ok(gmDeny.includes("Shell(git push*)"));
  assert.ok(gmDeny.includes("Shell(gh pr create)"));
  assert.ok(gmDeny.includes("Shell(gh pr merge)"));
  assert.ok(!gmDeny.includes("Shell(gh pr edit)"));
  assert.ok(!gmDeny.includes("Shell(gh pr comment)"));
  await f.finished(run, "gm-ne");

  const geminiNp = await f.start(run, "gm-ne-np", { agent: "gemini", flags: ["--no-edit", "--no-publish"] });
  await f.ready(geminiNp);
  const gmNpDeny = denyRules(relayArgs(geminiNp));
  assert.ok(gmNpDeny.includes("Shell(gh pr edit)"));
  assert.ok(gmNpDeny.includes("Shell(gh pr comment)"));
  await f.finished(run, "gm-ne-np");
});

test("--no-edit with --read-only is refused with exit 2 in start and in plan", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const brief = f.brief("both");
  const bad = await f.command(
    ["start", run.id, "both", "--agent", "claude", "--tier", "light", "--why", "test", "--brief", brief, "--read-only", "--no-edit"],
    { code: 2 },
  );
  assert.match(bad.stderr, /cannot combine --read-only and --no-edit/);
  assert.match(bad.stderr, /use --read-only.*or --no-edit/);

  // Plan with both readOnly and noEdit is also refused.
  const planFile = path.join(run.dir, "bad-plan.json");
  fs.writeFileSync(planFile, JSON.stringify({
    goal: "test",
    tasks: [{
      id: "t1", goal: "test", agent: "claude", tier: "light", why: "test",
      readOnly: true, noEdit: true, owns: [], uses: [], produces: [], dependsOn: [],
      brief: "briefs/t1.md",
    }],
  }));
  const badPlan = await f.command(["plan", run.id, planFile], { code: 1 });
  assert.match(badPlan.stderr, /cannot set both readOnly and noEdit/);
});

test("status --json shows mode no-edit, result shows readOnlyViolation warning, and accept treats it like read-only", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const task = await f.start(run, "probe", { agent: "claude", flags: ["--no-edit"] });
  await f.finished(run, "probe");

  const status = await f.json(["status", run.id]);
  const row = status.tasks.find((item) => item.id === "probe");
  assert.equal(row.mode, "no-edit");

  // Simulate a tripwire violation recorded by the relay in result.json and verify `result` surfaces it.
  const resPath = path.join(task.outDir, "result.json");
  const res = readJson(resPath);
  fs.writeFileSync(resPath, JSON.stringify({ ...res, readOnlyViolation: true }, null, 2));
  const shown = await f.command(["result", run.id, "probe"]);
  assert.match(shown.stdout, /WARNING: readOnlyViolation=true; the no-edit run changed files/);

  // `accept` succeeds on a no-edit task even when the checkout has uncommitted changes.
  fs.writeFileSync(path.join(f.repo, "unrelated.txt"), "dirty working tree\n");
  const acc = await f.command(["accept", run.id, "probe", "--note", "probe output checked"]);
  assert.match(acc.stdout, /accepted probe/);
});

test("plan and dispatch skip worktree for noEdit unless worktree: true is asked", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  fs.mkdirSync(path.join(run.dir, "briefs"), { recursive: true });
  fs.writeFileSync(path.join(run.dir, "briefs", "probe.md"), "Goal: run tests without editing.\n");
  fs.writeFileSync(path.join(run.dir, "briefs", "isolated.md"), "Goal: run tests in own worktree.\n");
  const planFile = path.join(run.dir, "plan.json");
  fs.writeFileSync(planFile, JSON.stringify({
    goal: "verify noEdit plan and dispatch",
    tasks: [
      {
        id: "probe", goal: "run tests", agent: "claude", tier: "light", why: "test runner",
        noEdit: true, owns: [], uses: [], produces: [], dependsOn: [], brief: "briefs/probe.md",
      },
      {
        id: "isolated", goal: "run tests in worktree", agent: "claude", tier: "light", why: "isolated test runner",
        noEdit: true, worktree: true, owns: [], uses: [], produces: [], dependsOn: [], brief: "briefs/isolated.md",
      },
    ],
  }, null, 2));

  const planned = await f.command(["plan", run.id, planFile]);
  assert.match(planned.stdout, /2 no-edit/);
  assert.match(planned.stdout, /\bno-edit\b/);

  const dispatched = await f.json(["dispatch", run.id]);
  assert.equal(dispatched.started.length, 2);
  const probe = dispatched.started.find((s) => s.id === "probe");
  const isolated = dispatched.started.find((s) => s.id === "isolated");
  assert.equal(probe.branch, null, "noEdit task gets no worktree by default");
  assert.equal(fs.realpathSync(probe.cd), fs.realpathSync(f.repo));
  assert.ok(isolated.branch, "noEdit task with worktree: true gets a worktree");
  assert.notEqual(fs.realpathSync(isolated.cd), fs.realpathSync(f.repo));

  await f.finished(run, "probe");
  await f.finished(run, "isolated");
  assert.equal(readJson(f.taskFile(run, "probe")).noEdit, true);
  assert.ok(relayArgs(readJson(f.taskFile(run, "probe"))).includes("--no-edit"));
});

test("review --no-edit starts a no-edit reviewer with shell guidance, and review refuses a no-edit task", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const wt = await f.json(["worktree", run.id, "impl"]);
  fs.writeFileSync(path.join(wt.path, "app.js"), "export const answer = 42;\n");
  git(wt.path, ["add", "app.js"]);
  git(wt.path, ["commit", "-m", "add answer"]);

  await f.start(run, "impl", { agent: "codex", flags: ["--cd", wt.path] });
  await f.finished(run, "impl");

  // Default review is still read-only; review --no-edit starts a no-edit Claude reviewer.
  const rev = await f.json(["review", run.id, "impl", "--no-edit"]);
  assert.equal(rev.agent, "claude");
  assert.equal(rev.noEdit, true);
  assert.equal(rev.started.noEdit, true);
  assert.equal(rev.started.readOnly, false);
  await f.finished(run, rev.review);

  const status = await f.json(["status", run.id]);
  const revRow = status.tasks.find((item) => item.id === rev.review);
  assert.equal(revRow.mode, "no-edit");
  const revBrief = briefOf(rev.started);
  assert.match(revBrief, /You run in `--no-edit` mode: you have a shell and network access/);
  assert.match(revBrief, /## No-edit mode/);
  assert.doesNotMatch(revBrief, /You have no shell/);

  // Reviewing a no-edit task is refused.
  const neTask = await f.start(run, "checker", { agent: "claude", flags: ["--no-edit"] });
  await f.finished(run, "checker");
  const refused = await f.command(["review", run.id, neTask.id], { code: 2 });
  assert.match(refused.stderr, /is no-edit, so it changed nothing to review/);
});

test("claude-delegate and codex-delegate relays enforce --no-edit argv and tripwire", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "no-edit-relays-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "hello\n");
  execFileSync("git", ["-C", repo, "add", "file.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

  // Fake claude binary: records argv + settings JSON, optionally dirties repo when MOCK_EDIT=1.
  const fakeClaude = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.0"); process.exit(0); }
const settingsIdx = args.indexOf("--settings");
const settings = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], "utf8")) : null;
const idx = args.indexOf("--mcp-config");
const mcp = idx < 0 ? null : JSON.parse(fs.readFileSync(args[idx + 1], "utf8"));
fs.writeFileSync(process.env.MOCK_OUT, JSON.stringify({ args, settings, mcp }));
if (process.env.MOCK_EDIT === "1") fs.writeFileSync(path.join(process.cwd(), "file.txt"), "mutated\\n");
if (process.env.MOCK_WRITE_OUT === "1") fs.writeFileSync(path.join(process.env.MOCK_ARTIFACT_DIR, "shot.txt"), "ok\\n");
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cl-sess-1" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "cl-sess-1" }));
`;
  fs.writeFileSync(path.join(bin, "claude"), fakeClaude, { mode: 0o755 });

  // Fake codex binary: records argv, optionally creates an untracked file when MOCK_EDIT=1.
  const fakeCodex = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.172.0"); process.exit(0); }
fs.writeFileSync(process.env.MOCK_OUT, JSON.stringify({ args }));
if (process.env.MOCK_EDIT === "1") fs.writeFileSync(path.join(process.cwd(), "untracked.txt"), "oops\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "cx-thread-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`;
  fs.writeFileSync(path.join(bin, "codex"), fakeCodex, { mode: 0o755 });

  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: root, CLAUDE_CONFIG_DIR: root, CODEX_HOME: root, AGENT_ORCH_HOME: path.join(root, "state") };
  const briefFile = path.join(root, "brief.md");
  fs.writeFileSync(briefFile, "Run check\n");

  // Exercise both CLIs against an isolated policy, including a renamed and disabled server.
  const policy = path.join(root, "agent-orchestrator", "policy.json");
  fs.mkdirSync(path.dirname(policy));
  for (const relay of [CLAUDE_RELAY, CODEX_RELAY]) {
    fs.cpSync(path.dirname(relay), path.join(root, path.relative(path.join(REPO_ROOT, "skills"), path.dirname(relay))), { recursive: true });
  }
  delete env.AGENT_ORCH_FIRECRAWL;
  const temp = path.join(root, "real-temp");
  fs.mkdirSync(temp);
  env.TMPDIR = path.join(root, "temp-link");
  fs.symlinkSync(temp, env.TMPDIR, "dir");
  const remote = { type: "http", url: "https://example.org/synthetic-key/mcp", headers: { Authorization: "Bearer synthetic-key" } };
  fs.writeFileSync(path.join(root, ".claude.json"), JSON.stringify({ mcpServers: { pages: remote, unrelated: remote } }));
  for (const [server, override] of [["pages"], [""], ["missing"], ["pages", true]]) {
    const firecrawl = { server, tools: ["firecrawl_search", "firecrawl_scrape"] };
    fs.writeFileSync(policy, JSON.stringify({ firecrawl: override ? { server: "unrelated", tools: ["other"] } : firecrawl }));
    const policyEnv = override ? { AGENT_ORCH_FIRECRAWL: JSON.stringify(firecrawl) } : {};
    for (const agent of ["claude", "codex"]) {
      const output = path.join(root, `${agent}-web-${server}${override ? "-sandbox" : ""}`);
      const flags = agent === "codex" ? ["--read-only", "--web-search", "live"]
        : override ? ["--confine", "--allow-domain", "*"] : ["--no-edit", "--no-sandbox"];
      const result = spawnSync(process.execPath, [
        path.join(root, agent + "-delegate/scripts/relay.mjs"), "--cd", repo, "--brief", briefFile, "--out-dir", output, ...flags,
      ], { env: { ...env, ...policyEnv, MOCK_OUT: output + ".json" }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      const { args, mcp, settings } = readJson(output + ".json");
      if (mcp) {
        const file = args[args.indexOf("--mcp-config") + 1];
        const dirs = [env.TMPDIR, temp].map(base => path.join(base, path.basename(path.dirname(file))));
        for (const dir of dirs) {
          const rule = dir.replaceAll("\\", "/").replace(/^\/+/, "");
          for (const tool of ["Read", "Edit", "Write"]) {
            assert.ok(settings.permissions.deny.includes(`${tool}(//${rule}/**)`), `missing ${tool} deny for ${dir}`);
          }
          assert.ok(!fs.existsSync(path.join(dir, "server.json")));
        }
        assert.doesNotMatch(JSON.stringify({ args, settings }), /synthetic-key/);
        assert.ok(!fs.existsSync(file));
        if (override) {
          assert.deepEqual(settings.sandbox.filesystem.denyRead, dirs);
          assert.deepEqual(settings.sandbox.filesystem.denyWrite, dirs);
        }
        const [guard] = settings.hooks.PreToolUse;
        const command = guard.hooks[0].command;
        assert.ok(command.includes(process.execPath));
        for (const [cmd, input] of [[command, "invalid JSON"], [command.replace(process.execPath, path.join(root, "missing-node")), "{}"]]) {
          assert.equal(spawnSync(cmd, { shell: true, input, env }).status, 2);
        }
        for (const [tool_name, status] of [
          ["mcp__pages__firecrawl_search", 0], ["mcp__pages__firecrawl_scrape", 0],
          ["mcp__pages__firecrawl_map", 2], ["mcp__unrelated__firecrawl_search", 2],
        ]) {
          assert.match(tool_name, new RegExp(guard.matcher));
          const hook = spawnSync(guard.hooks[0].command, { shell: true, input: JSON.stringify({ tool_name }), env });
          assert.equal(hook.status, status, tool_name);
        }
      }
      if (agent === "codex") {
        assert.equal(args[args.indexOf("-s") + 1], "read-only");
        assert.ok(args.includes("web_search=live"));
        assert.ok(!args.some(arg => /mcp|ignore-user-config|network_access/.test(arg)));
      } else {
        assert.ok(args.includes("--strict-mcp-config"));
        const allowed = args[args.indexOf("--allowedTools") + 1].split(",");
        assert.ok(allowed.includes("WebSearch") && allowed.includes("WebFetch"));
        if (!server) {
          assert.deepEqual(allowed, ["WebSearch", "WebFetch", "Bash"]);
          assert.deepEqual(args, [
            "-p", "--output-format", "stream-json", "--verbose", "--tools", "Read,Glob,Grep,Edit,Write,Bash,WebSearch,WebFetch",
            "--strict-mcp-config", "--disallowedTools", "mcp__*", "--disable-slash-commands", "--settings", path.join(output, "profile.json"),
            "--add-dir", ...new Set([root, env.TMPDIR, output].filter(Boolean)),
            "--permission-mode", "acceptEdits", "--allowedTools", "WebSearch,WebFetch,Bash",
          ]);
          assert.equal(settings.hooks, undefined);
          assert.deepEqual(settings.sandbox, { enabled: false });
        }
        assert.deepEqual(allowed.filter(t => t.startsWith("mcp__")), server === "pages"
          ? ["mcp__pages__firecrawl_search", "mcp__pages__firecrawl_scrape"] : []);
        assert.deepEqual(mcp, server === "pages" ? { mcpServers: { pages: remote } } : null);
        assert.equal(args.includes("mcp__*"), server !== "pages");
      }
    }
  }

  // Even a configured server must not bypass plan mode or a restricted shell network.
  fs.writeFileSync(path.join(root, ".claude.json"), JSON.stringify({ mcpServers: { firecrawl: remote } }));
  for (const mode of ["--read-only", "--confine"]) {
    const output = path.join(root, "restricted" + mode);
    const result = spawnSync(process.execPath, [
      CLAUDE_RELAY, "--cd", repo, "--brief", briefFile, "--out-dir", output, mode,
    ], { env: { ...env, MOCK_OUT: output + ".json" }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const { args, mcp } = readJson(output + ".json");
    assert.equal(mcp, null);
    assert.ok(args.includes("mcp__*"));
    const tools = args[args.indexOf("--tools") + 1];
    assert.doesNotMatch(tools, /Web|mcp__/);
    if (mode === "--read-only") assert.doesNotMatch(tools, /\b(?:Bash|PowerShell)\b/);
    else assert.match(tools, /\b(?:Bash|PowerShell)\b/);
  }

  // 1) Claude relay refuses --read-only + --no-edit.
  const clBad = spawnSync(process.execPath, [CLAUDE_RELAY, "--cd", repo, "--out-dir", path.join(root, "cl-bad"), "--brief", briefFile, "--read-only", "--no-edit"], { env, encoding: "utf8" });
  assert.equal(clBad.status, 2);

  // 2) Clean Claude --no-edit run: acceptEdits mode, outDir added via --add-dir, git commit/push + repo edit denied, readOnlyViolation=false.
  const clOutClean = path.join(root, "cl-clean");
  const clMockClean = path.join(root, "cl-clean.json");
  const clRule = `Edit(//${repo.replaceAll("\\", "/").replace(/^\/+/, "")}/**)`;
  const clClean = spawnSync(process.execPath, [
    CLAUDE_RELAY, "--cd", repo, "--out-dir", clOutClean, "--brief", briefFile,
    "--no-edit", "--no-sandbox", "--deny", clRule, "--deny", "Bash(gh pr create)",
  ], { env: { ...env, MOCK_OUT: clMockClean, MOCK_WRITE_OUT: "1", MOCK_ARTIFACT_DIR: clOutClean }, encoding: "utf8" });
  assert.equal(clClean.status, 0, clClean.stderr);
  const clRec = readJson(clMockClean);
  assert.equal(clRec.args[clRec.args.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.ok(addDirs(clRec.args).includes(clOutClean), `expected ${clOutClean} in --add-dir: ${JSON.stringify(addDirs(clRec.args))}`);
  assert.ok(clRec.settings.permissions.deny.includes(clRule));
  assert.ok(clRec.settings.permissions.deny.includes("Bash(git commit *)"));
  assert.ok(clRec.settings.permissions.deny.includes("Bash(git push *)"));
  const clCleanRes = readJson(path.join(clOutClean, "result.json"));
  assert.equal(clCleanRes.noEdit, true);
  assert.equal(clCleanRes.readOnlyViolation, false);

  // 3) Dirty Claude --no-edit run triggers readOnlyViolation=true.
  const clOutDirty = path.join(root, "cl-dirty");
  const clDirty = spawnSync(process.execPath, [
    CLAUDE_RELAY, "--cd", repo, "--out-dir", clOutDirty, "--brief", briefFile, "--no-edit", "--no-sandbox",
  ], { env: { ...env, MOCK_OUT: path.join(root, "cl-dirty.json"), MOCK_EDIT: "1" }, encoding: "utf8" });
  assert.equal(clDirty.status, 0, clDirty.stderr);
  assert.equal(readJson(path.join(clOutDirty, "result.json")).readOnlyViolation, true);
  execFileSync("git", ["-C", repo, "checkout", "--", "file.txt"]);

  // 4) Codex relay refuses --read-only + --no-edit.
  const cxBad = spawnSync(process.execPath, [CODEX_RELAY, "--cd", repo, "--out-dir", path.join(root, "cx-bad"), "--brief", briefFile, "--read-only", "--no-edit"], { env, encoding: "utf8" });
  assert.equal(cxBad.status, 2);

  // 5) Clean Codex --no-edit run uses default_permissions="noedit" with repo read-only and network enabled.
  const cxOutClean = path.join(root, "cx-clean");
  const cxMockClean = path.join(root, "cx-clean.json");
  const cxClean = spawnSync(process.execPath, [
    CODEX_RELAY, "--cd", repo, "--out-dir", cxOutClean, "--brief", briefFile, "--no-edit", "--sandbox", "danger-full-access",
  ], { env: { ...env, MOCK_OUT: cxMockClean }, encoding: "utf8" });
  assert.equal(cxClean.status, 0, cxClean.stderr);
  const cxRec = readJson(cxMockClean);
  assert.ok(!cxRec.args.includes("-s"), "no-edit profile replaces -s sandbox mode");
  assert.ok(cxRec.args.includes('default_permissions="noedit"'));
  assert.ok(cxRec.args.includes("permissions.noedit.network.enabled=true"));
  const fsArg = cxRec.args.find((a) => a.startsWith("permissions.noedit.filesystem="));
  assert.ok(fsArg, "expected filesystem permission table");
  assert.ok(fsArg.includes(`"/" = "write"`));
  assert.ok(fsArg.includes(`${JSON.stringify(repo)} = "read"`));
  const cxCleanRes = readJson(path.join(cxOutClean, "result.json"));
  assert.equal(cxCleanRes.noEdit, true);
  assert.equal(cxCleanRes.readOnlyViolation, false);

  // 6) Dirty Codex --no-edit run triggers readOnlyViolation=true on untracked file.
  const cxOutDirty = path.join(root, "cx-dirty");
  const cxDirty = spawnSync(process.execPath, [
    CODEX_RELAY, "--cd", repo, "--out-dir", cxOutDirty, "--brief", briefFile, "--no-edit", "--sandbox", "danger-full-access",
  ], { env: { ...env, MOCK_OUT: path.join(root, "cx-dirty.json"), MOCK_EDIT: "1" }, encoding: "utf8" });
  assert.equal(cxDirty.status, 0, cxDirty.stderr);
  assert.equal(readJson(path.join(cxOutDirty, "result.json")).readOnlyViolation, true);
  fs.rmSync(path.join(repo, "untracked.txt"), { force: true });

  // 7) Clean revision switch (empty git status, different HEAD^{tree}) trips both Claude and Codex relays.
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "alt-tree"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "branch-version\n");
  execFileSync("git", ["-C", repo, "add", "file.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "alt"]);
  const baseBranch = execFileSync("git", ["-C", repo, "rev-parse", "--abbrev-ref", "@{-1}"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", repo, "checkout", "-q", baseBranch]);

  const fakeClaudeSwitch = fakeClaude.replace(
    'if (process.env.MOCK_EDIT === "1")',
    'if (process.env.MOCK_SWITCH) require("node:child_process").execFileSync("git", ["checkout", "-q", process.env.MOCK_SWITCH]);\nif (process.env.MOCK_EDIT === "1")',
  );
  fs.writeFileSync(path.join(bin, "claude"), fakeClaudeSwitch, { mode: 0o755 });
  const fakeCodexSwitch = fakeCodex.replace(
    'if (process.env.MOCK_EDIT === "1")',
    'if (process.env.MOCK_SWITCH) require("node:child_process").execFileSync("git", ["checkout", "-q", process.env.MOCK_SWITCH]);\nif (process.env.MOCK_EDIT === "1")',
  );
  fs.writeFileSync(path.join(bin, "codex"), fakeCodexSwitch, { mode: 0o755 });

  const clOutSwitch = path.join(root, "cl-switch");
  const clSwitch = spawnSync(process.execPath, [
    CLAUDE_RELAY, "--cd", repo, "--out-dir", clOutSwitch, "--brief", briefFile, "--no-edit", "--no-sandbox",
  ], { env: { ...env, MOCK_OUT: path.join(root, "cl-switch.json"), MOCK_SWITCH: "alt-tree" }, encoding: "utf8" });
  assert.equal(clSwitch.status, 0, clSwitch.stderr);
  assert.equal(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }), "");
  assert.equal(readJson(path.join(clOutSwitch, "result.json")).readOnlyViolation, true);
  execFileSync("git", ["-C", repo, "checkout", "-q", baseBranch]);

  const cxOutSwitch = path.join(root, "cx-switch");
  const cxSwitch = spawnSync(process.execPath, [
    CODEX_RELAY, "--cd", repo, "--out-dir", cxOutSwitch, "--brief", briefFile, "--no-edit", "--sandbox", "danger-full-access",
  ], { env: { ...env, MOCK_OUT: path.join(root, "cx-switch.json"), MOCK_SWITCH: "alt-tree" }, encoding: "utf8" });
  assert.equal(cxSwitch.status, 0, cxSwitch.stderr);
  assert.equal(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }), "");
  assert.equal(readJson(path.join(cxOutSwitch, "result.json")).readOnlyViolation, true);
  execFileSync("git", ["-C", repo, "checkout", "-q", baseBranch]);

  // 8) Codex --no-edit in a confirmed non-git directory passes --skip-git-repo-check (and omits it in a git repo).
  assert.ok(!cxRec.args.includes("--skip-git-repo-check"), "in-repo codex run omits --skip-git-repo-check");
  const nonGitDir = path.join(root, "screenshots");
  fs.mkdirSync(nonGitDir);
  const cxOutNonGit = path.join(root, "cx-nongit");
  const cxMockNonGit = path.join(root, "cx-nongit.json");
  const cxNonGit = spawnSync(process.execPath, [
    CODEX_RELAY, "--cd", nonGitDir, "--out-dir", cxOutNonGit, "--brief", briefFile, "--no-edit", "--sandbox", "danger-full-access",
  ], { env: { ...env, MOCK_OUT: cxMockNonGit }, encoding: "utf8" });
  assert.equal(cxNonGit.status, 0, cxNonGit.stderr);
  assert.ok(readJson(cxMockNonGit).args.includes("--skip-git-repo-check"), "non-git codex --no-edit passes --skip-git-repo-check");

  // 9) Codex --no-edit refuses launch on git lookup failure (e.g. dubious ownership).
  const badGitBin = path.join(root, "bad-git-bin");
  fs.mkdirSync(badGitBin);
  fs.writeFileSync(
    path.join(badGitBin, "git"),
    "#!/bin/sh\necho 'fatal: detected dubious ownership in repository at /repo' >&2\nexit 128\n",
    { mode: 0o755 },
  );
  const cxMockRefused = path.join(root, "cx-refused.json");
  const cxRefused = spawnSync(process.execPath, [
    CODEX_RELAY, "--cd", repo, "--out-dir", path.join(root, "cx-refused"), "--brief", briefFile, "--no-edit", "--sandbox", "danger-full-access",
  ], { env: { ...env, PATH: `${badGitBin}${path.delimiter}${env.PATH}`, MOCK_OUT: cxMockRefused }, encoding: "utf8" });
  assert.equal(cxRefused.status, 2);
  assert.equal(fs.existsSync(cxMockRefused), false, "codex must not launch when checkout boundary is unknown");
  assert.match(cxRefused.stderr, /dubious ownership|checkout boundary/i);
});

test("codex --no-edit tripwire ignores gitignored tool caches but not real edits", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "no-edit-caches-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  execFileSync("git", ["init", "-q", repo]);
  git(repo, ["config", "core.excludesFile", "/dev/null"]);
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), content);
  };
  // Only *.pyc is ignored under __pycache__, so any other file there is unignored.
  write(".gitignore", "*.pyc\n.env\n.spannercg/\n");
  const caches = ["pkg/__pycache__/mod.pyc", ".spannercg/spannercg.db-wal", ".spannercg/spannercg.db-shm"];
  for (const name of [...caches, ".env", ".spannercg/spannercg.db"]) write(name, "before");
  fs.writeFileSync(path.join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "--version") { console.log("codex-cli 0.172.0"); process.exit(0); }
for (const name of JSON.parse(process.env.MOCK_FILES)) {
  fs.mkdirSync(require("node:path").dirname(name), { recursive: true });
  fs.writeFileSync(name, "after");
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "cx-thread-1" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`, { mode: 0o755 });
  const brief = path.join(root, "brief.md");
  fs.writeFileSync(brief, "Run check\n");
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: root, CODEX_HOME: root, AGENT_ORCH_HOME: path.join(root, "state") };

  for (const [i, [files, violation]] of [
    [[...caches, "other/__pycache__/new.pyc"], false],
    [[".env"], true],
    [[".spannercg/spannercg.db"], true],
    [["pkg/__pycache__/notes.txt"], true],
  ].entries()) {
    const out = path.join(root, `out-${i}`);
    const run = spawnSync(process.execPath, [
      CODEX_RELAY, "--cd", repo, "--out-dir", out, "--brief", brief, "--no-edit", "--sandbox", "danger-full-access",
    ], { env: { ...env, MOCK_FILES: JSON.stringify(files) }, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readJson(path.join(out, "result.json")).readOnlyViolation, violation, files.join(", "));
  }
});

test("start --no-edit refuses launch when git checkout lookup fails (dubious ownership)", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const badGitBin = path.join(f.root, "bad-git-bin");
  fs.mkdirSync(badGitBin);
  fs.writeFileSync(
    path.join(badGitBin, "git"),
    "#!/bin/sh\necho 'fatal: detected dubious ownership in repository at /repo' >&2\nexit 128\n",
    { mode: 0o755 },
  );
  const env = { PATH: `${badGitBin}${path.delimiter}${process.env.PATH}` };
  const brief = path.join(f.root, "brief.md");
  fs.writeFileSync(brief, "Check\n");
  for (const agent of ["claude", "codex", "gemini"]) {
    const res = await f.command(
      ["start", run.id, `probe-${agent}`, "--agent", agent, "--tier", "light", "--why", "test", "--brief", brief, "--no-edit"],
      { code: 2, env },
    );
    assert.match(res.stderr, /dubious ownership|checkout boundary/i);
  }
});

test("review --no-edit checks out the author's branch when the author's worktree is gone", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const wt = await f.json(["worktree", run.id, "impl"]);
  fs.writeFileSync(path.join(wt.path, "author-only.js"), "export const v = 99;\n");
  git(wt.path, ["add", "author-only.js"]);
  git(wt.path, ["commit", "-m", "add author-only"]);
  const authorSha = git(wt.path, ["rev-parse", "HEAD"]);

  await f.start(run, "impl", { agent: "codex", flags: ["--cd", wt.path] });
  await f.finished(run, "impl");

  // Remove the author's worktree while keeping its branch.
  git(f.repo, ["worktree", "remove", "--force", wt.path]);
  assert.equal(fs.existsSync(wt.path), false);
  assert.equal(fs.existsSync(path.join(f.repo, "author-only.js")), false);

  const rev = await f.json(["review", run.id, "impl", "--no-edit"]);
  assert.equal(rev.noEdit, true);
  assert.notEqual(fs.realpathSync(rev.started.cd), fs.realpathSync(f.repo), "reviewer must not run in base run.repo");
  assert.equal(fs.existsSync(path.join(rev.started.cd, "author-only.js")), true, "reviewer checkout must have the author's file");
  assert.equal(git(rev.started.cd, ["rev-parse", "HEAD"]), authorSha);
  const revRecord = readJson(f.taskFile(run, rev.review));
  assert.equal(revRecord.worktree.branch, undefined, "detached review worktree must not record the author's branch as its own");
  assert.equal(revRecord.worktree.reviewedCommit, authorSha.trim());

  await f.finished(run, rev.review);
  const baseBefore = git(f.repo, ["rev-parse", "HEAD"]);
  await f.json(["accept", run.id, rev.review]);
  await f.json(["integrate", run.id, rev.review]);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), baseBefore, "integrating a no-edit reviewer must not merge the author's branch");
  assert.equal(fs.existsSync(path.join(f.repo, "author-only.js")), false, "author's unaccepted file must not land on base");
  assert.equal(fs.existsSync(rev.started.cd), false, "integrate collects the temporary review worktree");
  assert.equal(git(f.repo, ["rev-parse", "--verify", `refs/heads/${wt.branch}`]), authorSha, "author branch is preserved");
});

test("start and codex relay refuse --no-edit when a worktree .git file points to a missing path or GIT_DIR is set", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const brokenWt = path.join(f.root, "broken-worktree");
  const brokenSub = path.join(brokenWt, "nested");
  fs.mkdirSync(brokenSub, { recursive: true });
  fs.writeFileSync(path.join(brokenWt, ".git"), `gitdir: ${path.join(f.root, "missing-gitdir")}\n`);

  const brief = path.join(f.root, "brief.md");
  fs.writeFileSync(brief, "Check\n");
  for (const [label, dir] of [["root", brokenWt], ["subdir", brokenSub]]) {
    for (const agent of ["claude", "codex", "gemini"]) {
      const res = await f.command(
        ["start", run.id, `broken-${label}-${agent}`, "--agent", agent, "--tier", "light", "--why", "test", "--brief", brief, "--no-edit", "--cd", dir],
        { code: 2 },
      );
      assert.match(res.stderr, /not a git repository|checkout boundary/i);
    }
  }

  // Confirmed non-git dir fails closed when GIT_DIR is set and invalid.
  const plainDir = path.join(f.root, "plain-non-git");
  fs.mkdirSync(plainDir);
  const withGitDir = await f.command(
    ["start", run.id, "broken-gitdir", "--agent", "claude", "--tier", "light", "--why", "test", "--brief", brief, "--no-edit", "--cd", plainDir],
    { code: 2, env: { GIT_DIR: path.join(f.root, "no-such-git-dir") } },
  );
  assert.match(withGitDir.stderr, /not a git repository|checkout boundary/i);

  // Codex relay directly refuses the broken worktree without launching codex.
  const cxMock = path.join(f.root, "cx-broken.json");
  const bin = path.join(f.root, "fake-bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "codex"),
    `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.MOCK_OUT, "launched");\n`,
    { mode: 0o755 },
  );
  const cxRes = spawnSync(process.execPath, [
    CODEX_RELAY, "--cd", brokenSub, "--out-dir", path.join(f.root, "cx-broken-out"), "--brief", brief, "--no-edit", "--sandbox", "danger-full-access",
  ], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, MOCK_OUT: cxMock }, encoding: "utf8" });
  assert.equal(cxRes.status, 2);
  assert.equal(fs.existsSync(cxMock), false, "codex must not launch when .git points to a missing path");
  assert.match(cxRes.stderr, /not a git repository|checkout boundary/i);
});

test("--no-edit is refused with exit 2 on win32 in start and all three relays", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const preload = path.join(f.root, "stub-win32.cjs");
  fs.writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "win32" });\n');
  const brief = path.join(f.root, "brief.md");
  fs.writeFileSync(brief, "Check\n");

  const startRes = await f.command(
    ["start", run.id, "win-probe", "--agent", "claude", "--tier", "light", "--why", "test", "--brief", brief, "--no-edit"],
    { code: 2, env: { NODE_OPTIONS: `--require=${preload}` } },
  );
  assert.match(startRes.stderr, /--no-edit is not supported on Windows yet/);

  for (const [name, relayPath] of [["claude", CLAUDE_RELAY], ["codex", CODEX_RELAY], ["antigravity", ANTIGRAVITY_RELAY]]) {
    const res = spawnSync(process.execPath, [
      "-r", preload, relayPath, "--cd", f.repo, "--out-dir", path.join(f.root, `win-${name}`), "--brief", brief, "--no-edit",
    ], { encoding: "utf8" });
    assert.equal(res.status, 2, `${name} relay should exit 2 on win32: ${res.stderr}`);
    assert.match(res.stderr, /--no-edit is not supported on Windows yet/);
  }
});

test("replanning a running writer as noEdit still preserves its path conflict", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const runDir = run.dir;
  const briefDir = path.join(runDir, "briefs");
  fs.mkdirSync(briefDir, { recursive: true });
  fs.writeFileSync(path.join(briefDir, "writer.md"), "Write src\n");
  fs.writeFileSync(path.join(briefDir, "other.md"), "Write src too\n");
  const planFile = path.join(runDir, "plan.json");

  fs.writeFileSync(planFile, JSON.stringify({
    goal: "test replanning running writer as noEdit",
    tasks: [
      { id: "writer", goal: "edit src", agent: "claude", tier: "standard", why: "writes src", brief: "briefs/writer.md", owns: ["src"] },
    ],
  }));
  await f.json(["plan", run.id, planFile]);
  await f.start(run, "writer", { agent: "claude", config: { hold: true } });

  // Replan the running writer as noEdit with empty owns, and assign src to another task.
  fs.writeFileSync(planFile, JSON.stringify({
    goal: "test replanning running writer as noEdit",
    tasks: [
      { id: "writer", goal: "check src", agent: "claude", tier: "standard", why: "re-planned noEdit", brief: "briefs/writer.md", noEdit: true, owns: [] },
      { id: "other", goal: "edit src", agent: "codex", tier: "standard", why: "writes src", brief: "briefs/other.md", owns: ["src"] },
    ],
  }));
  const conflict = await f.command(["plan", run.id, planFile], { code: 1 });
  assert.match(conflict.stderr, /conflict|overlap|src/i);

  await f.command(["stop", run.id, "writer"]);
});

test("codex relay passes --skip-git-repo-check outside git in every mode, and start prints one note", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-nongit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir);
  const mockCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    mockCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (process.env.MOCK_OUT) fs.writeFileSync(process.env.MOCK_OUT, JSON.stringify({ args }));
const o = args.indexOf("-o");
if (o >= 0 && args[o + 1]) fs.writeFileSync(args[o + 1], "ok");
`,
    { mode: 0o755 },
  );
  const repo = path.join(root, "repo");
  const nonGitDir = path.join(root, "plain-folder");
  const bareDir = path.join(root, "bare.git");
  fs.mkdirSync(repo);
  fs.mkdirSync(nonGitDir);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["init", "-q", "--bare", bareDir]);
  const briefFile = path.join(root, "brief.md");
  fs.writeFileSync(briefFile, "Check non-git directory.\n");
  const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` };

  const runCase = (name, cd, flags = []) => {
    const out = path.join(root, `rec-${name}.json`);
    const res = spawnSync(process.execPath, [
      CODEX_RELAY, "--cd", cd, "--out-dir", path.join(root, `out-${name}`), "--brief", briefFile, ...flags,
    ], { env: { ...env, MOCK_OUT: out }, encoding: "utf8" });
    assert.equal(res.status, 0, `${name}: ${res.stderr}`);
    return readJson(out).args;
  };

  assert.ok(runCase("write-nongit", nonGitDir).includes("--skip-git-repo-check"), "write outside git passes flag");
  assert.ok(runCase("ro-nongit", nonGitDir, ["--read-only"]).includes("--skip-git-repo-check"), "read-only outside git passes flag");
  assert.ok(runCase("noedit-nongit", nonGitDir, ["--no-edit"]).includes("--skip-git-repo-check"), "no-edit (default) outside git passes flag");
  assert.ok(runCase("write-bare", bareDir).includes("--skip-git-repo-check"), "write in bare repo passes flag");
  assert.ok(runCase("ro-bare", bareDir, ["--read-only"]).includes("--skip-git-repo-check"), "read-only in bare repo passes flag");
  assert.ok(!runCase("write-inrepo", repo).includes("--skip-git-repo-check"), "write inside git omits flag");
  assert.ok(!runCase("ro-inrepo", repo, ["--read-only"]).includes("--skip-git-repo-check"), "read-only inside git omits flag");

  const badGitBin = path.join(root, "bad-git-bin");
  fs.mkdirSync(badGitBin);
  fs.writeFileSync(
    path.join(badGitBin, "git"),
    "#!/bin/sh\necho 'fatal: detected dubious ownership in repository at /repo' >&2\nexit 128\n",
    { mode: 0o755 },
  );
  const dubiousOut = path.join(root, "rec-dubious.json");
  const dubious = spawnSync(process.execPath, [
    CODEX_RELAY, "--cd", repo, "--out-dir", path.join(root, "out-dubious"), "--brief", briefFile,
  ], { env: { ...env, PATH: `${badGitBin}${path.delimiter}${env.PATH}`, MOCK_OUT: dubiousOut }, encoding: "utf8" });
  assert.equal(dubious.status, 0, dubious.stderr);
  assert.ok(!readJson(dubiousOut).args.includes("--skip-git-repo-check"), "dubious ownership inside repo omits flag");

  const f = await fixture(t);
  const run = await f.newRun("nongit-start");
  for (const [id, flags] of [["write-task", []], ["ro-task", ["--read-only"]], ["ne-task", ["--no-edit"]]]) {
    const started = await f.command([
      "start", run.id, id, "--agent", "codex", "--tier", "light", "--why", "non-git check",
      "--brief", f.brief(id), "--cd", nonGitDir, ...flags,
    ]);
    const matches = started.stdout.match(/not a git repository/g) || [];
    assert.equal(matches.length, 1, `${id}: expected exactly one non-git note\n${started.stdout}`);
    assert.match(started.stdout, /no worktree isolation, no diff for review/);
    assert.doesNotMatch(started.stdout, /writing in the main checkout/);
    await f.finished(run, id);
  }
  const nonGitRun = await f.json(["new", "--repo", nonGitDir, "--name", "nongit-repo", "--goal", "non-git repo"]);
  const startedRepo = await f.command([
    "start", nonGitRun.id, "repo-write", "--agent", "codex", "--tier", "light", "--why", "non-git repo write",
    "--brief", f.brief("repo-write"),
  ]);
  assert.equal((startedRepo.stdout.match(/not a git repository/g) || []).length, 1, startedRepo.stdout);
  assert.doesNotMatch(startedRepo.stdout, /writing in the main checkout/);
  await f.finished(nonGitRun, "repo-write");
});

test("codex relay detects git context using effective child env under --clean-env and GIT_DIR/GIT_WORK_TREE", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-env-git-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (process.env.MOCK_OUT) fs.writeFileSync(process.env.MOCK_OUT, JSON.stringify({ args }));
const o = args.indexOf("-o");
if (o >= 0 && args[o + 1]) fs.writeFileSync(args[o + 1], "ok");
`,
    { mode: 0o755 },
  );
  const repo = path.join(root, "repo");
  const plain = path.join(root, "plain");
  fs.mkdirSync(repo);
  fs.mkdirSync(plain);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  const briefFile = path.join(root, "brief.md");
  fs.writeFileSync(briefFile, "Env git test.\n");
  const runCase = (name, cd, flags, extraEnv) => {
    const out = path.join(root, `${name}.json`);
    const res = spawnSync(process.execPath, [
      CODEX_RELAY, "--cd", cd, "--out-dir", path.join(root, `out-${name}`), "--brief", briefFile, ...flags,
    ], {
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, MOCK_OUT: out, ...extraEnv },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `${name}: ${res.stderr}`);
    return readJson(out).args;
  };
  // Inherited GIT_DIR points at a repo, but --clean-env strips GIT_DIR from Codex's child env.
  assert.ok(
    runCase("clean-env-strips-git-dir", plain, ["--clean-env", "--keep-env", "MOCK_OUT"], { GIT_DIR: path.join(repo, ".git") }).includes("--skip-git-repo-check"),
    "--clean-env --cd <plain> with inherited GIT_DIR must pass --skip-git-repo-check",
  );
  // Inherited GIT_WORK_TREE points outside repo, but --clean-env strips it so Codex sees the checkout.
  assert.ok(
    !runCase("clean-env-strips-work-tree", repo, ["--clean-env", "--keep-env", "MOCK_OUT"], { GIT_WORK_TREE: plain }).includes("--skip-git-repo-check"),
    "--clean-env --cd <repo> with inherited external GIT_WORK_TREE must omit --skip-git-repo-check",
  );
  // --no-edit with --clean-env and inherited GIT_DIR pointing at a repo must also treat plain as outside git.
  assert.ok(
    runCase("clean-env-noedit-strips-git-dir", plain, ["--no-edit", "--clean-env", "--keep-env", "MOCK_OUT"], { GIT_DIR: path.join(repo, ".git") }).includes("--skip-git-repo-check"),
    "--no-edit --clean-env --cd <plain> with inherited GIT_DIR must pass --skip-git-repo-check",
  );
});

test("bare repositories are handled consistently across write, read-only, and --no-edit while protecting git metadata", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bare-repo-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "codex"),
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.99.0"); process.exit(0); }
if (process.env.MOCK_OUT) fs.writeFileSync(process.env.MOCK_OUT, JSON.stringify({ args }));
const o = args.indexOf("-o");
if (o >= 0 && args[o + 1]) fs.writeFileSync(args[o + 1], "ok");
`,
    { mode: 0o755 },
  );
  const bareDir = path.join(root, "bare.git");
  const bareSub = path.join(bareDir, "refs");
  execFileSync("git", ["init", "-q", "--bare", bareDir]);
  const realBare = fs.realpathSync(bareDir);
  const briefFile = path.join(root, "brief.md");
  fs.writeFileSync(briefFile, "Bare repo check.\n");
  const recOut = path.join(root, "bare-noedit.json");
  const relayRes = spawnSync(process.execPath, [
    CODEX_RELAY, "--cd", bareSub, "--out-dir", path.join(root, "out-bare-noedit"), "--brief", briefFile, "--no-edit", "--sandbox", "workspace-write",
  ], { env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, MOCK_OUT: recOut }, encoding: "utf8" });
  assert.equal(relayRes.status, 0, relayRes.stderr);
  const relayArgs = readJson(recOut).args;
  assert.ok(relayArgs.includes("--skip-git-repo-check"), "bare repo --no-edit passes --skip-git-repo-check");
  const fsArg = relayArgs.find((a) => a.startsWith("permissions.noedit.filesystem=")) || "";
  assert.ok(fsArg.includes(`${JSON.stringify(realBare)} = "read"`), `bare repo metadata must be read-only: ${fsArg}`);
  assert.ok(!fsArg.includes(`${JSON.stringify(fs.realpathSync(bareSub))} = "write"`), `bare repo subdir must not be writable: ${fsArg}`);

  const f = await fixture(t);
  const run = await f.newRun("bare-consistent");
  for (const [id, flags] of [["bare-write", []], ["bare-ro", ["--read-only"]], ["bare-ne", ["--no-edit"]]]) {
    const started = await f.command([
      "start", run.id, id, "--agent", "codex", "--tier", "light", "--why", "bare repo check",
      "--brief", f.brief(id), "--cd", bareDir, ...flags,
    ]);
    assert.match(started.stdout, /is a git directory, not a work tree \(no worktree isolation, no diff for review\)/);
    assert.doesNotMatch(started.stdout, /writing in the main checkout/);
    await f.finished(run, id);
  }
  const claudeNe = await f.command([
    "start", run.id, "bare-claude-ne", "--agent", "claude", "--tier", "light", "--why", "bare repo claude no-edit",
    "--brief", f.brief("bare-claude-ne"), "--cd", bareDir, "--no-edit",
  ]);
  assert.match(claudeNe.stdout, /is a git directory, not a work tree \(no worktree isolation, no diff for review\)/);
  await f.finished(run, "bare-claude-ne");
  const inv = readJson(path.join(readJson(f.taskFile(run, "bare-claude-ne")).outDir, "invocation.json")).argv;
  assert.ok(inv.some((a) => a === `Write(//${realBare.replace(/^\/+/, "")}/**)`), `claude --no-edit must deny writes to bare git dir: ${JSON.stringify(inv)}`);
});
