// Shared PreToolUse decision logic for delegated agent tasks (Claude Code, Codex, Antigravity).
// Denies irreversible commands by default (D2) — destructive git operations on uncommitted work,
// force pushes, package/image publishes, and pull request merges — unless the manager opted in
// (--allow-merge lifts only non-admin PR merges). Also denies reading .env* and similar secret
// files when opted in per repository ("denyEnv": true in the recipe or plan; D3).
//
// Pure Node standard library; inspects static command lines without expanding variables or running
// anything.

// Repository secret file patterns shared with permissions.mjs for D3 (opt-in via denyEnv).
export const REPO_SECRET_LITERAL_FILES = [
  ".npmrc", ".pypirc", ".netrc", ".secrets",
  "secrets.json", "secrets.yml", "secrets.yaml", "credentials.json",
  "id_rsa", "id_ed25519",
];
export const REPO_SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"];

export function isSecretFilePath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const cleaned = filePath.trim().replace(/^@/, "").replace(/[;,]+$/, "");
  if (!cleaned || cleaned === "-" || cleaned.startsWith("-")) return false;
  const base = cleaned.split(/[\\/]/).pop();
  if (!base) return false;
  const lower = base.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.") || lower === ".envrc" || lower.startsWith(".envrc.") || lower.startsWith(".env*")) {
    return true;
  }
  if (lower === ".secrets" || lower.startsWith(".secrets.")) return true;
  if (REPO_SECRET_LITERAL_FILES.includes(lower)) return true;
  return REPO_SECRET_EXTENSIONS.some((ext) => lower.endsWith(ext) && lower.length > ext.length);
}

const executable = (word) => String(word || "").split(/[\\/]/).pop();

const MAX_PARSE_DEPTH = 8;

