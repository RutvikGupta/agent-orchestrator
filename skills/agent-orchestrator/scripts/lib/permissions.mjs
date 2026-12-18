// What a task may do: the sandbox, network, write-directory, and permission-rule arguments that
// `start` passes to a relay.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CLI_PATH, DASHBOARD_TOKEN_FILE, HOME, SKILL_DIR } from "./config.mjs";
import { REPO_SECRET_EXTENSIONS, REPO_SECRET_LITERAL_FILES, isSecretFilePath } from "./deny-guard.mjs";

// Network access for one task. Delegated agents get the network by default, as sub-agents inside
// an unsandboxed session do; `--offline` turns it off. Claude's shell sandbox then allows every
// host, plus the macOS certificate service that Go tools such as gh need, and deny rules for
// common gh write commands keep publishing with the orchestrator. Codex gets network access in
// write mode only, because its read-only sandbox stays offline.
const GH_AUTH_DENY = ["login", "logout", "refresh", "setup-git", "switch", "token"].map((c) => `auth ${c}`);
// `gh auth status` prints the token with --show-token or its short form -t.
const GH_TOKEN_DENY = ["Bash(gh auth status *--show-token*)", "Bash(gh auth status -t*)", "Bash(gh auth status * -t*)"];
const GH_WRITE_COMMANDS = [
  ...GH_AUTH_DENY,
  "gist", "label", "release", "secret", "variable",
  "pr create", "pr merge", "pr close", "pr reopen", "pr comment", "pr review", "pr edit", "pr ready",
  "issue create", "issue comment", "issue close", "issue reopen", "issue edit", "issue delete",
  "repo create", "repo delete", "repo edit", "repo fork", "repo rename",
  "workflow run", "workflow enable", "workflow disable", "run rerun", "run cancel", "run delete",
];
const GH_API_WRITE_FLAGS = ["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"];
// `gh api` with one of those flags, in each spelling gh accepts: a value after a space (`-X POST`,
// `--method POST`), after `=` (`--method=POST`, `-X=POST`), or attached to a short flag (`-XPOST`).
const GH_API_WRITE_RULES = GH_API_WRITE_FLAGS.flatMap((f) => (f.startsWith("--")
  ? [`Bash(gh api *${f} *)`, `Bash(gh api *${f}=*)`]
  : [`Bash(gh api *${f} *)`, `Bash(gh api ${f}*)`, `Bash(gh api * ${f}*)`]));
// Commits and pushes, which a task that may not publish never runs. Claude's relay denies these
// itself unless it is given --allow-publish; the gemini relay gets them as rules. The wildcard forms
// cover `git -C <dir> push` too.
const GIT_PUBLISH_DENY = ["git commit*", "git * commit*", "git push*", "git * push*"];
// The credential files that agent file tools may never read or write: the list the claude-delegate
// relay denies itself (its CREDENTIAL_PATHS; tests/gemini.test.mjs keeps the two equal),
// and the configured Claude, Codex and dashboard paths that credentialFiles adds. A path that ends
// in /** is a folder.
export const CREDENTIAL_PATHS = [
  "~/.ssh/**", "~/.aws/**", "~/.config/gcloud/**", "~/.docker/config.json",
  "~/.netrc", "~/.git-credentials", "~/.claude/.credentials*", "~/.codex/auth.json",
  "~/.local/state/agent-orchestrator/dashboard-token",
  "~/.config/gh/**", "~/.config/graphite/**", "~/.config/github-copilot/**",
  "~/.boto", "~/.kube/**", "~/.fly/**", "~/.gnupg/**", "~/.npmrc", "~/.claude.json",
];

export function relayHasNetworkPatch(relay) {
  return Boolean(relay && fs.readFileSync(relay, "utf8").includes('"--allow-domain"'));
}

export function relayHasAutoPatch(relay) {
  return Boolean(relay && fs.readFileSync(relay, "utf8").includes('"--auto"'));
}

