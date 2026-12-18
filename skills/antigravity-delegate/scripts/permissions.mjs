import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

// agy anchors each regex to ONE whole shell word, then prefix-matches that list.
// A glob before a flag can span several words. Enumerate positions, then fail
// closed on longer commands with the same literal prefix. Never widen an allow.
const WORD_LIMIT = 16;
function commands(glob, deny) {
  if (glob === "*") return ["command(*)"];
  // Deny templates may constrain one argv position without creating a
  // variable-length slot or a catch-all rule above WORD_LIMIT.
  const literal = deny ? glob.replaceAll(/<arg>|<operand>/g, "_") : glob;
  if (!/^[\w./:=@+*, -]+$/.test(literal) || glob.startsWith("regex:")) return null;
  const words = glob.split(/ +/);
  if (literal === glob && !glob.includes("*")) return [`command(${words.join(" ")})`];
  const slots = [];
  const tokens = words.map((word, i) => {
    if (word.startsWith("*") && (word !== "*" || i < words.length - 1)) slots.push(i);
    // An attached value must be nonempty. Otherwise -e<arg> also
    // matches bare -e, whose value is the following word.
    return word.replace(/[.+]/g, "[$&]").replaceAll("*", ".*")
      .replaceAll("<arg>", word === "<arg>" ? ".*" : ".+").replaceAll("<operand>", "[^-].*");
  });
  // Support a variable run of words before a token or a final suffix glob.
  // Other embedded stars could cross word boundaries we would never check.
  if (words.some((word, i) => !/^\*?[^*]*$/.test(i === words.length - 1 ? word.replace(/\*$/, "") : word))) return null;
  if (slots.length > 2 || (slots.length && (!deny || words.length > WORD_LIMIT))) return null;
  const rules = [];
  const emit = (parts) => rules.push(`command(regex:${parts.join(" ")})`);
  function expand(parts, slot) {
    if (slot < 0) return emit(parts);
    for (let n = 0; n <= WORD_LIMIT - parts.length; n++) {
      const copy = parts.slice();
      copy.splice(slots[slot], 0, ...Array(n).fill(".*"));
      expand(copy, slot - 1);
    }
  }
  expand(tokens, slots.length - 1);
  if (slots.length) emit([...tokens.slice(0, slots[0]), ...Array(WORD_LIMIT + 1 - slots[0]).fill(".*")]);
  return rules;
}

const DENY_PREFIX_EXPANSIONS = {
  ".credentials*": { prefix: ".credentials", defaults: [".credentials", ".credentials.json"] },
  ".env*": {
    prefix: ".env",
    defaults: [
      ".env", ".env.local", ".env.development", ".env.development.local",
      ".env.test", ".env.test.local", ".env.staging", ".env.production", ".env.production.local",
      ".envrc",
    ],
  },
};

