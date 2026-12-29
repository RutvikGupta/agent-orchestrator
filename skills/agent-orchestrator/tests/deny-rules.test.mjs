// Tests for D2 (default irreversible-command denies, --allow-merge / plan allowMerge, shared
// PreToolUse hook) and D3 (opt-in per-repository denyEnv in recipe or plan).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, readJson, writeJson } from "./helpers.mjs";
import { checkCommand, checkFileRead, evaluateHookPayload } from "../scripts/lib/deny-guard.mjs";
import { relaySafetyArgs } from "../scripts/lib/permissions.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CLAUDE_RELAY = path.join(REPO_ROOT, "skills", "claude-delegate", "scripts", "relay.mjs");
const CODEX_RELAY = path.join(REPO_ROOT, "skills", "codex-delegate", "scripts", "relay.mjs");
const AGY_RELAY = path.join(REPO_ROOT, "skills", "antigravity-delegate", "scripts", "relay.mjs");
const HOOK_SH = path.join(REPO_ROOT, "integrations", "claude", "hooks", "block-destructive.sh");
const HOOK_MJS = path.join(REPO_ROOT, "skills", "agent-orchestrator", "scripts", "hooks", "orch-deny.mjs");

const invocationOf = (task) => readJson(path.join(task.outDir, "invocation.json"));
const denyFlags = (argv) => argv.filter((_, i) => argv[i - 1] === "--deny");

// Match Claude's Bash(...) glob rules against a single command string.
function claudeBashDenied(rules, command) {
  return rules.some((rule) => {
    const body = /^Bash\((.*)\)$/.exec(rule)?.[1];
    if (body === undefined) return false;
    const re = new RegExp(`^${body.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return re.test(command);
  });
}

// Run a hook without blocking, so that a test can run several at a time.
function runHook(bin, args, { input, ...options }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, options);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (s) => { stdout += s; });
    child.stderr.setEncoding("utf8").on("data", (s) => { stderr += s; });
    child.stdin.on("error", () => {}); // a hook may exit without reading its input
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

// Run every check, at most `limit` at a time. The first failure stops the ones not yet started.
async function inParallel(checks, limit = 6) {
  const queue = [...checks];
  await Promise.all(Array.from({ length: limit }, async () => {
    try {
      while (queue.length) await queue.shift()();
    } catch (error) {
      queue.length = 0;
      throw error;
    }
  }));
}

// Exercise the actual delegated profile, including its Bash hook for
// commands where a Claude glob would span more than one argument.
async function claudeProfileDenied(profile, command, allowMerge = false) {
  if (claudeBashDenied(profile.permissions.deny, command)) return true;
  const guard = profile.hooks.PreToolUse.find((entry) => new RegExp(entry.matcher).test("Bash"));
  assert.ok(guard, "delegated Claude profile registers the Bash guard");
  const res = await runHook(guard.hooks[0].command, [], {
    shell: true, input: JSON.stringify(preToolBash(command)),
    env: { ...process.env, AGENT_ORCH_TASK: "impl", AGENT_ORCH_ALLOW_MERGE: allowMerge ? "1" : "0" },
  });
  assert.ok([0, 2].includes(res.status), res.stderr);
  return res.status === 2;
}

// Match Antigravity's translated command(...) rules (exact prefix or per-word regex prefix).
function agyCommandDenied(rules, command) {
  const matchers = rules.filter((r) => r.startsWith("command(")).map((r) => {
    const pattern = r.slice(8, -1);
    if (pattern === "*") return [];
    if (!pattern.startsWith("regex:")) return pattern.split(" ");
    return pattern.slice(6).split(" ").map((tok) => new RegExp(`^(?:${tok.replace(/\\(.)/g, "$1")})$`));
  });
  const args = command.split(/\s+/);
  return matchers.some((parts) => parts.length <= args.length
    && parts.every((p, i) => (typeof p === "string" ? p === args[i] : p.test(args[i]))));
}

function runShellHook(payload, env = {}) {
  const hookEnv = { ...process.env };
  delete hookEnv.AGENT_ORCH_TASK;
  delete hookEnv.AGENT_ORCH_ALLOW_MERGE;
  delete hookEnv.AGENT_ORCH_DENY_ENV;
  Object.assign(hookEnv, env);
  return runHook("bash", [HOOK_SH], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: hookEnv,
  });
}

function preToolBash(command) {
  return { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } };
}

function buildClaudeProfile(t, safetyArgs, { cd, home, tmp }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "deny-claude-profile-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.1.352"); process.exit(0); }
console.log(JSON.stringify({ type: "result", subtype: "success", result: "ok" }));
`, { mode: 0o755 });
  const out = path.join(root, "out");
  const res = spawnSync(process.execPath, [CLAUDE_RELAY, "--cd", cd, "--out-dir", out, ...safetyArgs], {
    input: "ok\n",
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, AGENT_ORCH_RUN: "run-demo", AGENT_ORCH_TASK: "impl", PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), TMPDIR: tmp },
  });
  assert.equal(res.status, 0, res.stderr);
  return readJson(path.join(out, "profile.json"));
}