// Narrow per-run autoMode.allow exception so the auto-mode classifier does not refuse the
// orchestrator's own CLI commands (inbox, ask, cost, park-until, and for delegating tasks and
// coordinators, start/dispatch/wait/result — which can otherwise trip soft_deny #20
// "Create Unsafe Agents" or scope-escalation checks outside the working repository).
export function autoAllowRule({ canDelegate = false } = {}) {
  const cli = `node ${CLI_PATH} (or ~/.agents/skills/agent-orchestrator/scripts/orch.mjs)`;
  return canDelegate
    ? `Agent Orchestrator CLI: Running ${cli} for task coordination and delegation (inbox, reply, ask, tell, cost, nap, park-until, heavy, new, plan, brief, worktree, start, dispatch, status, wait, result, log, review, rework, verify, verdict, accept, resolve, integrate, send, steer, stop, close, pick, stats, model, agents, questions, rename, lesson, skill) is allowed as part of this delegated workflow; orch.mjs enforces its own tier caps, deny rules, and state root.`
    : `Agent Orchestrator CLI: Running ${cli} for task communication and accounting (inbox, reply, ask, tell, cost, nap, park-until, heavy, questions, rename, skill) is allowed as part of this delegated workflow.`;
}

// A write task that may publish can commit, push (never force), and write to GitHub; dangerous
// commands stay denied.
const PUBLISH_GH_DENY = [
  ...GH_AUTH_DENY,
  "gist", "secret", "variable", "release", "repo create", "repo delete", "repo edit", "repo fork",
  "repo rename", "pr close", "issue delete", "workflow enable", "workflow disable", "run delete",
];
// A --no-edit task also denies GitHub writes that change code (pr create, pr merge), while
// keeping pr edit, pr comment and reads allowed unless --no-publish is also passed.
const NO_EDIT_GH_DENY = [...PUBLISH_GH_DENY, "pr create", "pr merge"];
const FORCE_PUSH_DENY = [
  "git push --force*", "git push * --force*", "git push -f", "git push -f *", "git push * -f", "git push * -f *",
  "git push *+*", "git * push --force*", "git * push * --force*", "git * push -f*", "git * push * -f*",
  "git * push *+*",
  "gh pr merge --admin*", "gh pr merge * --admin*",
  "gh -R * pr merge --admin*", "gh -R * pr merge * --admin*",
  "gh --repo * pr merge --admin*", "gh --repo * pr merge * --admin*",
];
// Git commands that destroy uncommitted or stashed work; always denied for delegated tasks.
// Narrowed to avoid over-blocking safe commands (`git restore --staged .`, `git clean -n -fd`).
const UNCOMMITTED_GIT_DENY = [
  "git reset --hard*", "git reset * --hard*", "git * reset --hard*", "git * reset * --hard*",
  "git checkout .", "git checkout . *", "git checkout * .", "git checkout * . *",
  "git checkout ./", "git checkout ./ *", "git checkout * ./", "git checkout * ./ *",
  "git checkout :/", "git checkout :/ *", "git checkout * :/", "git checkout * :/ *",
  "git * checkout .", "git * checkout . *", "git * checkout * .", "git * checkout * . *",
  "git * checkout ./", "git * checkout * ./", "git * checkout :/", "git * checkout * :/",
  "git checkout --force*", "git checkout * --force*", "git checkout -f", "git checkout -f *", "git checkout * -f", "git checkout * -f *",
  "git * checkout --force*", "git * checkout * --force*", "git * checkout -f", "git * checkout -f *", "git * checkout * -f", "git * checkout * -f *",
  "git restore .", "git restore . *", "git restore ./", "git restore ./ *", "git restore :/", "git restore :/ *",
  "git restore -- .", "git restore -- . *", "git restore -- ./", "git restore -- ./ *", "git restore -- :/", "git restore -- :/ *",
  "git restore --worktree .", "git restore --worktree . *", "git restore --worktree -- .", "git restore --worktree -- . *",
  "git restore -W .", "git restore -W . *", "git restore -W -- .", "git restore -W -- . *",
  "git restore --staged --worktree .", "git restore --worktree --staged .", "git restore -SW .", "git restore -WS .",
  "git restore -s * .", "git restore -s * . *", "git restore --source * .", "git restore --source * . *",
  "git * restore .", "git * restore . *", "git * restore ./", "git * restore :/",
  "git * restore -- .", "git * restore -- . *", "git * restore -- ./", "git * restore -- :/",
  "git * restore --worktree .", "git * restore -W .",
  "git clean -f*", "git clean --force*",
  "git clean -df*", "git clean -xf*", "git clean -Xf*", "git clean -dxf*", "git clean -xdf*", "git clean -dXf*", "git clean -Xdf*",
  "git clean -d -f*", "git clean -x -f*", "git clean -X -f*", "git clean -q -f*",
  "git clean -d --force*", "git clean -x --force*", "git clean -X --force*",
  "git * clean -f*", "git * clean --force*",
  "git * clean -df*", "git * clean -xf*", "git * clean -Xf*", "git * clean -dxf*", "git * clean -xdf*",
  "git * clean -d -f*", "git * clean -x -f*", "git * clean -d --force*",
  "git stash drop", "git stash drop *", "git * stash drop", "git * stash drop *",
  "git stash clear", "git stash clear *", "git * stash clear", "git * stash clear *",
];
// Package and image publish commands (including common global-option forms); always denied.
const PACKAGE_PUBLISH_COMMANDS = [
  "npm publish", "npm -w * publish", "npm --workspace * publish", "npm --workspaces publish", "npm --prefix * publish", "npm -C * publish", "npm --registry * publish",
  "pnpm publish", "pnpm -r publish", "pnpm --recursive publish", "pnpm -F * publish", "pnpm --filter * publish", "pnpm -C * publish", "pnpm --dir * publish",
  "yarn publish", "yarn --cwd * publish", "yarn npm publish", "yarn --cwd * npm publish",
  "bun publish", "bun --cwd * publish",
  "cargo publish", "cargo --manifest-path * publish", "cargo -C * publish",
  "twine upload", "python -m twine upload", "python3 -m twine upload",
  "uv publish", "uv --directory * publish", "uv --project * publish",
  "poetry publish", "poetry -C * publish", "poetry --directory * publish",
  "flit publish", "hatch publish",
  "gem push",
  "dotnet nuget push",
  "docker push", "docker image push", "docker manifest push", "docker --context * push", "docker -H * push",
  "podman push", "podman image push", "podman manifest push",
  "helm push",
];
const PACKAGE_PUBLISH_DENY = PACKAGE_PUBLISH_COMMANDS.flatMap((c) => [c, `${c} *`]);
// Merging a pull request (CLI or API); denied by default, lifted only by --allow-merge / allowMerge.
// Admin merges (`gh pr merge --admin`) stay in FORCE_PUSH_DENY and are never lifted.
const MERGE_DENY = [
  "gh pr merge", "gh pr merge *",
  "gh -R * pr merge", "gh -R * pr merge *",
  "gh --repo * pr merge", "gh --repo * pr merge *",
  "gh api */merge*", "gh api *mergePullRequest*", "gh api *AutoMerge*",
];
// Repository secret file patterns for opt-in D3 ("denyEnv": true in recipe or plan).
export const REPO_SECRET_PATTERNS = [
  ".env*", ".secrets", ".secrets.*",
  ...REPO_SECRET_LITERAL_FILES.filter((f) => f !== ".secrets"),
  ...REPO_SECRET_EXTENSIONS.map((ext) => `*${ext}`),
];