// Scan a shell command string into simple commands `{ words, inputRedirects }` plus any nested
// command strings extracted from `$(...)`, backticks, or shell heredocs. Respects single quotes,
// double quotes, ANSI-C `$'...'` quotes, backslash escapes, and `#` comments at word start.
export function parseShellCommands(source) {
  if (typeof source !== "string" || !source.trim()) return { commands: [], nested: [] };

  const nested = [];
  // Peel literal/shell heredocs first so prose in data heredocs does not look like shell commands,
  // while shell heredocs (`bash <<EOF ... EOF`) are scanned recursively.
  const stripped = stripHeredocs(source, nested);

  const commands = [];
  let words = [];
  let inputRedirects = [];
  let current = "";
  let inWord = false;
  let pendingRedirect = null; // "in" | "out" | null
  const len = stripped.length;

  const pushToken = (token) => {
    if (pendingRedirect === "in") {
      inputRedirects.push(token);
      pendingRedirect = null;
      return;
    }
    if (pendingRedirect === "out") {
      pendingRedirect = null;
      return;
    }
    words.push(token);
  };

  const flushWord = () => {
    if (!inWord) return;
    pushToken(current);
    current = "";
    inWord = false;
  };

  const flushCommand = () => {
    flushWord();
    pendingRedirect = null;
    if (words.length || inputRedirects.length) {
      commands.push({ words, inputRedirects });
      words = [];
      inputRedirects = [];
    }
  };

  let i = 0;
  while (i < len) {
    const ch = stripped[i];

    // Whitespace ends a word.
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushWord();
      i += 1;
      continue;
    }

    // Comment only starts at a word boundary.
    if (ch === "#" && !inWord) {
      while (i < len && stripped[i] !== "\n") i += 1;
      continue;
    }

    // Command separators.
    if (ch === "\n" || ch === ";" || ch === "(" || ch === ")") {
      flushCommand();
      i += 1;
      continue;
    }
    if (ch === "&" || ch === "|") {
      // Check &> / &>> output redirect (flushes any preceding word).
      if (ch === "&" && stripped[i + 1] === ">") {
        flushWord();
        i += stripped[i + 2] === ">" ? 3 : 2;
        pendingRedirect = "out";
        continue;
      }
      flushCommand();
      if (stripped[i + 1] === ch || (ch === "|" && stripped[i + 1] === "&")) i += 2;
      else i += 1;
      continue;
    }

    // Standalone `{` or `}` as shell group delimiters.
    if ((ch === "{" || ch === "}") && !inWord && (i + 1 === len || /[\s;&|\n)]/.test(stripped[i + 1]))) {
      flushCommand();
      i += 1;
      continue;
    }

    // Redirections (including attached `<`/`>` inside a word, or leading fd digits at word start
    // like `0<` or `2>`). Unquoted `<` and `>` always flush any preceding word.
    const fdMatch = !inWord ? /^\d+(?=[<>])/.exec(stripped.slice(i)) : null;
    if (ch === "<" || ch === ">" || fdMatch) {
      flushWord();
      if (fdMatch) i += fdMatch[0].length;
      const op = stripped[i];
      if ((op === "<" || op === ">") && stripped[i + 1] === "(") {
        // Process substitution `<(...)` / `>(...)`: let `(` split into a nested command.
        i += 1;
        continue;
      }
      if (op === "<") {
        if (stripped[i + 1] === "<" && stripped[i + 2] === "<") {
          // Here-string `<<<`: target is data, not a filename.
          i += 3;
          pendingRedirect = "out";
        } else if (stripped[i + 1] === "&") {
          // fd duplication `<&3`: consume following fd/target.
          i += 2;
          if (i < len && /[\w-]/.test(stripped[i])) {
            while (i < len && /[\w-]/.test(stripped[i])) i += 1;
          } else {
            pendingRedirect = "out";
          }
        } else if (stripped[i + 1] === ">") {
          // Read/write redirect `<>`.
          i += 2;
          pendingRedirect = "in";
        } else {
          i += 1;
          pendingRedirect = "in";
        }
        continue;
      }
      if (op === ">") {
        if (stripped[i + 1] === "&") {
          // `2>&1` or `>&-`: consume following fd/target word.
          i += 2;
          if (i < len && /[\w-]/.test(stripped[i])) {
            while (i < len && /[\w-]/.test(stripped[i])) i += 1;
          } else {
            pendingRedirect = "out";
          }
          continue;
        }
        i += stripped[i + 1] === ">" || stripped[i + 1] === "|" ? 2 : 1;
        pendingRedirect = "out";
        continue;
      }
    }

    // Word contents.
    if (ch === "\\") {
      if (stripped[i + 1] === "\n") {
        i += 2; // line continuation
      } else if (i + 1 < len) {
        inWord = true;
        current += stripped[i + 1];
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "'") {
      inWord = true;
      i += 1;
      while (i < len && stripped[i] !== "'") {
        current += stripped[i];
        i += 1;
      }
      if (i < len) i += 1;
      continue;
    }

    if (ch === "$" && stripped[i + 1] === "'") {
      inWord = true;
      i += 2;
      while (i < len && stripped[i] !== "'") {
        if (stripped[i] === "\\" && i + 1 < len) {
          const esc = stripped[i + 1];
          current += esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "r" ? "\r" : esc;
          i += 2;
        } else {
          current += stripped[i];
          i += 1;
        }
      }
      if (i < len) i += 1;
      continue;
    }

    if (ch === '"') {
      inWord = true;
      i += 1;
      while (i < len && stripped[i] !== '"') {
        if (stripped[i] === "\\" && i + 1 < len) {
          const next = stripped[i + 1];
          if (next === "\n") {
            i += 2;
          } else if (next === '"' || next === "\\" || next === "$" || next === "`") {
            current += next;
            i += 2;
          } else {
            current += "\\" + next;
            i += 2;
          }
        } else if (stripped[i] === "$" && stripped[i + 1] === "(" && stripped[i + 2] !== "(") {
          const sub = readCommandSub(stripped, i);
          nested.push(sub.body);
          current += stripped.slice(i, sub.end);
          i = sub.end;
        } else if (stripped[i] === "`") {
          const sub = readBacktickSub(stripped, i);
          nested.push(sub.body);
          current += stripped.slice(i, sub.end);
          i = sub.end;
        } else {
          current += stripped[i];
          i += 1;
        }
      }
      if (i < len) i += 1;
      continue;
    }

    if (ch === "$" && stripped[i + 1] === "(" && stripped[i + 2] !== "(") {
      inWord = true;
      const sub = readCommandSub(stripped, i);
      nested.push(sub.body);
      current += stripped.slice(i, sub.end);
      i = sub.end;
      continue;
    }

    if (ch === "`") {
      inWord = true;
      const sub = readBacktickSub(stripped, i);
      nested.push(sub.body);
      current += stripped.slice(i, sub.end);
      i = sub.end;
      continue;
    }

    inWord = true;
    current += ch;
    i += 1;
  }

  flushCommand();
  return { commands, nested };
}

function readCommandSub(src, start) {
  let i = start + 2;
  let depth = 1;
  let quote = null;
  while (i < src.length && depth > 0) {
    const c = src[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      i += 1;
      continue;
    }
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "(") {
      depth += 1;
    } else if (c === ")") {
      depth -= 1;
      if (depth === 0) return { body: src.slice(start + 2, i), end: i + 1 };
    }
    i += 1;
  }
  return { body: src.slice(start + 2), end: src.length };
}

function readBacktickSub(src, start) {
  let i = start + 1;
  let body = "";
  while (i < src.length && src[i] !== "`") {
    if (src[i] === "\\" && i + 1 < src.length && (src[i + 1] === "`" || src[i + 1] === "\\" || src[i + 1] === "$")) {
      body += src[i + 1];
      i += 2;
    } else {
      body += src[i];
      i += 1;
    }
  }
  return { body, end: i < src.length ? i + 1 : src.length };
}