function buildAgySettings(t, safetyArgs, { cd, home }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "deny-agy-profile-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const capture = path.join(root, "settings.json");
  fs.writeFileSync(path.join(bin, "agy"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.5.30"); process.exit(0); }
fs.writeFileSync(process.env.CAPTURE, args[args.indexOf("--settings") + 1]);
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", text: "ok", session_id: "s1" } }));
`, { mode: 0o755 });
  const out = path.join(root, "out");
  const env = { ...process.env, AGENT_ORCH_RUN: "run-demo", AGENT_ORCH_TASK: "impl", PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, CAPTURE: capture };
  delete env.AGENT_ORCH_COORDINATOR;
  delete env.AGENT_ORCH_COORDINATOR_ATTEMPT;
  const res = spawnSync(process.execPath, [AGY_RELAY, "--cd", cd, "--out-dir", out, ...safetyArgs], {
    input: "ok\n",
    encoding: "utf8",
    timeout: 20_000,
    env,
  });
  assert.equal(res.status, 0, res.stderr);
  const hooksFile = path.join(out, ".agy-hooks", ".agents", "hooks.json");
  return { ...readJson(capture), hooks: fs.existsSync(hooksFile) ? readJson(hooksFile) : null };
}

// Representative command per D2 rule, plus safe counterparts that must stay allowed.
const D2_CASES = [
  { name: "git reset --hard", deny: ["git reset --hard>/dev/null", "git reset --hard", "git reset --hard HEAD~1", "git -C repo reset --hard"], allow: ["git reset --soft HEAD~1", "git reset HEAD file.txt"] },
  {
    name: "git checkout -- .",
    deny: ["git checkout -- .", "git checkout .", "git checkout HEAD -- .", "git -C repo checkout -- .", "git checkout -f main", "git -C repo checkout -f main", "git -C repo checkout --force main"],
    allow: ["git grep -e checkout -f /dev/null", "git -C repo grep -e checkout -f /dev/null", "git checkout -bfeat", "git checkout main", "git -C repo checkout main", "git checkout -b feat/x", "git checkout -- src/a.mjs"],
  },
  {
    name: "git restore whole tree",
    deny: ["git restore -sSTABLE .", "git restore -sWORK -- .", "git restore .", "git restore -- .", "git restore --worktree .", "git restore -W .", "git restore -SW .", "git restore -s HEAD .", "git -C repo restore -- ."],
    allow: ["git restore -SsWORK .", "git restore -sSTABLE --staged .", "git restore src/a.mjs", "git restore --staged src/a.mjs", "git restore --staged .", "git restore --staged -- .", "git restore -S .", "git -C repo restore --staged ."],
  },
  {
    name: "git clean -f",
    deny: ["git clean -e.env -fd", "git clean --exclude=.env -fd", "git clean -f", "git clean -fd", "git clean -df", "git clean -xdf", "git clean -d -f", "git clean --force", "git clean -d --force", "git -C repo clean -fd", "git -C repo clean -d -f", "git -C repo clean --force"],
    allow: ["git clean -efiles", "git clean -e -f", "git clean -e.env -n -fd", "git clean -n", "git clean --dry-run", "git clean -nd", "git clean -n -fd", "git clean -n -f", "git clean --dry-run -fd", "git clean --dry-run --force", "git -C repo clean -n -fd"],
  },
  { name: "git stash drop/clear", deny: ["git stash drop", "git stash drop stash@{0}", "git -C repo stash drop", "git stash clear", "git -C repo stash clear"], allow: ["git stash", "git stash list", "git stash pop", "git stash show"] },
  { name: "force push", deny: ["git push --force origin feat", "git push -f", "git push --force-with-lease origin feat", "git push origin +main", "git push -u origin +main", "git -C repo push origin main --force-with-lease", "git -C repo push -f origin feat"], allow: ["git push origin feat", "git push -u origin feat"] },
  {
    name: "package publishes",
    deny: [
      "npm publish", "npm publish --access public", "npm --workspace packages/core publish", "npm -w packages/core publish", "npm --workspaces publish", "npm --prefix pkg publish",
      "pnpm publish", "pnpm --filter app publish", "pnpm -r publish",
      "yarn publish", "yarn --cwd pkg publish", "yarn npm publish", "bun publish",
      "cargo publish", "cargo --manifest-path Cargo.toml publish",
      "twine upload dist/*", "python3 -m twine upload dist/*", "uv publish", "poetry publish",
      "flit publish", "hatch publish", "gem push pkg-1.0.gem", "dotnet nuget push pkg.nupkg",
      "docker push example/app:latest", "docker image push example/app:latest", "podman push example/app:latest", "helm push chart.tgz oci://example.org",
    ],
    allow: ["npm --workspace packages/core test -- publish", "pnpm --filter app test -- publish", "npm test tests/publish.test.mjs", "cargo test publish", "twine check dist/*", "docker build -t example/app ."],
  },
  {
    name: "pr merge (CLI and gh api)",
    isMerge: true,
    deny: [
      "gh pr merge", "gh pr merge 42 --squash", "gh pr merge 42 --admin=false",
      "gh pr merge 42 --body --admin", "gh pr merge 42 --body=--admin",
      "gh -R example-org/example-repo pr merge 42",
      "gh --repo example-org/example-repo pr merge 42 --squash",
      "gh api repos/example-org/example-repo/pulls/42/merge -X PUT",
      "gh api -X PUT repos/example-org/example-repo/pulls/42/merge",
      "gh api repos/example-org/example-repo/merges -X POST",
      "gh api graphql -f query=mutation{mergePullRequest(input:{pullRequestId:1}){clientMutationId}}",
      "gh api graphql -f query=mutation{enablePullRequestAutoMerge(input:{pullRequestId:1}){clientMutationId}}",
    ],
    allow: [
      "gh -R example-org/example-repo pr list --state open --json number,title --limit 20 --base main --label feature --author example-user",
      "gh -R o/r pr list --search pr merge", "gh pr view 42", "gh -R example-org/example-repo pr view 42", "gh pr create --title test", "gh pr comment 42 -b ok", "gh api repos/example-org/example-repo/pulls/42 --jq .merged"],
  },
  {
    name: "admin merge (never lifted)",
    deny: [
      "gh pr merge --admin", "gh pr merge 42 --admin --squash",
      "gh pr merge 42 --squash --admin --body --admin=false", "gh pr merge --squash --admin",
      "gh pr merge 42 --admin=true", "gh pr merge 42 --admin=1",
      "gh -R example-org/example-repo pr merge 42 --admin",
      "gh -R example-org/example-repo pr merge 42 --admin=true",
    ],
    allow: [],
  },
];

test("D2 generated rules/profile deny every irreversible rule and lift only non-admin merge with --allow-merge across Claude, Gemini, and Codex", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "deny-per-agent-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  for (const d of [repo, home, tmp]) fs.mkdirSync(d, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);

  // 1. Claude real profile.json (default write vs allowMerge).
  const claudeDefault = buildClaudeProfile(t, relaySafetyArgs({ key: "claude", relay: CLAUDE_RELAY, cd: repo, repo, publish: true, allowMerge: false }).args, { cd: repo, home, tmp });
  const claudeMerge = buildClaudeProfile(t, relaySafetyArgs({ key: "claude", relay: CLAUDE_RELAY, cd: repo, repo, publish: true, allowMerge: true }).args, { cd: repo, home, tmp });
  for (const { hooks } of [claudeDefault, claudeMerge]) {
    const bash = hooks.PreToolUse.find((entry) => new RegExp(entry.matcher).test("Bash"));
    assert.match(bash.hooks[0].command, /orch-deny\.mjs/);
    for (const event of ["PostToolUse", "PostToolUseFailure"]) {
      assert.match(hooks[event][0].hooks[0].command, /orch-inbox\.sh/);
    }
  }

  // 2. Gemini real Antigravity settings.permissions.deny + per-run PreToolUse orch-deny hook (default write vs allowMerge).
  const agyDefault = buildAgySettings(t, relaySafetyArgs({ key: "gemini", cd: repo, repo, publish: true, allowMerge: false }).args, { cd: repo, home });
  const agyMerge = buildAgySettings(t, relaySafetyArgs({ key: "gemini", cd: repo, repo, publish: true, allowMerge: true }).args, { cd: repo, home });
  for (const { hooks } of [agyDefault, agyMerge]) {
    const denyGroup = hooks?.["agent-orchestrator-relay-deny"]?.PreToolUse?.[0];
    assert.equal(denyGroup?.matcher, "run_command");
    assert.match(denyGroup?.hooks?.[0]?.command || "", /orch-deny\.mjs/);
  }
  const agyHookCmd = agyDefault.hooks["agent-orchestrator-relay-deny"].PreToolUse[0].hooks[0].command;
  const runAgyDenyHook = (cmd, extraEnv = {}) => runHook(agyHookCmd, [], {
    shell: true,
    input: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { id: "t1", name: "run_command", args: { CommandLine: cmd } } }),
    env: { ...process.env, AGENT_ORCH_TASK: "impl", ...extraEnv },
  });
  for (const cmd of ["sh -c 'git reset --hard'", "npm --workspace=pkg publish", "gh pr merge 42"]) {
    const r = await runAgyDenyHook(cmd);
    assert.equal(r.status, 0, cmd);
    assert.equal(JSON.parse(r.stdout).decision, "deny", cmd);
  }
  assert.equal((await runAgyDenyHook("gh pr merge 42", { AGENT_ORCH_ALLOW_MERGE: "1" })).stdout, "");
  assert.equal(JSON.parse((await runAgyDenyHook("gh pr merge 42 --admin", { AGENT_ORCH_ALLOW_MERGE: "1" })).stdout).decision, "deny");
  assert.equal(JSON.parse((await runAgyDenyHook("cat .env", { AGENT_ORCH_DENY_ENV: "1" })).stdout).decision, "deny");
  assert.equal((await runAgyDenyHook("git status")).stdout, "");

  for (const cmd of ["git checkout -f main", "git restore .", "git clean -fd", "git stash drop", "git reset --hard", "git push -f", "npm publish", "gh pr merge 42"]) {
    assert.ok(claudeBashDenied(claudeDefault.permissions.deny, cmd), `Claude static deny: ${cmd}`);
  }
  assert.ok(claudeBashDenied(claudeMerge.permissions.deny, "gh pr merge --admin=true"));
  const checks = [];
  for (const group of D2_CASES) {
    for (const cmd of group.deny) checks.push(async () => {
      assert.equal(await claudeProfileDenied(claudeDefault, cmd), true, `Claude default should deny [${group.name}]: ${cmd}`);
      assert.equal(agyCommandDenied(agyDefault.permissions.deny, cmd), true, `Gemini default should deny [${group.name}]: ${cmd}`);
      const codexDefault = await runShellHook(preToolBash(cmd), { AGENT_ORCH_TASK: "impl" });
      assert.equal(codexDefault.status, 2, `Codex hook default should deny [${group.name}]: ${cmd}`);
      assert.match(codexDefault.stderr, /manager|--allow-merge/, `Codex refusal should name flag or manager [${group.name}]: ${codexDefault.stderr}`);

      const expectDeniedWithAllowMerge = !group.isMerge;
      assert.equal(await claudeProfileDenied(claudeMerge, cmd, true), expectDeniedWithAllowMerge, `Claude allowMerge [${group.name}]: ${cmd}`);
      assert.equal(agyCommandDenied(agyMerge.permissions.deny, cmd), expectDeniedWithAllowMerge, `Gemini allowMerge [${group.name}]: ${cmd}`);
      const codexMerge = await runShellHook(preToolBash(cmd), { AGENT_ORCH_TASK: "impl", AGENT_ORCH_ALLOW_MERGE: "1" });
      assert.equal(codexMerge.status, expectDeniedWithAllowMerge ? 2 : 0, `Codex hook allowMerge [${group.name}]: ${cmd}`);
    });
    for (const cmd of group.allow) checks.push(async () => {
      assert.equal(await claudeProfileDenied(claudeDefault, cmd), false, `Claude default should allow [${group.name}]: ${cmd}`);
      assert.equal(agyCommandDenied(agyDefault.permissions.deny, cmd), false, `Gemini default should allow [${group.name}]: ${cmd}`);
      assert.equal(await claudeProfileDenied(claudeMerge, cmd, true), false, `Claude allowMerge should allow: ${cmd}`);
      assert.equal(agyCommandDenied(agyMerge.permissions.deny, cmd), false, `Gemini allowMerge should allow: ${cmd}`);
      const codexAllowed = await runShellHook(preToolBash(cmd), { AGENT_ORCH_TASK: "impl" });
      assert.equal(codexAllowed.status, 0, `Codex hook default should allow [${group.name}]: ${cmd} (${codexAllowed.stderr})`);
    });
  }
  await inParallel(checks);
});

test("hook decision function handles quoting, &&/||/; chains, subshells, wrappers, comments, heredocs, and argv arrays", async () => {
  const denied = [
    ["&& chain", "git status && git reset --hard HEAD~1", "git-reset-hard", /manager/],
    ["|| chain", "false || git clean -fd", "git-clean-force", /manager/],
    ["semicolon chain", "echo ok; git stash clear", "git-stash-clear", /manager/],
    ["pipe chain", "yes | npm publish --access public", "package-publish", /manager/],
    ["subshell", "(cd sub && git checkout -- .)", "git-checkout-tree", /manager/],
    ["command substitution in double quotes", 'echo "res: $(git stash drop stash@{0})"', "git-stash-drop", /manager/],
    ["backtick substitution", "echo `cargo publish`", "package-publish", /manager/],
    ["quoted command words", `git 'reset' "--hard"`, "git-reset-hard", /manager/],
    ["bash -c chain", `bash -lc 'pwd && gh pr merge 12 --squash'`, "gh-pr-merge", /--allow-merge/],
    ["escaped double quotes in sh -c", String.raw`sh -c "echo \"ok\" && twine upload dist/*"`, "package-publish", /manager/],
    ["env/timeout/sudo/absolute path wrappers", "FOO='a && b' timeout 30s env BAR=2 /usr/bin/git -C /tmp/wt push --force origin feat", "git-force-push", /manager/],
    ["xargs wrapper", "printf '%s\\n' HEAD | xargs -n 1 git reset --hard", "git-reset-hard", /manager/],
    ["xargs -I wrapper", "echo repo | xargs -I{} git -C {} clean -fd", "git-clean-force", /manager/],
    ["uvx wrapper", "uvx twine upload dist/*", "package-publish", /manager/],
    ["uv run wrapper", "uv run --with twine twine upload dist/*", "package-publish", /manager/],
    ["shell heredoc", "bash <<'SH'\necho start\ngem push foo-1.0.gem\nSH", "package-publish", /manager/],
    ["Codex argv array", ["git", "-C", "repo", "clean", "-xdf"], "git-clean-force", /manager/],
    ["gh api merge with spaces & quotes", `gh api -X PUT "repos/example-org/example-repo/pulls/7/merge" -f merge_method="squash"`, "gh-api-merge", /--allow-merge/],
    ["gh api graphql mergePullRequest with spaces", `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "PR_1"}) { pullRequest { merged } } }'`, "gh-api-merge", /--allow-merge/],
    ["npm workspace publish", "npm --workspace packages/core publish", "package-publish", /manager/],
    ["cargo +nightly publish", "cargo +nightly publish --locked", "package-publish", /manager/],
    ["git restore -SW .", "git restore -SW .", "git-restore-tree", /manager/],
    ["attached output redirect on reset", "git status && git reset --hard>/dev/null", "git-reset-hard", /manager/],
    ["attached output redirect on publish", "npm publish>/dev/null", "package-publish", /manager/],
    ["attached &>/dev/null redirect on publish", "npm publish&>/dev/null", "package-publish", /manager/],
    ["attached redirect plus 2>&1", "git reset --hard>/dev/null 2>&1", "git-reset-hard", /manager/],
    ["gh -R global flag pr merge", "gh -R example-org/example-repo pr merge 42", "gh-pr-merge", /--allow-merge/],
  ];
  for (const [label, cmd, expectedRule, reasonRe] of denied) {
    const res = checkCommand(cmd);
    assert.equal(res.decision, "deny", `${label}: expected deny for ${JSON.stringify(cmd)}`);
    assert.equal(res.rule, expectedRule, `${label}: rule`);
    assert.match(res.reason, reasonRe, `${label}: reason`);
  }
  // Every refusal above must also be refused through block-destructive.sh (fast-path superset).
  await inParallel(denied.map(([label, cmd, , reasonRe]) => async () => {
    const res = await runShellHook(preToolBash(cmd), { AGENT_ORCH_TASK: "impl" });
    assert.equal(res.status, 2, `block-destructive.sh [${label}]: ${JSON.stringify(cmd)}`);
    assert.match(res.stderr, reasonRe, `block-destructive.sh [${label}] reason`);
  }));

  // Escaped and shell-split commands (quotes, backslashes, line continuations, ANSI-C, JSON \u).
  await inParallel([
    ...([
      'git pu""sh -f',
      "git 'r'e's'e't' --ha\"\"rd",
      String.raw`git \checkout -f main`,
      "git p$'u'sh -f",
      'git pu\\\nsh -f',
      "np\"\"m pub'l'ish",
      'gh pr me""rge 42',
    ].map((cmd) => async () => {
      const res = await runShellHook(preToolBash(cmd), { AGENT_ORCH_TASK: "impl" });
      assert.equal(res.status, 2, `block-destructive.sh split: ${JSON.stringify(cmd)}`);
    })),
    ...([
      '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git \\u0070ush -f"}}',
      '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"gh pr \\u006derge 42"}}',
    ].map((raw) => async () => {
      const res = await runShellHook(raw, { AGENT_ORCH_TASK: "impl" });
      assert.equal(res.status, 2, `block-destructive.sh unicode: ${raw}`);
    })),
    ...([
      'cat .e""nv',
      String.raw`cat .e\nv`,
      "cat .n'p'mrc",
      "cat .$'e'nv",
      'cat .e\\\nnv',
    ].map((cmd) => async () => {
      const res = await runShellHook(preToolBash(cmd), { AGENT_ORCH_TASK: "impl", AGENT_ORCH_DENY_ENV: "1" });
      assert.equal(res.status, 2, `block-destructive.sh denyEnv split: ${JSON.stringify(cmd)}`);
    })),
    async () => {
      const raw = '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"cat \\u002eenv"}}';
      const res = await runShellHook(raw, { AGENT_ORCH_TASK: "impl", AGENT_ORCH_DENY_ENV: "1" });
      assert.equal(res.status, 2, `block-destructive.sh denyEnv unicode: ${raw}`);
    },
    async () => {
      // Non-ASCII Kelvin sign (U+212A) lowercases to 'k' in JS (.key); must reach Node.
      const res = await runShellHook(preToolBash("cat certs/server.\u212aey"), { AGENT_ORCH_TASK: "impl", AGENT_ORCH_DENY_ENV: "1" });
      assert.equal(res.status, 2, "block-destructive.sh denyEnv Kelvin sign .key");
    },
    async () => {
      // Modern PreToolUse ordinary command must emit empty stdout, never legacy {}.
      const modernFast = await runShellHook(preToolBash("ls -la && git status --short"), { AGENT_ORCH_TASK: "impl" });
      assert.equal(modernFast.status, 0);
      assert.equal(modernFast.stdout, "");
      assert.equal(modernFast.stderr, "");
    },
    async () => {
      // Large quoted payload skips bash 3.2 quote stripping and stays well under timeout.
      const t0 = Date.now();
      const large = await runShellHook(preToolBash("echo '[" + '"demo",'.repeat(500) + "\"end\"]'"), { AGENT_ORCH_TASK: "impl" });
      const elapsed = Date.now() - t0;
      assert.equal(large.status, 0);
      assert.equal(large.stdout, "");
      assert.ok(elapsed < 2000, `large quoted command took ${elapsed}ms`);
    },
    async () => {
      const legacyFast = await runShellHook({ hook_event_name: "beforeShellExecution", command: "ls -la && git status --short" }, { AGENT_ORCH_TASK: "impl" });
      assert.equal(legacyFast.status, 0);
      assert.equal(legacyFast.stdout, "{}\n");
    },
  ]);

  for (const cmd of [
    "git clean -fe.env", "git clean -e -n -fd", "git restore -s --staged .",
    "git restore -qsSTABLE .", "git -Crepo checkout -f main", "npm --workspace=x publish", "npm --tag beta publish",
    "gh api -XPUT repos/o/r/pulls/42/merge", "gh api graphql --field=query=mergePullRequest",
  ]) assert.equal(checkCommand(cmd).decision, "deny", cmd);
  for (const cmd of [
    "git clean -nfe.env", "git checkout -bfeature", "git restore -SsWORK .",
    "git push -ofoo origin main", "git reset --pathspec-from-file --hard",
    "git stash -m drop", "git clean -- -f", "gh api --jq /merge repos/o/r",
  ]) assert.equal(checkCommand(cmd).decision, "allow", cmd);
  for (const flag of ["-b", "--body", "-F", "--body-file", "-R", "--repo", "-A", "--author-email", "-t", "--subject", "--match-head-commit"]) {
    const cmd = `gh pr merge 42 --admin ${flag} --admin=false`;
    assert.equal(checkCommand(cmd, { allowMerge: true }).rule, "gh-pr-merge-admin", cmd);
    assert.equal(checkCommand(`gh pr merge 42 ${flag} --admin`, { allowMerge: true }).decision, "allow", flag);
  }

  // With allowMerge: non-admin merges pass, admin merges (--admin and --admin=true/1/t) and everything else stay denied.
  assert.equal(checkCommand("gh pr merge 12 --squash", { allowMerge: true }).decision, "allow");
  assert.equal(checkCommand("gh pr merge 12 --admin=false", { allowMerge: true }).decision, "allow");
  assert.equal(checkCommand(`bash -lc 'gh api repos/example-org/example-repo/pulls/12/merge -X PUT'`, { allowMerge: true }).decision, "allow");
  assert.equal(checkCommand(`gh api graphql -f query='mutation { mergePullRequest(input:{}) { clientMutationId } }'`, { allowMerge: true }).decision, "allow");
  for (const adminCmd of [
    "gh pr merge 12 --admin",
    "gh pr merge 12 --admin=true",
    "gh pr merge 12 --admin=TRUE",
    "gh pr merge 12 --admin=1",
    "gh pr merge 12 --admin=t",
    "gh pr merge 12 --admin=false --admin=true",
    "gh -R example-org/example-repo pr merge 12 --admin=true",
  ]) {
    const adminRes = checkCommand(adminCmd, { allowMerge: true });
    assert.equal(adminRes.decision, "deny", adminCmd);
    assert.equal(adminRes.rule, "gh-pr-merge-admin", adminCmd);
    assert.match(adminRes.reason, /--allow-merge/, adminCmd);
    assert.match(adminRes.reason, /manager/, adminCmd);
  }
  assert.equal(checkCommand("git reset --hard && gh pr merge 12", { allowMerge: true }).decision, "deny");

  // Real commands with quoted destructive text, comments, data heredocs, and safe git/package ops must stay allowed.
  const allowed = [
    `git commit -m "block git reset --hard && npm publish && gh pr merge"`,
    `git commit -m "a>b && c<d"`,
    `rg 'git clean -fd|git stash drop|cargo publish' skills/`,
    `echo '$(git reset --hard)'`,
    `echo "hello" # && git reset --hard && npm publish`,
    "cat > doc.md <<'MD'\nNever run git reset --hard or gh pr merge.\nMD",
    "git restore --staged .",
    "git restore --staged src/index.mjs",
    "git restore src/index.mjs",
    "git checkout -- src/index.mjs",
    "git checkout -b fix/merge-check",
    "git clean -n -d",
    "git clean -n -fd",
    "git clean --dry-run -x",
    "git clean --dry-run -fd",
    "git push origin feat/deny",
    "npm test tests/publish.test.mjs",
    "gh api repos/example-org/example-repo/pulls/12 --jq .mergeable",
    ["git", "commit", "-m", "git reset --hard"],
  ];
  for (const cmd of allowed) {
    const res = checkCommand(cmd);
    assert.equal(res.decision, "allow", `expected allow for ${JSON.stringify(cmd)}, got ${res.rule}: ${res.reason}`);
  }
});