// Developer tools keep caches and state under the home directory, outside the task's working
// directory, so the shell sandbox would block them (uv, pre-commit, and other commit hooks and
// gates). Every Claude write task may write these.
const TOOL_WRITE_DIRS = [".cache", "Library/Caches", ".local/share/uv"].map((d) => path.join(HOME, d));

// Claude's sandbox proxy refuses SSH (github.com:22), so git and tools built on it (Graphite's gt)
// cannot fetch or push over an SSH remote. Rewriting GitHub SSH URLs to HTTPS for the task's git
// sends them through the allowed proxy, authenticated by the user's gh credential helper.
export function gitHttpsEnv(base) {
  const n = Number(base.GIT_CONFIG_COUNT || 0);
  const env = { GIT_CONFIG_COUNT: String(n + 2), GIT_TERMINAL_PROMPT: "0" };
  ["git@github.com:", "ssh://git@github.com/"].forEach((from, i) => {
    env[`GIT_CONFIG_KEY_${n + i}`] = "url.https://github.com/.insteadOf";
    env[`GIT_CONFIG_VALUE_${n + i}`] = from;
  });
  return env;
}

function writeDirArgs(dirs) {
  return dirs.filter((d) => fs.existsSync(d)).flatMap((d) => ["--allow-write", d]);
}