function stripHeredocs(source, nested) {
  return source.replace(
    /^([^\n]*?)<<(-?)[ \t]*(['"]?)([A-Za-z_][\w-]*)\3([^\n]*)\n([\s\S]*?)^\t*\4[ \t]*$/gm,
    (_match, before, _dash, _quote, _marker, after, body) => {
      const header = `${before} ${after}`.trim();
      const firstWord = executable(header.split(/[;&|(\n]/).pop()?.trim().split(/\s+/)[0] || "");
      if (/^(?:ba|z|da|k|a)?sh$/.test(firstWord)) nested.push(body);
      return `${before} ${after}`;
    },
  );
}

const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "time", "exec", "command", "builtin", "noglob", "nohup"]);
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
const SUDO_VALUE_FLAGS = new Set(["-u", "--user", "-g", "--group", "-C", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U"]);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "--kill-after", "-s", "--signal"]);
const XARGS_VALUE_FLAGS = new Set(["-n", "--max-args", "-P", "--max-procs", "-I", "-J", "-L", "--max-lines", "-d", "--delimiter", "-s", "--max-chars", "-E", "-a", "--arg-file"]);
const STDBUF_VALUE_FLAGS = new Set(["-i", "--input", "-o", "--output", "-e", "--error"]);

// Peel leading VAR=val assignments, shell keywords, and command wrappers (`env`, `sudo`,
// `timeout`, `nice`, `stdbuf`, `xargs`, `npx`, `bunx`, `uvx`).
function unwrapCommand(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (!w) { i += 1; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i += 1; continue; }
    const base = executable(w);
    if (SHELL_KEYWORDS.has(base)) {
      i += 1;
      if (base === "command" && (words[i] === "-p" || words[i] === "--")) i += 1;
      continue;
    }
    if (base === "env") {
      i += 1;
      while (i < words.length) {
        const a = words[i];
        if (a === "--") { i += 1; break; }
        if (ENV_VALUE_FLAGS.has(a)) { i += 2; continue; }
        if (a.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { i += 1; continue; }
        break;
      }
      continue;
    }
    if (base === "sudo") {
      i += 1;
      while (i < words.length) {
        const a = words[i];
        if (a === "--") { i += 1; break; }
        if (SUDO_VALUE_FLAGS.has(a)) { i += 2; continue; }
        if (a.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { i += 1; continue; }
        break;
      }
      continue;
    }
    if (base === "timeout") {
      i += 1;
      while (i < words.length && words[i].startsWith("-")) {
        const a = words[i];
        if (a === "--") { i += 1; break; }
        i += TIMEOUT_VALUE_FLAGS.has(a) ? 2 : 1;
      }
      if (i < words.length) i += 1; // duration argument
      continue;
    }
    if (base === "nice") {
      i += 1;
      if (words[i] === "-n" || words[i] === "--adjustment") i += 2;
      else if (words[i] && (/^-\d+$/.test(words[i]) || words[i].startsWith("--adjustment="))) i += 1;
      continue;
    }
    if (base === "stdbuf") {
      i += 1;
      while (i < words.length && words[i].startsWith("-")) {
        const a = words[i];
        if (a === "--") { i += 1; break; }
        i += STDBUF_VALUE_FLAGS.has(a) ? 2 : 1;
      }
      continue;
    }
    if (base === "xargs") {
      i += 1;
      while (i < words.length && words[i].startsWith("-")) {
        const a = words[i];
        if (a === "--") { i += 1; break; }
        i += XARGS_VALUE_FLAGS.has(a) ? 2 : 1;
      }
      continue;
    }
    if (base === "npx" || base === "bunx" || base === "uvx") {
      i += 1;
      while (i < words.length && words[i].startsWith("-")) {
        const a = words[i];
        if (a === "--") { i += 1; break; }
        i += (a === "-p" || a === "--package" || a === "--from" || a === "--with") ? 2 : 1;
      }
      continue;
    }
    break;
  }
  return words.slice(i);
}

const deny = (rule, category, reason) => ({ decision: "deny", rule, category, reason });

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--exec-path", "--config-env",
]);

function isWholeTreePathspec(token) {
  if (!token) return false;
  return token === "."
    || token === ":/"
    || token === ":(top)"
    || token === ":(top)."
    || token === ":(top)/"
    || /^\.\/+$/.test(token)
    || /^\.\/(?:\.\/)*\.?$/.test(token);
}

function checkGit(args) {
  // Skip global git flags before the subcommand.
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === "--") { i += 1; break; }
    if (GIT_GLOBAL_VALUE_FLAGS.has(a)) { i += 2; continue; }
    if (a.startsWith("-")) { i += 1; continue; }
    break;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub) return null;

  if (sub === "reset") {
    for (const a of rest) {
      if (a === "--") break;
      if (a === "--hard") {
        return deny(
          "git-reset-hard",
          "git-uncommitted",
          "Blocked: `git reset --hard` destroys uncommitted work and is denied for delegated tasks. Keep uncommitted changes, revert a single file instead, or ask your manager.",
        );
      }
    }
    return null;
  }

  if (sub === "checkout") {
    const VALUE_FLAGS = new Set(["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file", "-U", "--unified", "--inter-hunk-context"]);
    const dashDash = rest.indexOf("--");
    const before = dashDash >= 0 ? rest.slice(0, dashDash) : rest;
    const after = dashDash >= 0 ? rest.slice(dashDash + 1) : [];
    const positional = [];
    for (let j = 0; j < before.length; j += 1) {
      const a = before[j];
      if (VALUE_FLAGS.has(a)) { j += 1; continue; }
      if (a === "--force" || (a.startsWith("-") && !a.startsWith("--") && /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a))) {
        return deny(
          "git-checkout-tree",
          "git-uncommitted",
          "Blocked: `git checkout --force` / `-f` destroys uncommitted work and is denied for delegated tasks. Keep uncommitted changes or ask your manager.",
        );
      }
      if (a.startsWith("-")) continue;
      positional.push(a);
    }
    const pathspecs = dashDash >= 0 ? after : positional;
    if (pathspecs.some(isWholeTreePathspec)) {
      return deny(
        "git-checkout-tree",
        "git-uncommitted",
        "Blocked: `git checkout -- .` (whole-tree checkout) destroys uncommitted work and is denied for delegated tasks. Revert only a specific file if needed, or ask your manager.",
      );
    }
    return null;
  }

  if (sub === "restore") {
    const VALUE_FLAGS = new Set(["-s", "--source", "--conflict", "--pathspec-from-file"]);
    const dashDash = rest.indexOf("--");
    const before = dashDash >= 0 ? rest.slice(0, dashDash) : rest;
    const after = dashDash >= 0 ? rest.slice(dashDash + 1) : [];
    let hasStaged = false;
    let hasWorktree = false;
    const positional = [];
    for (let j = 0; j < before.length; j += 1) {
      const a = before[j];
      if (VALUE_FLAGS.has(a)) { j += 1; continue; }
      if (a === "--staged") { hasStaged = true; continue; }
      if (a === "--worktree") { hasWorktree = true; continue; }
      if (a.startsWith("-") && !a.startsWith("--")) {
        if (a.includes("S")) hasStaged = true;
        if (a.includes("W")) hasWorktree = true;
        continue;
      }
      if (a.startsWith("--")) continue;
      positional.push(a);
    }
    const touchesWorktree = !hasStaged || hasWorktree;
    const pathspecs = dashDash >= 0 ? after : positional;
    if (touchesWorktree && pathspecs.some(isWholeTreePathspec)) {
      return deny(
        "git-restore-tree",
        "git-uncommitted",
        "Blocked: `git restore` of the whole working tree destroys uncommitted work and is denied for delegated tasks. Restore a specific file or use `--staged` to unstage, or ask your manager.",
      );
    }
    return null;
  }

  if (sub === "clean") {
    let hasForce = false;
    let hasDryRun = false;
    for (let j = 0; j < rest.length; j += 1) {
      const a = rest[j];
      if (a === "--") break;
      if (a === "-e" || a === "--exclude") { j += 1; continue; }
      if (a === "--force") { hasForce = true; continue; }
      if (a === "--dry-run") { hasDryRun = true; continue; }
      if (a.startsWith("-") && !a.startsWith("--")) {
        if (a.includes("f")) hasForce = true;
        if (a.includes("n")) hasDryRun = true;
      }
    }
    if (hasForce && !hasDryRun) {
      return deny(
        "git-clean-force",
        "git-uncommitted",
        "Blocked: `git clean -f` deletes untracked files permanently and is denied for delegated tasks. Use `git clean -n` to preview, remove one specific file you created, or ask your manager.",
      );
    }
    return null;
  }

  if (sub === "stash") {
    const action = rest.find((a) => !a.startsWith("-"));
    if (action === "drop") {
      return deny(
        "git-stash-drop",
        "git-uncommitted",
        "Blocked: `git stash drop` permanently discards stashed work and is denied for delegated tasks. Keep stashes or ask your manager.",
      );
    }
    if (action === "clear") {
      return deny(
        "git-stash-clear",
        "git-uncommitted",
        "Blocked: `git stash clear` permanently discards all stashed work and is denied for delegated tasks. Keep stashes or ask your manager.",
      );
    }
    return null;
  }

  if (sub === "push") {
    const VALUE_FLAGS = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"]);
    let afterDashDash = false;
    const positional = [];
    for (let j = 0; j < rest.length; j += 1) {
      const a = rest[j];
      if (!afterDashDash && a === "--") { afterDashDash = true; continue; }
      if (!afterDashDash) {
        if (VALUE_FLAGS.has(a)) { j += 1; continue; }
        if (
          a === "--force"
          || a === "--force-with-lease"
          || a.startsWith("--force-with-lease=")
          || (a.startsWith("-") && !a.startsWith("--") && /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a))
        ) {
          return deny(
            "git-force-push",
            "git-force-push",
            "Blocked: force pushing (`git push --force` / `-f`) rewrites remote history and is denied for delegated tasks. Push without `--force` or ask your manager.",
          );
        }
        if (a.startsWith("-")) continue;
      }
      positional.push(a);
    }
    // Any refspec starting with `+` forces the push (e.g., `git push origin +main`).
    if (positional.some((arg) => arg.startsWith("+"))) {
      return deny(
        "git-force-push",
        "git-force-push",
        "Blocked: force pushing with a `+` refspec (`git push ... +branch`) rewrites remote history and is denied for delegated tasks. Push without `+` or ask your manager.",
      );
    }
    return null;
  }

  return null;
}