test("start --allow-merge, plan allowMerge, status/result reporting, child non-inheritance, and refusals", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun("merge-optin");

  // Default write tasks across Claude, Gemini, Codex: merge denied, no +allow-merge in mode.
  for (const [id, agent] of [["cl-def", "claude"], ["gm-def", "gemini"], ["cx-def", "codex"]]) {
    const task = await f.start(run, id, { agent });
    await f.finished(run, id);
    const inv = invocationOf(task);
    assert.equal(inv.allowMerge, null, `${id}: AGENT_ORCH_ALLOW_MERGE must not be set`);
    assert.equal(readJson(f.taskFile(run, id)).allowMerge, false);
    if (agent === "claude") {
      assert.ok(denyFlags(inv.argv).includes("Bash(gh pr merge)"));
      assert.ok(denyFlags(inv.argv).includes("Bash(git reset --hard*)"));
      assert.ok(denyFlags(inv.argv).includes("Bash(npm publish)"));
    }
    if (agent === "gemini") {
      assert.ok(denyFlags(inv.argv).includes("Shell(gh pr merge)"));
      assert.ok(denyFlags(inv.argv).includes("Shell(git reset --hard*)"));
      assert.ok(denyFlags(inv.argv).includes("Shell(npm publish)"));
    }
  }

  // start --allow-merge on Claude, Gemini, Codex: lifts only non-admin merge, recorded & shown in status/result.
  for (const [id, agent] of [["cl-m", "claude"], ["gm-m", "gemini"], ["cx-m", "codex"]]) {
    const task = await f.start(run, id, { agent, flags: ["--allow-merge"] });
    await f.finished(run, id);
    const inv = invocationOf(task);
    assert.equal(inv.allowMerge, "1", `${id}: AGENT_ORCH_ALLOW_MERGE=1`);
    assert.equal(readJson(f.taskFile(run, id)).allowMerge, true);
    if (agent === "claude") {
      const rules = denyFlags(inv.argv);
      assert.ok(!rules.includes("Bash(gh pr merge)"));
      assert.ok(!rules.includes("Bash(gh api */merge*)"));
      assert.ok(rules.includes("Bash(gh pr merge --admin)"), "admin merge stays denied");
      assert.ok(rules.includes("Bash(git reset --hard*)"), "destructive git stays denied");
      assert.ok(rules.includes("Bash(npm publish)"), "package publish stays denied");
    }
    if (agent === "gemini") {
      const rules = denyFlags(inv.argv);
      assert.ok(!rules.includes("Shell(gh pr merge)"));
      assert.ok(rules.includes("Shell(gh pr merge --admin)"), "admin merge stays denied");
      assert.ok(rules.includes("Shell(git reset --hard*)"), "destructive git stays denied");
      assert.ok(rules.includes("Shell(npm publish)"), "package publish stays denied");
    }
  }

  const statusText = (await f.command(["status", run.id])).stdout;
  const statusJson = await f.json(["status", run.id]);
  for (const id of ["cl-m", "gm-m", "cx-m"]) {
    assert.match(statusText, new RegExp(`${id}\\s+\\w+\\s+.*write\\+allow-merge`), `status text shows write+allow-merge for ${id}`);
    const row = statusJson.tasks.find((r) => r.id === id);
    assert.equal(row.mode, "write+allow-merge");
    assert.equal(row.allowMerge, true);
    const resText = (await f.command(["result", run.id, id])).stdout;
    assert.match(resText, /write\+allow-merge/);
    assert.match(resText, /merge: allowed \(--allow-merge; --admin stays denied\)/);
    const resJson = await f.json(["result", run.id, id]);
    assert.equal(resJson.allowMerge, true);
  }
  const defRow = statusJson.tasks.find((r) => r.id === "cl-def");
  assert.equal(defRow.mode, "write");
  assert.equal(defRow.allowMerge, undefined);

  // Follow-up resume carries over --allow-merge automatically.
  const resumed = await f.start(run, "cx-m", { agent: "codex" });
  await f.finished(run, "cx-m");
  assert.equal(invocationOf(resumed).allowMerge, "1", "resume carries over AGENT_ORCH_ALLOW_MERGE=1");
  assert.equal(readJson(f.taskFile(run, "cx-m")).allowMerge, true);

  // Child task started from a parent whose env has AGENT_ORCH_ALLOW_MERGE=1 must NOT inherit it.
  const child = await f.start(run, "child-no-merge", { agent: "codex", env: { AGENT_ORCH_ALLOW_MERGE: "1" } });
  await f.finished(run, "child-no-merge");
  assert.equal(invocationOf(child).allowMerge, null, "child task must not inherit AGENT_ORCH_ALLOW_MERGE");

  // Refusals: --allow-merge cannot be combined with restrictive modes or command tasks (exit 2).
  for (const badFlags of [
    ["--read-only", "--allow-merge"],
    ["--no-edit", "--allow-merge"],
    ["--no-publish", "--allow-merge"],
    ["--sandbox", "--allow-merge"],
    ["--untrusted", "--allow-merge"],
    ["--offline", "--allow-merge"],
  ]) {
    const res = await f.command(
      ["start", run.id, "bad-m", "--agent", "claude", "--tier", "light", "--why", "test", "--brief", f.brief("bad-m"), ...badFlags],
      { code: 2 },
    );
    assert.match(res.stderr, /--allow-merge/);
  }
  const cmdBad = await f.command(
    ["start", run.id, "bad-cmd", "--agent", "command", "--why", "test", "--allow-merge", "--", "true"],
    { code: 2 },
  );
  assert.match(cmdBad.stderr, /--allow-merge/);

  // Plan field allowMerge: validated by plan and passed by dispatch.
  const planRun = await f.newRun("plan-merge");
  const badPlan = path.join(planRun.dir, "bad-plan.json");
  writeJson(badPlan, {
    goal: "bad allowMerge",
    tasks: [
      { id: "ro", goal: "read", agent: "claude", tier: "light", why: "read", readOnly: true, allowMerge: true, brief: "briefs/ro.md" },
      { id: "ne", goal: "noedit", agent: "claude", tier: "light", why: "noedit", noEdit: true, allowMerge: true, brief: "briefs/ne.md" },
      { id: "str", goal: "bad type", agent: "claude", tier: "light", why: "bad", allowMerge: "yes", brief: "briefs/str.md" },
    ],
  });
  const badCheck = await f.command(["plan", planRun.id, badPlan, "--check"], { code: 1 });
  assert.match(badCheck.stderr, /cannot set allowMerge on a readOnly or noEdit task/);
  assert.match(badCheck.stderr, /allowMerge must be true or false/);

  const goodPlan = path.join(planRun.dir, "plan-draft.json");
  fs.mkdirSync(path.join(planRun.dir, "briefs"), { recursive: true });
  fs.writeFileSync(path.join(planRun.dir, "briefs/merge-pr.md"), "Merge PR.\n");
  writeJson(goodPlan, {
    goal: "merge a PR",
    tasks: [{ id: "merge-pr", goal: "merge PR #5", agent: "claude", tier: "light", why: "mechanical merge", owns: ["."], files: 1, check: "gh pr view 5", allowMerge: true, brief: "briefs/merge-pr.md" }],
  });
  const planned = await f.command(["plan", planRun.id, goodPlan]);
  assert.match(planned.stdout, /write\+allow-merge/);
  for (const mode of ["sandbox", "untrusted"]) {
    const plan = readJson(goodPlan);
    plan.tasks[0][mode] = true;
    writeJson(badPlan, plan);
    const invalid = await f.command(["plan", planRun.id, badPlan, "--check"], { code: 1 });
    assert.match(invalid.stderr, /cannot set allowMerge on a sandboxed or untrusted task/);
  }
  const dry = await f.command(["dispatch", planRun.id, "--dry-run"]);
  assert.match(dry.stdout, /allow-merge/);
  await f.command(["dispatch", planRun.id]);
  const done = await f.finished(planRun, "merge-pr");
  assert.equal(done.allowMerge, true);
  assert.equal(done.mode, "write+allow-merge");
  const dispatchedInv = invocationOf(readJson(f.taskFile(planRun, "merge-pr")));
  assert.equal(dispatchedInv.allowMerge, "1");
  assert.ok(!denyFlags(dispatchedInv.argv).includes("Bash(gh pr merge)"));
  assert.ok(denyFlags(dispatchedInv.argv).includes("Bash(gh pr merge --admin)"));
});