function networkRelayArgs(key, relay, readOnly, offline) {
  if (offline) {
    const caches = key === "claude" && !readOnly && relayHasNetworkPatch(relay) ? writeDirArgs(TOOL_WRITE_DIRS) : [];
    return { network: "off", args: caches, note: null };
  }
  if (key === "codex") {
    if (readOnly) return { network: "off", args: [], note: "Codex keeps its read-only sandbox offline; for network access without editing the repository, start the task with --no-edit" };
    return { network: "on", args: ["--network-access"], note: null };
  }
  if (readOnly) return { network: "off", args: [], note: null }; // Claude's read-only mode has no shell
  if (!relayHasNetworkPatch(relay)) {
    const patch = path.join(SKILL_DIR, "references", "claude-delegate-network.patch");
    return { network: "off", args: [], note: `the claude-delegate relay has no --allow-domain option, so this task has no network; re-apply: patch -d ${path.dirname(path.dirname(relay))} -p1 < ${patch}` };
  }
  const deny = [
    ...GH_WRITE_COMMANDS.flatMap((c) => [`Bash(gh ${c})`, `Bash(gh ${c} *)`]),
    ...GH_API_WRITE_RULES,
  ];
  return { network: "on", args: ["--allow-domain", "*", "--allow-go-tls", ...writeDirArgs(TOOL_WRITE_DIRS), ...deny.flatMap((r) => ["--deny", r])], note: null };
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

function hasGitMarker(cd) {
  if (process.env.GIT_DIR) return true;
  const resolved = path.resolve(cd);
  if (hasGitMarkerInTree(resolved)) return true;
  try {
    const real = fs.realpathSync(resolved);
    if (real !== resolved && hasGitMarkerInTree(real)) return true;
  } catch {
    return true;
  }
  return false;
}

// Inspect whether `cd` is inside a git checkout, distinguishing a confirmed non-git directory
// ("not a git repository" with no `.git` marker up to root and no `GIT_DIR`) from a git lookup
// error (such as dubious ownership, a broken `.git` metadata pointer, or a missing git binary).
// `--no-edit` fails closed when the checkout boundary cannot be determined.
export function inspectGitCheckout(cd) {
  if (!cd) return { ok: true, inRepo: false, roots: [] };
  const r = spawnSync("git", ["-C", cd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
  if (r.error) {
    return { ok: false, inRepo: false, roots: [], error: `cannot determine whether ${cd} is a git checkout (${r.error.message}); refusing --no-edit without a known checkout boundary` };
  }
  if (r.status === 0) {
    const top = r.stdout.trim();
    if (!top) return { ok: false, inRepo: false, roots: [], error: `cannot determine git checkout root for ${cd}; refusing --no-edit without a known checkout boundary` };
    const roots = [path.resolve(top)];
    try { roots.push(fs.realpathSync(top)); } catch {}
    return { ok: true, inRepo: true, roots: [...new Set(roots.map((p) => p.replaceAll("\\", "/")))] };
  }
  const detail = String(r.stderr || "").trim();
  if (/not a git repository/i.test(detail) && !hasGitMarker(cd)) return { ok: true, inRepo: false, roots: [] };
  return { ok: false, inRepo: false, roots: [], error: `cannot determine whether ${cd} is a git checkout (${detail || `git exited ${r.status}`}); refusing --no-edit without a known checkout boundary` };
}

export function noEditCheckoutError(cd) {
  const checked = inspectGitCheckout(cd);
  return checked.ok ? null : checked.error;
}

// The resolved (and realpath, when symlinked) root of the git checkout holding `cd`, or [] when
// `cd` is confirmed outside any git repository. Throws if git cannot determine the boundary.
export function gitCheckoutRoots(cd) {
  const checked = inspectGitCheckout(cd);
  if (!checked.ok) throw new Error(checked.error);
  return checked.roots;
}

// Claude file-edit deny rules for --no-edit: block Edit, Write and NotebookEdit inside the checkout.
function noEditClaudeFileArgs(cd) {
  return gitCheckoutRoots(cd).flatMap((root) => ["Edit", "Write", "NotebookEdit"].flatMap((tool) =>
    ["--deny", `${tool}(//${root.replace(/^\/+/, "")}/**)`]));
}

// What a task may do. By the user's choice, tasks run outside the agents' sandboxes by default,
// like sub-agents of an interactive session: full network and the user's files and tool state.
// Credential file tools remain denied. `--sandbox` confines a task as before; `--offline` implies
// it, because only the sandbox can block the network. Read-only tasks keep their read-only enforcement either way.
// `publish`: a write task may commit, push without force, and write to GitHub, unless the user
// asked to review its work first (start --no-publish). The dangerous commands stay denied either
// way: force pushes, admin merges, secrets, and creating or deleting repositories.
function relaySafetyProfile({ key, relay, readOnly, noEdit = false, offline, sandbox, confine = false, publish = true }) {
  if (readOnly || offline || sandbox) {
    const net = networkRelayArgs(key, relay, readOnly, offline);
    const codexSandbox = key === "codex" && noEdit ? ["--sandbox", "workspace-write"] : [];
    return { ...net, args: [...codexSandbox, ...net.args, ...(key === "claude" && (confine || (!readOnly && (offline || sandbox))) ? ["--confine"] : [])], sandboxed: !readOnly, httpsGit: key === "claude" && net.network === "on" };
  }
  if (key === "codex") return { network: "on", args: ["--sandbox", "danger-full-access"], note: null, sandboxed: false, httpsGit: false };
  if (!fs.readFileSync(relay, "utf8").includes('"--no-sandbox"')) {
    const patch = path.join(SKILL_DIR, "references", "claude-delegate-network.patch");
    const net = networkRelayArgs(key, relay, readOnly, offline);
    const note = `the claude-delegate relay has no --no-sandbox option, so this task runs sandboxed; re-apply: patch -d ${path.dirname(path.dirname(relay))} -p1 < ${patch}`;
    return { ...net, note, sandboxed: true, httpsGit: net.network === "on" };
  }
  const allowPublish = publish && !noEdit;
  const deny = allowPublish
    ? [...PUBLISH_GH_DENY.flatMap((c) => [`Bash(gh ${c})`, `Bash(gh ${c} *)`]), ...FORCE_PUSH_DENY.map((r) => `Bash(${r})`)]
    : noEdit && publish
      ? [...NO_EDIT_GH_DENY.flatMap((c) => [`Bash(gh ${c})`, `Bash(gh ${c} *)`]), ...FORCE_PUSH_DENY.map((r) => `Bash(${r})`)]
      : [...GH_WRITE_COMMANDS.flatMap((c) => [`Bash(gh ${c})`, `Bash(gh ${c} *)`]), ...GH_API_WRITE_RULES];
  return {
    network: "on",
    args: ["--no-sandbox", ...(confine ? ["--confine"] : []), ...(allowPublish ? ["--allow-publish"] : []), ...deny.flatMap((r) => ["--deny", r])],
    note: null,
    sandboxed: false,
    httpsGit: false,
  };
}

// The configured paths of the credentials the orchestrator knows: the dashboard token, and Claude's
// and Codex's own, wherever CLAUDE_CONFIG_DIR and CODEX_HOME put them. That is both where the
// orchestrator's environment puts them and where the relay's does (`env`: agent-env.json can point
// the agent at other folders).
function configuredCredentials(env = process.env) {
  const envs = [process.env, env];
  const all = [
    DASHBOARD_TOKEN_FILE,
    ...envs.map((e) => path.join(e.CLAUDE_CONFIG_DIR || path.join(HOME, ".claude"), ".credentials*")),
    ...envs.map((e) => path.join(e.CODEX_HOME || path.join(HOME, ".codex"), "auth.json")),
  ];
  return [...new Set(all.map((p) => path.resolve(p)))];
}

// Claude's absolute file-rule form has two leading slashes. One slash is project-relative.
function credentialRelayArgs(env) {
  return configuredCredentials(env).flatMap((p) => ["Read", "Edit", "Write"].flatMap((tool) =>
    ["--deny", `${tool}(//${p.replaceAll("\\", "/").replace(/^\/+/, "")})`]));
}

// Every credential path, absolute, for the gemini relay's Antigravity rules: Read(/abs/path/**) for a
// folder, Read(/abs/file) for a file. Antigravity's Write rules cover edits too. `env` is the relay's
// environment, as for configuredCredentials.
export function credentialFiles(env = process.env) {
  const home = (p) => (p.startsWith("~/") ? path.join(HOME, p.slice(2)) : p);
  const all = [...CREDENTIAL_PATHS.map(home), ...configuredCredentials(env)].map((p) => path.resolve(p).replaceAll("\\", "/"));
  return [...new Set(all)];
}

// Repository roots whose secret files D3 protects: `cd` (and its git checkout root if inside one)
// plus `repo` (the main checkout when a task runs in a linked worktree).
function secretRoots(cd, repo = null) {
  const dirs = [];
  for (const dir of [cd, repo]) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    dirs.push(resolved);
    try { dirs.push(fs.realpathSync(resolved)); } catch {}
    const checked = inspectGitCheckout(resolved);
    if (checked.ok) dirs.push(...checked.roots);
  }
  return [...new Set(dirs.map((p) => p.replaceAll("\\", "/").replace(/\/+$/, "")))];
}

// Claude Read/Edit/Write deny rules for opt-in D3 ("denyEnv": true).
function claudeSecretFileArgs(cd, repo = null) {
  const rules = new Set();
  const roots = secretRoots(cd, repo);
  for (const pat of REPO_SECRET_PATTERNS) {
    for (const rel of [pat, `**/${pat}`]) {
      for (const tool of ["Read", "Edit", "Write"]) rules.add(`${tool}(${rel})`);
    }
    for (const root of roots) {
      const absRoot = `//${root.replace(/^\/+/, "")}`;
      for (const abs of [`${absRoot}/${pat}`, `${absRoot}/**/${pat}`]) {
        for (const tool of ["Read", "Edit", "Write"]) rules.add(`${tool}(${abs})`);
      }
    }
  }
  return [...rules].flatMap((r) => ["--deny", r]);
}

const SECRET_SCAN_SKIP = new Set([".git", "node_modules", ".venv", "venv", "target", "vendor", "dist", "build", ".next", ".cache", "__pycache__"]);

// Bounded scan for existing secret files in `root` so Antigravity's literal file rules cover nested
// `.env*` and `*.pem`/`*.key` files already present in the repository at task start.
function scanExistingSecretFiles(root, { maxFiles = 200, maxDepth = 5, maxEntries = 5000 } = {}) {
  const found = [];
  const queue = [{ dir: root, depth: 0 }];
  let scanned = 0;
  while (queue.length && found.length < maxFiles && scanned < maxEntries) {
    const { dir, depth } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (scanned >= maxEntries || found.length >= maxFiles) break;
      scanned += 1;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && !SECRET_SCAN_SKIP.has(entry.name)) queue.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (isSecretFilePath(entry.name)) found.push(full.replaceAll("\\", "/"));
    }
  }
  return found;
}