const PUBLISH_MSG = (cmd) =>
  `Blocked: \`${cmd}\` publishes a package or image, which cannot be undone and is denied for delegated tasks. Ask your manager to publish.`;

function firstSubcommand(args, valueFlags = new Set()) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--") return { sub: args[i + 1] || null, rest: args.slice(i + 2) };
    if (valueFlags.has(a)) { i += 1; continue; }
    if (a.startsWith("-")) continue;
    return { sub: a, rest: args.slice(i + 1) };
  }
  return { sub: null, rest: [] };
}

function checkPackagePublish(tool, args) {
  if (tool === "npm") {
    const { sub } = firstSubcommand(args, new Set(["-C", "--prefix", "-w", "--workspace", "--userconfig", "--registry"]));
    if (sub === "publish") return deny("package-publish", "package-publish", PUBLISH_MSG("npm publish"));
  }
  if (tool === "pnpm") {
    const { sub } = firstSubcommand(args, new Set(["-C", "--dir", "-F", "--filter", "--workspace-concurrency"]));
    if (sub === "publish") return deny("package-publish", "package-publish", PUBLISH_MSG("pnpm publish"));
  }
  if (tool === "yarn") {
    const { sub, rest } = firstSubcommand(args, new Set(["--cwd"]));
    if (sub === "publish") return deny("package-publish", "package-publish", PUBLISH_MSG("yarn publish"));
    if (sub === "npm" && firstSubcommand(rest).sub === "publish") {
      return deny("package-publish", "package-publish", PUBLISH_MSG("yarn npm publish"));
    }
  }
  if (tool === "bun") {
    const { sub } = firstSubcommand(args, new Set(["--cwd", "-c", "--config"]));
    if (sub === "publish") return deny("package-publish", "package-publish", PUBLISH_MSG("bun publish"));
  }
  if (tool === "cargo") {
    // Skip optional +toolchain (e.g. `cargo +nightly publish`) and global flags.
    const filtered = args[0]?.startsWith("+") ? args.slice(1) : args;
    const { sub } = firstSubcommand(filtered, new Set(["-C", "--manifest-path", "--color", "--config", "-Z"]));
    if (sub === "publish") return deny("package-publish", "package-publish", PUBLISH_MSG("cargo publish"));
  }
  if (tool === "twine") {
    const { sub } = firstSubcommand(args);
    if (sub === "upload") return deny("package-publish", "package-publish", PUBLISH_MSG("twine upload"));
  }
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(tool)) {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "-m" && args[i + 1]) {
        const mod = args[i + 1];
        const next = firstSubcommand(args.slice(i + 2)).sub;
        if (mod === "twine" && next === "upload") {
          return deny("package-publish", "package-publish", PUBLISH_MSG(`${tool} -m twine upload`));
        }
        if ((mod === "flit" || mod === "poetry" || mod === "hatch") && next === "publish") {
          return deny("package-publish", "package-publish", PUBLISH_MSG(`${tool} -m ${mod} publish`));
        }
        break;
      }
      if (!args[i].startsWith("-")) break;
    }
  }
  if (tool === "uv") {
    const { sub } = firstSubcommand(args, new Set(["--directory", "--project", "--cache-dir", "--config-file"]));
    if (sub === "publish") return deny("package-publish", "package-publish", PUBLISH_MSG("uv publish"));
  }
  if (tool === "poetry" || tool === "flit" || tool === "hatch") {
    const { sub } = firstSubcommand(args, new Set(["-C", "--directory", "-P", "--project"]));
    if (sub === "publish") return deny("package-publish", "package-publish", PUBLISH_MSG(`${tool} publish`));
  }
  if (tool === "gem") {
    const { sub } = firstSubcommand(args);
    if (sub === "push") return deny("package-publish", "package-publish", PUBLISH_MSG("gem push"));
  }
  if (tool === "dotnet") {
    const { sub, rest } = firstSubcommand(args);
    if (sub === "nuget" && firstSubcommand(rest).sub === "push") {
      return deny("package-publish", "package-publish", PUBLISH_MSG("dotnet nuget push"));
    }
  }
  if (tool === "docker" || tool === "podman") {
    const { sub, rest } = firstSubcommand(args, new Set(["-H", "--host", "--context", "--config", "-l", "--log-level"]));
    if (sub === "push") return deny("package-publish", "package-publish", PUBLISH_MSG(`${tool} push`));
    if ((sub === "image" || sub === "manifest") && firstSubcommand(rest).sub === "push") {
      return deny("package-publish", "package-publish", PUBLISH_MSG(`${tool} ${sub} push`));
    }
  }
  if (tool === "helm") {
    const { sub } = firstSubcommand(args, new Set(["-n", "--namespace", "--kube-context", "--kubeconfig"]));
    if (sub === "push") return deny("package-publish", "package-publish", PUBLISH_MSG("helm push"));
  }
  return null;
}