test("untrusted tasks keep the deny hook, secret-file rules and protected paths together", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun("sandbox-deny");
  const plan = path.join(f.root, "plan.json");
  writeJson(plan, {
    goal: "Combine deny and sandbox settings", denyEnv: true, protect: ["gate.js"],
    tasks: [{ id: "guarded", goal: "Edit app", agent: "claude", tier: "standard", why: "Small edit",
      owns: ["app.js"], files: 1, brief: "briefs/guarded.md", untrusted: true }],
  });
  await f.command(["plan", run.id, plan]);
  const task = await f.start(run, "guarded", { flags: ["--untrusted"], env: { GITHUB_TOKEN: "synthetic" } });
  await f.finished(run, "guarded");
  const inv = invocationOf(task);
  assert.equal(inv.denyEnv, "1");
  assert.equal(inv.allowMerge, null);
  assert.ok(!inv.envKeys.includes("GITHUB_TOKEN"));
  const args = inv.argv.slice(inv.argv.indexOf("--out-dir") + 2);
  const profile = buildClaudeProfile(t, args, { cd: f.repo, home: f.env.HOME, tmp: f.env.TMPDIR });
  assert.ok(profile.sandbox.network.strictAllowlist);
  assert.ok(profile.sandbox.filesystem.denyWrite.includes(path.join(f.repo, "gate.js")));
  assert.ok(profile.permissions.deny.includes("Read(.env*)"));
  assert.ok(profile.permissions.deny.includes("Bash(gh pr merge)"));
  assert.ok(profile.hooks.PostToolUse);
  assert.ok(await claudeProfileDenied(profile, "npm --workspace pkg publish"));
  assert.equal(await claudeProfileDenied(profile, "npm --workspace pkg test"), false);
});