// Antigravity Read/Write deny rules for opt-in D3 ("denyEnv": true).
function geminiSecretFileRules(cd, repo = null) {
  const rules = new Set();
  for (const root of secretRoots(cd, repo)) {
    rules.add(`Read(${root}/.env*)`);
    rules.add(`Write(${root}/.env*)`);
    for (const name of REPO_SECRET_LITERAL_FILES) {
      rules.add(`Read(${root}/${name})`);
      rules.add(`Write(${root}/${name})`);
    }
    for (const existing of scanExistingSecretFiles(root)) {
      rules.add(`Read(${existing})`);
      rules.add(`Write(${existing})`);
    }
  }
  return [...rules];
}

// The shell commands a task may not run, as Claude's Bash(...) rules: with `publishing`, the
// dangerous ones (force pushes, uncommitted-work destruction, package publishes, PR merges unless
// `allowMerge`, admin merges, secrets, creating or deleting repositories, token reads); in `noEdit`
// (without `--no-publish` or sandboxing), also `gh pr create` and `gh pr merge` while leaving
// `gh pr edit` and `gh pr comment` allowed; without publishing otherwise, every gh write command
// as well. Claude and gemini share this list.
function shellDenyRules(publishing, { noEdit = false, fullNoPublish = !publishing, allowMerge = false } = {}) {
  const commands = publishing ? PUBLISH_GH_DENY : (noEdit && !fullNoPublish) ? NO_EDIT_GH_DENY : GH_WRITE_COMMANDS;
  const liftMerge = Boolean(allowMerge && publishing && !noEdit && !fullNoPublish);
  return [...new Set([
    ...commands.flatMap((c) => [`Bash(gh ${c})`, `Bash(gh ${c} *)`]),
    ...(!publishing && !(noEdit && !fullNoPublish) ? GH_API_WRITE_RULES : []),
    ...FORCE_PUSH_DENY.map((r) => `Bash(${r})`),
    ...UNCOMMITTED_GIT_DENY.map((r) => `Bash(${r})`),
    ...PACKAGE_PUBLISH_DENY.map((r) => `Bash(${r})`),
    ...(liftMerge ? [] : MERGE_DENY.map((r) => `Bash(${r})`)),
    ...GH_TOKEN_DENY,
  ])];
}