function files(target, cwd, deny) {
  if (["*", "**", "**/*"].includes(target)) return ["*"];
  if (/[?\[\]()]/.test(target)) return null;
  const absolute = path.resolve(cwd, target.replace(/^~\//, homedir() + "/").replace(/\/\*\*(?:\/\*)?$/, "/"));
  if (!absolute.includes("*")) return [absolute];
  // File rules take a directory or literal name. Protect known credential and secret
  // names even before creation, without hiding other files in the directory.
  const parent = path.dirname(absolute);
  const spec = DENY_PREFIX_EXPANSIONS[path.basename(absolute)];
  if (!deny || !spec || parent.includes("*")) return null;
  let names = [];
  try { names = fs.readdirSync(parent); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return [...new Set([...spec.defaults, ...names.filter((name) => name.startsWith(spec.prefix))])]
    .map((name) => path.join(parent, name));
}

export function translateRule(rule, cwd, deny) {
  if (rule === "execute_url(*)") return [rule];
  const match = /^(Shell|Read|Write|WebFetch|Mcp)\(([^\r\n\0]+)\)$/.exec(rule);
  if (match?.[0] !== rule || !match[2].trim()) {
    throw new Error("requires a permission rule: Shell(...), Read(...), Write(...), WebFetch(...), Mcp(...) or execute_url(*)");
  }
  const [, type, target] = match;
  let rules;
  if (type === "Shell") rules = commands(target.trim(), deny);
  if (type === "Read" || type === "Write") {
    const action = type === "Read" ? "read_file" : "write_file";
    rules = files(target, cwd, deny)?.map((file) => `${action}(${file})`);
  }
  if (type === "WebFetch") {
    if (/^(?:\*|[\w.-]+(?::\d+)?)$/.test(target)) rules = [`read_url(${target})`];
    else if (/^\*\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(target)) rules = [`read_url(${target.slice(2)})`];
  }
  if (type === "Mcp") {
    const name = target.replace(":", "/");
    if (name === "*" || name === "*/*") rules = ["mcp(*)"];
    else if (/^[\w.-]+\/(?:\*|[\w.-]+)$/.test(name)) rules = [`mcp(${name})`];
  }
  if (!rules) throw new Error(`cannot translate ${type} rule`);
  return rules;
}

function savedPermissions() {
  const file = path.join(homedir(), ".gemini", "antigravity-cli", "settings.json");
  try {
    if (!fs.statSync(file).isFile()) throw new Error();
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    const { permissions = {} } = config;
    for (const obj of [config, permissions]) {
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error();
    }
    for (const key of ["allow", "deny", "ask"]) {
      const rules = permissions[key];
      if (rules !== undefined && (!Array.isArray(rules) || rules.some((r) => typeof r !== "string"))) throw new Error();
    }
    return permissions;
  } catch (error) {
    if (error.code === "ENOENT" && !fs.lstatSync(file, { throwIfNoEntry: false })) return {};
    // JSON syntax errors can contain private values.
    throw new Error(`could not read or parse Antigravity permissions at ${file}`);
  }
}

function resolvedPath(file) {
  let parent = file;
  while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  return path.resolve(fs.realpathSync(parent), path.relative(parent, file));
}

export function checkWriteAllows(opts, root) {
  const denied = opts.deny.filter((rule) => rule.startsWith("write_file(")).map((rule) => rule.slice(11, -1));
  if (opts.noEdit && root) denied.push(root);
  for (const rule of opts.allow) {
    if (!rule.startsWith("write_file(")) continue;
    const target = rule.slice(11, -1);
    if (opts.readOnly || denied.some((file) => {
      if (file === "*" || target === "*") return true;
      const a = resolvedPath(file);
      const b = resolvedPath(target);
      return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep) ||
        a === path.parse(b).root || b === path.parse(a).root;
    })) throw new Error("write restrictions forbid Write allow rules overlapping a protected path");
  }
}

export function settings(opts, root, { hookDir = null } = {}) {
  const saved = savedPermissions();
  const sandbox = opts.sandbox === "enabled";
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
  checkWriteAllows(opts, root);
  const deny = new Set([...(saved.deny || []), ...opts.deny]);
  const allow = new Set([...(opts.untrusted ? [] : (saved.allow || [])), ...opts.allow]);
  if (!sandbox) {
    try {
      const { server, tools } = process.env.AGENT_ORCH_FIRECRAWL !== undefined
        ? JSON.parse(process.env.AGENT_ORCH_FIRECRAWL)
        : JSON.parse(fs.readFileSync(new URL("../../agent-orchestrator/policy.json", import.meta.url), "utf8")).firecrawl;
      if (server && /^[\w-]+$/.test(server)) {
        for (const tool of tools) if (/^[\w-]+$/.test(tool)) allow.add(`mcp(${server}/${tool})`);
      }
    } catch {
      // Standalone installations may have no orchestrator policy.
    }
  }
  if (!opts.allow.includes("execute_url(*)")) deny.add("execute_url(*)");
  if (opts.readOnly) deny.add("write_file(*)");
  if (opts.noEdit && root) deny.add(`write_file(${root})`);
  if (hookDir) {
    const targets = new Set([hookDir]);
    try { targets.add(fs.realpathSync(hookDir)); } catch {}
    for (const target of targets) {
      deny.add(`write_file(${target})`);
      const esc = target.replace(/[*+?^${}()|[\]\\]/g, "\\$&").replaceAll(".", "[.]");
      for (const rule of [
        `command(regex:rm ${esc}(?:/.*)?)`,
        `command(regex:rm -.+ ${esc}(?:/.*)?)`,
        `command(regex:mv ${esc}(?:/.*)?)`,
        `command(regex:mv -.+ ${esc}(?:/.*)?)`,
        `command(regex:tee ${esc}/.*)`,
        `command(regex:tee -a ${esc}/.*)`,
      ]) deny.add(rule);
    }
  }
  if (sandbox) {
    deny.add("unsandboxed(*)");
    deny.add("mcp(*)");
    for (const rule of allow) if (rule.startsWith("mcp(")) allow.delete(rule);
    // An inherited allow may authorize a sandbox escape or network access.
    for (const rule of saved.allow || []) {
      if (/^(command|unsandboxed|read_url)\(/.test(rule) && !opts.allow.includes(rule)) allow.delete(rule);
    }
    if (strict && !opts.allow.some((rule) => rule.startsWith("read_url("))) {
      deny.add("read_url(*)");
    }
  }
  return {
    agentMode: "accept-edits", artifactReviewPolicy: "always-proceed", enableTerminalSandbox: sandbox,
    toolPermission: sandbox ? "proceed-in-sandbox" : "always-proceed",
    permissions: { allow: [...allow], ask: saved.ask || [], deny: [...deny] },
  };
}