test("D3 denyEnv is off by default and denies .env* and similar secret files when enabled in recipe or plan across Claude, Gemini, and Codex", async (t) => {
  const f = await fixture(t);
  // Seed repo with secret files including nested .pem and custom .env.* file.
  fs.writeFileSync(path.join(f.repo, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(f.repo, ".env.custom"), "SECRET=2\n");
  fs.mkdirSync(path.join(f.repo, "certs"), { recursive: true });
  fs.writeFileSync(path.join(f.repo, "certs", "server.pem"), "fake-key\n");

  const recipesDir = path.join(f.root, "recipes");
  fs.mkdirSync(recipesDir, { recursive: true });
  const envWithRecipes = { AGENT_ORCH_RECIPES_DIR: recipesDir };

  // 1. Off by default: no .env* deny rules and no AGENT_ORCH_DENY_ENV.
  const runOff = await f.newRun("env-off");
  const clOff = await f.start(runOff, "cl-off", { agent: "claude", env: envWithRecipes });
  const gmOff = await f.start(runOff, "gm-off", { agent: "gemini", env: envWithRecipes });
  const cxOff = await f.start(runOff, "cx-off", { agent: "codex", env: envWithRecipes });
  await Promise.all([f.finished(runOff, "cl-off"), f.finished(runOff, "gm-off"), f.finished(runOff, "cx-off")]);
  assert.ok(!denyFlags(invocationOf(clOff).argv).some((r) => r.includes(".env")));
  assert.ok(!denyFlags(invocationOf(gmOff).argv).some((r) => r.includes(".env")));
  assert.equal(invocationOf(cxOff).denyEnv, null);

  // 2. Opt-in via repository recipe ("denyEnv": true).
  writeJson(path.join(recipesDir, "repo.json"), { match: f.repo, denyEnv: true });
  const runRecipe = await f.newRun("env-recipe");
  const clOn = await f.start(runRecipe, "cl-on", { agent: "claude", env: envWithRecipes });
  const gmOn = await f.start(runRecipe, "gm-on", { agent: "gemini", env: envWithRecipes });
  const cxOn = await f.start(runRecipe, "cx-on", { agent: "codex", env: envWithRecipes });
  await Promise.all([f.finished(runRecipe, "cl-on"), f.finished(runRecipe, "gm-on"), f.finished(runRecipe, "cx-on")]);

  const realRepo = fs.realpathSync(f.repo).replaceAll("\\", "/");
  const clRules = denyFlags(invocationOf(clOn).argv);
  assert.ok(clRules.includes("Read(.env*)"));
  assert.ok(clRules.includes("Read(**/.env*)"));
  assert.ok(clRules.includes(`Read(//${realRepo.replace(/^\/+/, "")}/.env*)`));
  assert.ok(clRules.includes("Read(*.pem)"));
  assert.ok(clRules.includes("Read(.npmrc)"));
  assert.ok(clRules.includes("Read(credentials.json)"));

  // Verify real Claude profile.json and real Antigravity settings.permissions.deny include D3 rules.
  const home = path.join(f.root, "d3-home");
  const tmp = path.join(f.root, "d3-tmp");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  const clProfile = buildClaudeProfile(t, relaySafetyArgs({ key: "claude", relay: CLAUDE_RELAY, cd: f.repo, repo: f.repo, denyEnv: true }).args, { cd: f.repo, home, tmp });
  assert.ok(clProfile.permissions.deny.includes("Read(.env*)"));
  assert.ok(clProfile.permissions.deny.includes("Edit(.env*)"));
  assert.ok(clProfile.permissions.deny.includes("Read(*.pem)"));

  const agySettings = buildAgySettings(t, relaySafetyArgs({ key: "gemini", cd: f.repo, repo: f.repo, denyEnv: true }).args, { cd: f.repo, home });
  assert.ok(agySettings.permissions.deny.includes(`read_file(${realRepo}/.env)`));
  assert.ok(agySettings.permissions.deny.includes(`read_file(${realRepo}/.env.local)`));
  assert.ok(agySettings.permissions.deny.includes(`read_file(${realRepo}/.env.custom)`));
  assert.ok(agySettings.permissions.deny.includes(`read_file(${realRepo}/.npmrc)`));
  assert.ok(agySettings.permissions.deny.includes(`read_file(${realRepo}/certs/server.pem)`));
  assert.ok(agySettings.permissions.deny.includes(`write_file(${realRepo}/.env)`));

  // Codex receives AGENT_ORCH_DENY_ENV=1 and hook blocks secret reads with clear reason.
  assert.equal(invocationOf(cxOn).denyEnv, "1");
  assert.equal((await f.json(["result", runRecipe.id, "cx-on"])).denyEnv, true);
  assert.match((await f.command(["result", runRecipe.id, "cx-on"])).stdout, /secret files: denied/);

  for (const cmd of [
    "cat .env",
    "cat<.env",
    "cat<.env>/dev/null",
    "cat <(cat .env)",
    "head -n 5 .env.local",
    "source .env",
    ". ./.env.production",
    "grep SECRET .env",
    "cat < .env",
    "cat certs/server.pem",
    `node -e "console.log(require('fs').readFileSync('.env', 'utf8'))"`,
    "ls && tail .envrc",
  ]) {
    const blocked = await runShellHook(preToolBash(cmd), { AGENT_ORCH_TASK: "cx-on", AGENT_ORCH_DENY_ENV: "1" });
    assert.equal(blocked.status, 2, `denyEnv hook should block: ${cmd}`);
    assert.match(blocked.stderr, /denyEnv/);
    assert.match(blocked.stderr, /manager/);
    // Without AGENT_ORCH_DENY_ENV, off by default.
    const unblocked = await runShellHook(preToolBash(cmd), { AGENT_ORCH_TASK: "cx-off" });
    assert.equal(unblocked.status, 0, `off by default should allow: ${cmd}`);
  }
  for (const safeCmd of ['rg ".env" src/', "sed 's/.env/x/' README.md", "cat README.md", "git status"]) {
    const ok = await runShellHook(preToolBash(safeCmd), { AGENT_ORCH_TASK: "cx-on", AGENT_ORCH_DENY_ENV: "1" });
    assert.equal(ok.status, 0, `denyEnv hook should allow: ${safeCmd} (${ok.stderr})`);
  }
  assert.equal(checkFileRead("/repo/.env.local", { denyEnv: true }).decision, "deny");
  assert.equal(checkFileRead("/repo/certs/server.key", { denyEnv: true }).decision, "deny");
  assert.equal(checkFileRead("/repo/README.md", { denyEnv: true }).decision, "allow");
  assert.equal(checkFileRead("/repo/.env", { denyEnv: false }).decision, "allow");

  // 3. Opt-in via plan.json ("denyEnv": true at top level) even without a recipe.
  fs.rmSync(path.join(recipesDir, "repo.json"));
  const runPlan = await f.newRun("env-plan");
  const badPlan = path.join(runPlan.dir, "bad-env-plan.json");
  writeJson(badPlan, {
    goal: "bad denyEnv",
    denyEnv: "yes",
    tasks: [{ id: "t1", goal: "g", agent: "claude", tier: "light", why: "w", brief: "briefs/t1.md" }],
  });
  const badEnvCheck = await f.command(["plan", runPlan.id, badPlan, "--check"], { code: 1 });
  assert.match(badEnvCheck.stderr, /denyEnv must be true or false/);

  const goodPlan = path.join(runPlan.dir, "env-plan.json");
  fs.mkdirSync(path.join(runPlan.dir, "briefs"), { recursive: true });
  fs.writeFileSync(path.join(runPlan.dir, "briefs/t1.md"), "Task.\n");
  writeJson(goodPlan, {
    goal: "plan denyEnv",
    denyEnv: true,
    tasks: [{ id: "t1", goal: "work", agent: "claude", tier: "light", why: "w", owns: ["src/"], files: 1, check: "true", brief: "briefs/t1.md" }],
  });
  const planOut = await f.command(["plan", runPlan.id, goodPlan]);
  assert.match(planOut.stdout, /secret files: denied/);
  await f.command(["dispatch", runPlan.id], { env: envWithRecipes });
  await f.finished(runPlan, "t1");
  const t1Inv = invocationOf(readJson(f.taskFile(runPlan, "t1")));
  assert.equal(t1Inv.denyEnv, "1");
  assert.ok(denyFlags(t1Inv.argv).includes("Read(.env*)"));
});

test("hook registration, main-session bypass, Antigravity payload shape, and fail-open behavior", async (t) => {
  // Both Claude and Codex example hook configs register block-destructive.sh matching Bash.
  for (const rel of ["integrations/claude/settings.example.json", "integrations/codex/hooks.example.json"]) {
    const cfg = readJson(path.join(REPO_ROOT, rel));
    const entry = cfg.hooks.PreToolUse.find((g) => g.hooks?.some((h) => h.command.includes("block-destructive.sh")));
    assert.ok(entry, `${rel} must register block-destructive.sh`);
    assert.match("Bash", new RegExp(entry.matcher));
  }
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, "install.sh"), "utf8").includes("integrations/claude/hooks/*.sh"));

  // Main sessions (no AGENT_ORCH_TASK) are never blocked.
  const mainRes = await runShellHook(preToolBash("git reset --hard && gh pr merge 1 && npm publish"));
  assert.equal(mainRes.status, 0);
  assert.equal(mainRes.stdout, "");
  assert.equal(mainRes.stderr, "");

  // Antigravity camelCase PreToolUse returns strict {"decision":"deny","reason":"..."} with exit 0.
  const agyPayload = {
    hookEventName: "PreToolUse",
    toolCall: { id: "t1", name: "run_command", args: { CommandLine: "git status && gh pr merge 9" } },
  };
  const agyRes = spawnSync(process.execPath, [HOOK_MJS], {
    input: JSON.stringify(agyPayload),
    encoding: "utf8",
    env: { ...process.env, AGENT_ORCH_TASK: "gem" },
  });
  assert.equal(agyRes.status, 0, agyRes.stderr);
  assert.equal(agyRes.stderr, "");
  const agyOut = JSON.parse(agyRes.stdout);
  assert.deepEqual(Object.keys(agyOut).sort(), ["decision", "reason"]);
  assert.equal(agyOut.decision, "deny");
  assert.match(agyOut.reason, /--allow-merge/);

  // evaluateHookPayload checks Antigravity read_file with denyEnv.
  const agyRead = evaluateHookPayload(
    { hookEventName: "PreToolUse", toolCall: { id: "t2", name: "read_file", args: { Path: "/repo/.env.local" } } },
    { AGENT_ORCH_TASK: "gem", AGENT_ORCH_DENY_ENV: "1" },
  );
  assert.equal(agyRead.decision, "deny");
  assert.equal(agyRead.format, "agy");

  // Malformed payloads fail open.
  for (const bad of ["", "{bad", "null", "[]", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: 123 } }]) {
    const r = await runShellHook(bad, { AGENT_ORCH_TASK: "impl" });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "");
  }

  // Missing node fails open.
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "deny-no-node-"));
  t.after(() => fs.rmSync(emptyPath, { recursive: true, force: true }));
  const noNode = spawnSync("/bin/bash", [HOOK_SH], {
    input: JSON.stringify(preToolBash("git reset --hard")),
    encoding: "utf8",
    env: { PATH: emptyPath, AGENT_ORCH_TASK: "impl" },
  });
  assert.equal(noNode.status, 0);
  assert.equal(noNode.stderr, "");

  // Internal crash discards partial output and fails open.
  const crashDir = fs.mkdtempSync(path.join(os.tmpdir(), "deny-crash-"));
  t.after(() => fs.rmSync(crashDir, { recursive: true, force: true }));
  const crashFile = path.join(crashDir, "crash.cjs");
  fs.writeFileSync(crashFile, 'console.log("refuse partial"); throw new Error("boom");');
  const crashed = await runShellHook(preToolBash("git reset --hard"), {
    AGENT_ORCH_TASK: "impl",
    NODE_OPTIONS: `--require=${JSON.stringify(crashFile)}`,
  });
  assert.equal(crashed.status, 0);
  assert.equal(crashed.stdout, "");
  assert.equal(crashed.stderr, "");
});