const GH_API_VALUE_FLAGS = new Set([
  "-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field",
  "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview",
]);

function isAdminMergeFlag(args) {
  let admin = false;
  for (const a of args) {
    if (a === "--") break;
    if (a === "--admin") { admin = true; continue; }
    if (a.startsWith("--admin=")) {
      const val = a.slice("--admin=".length).toLowerCase();
      admin = !["false", "f", "0"].includes(val);
    }
  }
  return admin;
}

function checkGh(args, { allowMerge = false } = {}) {
  const { sub, rest } = firstSubcommand(args, new Set(["-R", "--repo"]));
  if (!sub) return null;

  if (sub === "pr") {
    const { sub: action, rest: prRest } = firstSubcommand(rest, new Set(["-R", "--repo"]));
    if (action === "merge") {
      if (isAdminMergeFlag(prRest)) {
        return deny(
          "gh-pr-merge-admin",
          "pr-merge",
          "Blocked: `gh pr merge --admin` bypasses branch protections and is denied for delegated tasks even with `--allow-merge`. Ask your manager to merge it.",
        );
      }
      if (!allowMerge) {
        return deny(
          "gh-pr-merge",
          "pr-merge",
          "Blocked: `gh pr merge` is denied by default for delegated tasks. Ask your manager to merge the pull request, or have the manager start this task with `--allow-merge` (or `\"allowMerge\": true` in the plan).",
        );
      }
    }
    return null;
  }

  if (sub === "api" && !allowMerge) {
    let endpoint = null;
    const fields = [];
    for (let i = 0; i < rest.length; i += 1) {
      const a = rest[i];
      if (a === "--") {
        if (!endpoint && rest[i + 1]) endpoint = rest[i + 1];
        break;
      }
      if (GH_API_VALUE_FLAGS.has(a)) {
        const val = rest[i + 1] || "";
        if (a === "-f" || a === "-F" || a === "--field" || a === "--raw-field") fields.push(val);
        i += 1;
        continue;
      }
      if (a.startsWith("--field=") || a.startsWith("--raw-field=")) {
        fields.push(a.slice(a.indexOf("=") + 1));
        continue;
      }
      if (/^-[fF].+/.test(a)) {
        fields.push(a.slice(2));
        continue;
      }
      if (a.startsWith("-")) continue;
      if (!endpoint) endpoint = a;
    }
    if (endpoint) {
      const cleanPath = endpoint.replace(/^https?:\/\/[^/]+/i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
      if (/(?:^|\/)(?:pulls\/[^/]+\/merge|merges)$/.test(cleanPath) || /(?:^|\/)merge$/.test(cleanPath)) {
        return deny(
          "gh-api-merge",
          "pr-merge",
          "Blocked: merging via `gh api` is denied by default for delegated tasks. Ask your manager to merge the pull request, or have the manager start this task with `--allow-merge` (or `\"allowMerge\": true` in the plan).",
        );
      }
      if (cleanPath === "graphql" || cleanPath.endsWith("/graphql")) {
        const combined = fields.join("\n");
        if (/\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/i.test(combined)) {
          return deny(
            "gh-api-merge",
            "pr-merge",
            "Blocked: GraphQL pull request merge via `gh api graphql` is denied by default for delegated tasks. Ask your manager to merge the pull request, or have the manager start this task with `--allow-merge` (or `\"allowMerge\": true` in the plan).",
          );
        }
      }
    }
  }

  return null;
}

const SECRET_READ_REASON = (what) =>
  `Blocked: reading secret file \`${what}\` is denied for this repository (\`"denyEnv": true\` in the recipe or plan). Use a non-secret test fixture instead, or ask your manager.`;

const DIRECT_READ_TOOLS = new Set([
  "cat", "head", "tail", "less", "more", "bat", "nl", "tac", "rev", "cut", "sort", "uniq",
  "tr", "wc", "strings", "xxd", "hexdump", "od", "base64", "cp", "mv", "scp", "rsync",
  "tee", "jq", "yq", "source", ".", "dotenv", "openssl",
]);
const PATTERN_FIRST_READ_TOOLS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "sed", "awk", "gawk", "mawk"]);