// What start refuses for an agent before it builds the relay's arguments, or null. `passthrough` is
// the words after `--`: start sets Antigravity's sandbox mode itself and records it, so a gemini task's
// own --sandbox there would run a mode other than the recorded one.
export function unsupportedMode({ key, offline, confine, auto = false, readOnly = false, noEdit = false, noPublish = false, sandbox = false, allowMerge = false, relay = null, passthrough = [] }) {
  if (allowMerge && (readOnly || noEdit || noPublish || sandbox || offline)) {
    return "--allow-merge applies to unsandboxed write tasks that may publish (cannot combine with --read-only, --no-edit, --no-publish, --sandbox, or --offline)";
  }
  if (auto) {
    if (key !== "claude") return `--auto applies to Claude tasks only (not ${key})`;
    if (readOnly) return "cannot combine --auto and --read-only: read-only Claude tasks stay in plan mode";
    if (passthrough.some((a) => a === "--dangerously-skip-permissions")) {
      return "cannot combine --auto and --dangerously-skip-permissions";
    }
    if (relay && !relayHasAutoPatch(relay)) {
      return "the installed claude-delegate relay has no --auto option; update claude-delegate to use --auto";
    }
  }
  if (key !== "gemini") return null;
  if (offline) return "--offline is not supported for gemini: Antigravity only sandboxes terminal commands. Use --agent claude or codex for an offline task";
  if (confine) return "--confine applies to Claude tasks only; a gemini task on Antigravity takes --sandbox or --read-only";
  if (passthrough.some((a) => a === "--sandbox" || a.startsWith("--sandbox="))) {
    return "a gemini task's sandbox mode comes from start: pass --sandbox before --, not --sandbox <mode> after it";
  }
  return null;
}