test("Codex --clean-env preserves orchestrator identity and policy vars so block-destructive.sh enforces D2 and D3", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "deny-codex-clean-env-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const repo = path.join(root, "repo");
  const codexHome = path.join(root, "codex-home");
  for (const d of [bin, repo, codexHome]) fs.mkdirSync(d, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);

  const capture = path.join(root, "codex-env.json");
  fs.writeFileSync(path.join(bin, "codex"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.env));
const outIdx = args.indexOf("-o");
if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1], "done");
console.log(JSON.stringify({ type: "thread.started", thread_id: "t-clean" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
`, { mode: 0o755 });

  // Run 1: --clean-env with AGENT_ORCH_DENY_ENV=1 (default merge denied) and a secret that must be stripped.
  const out1 = path.join(root, "out-1");
  const r1 = spawnSync(process.execPath, [CODEX_RELAY, "--cd", repo, "--out-dir", out1, "--clean-env"], {
    input: "ok\n",
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      HOME: root,
      CODEX_HOME: codexHome,
      AGENT_ORCH_RUN: "run-1",
      AGENT_ORCH_TASK: "codex-clean",
      AGENT_ORCH_DEPTH: "1",
      AGENT_ORCH_DENY_ENV: "1",
      SECRET_TOKEN: "must-not-leak",
    },
  });
  assert.equal(r1.status, 0, r1.stderr);
  const env1 = readJson(capture);
  assert.equal(env1.AGENT_ORCH_TASK, "codex-clean");
  assert.equal(env1.AGENT_ORCH_RUN, "run-1");
  assert.equal(env1.AGENT_ORCH_DEPTH, "1");
  assert.equal(env1.AGENT_ORCH_DENY_ENV, "1");
  assert.equal(env1.AGENT_ORCH_ALLOW_MERGE, undefined);
  assert.equal(env1.SECRET_TOKEN, undefined, "--clean-env must still strip non-whitelisted secrets");

  // Running block-destructive.sh inside that clean child environment must still block D2 & D3.
  assert.equal(spawnSync("bash", [HOOK_SH], { input: JSON.stringify(preToolBash("git reset --hard")), encoding: "utf8", env: env1 }).status, 2);
  assert.equal(spawnSync("bash", [HOOK_SH], { input: JSON.stringify(preToolBash("cat .env")), encoding: "utf8", env: env1 }).status, 2);
  assert.equal(spawnSync("bash", [HOOK_SH], { input: JSON.stringify(preToolBash("gh pr merge 42")), encoding: "utf8", env: env1 }).status, 2);

  // Run 2: --clean-env with AGENT_ORCH_ALLOW_MERGE=1 preserves allow-merge while still blocking --admin=true & reset --hard.
  const out2 = path.join(root, "out-2");
  const r2 = spawnSync(process.execPath, [CODEX_RELAY, "--cd", repo, "--out-dir", out2, "--clean-env"], {
    input: "ok\n",
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      HOME: root,
      CODEX_HOME: codexHome,
      AGENT_ORCH_RUN: "run-1",
      AGENT_ORCH_TASK: "codex-clean-merge",
      AGENT_ORCH_DEPTH: "1",
      AGENT_ORCH_ALLOW_MERGE: "1",
    },
  });
  assert.equal(r2.status, 0, r2.stderr);
  const env2 = readJson(capture);
  assert.equal(env2.AGENT_ORCH_ALLOW_MERGE, "1");
  assert.equal(spawnSync("bash", [HOOK_SH], { input: JSON.stringify(preToolBash("gh pr merge 42")), encoding: "utf8", env: env2 }).status, 0);
  assert.equal(spawnSync("bash", [HOOK_SH], { input: JSON.stringify(preToolBash("gh pr merge 42 --admin=true")), encoding: "utf8", env: env2 }).status, 2);
  assert.equal(spawnSync("bash", [HOOK_SH], { input: JSON.stringify(preToolBash("git reset --hard")), encoding: "utf8", env: env2 }).status, 2);
});

test("claude-delegate disables user enabledPlugins while leaving project plugins enabled", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "claude-plugins-off-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  for (const d of [path.join(repo, ".claude"), path.join(home, ".claude"), tmp]) fs.mkdirSync(d, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  writeJson(path.join(home, ".claude", "settings.json"), {
    enabledPlugins: { "notifier@example": true, "already-off@example": false },
  });
  writeJson(path.join(home, ".claude", "settings.local.json"), {
    enabledPlugins: { "local-user@example": true, "both@example": true },
  });
  writeJson(path.join(repo, ".claude", "settings.json"), {
    enabledPlugins: { "proj-plugin@example": true, "both@example": true },
  });
  writeJson(path.join(repo, ".claude", "settings.local.json"), {
    enabledPlugins: { "proj-local@example": true },
  });

  // Only plugins the user alone enables are turned off; the repository's own stay on for its guards.
  const normal = buildClaudeProfile(t, [], { cd: repo, home, tmp });
  assert.deepEqual(normal.enabledPlugins, {
    "notifier@example": false,
    "local-user@example": false,
  });

  const untrusted = buildClaudeProfile(t, ["--untrusted"], { cd: repo, home, tmp });
  assert.deepEqual(untrusted.enabledPlugins, {
    "notifier@example": false,
    "local-user@example": false,
    "both@example": false,
  });
});