function checkSecretReadCommand(tool, args, inputRedirects) {
  for (const target of inputRedirects) {
    if (isSecretFilePath(target)) {
      return deny("secret-file-read", "secret-read", SECRET_READ_REASON(target));
    }
  }
  if (tool === "source" || tool === ".") {
    const file = args.find((a) => !a.startsWith("-"));
    if (file && isSecretFilePath(file)) {
      return deny("secret-file-read", "secret-read", SECRET_READ_REASON(file));
    }
    return null;
  }
  if (tool === "curl") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (/^@.+/.test(a) && isSecretFilePath(a.slice(1))) {
        return deny("secret-file-read", "secret-read", SECRET_READ_REASON(a.slice(1)));
      }
      if (/^--(?:data|data-binary|data-raw|data-urlencode|form|config|netrc-file)=@?(.+)/.test(a)) {
        const val = a.slice(a.indexOf("=") + 1).replace(/^@/, "");
        if (isSecretFilePath(val)) return deny("secret-file-read", "secret-read", SECRET_READ_REASON(val));
      }
      if ((a === "-d" || a === "--data" || a === "--data-binary" || a === "-F" || a === "--form" || a === "-K" || a === "--config" || a === "--netrc-file") && args[i + 1]) {
        const val = args[i + 1].replace(/^@/, "");
        if (isSecretFilePath(val)) return deny("secret-file-read", "secret-read", SECRET_READ_REASON(val));
        i += 1;
      }
    }
    return null;
  }
  if (DIRECT_READ_TOOLS.has(tool)) {
    const VALUE_FLAGS = new Set(["-n", "-c", "-d", "-f", "-k", "-t", "-b", "-o", "-in", "-inkey", "-key", "-cert"]);
    let afterDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (!afterDash && a === "--") { afterDash = true; continue; }
      if (!afterDash && VALUE_FLAGS.has(a)) {
        // openssl `-in .env` / `-inkey server.key` passes the secret path as the flag's value.
        if ((a === "-in" || a === "-inkey" || a === "-key" || a === "-cert") && args[i + 1] && isSecretFilePath(args[i + 1])) {
          return deny("secret-file-read", "secret-read", SECRET_READ_REASON(args[i + 1]));
        }
        i += 1;
        continue;
      }
      if (!afterDash && a.startsWith("-")) continue;
      if (isSecretFilePath(a)) {
        return deny("secret-file-read", "secret-read", SECRET_READ_REASON(a));
      }
    }
    return null;
  }
  if (PATTERN_FIRST_READ_TOOLS.has(tool)) {
    let hasExplicitPattern = false;
    let afterDash = false;
    const positional = [];
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (!afterDash && a === "--") { afterDash = true; continue; }
      if (!afterDash) {
        if (a === "-e" || a === "--regexp" || a === "--expression") {
          hasExplicitPattern = true;
          i += 1;
          continue;
        }
        if (a === "-f" || a === "--file") {
          hasExplicitPattern = true;
          if (args[i + 1] && isSecretFilePath(args[i + 1])) {
            return deny("secret-file-read", "secret-read", SECRET_READ_REASON(args[i + 1]));
          }
          i += 1;
          continue;
        }
        if (a === "-A" || a === "-B" || a === "-C" || a === "-m" || a === "-g" || a === "--glob" || a === "-t" || a === "--type" || a === "-F" || a === "-v") {
          i += 1;
          continue;
        }
        if (a.startsWith("-")) continue;
      }
      positional.push(a);
    }
    // Without -e/-f, the first positional argument is the search pattern or sed/awk script, not a file.
    const fileArgs = hasExplicitPattern ? positional : positional.slice(1);
    for (const f of fileArgs) {
      if (isSecretFilePath(f)) return deny("secret-file-read", "secret-read", SECRET_READ_REASON(f));
    }
    return null;
  }
  if (/^(?:node|bun|deno|python(?:\d+(?:\.\d+)*)?|ruby|perl)$/.test(tool)) {
    const inlineIdx = args.findIndex((a) => a === "-e" || a === "-c" || a === "--eval");
    const code = inlineIdx >= 0 ? args[inlineIdx + 1] : null;
    if (typeof code === "string") {
      // Match string literals pointing to a secret file inside inline interpreter snippets.
      for (const m of code.matchAll(/(['"`])([^'"`\r\n]{1,200})\1/g)) {
        if (isSecretFilePath(m[2])) {
          return deny("secret-file-read", "secret-read", SECRET_READ_REASON(m[2]));
        }
      }
    }
  }
  return null;
}

function checkSimpleCommand(words, inputRedirects, options, depth) {
  const unwrapped = unwrapCommand(words);
  const [program, ...args] = unwrapped;
  if (!program) {
    if (options.denyEnv && inputRedirects.length) {
      for (const target of inputRedirects) {
        if (isSecretFilePath(target)) return deny("secret-file-read", "secret-read", SECRET_READ_REASON(target));
      }
    }
    return null;
  }
  const tool = executable(program);

  // Nested shell invocations: `sh -c '...'`, `bash -lc '...'`, `eval '...'`, `uv run <cmd>`.
  if (/^(?:ba|z|da|k|a)?sh$/.test(tool)) {
    const cIdx = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    if (cIdx >= 0 && typeof args[cIdx + 1] === "string" && depth < MAX_PARSE_DEPTH) {
      const sub = checkCommandString(args[cIdx + 1], options, depth + 1);
      if (sub.decision === "deny") return sub;
    }
  }
  if (tool === "eval" && args.length && depth < MAX_PARSE_DEPTH) {
    const sub = checkCommandString(args.join(" "), options, depth + 1);
    if (sub.decision === "deny") return sub;
  }
  if (tool === "uv" && firstSubcommand(args, new Set(["--directory", "--project", "--cache-dir", "--config-file"])).sub === "run") {
    const { rest } = firstSubcommand(args, new Set(["--directory", "--project", "--cache-dir", "--config-file"]));
    let idx = 0;
    while (idx < rest.length && rest[idx].startsWith("-")) {
      const a = rest[idx];
      if (a === "--") { idx += 1; break; }
      idx += (a === "--with" || a === "--python" || a === "-p" || a === "--directory" || a === "--env-file") ? 2 : 1;
    }
    if (idx < rest.length && depth < MAX_PARSE_DEPTH) {
      const sub = checkSimpleCommand(rest.slice(idx), [], options, depth + 1);
      if (sub) return sub;
    }
  }

  if (tool === "git") {
    const res = checkGit(args);
    if (res) return res;
  }
  if (tool === "gh") {
    const res = checkGh(args, options);
    if (res) return res;
  }
  const pub = checkPackagePublish(tool, args);
  if (pub) return pub;

  if (options.denyEnv) {
    const secret = checkSecretReadCommand(tool, args, inputRedirects);
    if (secret) return secret;
  }

  return null;
}

function checkCommandString(command, options, depth) {
  const { commands, nested } = parseShellCommands(command);
  for (const { words, inputRedirects } of commands) {
    const refused = checkSimpleCommand(words, inputRedirects, options, depth);
    if (refused) return refused;
  }
  if (depth < MAX_PARSE_DEPTH) {
    for (const sub of nested) {
      const refused = checkCommandString(sub, options, depth + 1);
      if (refused.decision === "deny") return refused;
    }
  }
  return { decision: "allow" };
}

// Public pure decision function for shell commands (string or argv array).
// `options`: `{ allowMerge?: boolean, denyEnv?: boolean }`.
export function checkCommand(command, options = {}) {
  const opts = { allowMerge: Boolean(options.allowMerge), denyEnv: Boolean(options.denyEnv) };
  if (Array.isArray(command)) {
    if (!command.every((w) => typeof w === "string")) return { decision: "allow" };
    const refused = checkSimpleCommand(command, [], opts, 0);
    return refused || { decision: "allow" };
  }
  if (typeof command !== "string" || !command.trim()) return { decision: "allow" };
  return checkCommandString(command, opts, 0);
}

// Public pure decision function for file-read tools (`Read`, `read_file`, `view_file`).
export function checkFileRead(filePath, options = {}) {
  if (!options.denyEnv) return { decision: "allow" };
  if (typeof filePath === "string" && isSecretFilePath(filePath)) {
    return deny("secret-file-read", "secret-read", SECRET_READ_REASON(filePath));
  }
  return { decision: "allow" };
}

// Evaluate a raw PreToolUse / beforeShellExecution hook JSON payload.
// Main sessions (no AGENT_ORCH_TASK) are always allowed.
export function evaluateHookPayload(payload, env = process.env) {
  if (!env?.AGENT_ORCH_TASK) return { decision: "allow" };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { decision: "allow" };

  const options = {
    allowMerge: env.AGENT_ORCH_ALLOW_MERGE === "1",
    denyEnv: env.AGENT_ORCH_DENY_ENV === "1",
  };

  // Legacy beforeShellExecution / preToolUse events.
  if (payload.hook_event_name === "beforeShellExecution") {
    return { ...checkCommand(payload.command, options), format: "legacy" };
  }
  if (payload.hook_event_name === "preToolUse") {
    if (payload.tool_name === "Bash") {
      return { ...checkCommand(payload.tool_input?.command ?? payload.tool_input?.cmd, options), format: "legacy" };
    }
    if (payload.tool_name === "Read") {
      return { ...checkFileRead(payload.tool_input?.file_path ?? payload.tool_input?.path, options), format: "legacy" };
    }
    return { decision: "allow", format: "legacy" };
  }

  // Antigravity camelCase PreToolUse event: { hookEventName: "PreToolUse", toolCall: { name, args } }.
  if (payload.hookEventName === "PreToolUse" && payload.toolCall && typeof payload.toolCall === "object") {
    const { name, args } = payload.toolCall;
    if (name === "run_command" || name === "Bash") {
      const cmd = args?.CommandLine ?? args?.command ?? args?.cmd;
      return { ...checkCommand(cmd, options), format: "agy" };
    }
    if (name === "read_file" || name === "view_file" || name === "Read") {
      const file = args?.Path ?? args?.AbsolutePath ?? args?.path ?? args?.file_path;
      return { ...checkFileRead(file, options), format: "agy" };
    }
    return { decision: "allow", format: "agy" };
  }

  // Claude Code & Codex PreToolUse event: { hook_event_name: "PreToolUse", tool_name, tool_input }.
  const tool = payload.tool_name;
  const input = payload.tool_input;
  if (tool === "Bash") {
    return { ...checkCommand(input?.command ?? input?.cmd, options), format: "exit2" };
  }
  if (tool === "Read") {
    return { ...checkFileRead(input?.file_path ?? input?.path, options), format: "exit2" };
  }
  return { decision: "allow", format: "exit2" };
}
