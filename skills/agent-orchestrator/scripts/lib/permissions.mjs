// What a task may do: the sandbox, network, write-directory, and permission-rule arguments that
// `start` passes to a relay.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CLI_PATH, DASHBOARD_TOKEN_FILE, HOME, SKILL_DIR, claudeApiHome, codexApiHome } from "./config.mjs";
import { expandProtectedPattern, isSecretEnvVar, matchesProtected, validateAllowDomain } from "./sandbox.mjs";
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

export function relayHasHardenedSandbox(relay) {
  return Boolean(relay && fs.readFileSync(relay, "utf8").includes('"--strict-allowlist"'));
}

export function relayHasStopHook(relay) {
  return Boolean(relay && fs.readFileSync(relay, "utf8").includes('"--stop-hook"'));
}

export function relayHasApiKeyHome(relay) {
  return Boolean(relay && fs.readFileSync(relay, "utf8").includes('"--api-key-home"'));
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
// Prefixes end at a known action. <arg> consumes one word (or part of one)
// and <operand> a non-option word in Antigravity. Claude's * spans spaces,
// so its profile uses the command hook for those forms instead.
const TREE_PATHS = [".", "./", ":/"];
const CLEAN_FORCE = ["-f", "-fd", "-df", "-ff", "-ffd", "-fdx", "-fdX", "-xf", "-Xf", "-dxf", "-xdf", "-dXf", "-Xdf", "--force"];
const GIT_DENY = [
  "reset --hard*", "reset -q --hard*", "reset --quiet --hard*",
  "checkout -f", "checkout --force",
  ...TREE_PATHS.flatMap((path) => [
    `checkout ${path}`, `checkout -- ${path}`, `checkout <operand> -- ${path}`,
    `restore ${path}`, `restore -- ${path}`,
  ]),
  ...["--worktree", "-W", "-SW", "-WS", "--staged --worktree", "--worktree --staged",
    "-s <arg>", "-s<arg>", "--source <arg>", "--source=<arg>"].flatMap((opt) =>
    [`restore ${opt} .`, `restore ${opt} -- .`]),
  ...["", "-d ", "-x ", "-X ", "-q ", "-e<arg> ", "-e <arg> ", "--exclude <arg> ", "--exclude=<arg> "]
    .flatMap((opt) => CLEAN_FORCE.map((force) => `clean ${opt}${force}`)),
  "stash drop", "stash clear",
  ...["", "-u ", "--set-upstream ", "--dry-run "].flatMap((opt) =>
    ["", "<operand> ", "<operand> <operand> "].flatMap((args) =>
      ["--force*", "-f", "+<arg>"].map((force) => `push ${opt}${args}${force}`))),
];

const PACKAGE_PUBLISH = [
  "npm publish", "npm --workspaces publish", "pnpm publish", "pnpm -r publish", "pnpm --recursive publish",
  "yarn publish", "yarn npm publish", "bun publish", "cargo publish",
  "twine upload", "python -m twine upload", "python3 -m twine upload",
  "uv publish", "poetry publish", "flit publish", "hatch publish",
  "gem push", "dotnet nuget push", "docker push", "docker image push", "docker manifest push",
  "podman push", "podman image push", "podman manifest push", "helm push",
  "npm -w <arg> publish", "npm --workspace <arg> publish", "npm --prefix <arg> publish",
  "npm -C <arg> publish", "npm --registry <arg> publish",
  "pnpm -F <arg> publish", "pnpm --filter <arg> publish", "pnpm -C <arg> publish", "pnpm --dir <arg> publish",
  "yarn --cwd <arg> publish", "yarn --cwd <arg> npm publish", "bun --cwd <arg> publish",
  "cargo --manifest-path <arg> publish", "cargo -C <arg> publish",
  "uv --directory <arg> publish", "uv --project <arg> publish",
  "poetry -C <arg> publish", "poetry --directory <arg> publish",
  "docker --context <arg> push", "docker -H <arg> push",
];

const ADMIN_FLAGS = ["--admin", "--admin=true", "--admin=True", "--admin=TRUE", "--admin=1", "--admin=t", "--admin=T"];
const ADMIN_MERGE = ["", "<operand> "].flatMap((target) =>
  ["", "--squash ", "--merge ", "--rebase ", "--auto ", "-s ", "-m ", "-r "].flatMap((mode) =>
    ADMIN_FLAGS.map((flag) => `pr merge ${target}${mode}${flag}`)));
const MERGE_API = [
  "gh api <arg>/merge", "gh api <arg>/merges", "gh api -X PUT <arg>/merge", "gh api -X POST <arg>/merges",
  ...["-f", "-F", "--field", "--raw-field"].flatMap((flag) => [
    `gh api graphql ${flag} <arg>mergePullRequest<arg>`,
    `gh api graphql ${flag} <arg>enablePullRequestAutoMerge<arg>`,
  ]),
];

function irreversibleRules(gemini, liftMerge) {
  const git = gemini ? ["git", "git -C <arg>", "git -c <arg>"] : ["git"];
  const gh = gemini ? ["gh", "gh -R <arg>", "gh --repo <arg>"] : ["gh"];
  const merges = liftMerge ? ADMIN_MERGE : ["pr merge", "pr merge --admin"];
  const prefixes = [
    ...git.flatMap((tool) => GIT_DENY.map((action) => `${tool} ${action}`)),
    ...PACKAGE_PUBLISH,
    ...gh.flatMap((tool) => merges.map((action) => `${tool} ${action}`)),
    ...(liftMerge ? [] : MERGE_API),
  ];
  if (gemini) return prefixes;
  return prefixes.filter((cmd) => !cmd.includes("<")).flatMap((cmd) =>
    cmd.endsWith("*") ? [cmd] : [cmd, `${cmd} *`]);
}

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

function networkRelayArgs(key, relay, readOnly, offline, { allowDomains = [], strictAllowlist = false, untrusted = false } = {}) {
  const strict = Boolean(strictAllowlist || untrusted);
  const domains = [...new Set(allowDomains)];
  if (offline) {
    const caches = key === "claude" && !readOnly && !untrusted && relayHasNetworkPatch(relay) ? writeDirArgs(TOOL_WRITE_DIRS) : [];
    const extra = key === "claude" && untrusted ? ["--untrusted"] : key === "codex" && untrusted ? ["--untrusted"] : [];
    return { network: "off", args: [...caches, ...extra], note: null };
  }
  if (key === "codex") {
    if (readOnly) {
      return {
        network: "off",
        args: untrusted ? ["--untrusted"] : [],
        note: "Codex keeps its read-only sandbox offline; for network access without editing the repository, start the task with --no-edit",
      };
    }
    if (domains.length) {
      const wildcard = domains.includes("*");
      const args = [
        ...(wildcard ? ["--network-access"] : []),
        ...domains.flatMap((h) => ["--allow-domain", h]),
        ...(untrusted ? ["--untrusted"] : strict ? ["--strict-allowlist"] : []),
      ];
      const note = !wildcard
        ? "Codex enforces --allow-domain through its experimental network_proxy for shell commands; hosted web_search is disabled in strict/untrusted mode, and user MCP servers are skipped only under --untrusted"
        : null;
      return { network: "on", args, note };
    }
    if (strict) {
      return {
        network: "off",
        args: untrusted ? ["--untrusted"] : ["--strict-allowlist"],
        note: null,
      };
    }
    return { network: "on", args: ["--network-access"], note: null };
  }
  if (readOnly) return { network: "off", args: untrusted ? ["--untrusted"] : [], note: null }; // Claude's read-only mode has no shell
  if (!relayHasNetworkPatch(relay)) {
    const patch = path.join(SKILL_DIR, "references", "claude-delegate-network.patch");
    return { network: "off", args: [], note: `the claude-delegate relay has no --allow-domain option, so this task has no network; re-apply: patch -d ${path.dirname(path.dirname(relay))} -p1 < ${patch}` };
  }
  const deny = [
    ...GH_WRITE_COMMANDS.flatMap((c) => [`Bash(gh ${c})`, `Bash(gh ${c} *)`]),
    ...GH_API_WRITE_RULES,
  ];
  const denyArgs = deny.flatMap((r) => ["--deny", r]);
  if (domains.length) {
    const wildcard = domains.includes("*");
    return {
      network: "on",
      args: [
        ...domains.flatMap((h) => ["--allow-domain", h]),
        ...(wildcard && !strict ? ["--allow-go-tls"] : []),
        ...(untrusted ? ["--untrusted"] : strict ? ["--strict-allowlist"] : []),
        ...(!untrusted ? writeDirArgs(TOOL_WRITE_DIRS) : []),
        ...denyArgs,
      ],
      note: null,
    };
  }
  if (strict) {
    return {
      network: "off",
      args: [
        ...(untrusted ? ["--untrusted"] : ["--strict-allowlist"]),
        ...(!untrusted ? writeDirArgs(TOOL_WRITE_DIRS) : []),
        ...denyArgs,
      ],
      note: null,
    };
  }
  return { network: "on", args: ["--allow-domain", "*", "--allow-go-tls", ...writeDirArgs(TOOL_WRITE_DIRS), ...denyArgs], note: null };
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
  if (/must be run in a work tree/i.test(detail)) {
    const gitEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
    const meta = (flag) => {
      const m = spawnSync("git", ["-C", cd, "rev-parse", flag], { encoding: "utf8", timeout: 5000, env: gitEnv });
      if (m.error || m.status !== 0 || !m.stdout.trim()) return null;
      const abs = path.resolve(cd, m.stdout.trim());
      const out = [abs];
      try { out.push(fs.realpathSync(abs)); } catch {}
      return out;
    };
    const gitDir = meta("--git-dir");
    const commonDir = meta("--git-common-dir");
    if (gitDir && commonDir) {
      return { ok: true, inRepo: false, inGitDir: true, roots: [...new Set([...gitDir, ...commonDir].map((p) => p.replaceAll("\\", "/")))] };
    }
  }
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
function directoryRoots(cd) {
  if (!cd) return [];
  const roots = [path.resolve(cd)];
  try { roots.push(fs.realpathSync(cd)); } catch {}
  return [...new Set(roots.map((p) => p.replaceAll("\\", "/")))];
}

// Claude per-run deny rules for --protect / plan.protect: deny Edit, Write, and NotebookEdit
// on both resolved and realpath roots, plus sandbox.filesystem.denyWrite when sandboxed.
function claudeProtectArgs(cd, protect, { sandboxed = false } = {}) {
  if (!protect?.length || !cd) return [];
  const roots = directoryRoots(cd);
  const args = [];
  for (const pattern of protect) {
    for (const root of roots) {
      const target = `//${root.replace(/^\/+/, "")}/${pattern}`;
      for (const tool of ["Edit", "Write", "NotebookEdit"]) {
        args.push("--deny", `${tool}(${target})`);
      }
    }
    if (sandboxed) {
      const info = expandProtectedPattern(cd, pattern);
      if (info.kind === "exact") {
        args.push("--deny-write", path.join(cd, info.rel));
      } else if (info.kind === "subtree") {
        args.push("--deny-write", path.join(cd, info.rel));
      } else if (process.platform === "darwin") {
        args.push("--deny-write", path.join(cd, pattern));
      } else {
        for (const match of info.matches) args.push("--deny-write", path.join(cd, match));
      }
    }
  }
  return args;
}

function codexProtectArgs(cd, protect) {
  if (!protect?.length) return [];
  const out = [];
  const seen = new Set();
  const add = (rel) => {
    if (!seen.has(rel)) {
      seen.add(rel);
      out.push("--protect", rel);
    }
  };
  for (const pattern of protect) {
    const info = expandProtectedPattern(cd, pattern);
    if (info.kind === "exact") add(info.rel);
    else if (info.kind === "subtree") add(`${info.rel}/**`);
    else for (const match of info.matches) add(match);
  }
  return out;
}

function geminiProtectArgs(cd, protect) {
  if (!protect?.length || !cd) return [];
  const roots = directoryRoots(cd);
  const out = [];
  const seen = new Set();
  const add = (rule) => {
    if (!seen.has(rule)) {
      seen.add(rule);
      out.push("--deny", rule);
    }
  };
  for (const pattern of protect) {
    const info = expandProtectedPattern(cd, pattern);
    for (const root of roots) {
      if (info.kind === "exact") add(`Write(${root}/${info.rel})`);
      else if (info.kind === "subtree") add(`Write(${root}/${info.rel}/**)`);
      else for (const match of info.matches) add(`Write(${root}/${match})`);
    }
  }
  return out;
}

function relaySafetyProfile({ key, relay, readOnly, noEdit = false, offline, sandbox, confine = false, publish = true, allowDomains = [], strictAllowlist = false, untrusted = false }) {
  const effectiveSandbox = Boolean(sandbox || untrusted);
  if (readOnly || offline || effectiveSandbox) {
    const net = networkRelayArgs(key, relay, readOnly, offline, { allowDomains, strictAllowlist, untrusted });
    const codexSandbox = key === "codex" && noEdit ? ["--sandbox", "workspace-write"] : [];
    const claudeHttps = key === "claude" && net.network === "on" && (!allowDomains.length || allowDomains.includes("*") || allowDomains.includes("github.com"));
    return {
      ...net,
      args: [...codexSandbox, ...net.args, ...(key === "claude" && (confine || untrusted || (!readOnly && (offline || effectiveSandbox))) ? ["--confine"] : [])],
      sandboxed: !readOnly,
      httpsGit: claudeHttps,
    };
  }
  if (key === "codex") return { network: "on", args: ["--sandbox", "danger-full-access"], note: null, sandboxed: false, httpsGit: false };
  if (!fs.readFileSync(relay, "utf8").includes('"--no-sandbox"')) {
    const patch = path.join(SKILL_DIR, "references", "claude-delegate-network.patch");
    const net = networkRelayArgs(key, relay, readOnly, offline);
    const note = `the claude-delegate relay has no --no-sandbox option, so this task runs sandboxed; re-apply: patch -d ${path.dirname(path.dirname(relay))} -p1 < ${patch}`;
    return { ...net, note, sandboxed: true, httpsGit: net.network === "on" };
  }
  const allowPublish = publish && !noEdit;
  return {
    network: "on",
    args: ["--no-sandbox", ...(confine ? ["--confine"] : []), ...(allowPublish ? ["--allow-publish"] : [])],
    note: null,
    sandboxed: false,
    httpsGit: false,
  };
}

// The configured paths of the credentials the orchestrator knows: the dashboard token, Claude's and
// Codex's own, wherever CLAUDE_CONFIG_DIR and CODEX_HOME put them, and the API-billing fallback
// credentials for Codex and Claude, at their default places and wherever AGENT_ORCH_CODEX_API_HOME
// or AGENT_ORCH_CLAUDE_API_HOME puts them. That is both where the orchestrator's environment puts
// them and where the relay's does (`env`: agent-env.json can point the agent at other folders).
function configuredCredentials(env = process.env) {
  const envs = [process.env, env];
  const all = [
    DASHBOARD_TOKEN_FILE,
    ...envs.map((e) => path.join(e.CLAUDE_CONFIG_DIR || path.join(HOME, ".claude"), ".credentials*")),
    ...envs.map((e) => path.join(e.CODEX_HOME || path.join(HOME, ".codex"), "auth.json")),
    path.join(codexApiHome({}), "auth.json"),
    ...envs.map((e) => path.join(codexApiHome(e), "auth.json")),
    path.join(claudeApiHome({}), "api-key"),
    ...envs.map((e) => path.join(claudeApiHome(e), "api-key")),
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
function shellDenyRules(publishing, { noEdit = false, fullNoPublish = !publishing, allowMerge = false, gemini = false } = {}) {
  const commands = publishing ? PUBLISH_GH_DENY : (noEdit && !fullNoPublish) ? NO_EDIT_GH_DENY : GH_WRITE_COMMANDS;
  const liftMerge = Boolean(allowMerge && publishing && !noEdit && !fullNoPublish);
  return [...new Set([
    ...commands.flatMap((c) => [`Bash(gh ${c})`, `Bash(gh ${c} *)`]),
    ...(!publishing && !(noEdit && !fullNoPublish) ? GH_API_WRITE_RULES : []),
    ...irreversibleRules(gemini, liftMerge).map((r) => `Bash(${r})`),
    ...GH_TOKEN_DENY,
  ])];
}

const PASSTHROUGH_VALUE_FLAGS = new Set([
  "--sandbox", "--web-search", "--allow-domain", "--allow-write", "--add-dir",
  "--allow", "--deny", "--stop-hook", "--lane", "--keep-env", "--session",
  "--model", "--effort", "--timeout", "--max-turns", "--max-budget-usd",
  "--autocompact", "--auto-allow", "--deny-env", "--deny-write", "--deny-read",
  "--protect", "--subagent-model", "--subagent-effort", "--api-key-home",
]);

function parsePassthroughFlags(passthrough) {
  const items = [];
  for (let i = 0; i < passthrough.length; i++) {
    const raw = String(passthrough[i] ?? "");
    if (!raw.startsWith("-")) continue;
    const eq = raw.indexOf("=");
    if (eq > 0) {
      items.push({ flag: raw.slice(0, eq), value: raw.slice(eq + 1) });
    } else if (PASSTHROUGH_VALUE_FLAGS.has(raw)) {
      items.push({ flag: raw, value: passthrough[i + 1] !== undefined ? String(passthrough[++i]) : null });
    } else {
      items.push({ flag: raw, value: null });
    }
  }
  return items;
}

// Antigravity Write rules grant a literal path and its descendants. Check both
// directions: granting a parent directory grants the protected file too.
function geminiWriteConflict(rule, cd, noEdit, protect) {
  const target = /^Write\((.+)\)$/.exec(rule)?.[1];
  if (!target) return false;
  const checkout = inspectGitCheckout(cd);
  if (!checkout.ok) return true;
  if (["*", "**", "**/*"].includes(target)) return Boolean((noEdit && checkout.roots.length) || protect.length);
  const file = path.resolve(cd, target.replace(/^~\//, HOME + "/").replace(/\/\*\*(?:\/\*)?$/, "/"));
  // Resolve symlinked parents even for output that has not been created yet.
  let parent = file;
  while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  for (const base of directoryRoots(parent)) {
    const resolved = path.resolve(base, path.relative(parent, file));
    if (noEdit && checkout.roots.some((root) => containsPath(root, resolved) || containsPath(resolved, root))) return true;
    if (!protect.length) continue;
    for (const root of new Set([...directoryRoots(cd), ...checkout.roots])) {
      if (containsPath(resolved, root)) return true;
      if (!containsPath(root, resolved)) continue;
      const rel = path.relative(root, resolved).replaceAll("\\", "/");
      if (matchesProtected(rel, protect)) return true;
      // A literal file has no descendants. A directory grant can cover future
      // matches: test the path against every directory prefix of the glob.
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) continue;
      for (const pattern of protect) {
        const parts = pattern.split("/");
        while (parts.length > 1) {
          parts.pop();
          if (matchesProtected(rel, [parts.join("/")])) return true;
        }
      }
    }
  }
  return false;
}

function containsPath(root, file) {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function passthroughConflict({
  key, cd, offline, confine, readOnly, noEdit, publish, effectiveSandbox, untrusted,
  strictAllowlist, allowDomains, protect, effectiveScrubEnv, verifyOnStop, passthrough,
}) {
  if (!Array.isArray(passthrough) || !passthrough.length) return null;
  const items = parsePassthroughFlags(passthrough);
  const has = (name) => items.some((x) => x.flag === name);
  const values = (name) => items.filter((x) => x.flag === name).map((x) => x.value);

  if (effectiveSandbox || offline) {
    if (has("--no-sandbox")) return "cannot pass --no-sandbox through -- when --sandbox, --offline, or --untrusted is active";
    if (has("--dangerously-skip-permissions") || has("--dangerously-bypass-approvals-and-sandbox")) {
      return "cannot pass permission or sandbox bypass flags through -- when --sandbox, --offline, or --untrusted is active";
    }
    if (has("--stop-hook")) return "cannot pass --stop-hook through -- when --sandbox, --offline, or --untrusted is active (Stop hooks run outside the sandbox)";
    if (key === "codex") {
      const expected = readOnly ? "read-only" : "workspace-write";
      const bad = values("--sandbox").find((v) => v !== expected);
      if (bad !== undefined) return `cannot pass --sandbox ${bad || "(missing)"} through -- when ${readOnly ? "--read-only" : "--sandbox, --offline, or --untrusted"} is active`;
    }
  }
  if (readOnly) {
    if (has("--no-sandbox") || has("--dangerously-skip-permissions") || has("--dangerously-bypass-approvals-and-sandbox")) {
      return "cannot pass sandbox or permission bypass flags through -- with --read-only";
    }
    if (has("--stop-hook")) return "cannot pass --stop-hook through -- with --read-only";
    if (key === "codex" && values("--sandbox").some((v) => v !== "read-only")) {
      return "cannot override --read-only with --sandbox through --";
    }
  }
  if ((!publish || untrusted || effectiveSandbox || offline || readOnly || noEdit) && has("--allow-publish")) {
    return "cannot pass --allow-publish through -- when publishing is denied (--no-publish, --sandbox, --offline, --untrusted, --read-only, or --no-edit)";
  }
  if ((effectiveSandbox || offline || readOnly) && has("--allow-domain")) {
    return "pass --allow-domain before -- rather than as a relay passthrough option";
  }
  const netRestricted = Boolean(offline || strictAllowlist || untrusted || (allowDomains.length && !allowDomains.includes("*")));
  if (netRestricted) {
    if (has("--allow-go-tls")) return "cannot pass --allow-go-tls through -- when network access is offline or domain-restricted";
    if (has("--network-access")) return "cannot pass --network-access through -- when network access is offline or domain-restricted";
    const badSearch = values("--web-search").find((v) => v !== "disabled");
    if (badSearch !== undefined) return `cannot pass --web-search ${badSearch || "(missing)"} through -- when network access is offline, strict-allowlist, untrusted, or domain-restricted`;
  }
  if (key === "gemini") {
    const allowVals = values("--allow");
    if ((strictAllowlist || untrusted || allowDomains.length) && allowVals.length) {
      return "cannot pass --allow through -- on gemini when --untrusted, --strict-allowlist, or --allow-domain is active; use --allow-domain before --";
    }
    if (effectiveSandbox && allowVals.some((v) => /^(?:execute_url|Mcp|Shell)\(/i.test(v || "") || v === "WebFetch(*)")) {
      return "cannot pass unrestricted --allow rules through -- on a sandboxed gemini task";
    }
    if ((readOnly || noEdit || protect.length) && allowVals.some((v) =>
      readOnly ? /^Write\(/i.test(v || "") : geminiWriteConflict(v, cd, noEdit, protect))) {
      return "cannot pass Write(...) --allow rules through -- when writes are restricted";
    }
  }
  if ((untrusted || readOnly || noEdit || confine || protect.length) && (has("--allow-write") || has("--add-dir"))) {
    return "cannot pass --allow-write or --add-dir through -- when writes are restricted (--untrusted, --read-only, --no-edit, --confine, or --protect)";
  }
  if (untrusted && has("--keep-env")) {
    return "cannot pass --keep-env through -- when --untrusted is active";
  }
  if (untrusted && has("--api-key-home")) {
    return "cannot pass --api-key-home through -- when --untrusted is active";
  }
  if (effectiveScrubEnv && values("--keep-env").some((name) => name && isSecretEnvVar(name))) {
    return "cannot pass secret-looking variables via --keep-env when environment scrubbing is active";
  }
  if ((effectiveSandbox || offline || untrusted || strictAllowlist || readOnly || noEdit || !publish || protect.length) && has("--lane")) {
    return "cannot pass --lane through -- when task restrictions (--sandbox, --offline, --untrusted, --no-publish, --read-only, --no-edit, or --protect) are active";
  }
  if (verifyOnStop !== null && has("--stop-hook")) {
    return "cannot pass --stop-hook through -- when --verify-on-stop is set";
  }
  return null;
}

// What start refuses for an agent before it builds the relay's arguments, or null. `passthrough` is
// the words after `--`: start sets Antigravity's sandbox mode itself and records it, so a gemini task's
// own --sandbox there would run a mode other than the recorded one.
export function unsupportedMode({
  key, offline, confine, auto = false, readOnly = false, noEdit = false, noPublish = false, allowMerge = false,
  sandbox = false, untrusted = false, strictAllowlist = false, allowDomains = [], protect = [],
  scrubEnv = false, noScrubEnv = false, effectiveScrubEnv = Boolean(scrubEnv || (!noScrubEnv && (sandbox || offline || untrusted))),
  verifyOnStop = null, cd = process.cwd(), relay = null, passthrough = [],
}) {
  if (scrubEnv && noScrubEnv) return "cannot combine --scrub-env and --no-scrub-env";
  if (untrusted && noScrubEnv) return "cannot combine --untrusted and --no-scrub-env: --untrusted requires environment scrubbing";
  const effectiveSandbox = Boolean(sandbox || untrusted);
  if (allowMerge && (readOnly || noEdit || noPublish || effectiveSandbox || offline)) {
    return "--allow-merge applies to unsandboxed write tasks that may publish (cannot combine with --read-only, --no-edit, --no-publish, --sandbox, or --offline)";
  }
  if (allowDomains.length) {
    if (!effectiveSandbox) return "--allow-domain requires --sandbox or --untrusted";
    if (offline) return "cannot combine --allow-domain and --offline";
    if (readOnly && key !== "gemini") return `--allow-domain cannot be combined with --read-only on ${key}`;
    for (const host of allowDomains) {
      const checked = validateAllowDomain(host, { strict: Boolean(strictAllowlist || untrusted) });
      if (!checked.ok) return checked.error;
    }
  }
  if (strictAllowlist) {
    if (!effectiveSandbox) return "--strict-allowlist requires --sandbox or --untrusted";
    if (offline) return "cannot combine --strict-allowlist and --offline";
    if (readOnly && key !== "gemini") return `--strict-allowlist cannot be combined with --read-only on ${key}`;
  }
  if (verifyOnStop !== null) {
    if (!String(verifyOnStop).trim()) return "--verify-on-stop requires a non-empty command";
    if (readOnly) return "cannot combine --verify-on-stop and --read-only";
    if (key === "codex" && !effectiveSandbox && !offline) {
      return "--verify-on-stop is not supported for codex: codex exec requires --dangerously-bypass-hook-trust to run unapproved inline hooks, which would also bypass trust for repository hooks; use --agent claude or gemini for --verify-on-stop or run checks after the turn";
    }
  }
  const conflict = passthroughConflict({
    key, cd, offline, confine, readOnly, noEdit, publish: !noPublish, effectiveSandbox, untrusted,
    strictAllowlist, allowDomains, protect, effectiveScrubEnv, verifyOnStop, passthrough,
  });
  if (conflict) return conflict;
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
  if (key === "claude" && relay && (strictAllowlist || untrusted || (verifyOnStop && !effectiveSandbox && !offline)) && !relayHasHardenedSandbox(relay)) {
    return "the installed claude-delegate relay lacks hardened sandbox/hook options (--strict-allowlist, --untrusted, --stop-hook); update claude-delegate";
  }
  if (key === "gemini" && relay && verifyOnStop && !effectiveSandbox && !offline && !relayHasStopHook(relay)) {
    return "the installed antigravity-delegate relay lacks --stop-hook; update antigravity-delegate";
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
function geminiSafety({
  cd, repo = null, readOnly, noEdit = false, sandbox, untrusted = false, strictAllowlist = false,
  allowDomains = [], protect = [], publish = true, allowMerge = false, denyEnv = false, env = process.env,
}) {
  const effectiveSandbox = Boolean(sandbox || untrusted);
  const strict = Boolean(strictAllowlist || untrusted);
  const publishing = !readOnly && !noEdit && !effectiveSandbox && publish;
  const fullNoPublish = readOnly || effectiveSandbox || !publish;
  const shell = [
    ...shellDenyRules(publishing, { noEdit, fullNoPublish, allowMerge, gemini: true }).map((rule) => rule.replace(/^Bash\(/, "Shell(")),
    ...(publishing ? [] : GIT_PUBLISH_DENY.map((c) => `Shell(${c})`)),
  ];
  const files = [
    ...credentialFiles(env).flatMap((p) => [`Read(${p})`, `Write(${p})`]),
    ...(noEdit ? gitCheckoutRoots(cd).map((p) => `Write(${p}/**)`) : []),
    ...(denyEnv ? geminiSecretFileRules(cd, repo) : []),
  ];
  const mode = effectiveSandbox ? ["--sandbox", "enabled"] : readOnly ? [] : ["--sandbox", "disabled"];
  const strictArgs = untrusted ? ["--untrusted"] : strict ? ["--strict-allowlist"] : [];
  const domains = [...new Set(allowDomains)];
  const allowArgs = effectiveSandbox ? domains.flatMap((host) => ["--allow", `WebFetch(${host})`]) : [];
  const protectArgs = geminiProtectArgs(cd, protect);
  const notes = [];
  if (untrusted) {
    notes.push("Antigravity --settings drops inherited user allow rules and enforces terminal sandboxing, but cannot disable workspace .agents/hooks.json or saved Project/Shared rules");
  }
  if (effectiveSandbox && domains.some((h) => h.startsWith("*."))) {
    notes.push("Antigravity read_url rules match both the base domain and its subdomains");
  }
  return {
    network: effectiveSandbox ? (domains.length ? "on" : "off") : "on",
    args: [...mode, ...strictArgs, ...allowArgs, ...[...files, ...shell].flatMap((rule) => ["--deny", rule]), ...protectArgs],
    note: notes.length ? notes.join("; ") : null,
    sandboxed: effectiveSandbox,
    httpsGit: false,
  };
}

export function relaySafetyArgs(options) {
  if (options.key === "gemini") return geminiSafety(options);
  const profile = relaySafetyProfile(options);
  if (options.key === "codex") {
    const effectiveSandbox = Boolean(options.readOnly || options.sandbox || options.offline || options.untrusted);
    const credDenyArgs = effectiveSandbox ? credentialFiles(options.env).flatMap((p) => ["--deny-read", p]) : [];
    const scrubArgs = options.scrubEnv ? ["--scrub-env"] : [];
    const protectArgs = codexProtectArgs(options.cd, options.protect);
    return { ...profile, args: [...profile.args, ...credDenyArgs, ...scrubArgs, ...protectArgs] };
  }
  const publishing = profile.args.includes("--allow-publish");
  const fullNoPublish = Boolean(options.readOnly || options.sandbox || options.offline || options.untrusted || options.publish === false || profile.sandboxed);
  const rules = shellDenyRules(publishing, { noEdit: Boolean(options.noEdit), fullNoPublish, allowMerge: Boolean(options.allowMerge) });
  const existingRules = new Set(profile.args.filter((_, i) => profile.args[i - 1] === "--deny"));
  const extraRules = rules.filter((rule) => !existingRules.has(rule));
  const noEditFiles = options.noEdit ? noEditClaudeFileArgs(options.cd) : [];
  const secretFiles = options.denyEnv ? claudeSecretFileArgs(options.cd, options.repo) : [];
  const autoArgs = options.auto && !options.readOnly
    ? ["--auto", "--auto-allow", autoAllowRule({ canDelegate: Boolean(options.canDelegate) })]
    : [];
  const denyEnvArgs = profile.sandboxed && !options.readOnly && options.scrubEnv && options.subprocessDeny?.length && relayHasHardenedSandbox(options.relay)
    ? options.subprocessDeny.flatMap((name) => ["--deny-env", name])
    : [];
  const protectArgs = claudeProtectArgs(options.cd, options.protect, {
    sandboxed: Boolean(profile.sandboxed && !options.readOnly && relayHasHardenedSandbox(options.relay)),
  });
  const stopArgs = options.stopHook ? ["--stop-hook", options.stopHook] : [];
  return {
    ...profile,
    args: [...profile.args, ...autoArgs, ...denyEnvArgs, ...credentialRelayArgs(options.env), ...noEditFiles, ...secretFiles, ...protectArgs, ...extraRules.flatMap((r) => ["--deny", r]), ...stopArgs],
  };
}