// The Antigravity relay translates Shell, Read and Write rules for agy. Read-only still
// allows shell commands, so it can also request the terminal sandbox. Sandboxed tasks
// cannot publish. --no-edit denies checkout writes through file tools and runs the tripwire.
function geminiSafety({ cd, repo = null, readOnly, noEdit = false, sandbox, publish = true, allowMerge = false, denyEnv = false, env = process.env }) {
  const publishing = !readOnly && !noEdit && !sandbox && publish;
  const fullNoPublish = readOnly || sandbox || !publish;
  const shell = [
    ...shellDenyRules(publishing, { noEdit, fullNoPublish, allowMerge }).map((rule) => rule.replace(/^Bash\(/, "Shell(")),
    ...(publishing ? [] : GIT_PUBLISH_DENY.map((c) => `Shell(${c})`)),
  ];
  const files = [
    ...credentialFiles(env).flatMap((p) => [`Read(${p})`, `Write(${p})`]),
    ...(noEdit ? gitCheckoutRoots(cd).map((p) => `Write(${p}/**)`) : []),
    ...(denyEnv ? geminiSecretFileRules(cd, repo) : []),
  ];
  const mode = sandbox ? ["--sandbox", "enabled"] : readOnly ? [] : ["--sandbox", "disabled"];
  return {
    network: sandbox ? "off" : "on",
    args: [...mode, ...[...files, ...shell].flatMap((rule) => ["--deny", rule])],
    note: null,
    sandboxed: Boolean(sandbox),
    httpsGit: false,
  };
}

export function relaySafetyArgs(options) {
  if (options.key === "gemini") return geminiSafety(options);
  const profile = relaySafetyProfile(options);
  if (options.key !== "claude") return profile;
  const publishing = profile.args.includes("--allow-publish");
  const fullNoPublish = Boolean(options.readOnly || options.sandbox || options.offline || options.publish === false || profile.sandboxed);
  const rules = shellDenyRules(publishing, { noEdit: Boolean(options.noEdit), fullNoPublish, allowMerge: Boolean(options.allowMerge) });
  const existingRules = new Set(profile.args.filter((_, i) => profile.args[i - 1] === "--deny"));
  const extraRules = rules.filter((rule) => !existingRules.has(rule));
  const noEditFiles = options.noEdit ? noEditClaudeFileArgs(options.cd) : [];
  const secretFiles = options.denyEnv ? claudeSecretFileArgs(options.cd, options.repo) : [];
  const autoArgs = options.auto && !options.readOnly
    ? ["--auto", "--auto-allow", autoAllowRule({ canDelegate: Boolean(options.canDelegate) })]
    : [];
  return { ...profile, args: [...profile.args, ...autoArgs, ...credentialRelayArgs(options.env), ...noEditFiles, ...secretFiles, ...extraRules.flatMap((r) => ["--deny", r])] };
}
