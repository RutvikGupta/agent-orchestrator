// Mode descriptions, brief-vs-mode start warnings, and blocked-on-mode resume hints.

export const READ_ONLY_SUMMARY =
  "--read-only means: Claude plan mode (Read, Glob, and Grep only, no shell or web); Codex shell commands in an offline read-only sandbox; Gemini runs on Antigravity with file-tool writes denied and shell commands allowed (no commits, pushes, or gh writes; reports readOnlyViolation).";

export function readOnlyDescription(agent, { sandboxed = false } = {}) {
  if (agent === "claude") return "read-only — Claude plan mode: Read, Glob, and Grep only (no shell or web)";
  if (agent === "codex") return "read-only — Codex: shell commands in an offline read-only sandbox";
  if (agent === "gemini") {
    return `read-only — Gemini: Antigravity with file-tool writes denied and shell commands allowed (${sandboxed ? "Antigravity sandbox on, " : ""}no commits, pushes, or gh writes; reports readOnlyViolation)`;
  }
  return "read-only";
}

const CLAUDE_READ_ONLY_ALTERNATIVE =
  "for a task that runs commands and edits no code use `--no-edit` (a shell, with repository edits and publishing denied), or Codex `--read-only` for offline commands";

const NETWORK_SIGNS = [
  { re: /\bcurl\b/i },
  { re: /\bhttps?:\/\/[^\s)>\]"']+/i },
  { re: /\bgh\b/i },
  { re: /\bnpm\s+install\b/i },
  { re: /\bpsql\b/i },
  { re: /\bpostgres(?:ql)?\b/i },
  { re: /\b(?:localhost|127\.0\.0\.1):\d+\b/i },
];

const CLAUDE_COMMAND_SIGNS = [
  { re: /^[ \t]*```(?:bash|sh|zsh)\b/im, format: (m) => m[0].trim() },
  { re: /\bgit\s+(?:commit|push)\b/i },
  { re: /\btest\s+suite\b/i },
  { re: /\b(?:execute|curl|gh|npm|npx|node|pytest|psql|playwright|screenshot|build)\b/i },
  { re: /(?<!\bend-to-end\s)(?<!\bdry\s)(?<![-\w])run(?![-\w])/i },
];

const WEB_RESEARCH_SIGNS = [
  { re: /^You are a delegated researcher\b/im, format: () => "researcher role" },
  { re: /\b(?:WebSearch|WebFetch|Firecrawl|web\s+search|live\s+web)\b/i },
];

const PUBLISH_SIGNS = [
  { re: /\bgit\s+push\b/i },
  { re: /\bgh\s+(?:pr\s+(?:create|edit|comment|merge)|issue\s+(?:create|edit|comment))\b/i },
];

function isResearchBrief(cleaned, mode) {
  return mode.type === "research" || (!mode.type && /^You are a delegated researcher\b/im.test(cleaned));
}

export const BRIEF_MODE_RULES = [
  {
    id: "claude-read-only-shell",
    when: ({ agent, readOnly }) => agent === "claude" && Boolean(readOnly),
    signs: CLAUDE_COMMAND_SIGNS,
    message: (sign) =>
      `Claude read-only has no shell (Read, Glob, Grep only) — brief mentions "${sign}"; ${CLAUDE_READ_ONLY_ALTERNATIVE}`,
  },
  {
    id: "claude-read-only-web",
    when: (mode, cleaned) => mode.agent === "claude" && Boolean(mode.readOnly) && isResearchBrief(cleaned, mode),
    signs: WEB_RESEARCH_SIGNS,
    typeSign: "research",
    message: (sign, mode) => {
      const target = sign === "research" ? "research task" : `brief mentions "${sign}"`;
      const fix = mode?.offline
        ? "start a fresh task without `--offline` using `--no-edit` (or write mode), or run on Codex/Gemini"
        : "use `--no-edit` (or write mode), or run on Codex/Gemini";
      return `Claude read-only has no web access or shell (${target}) — ${fix}`;
    },
  },
  {
    id: "codex-read-only-network",
    when: ({ agent, readOnly }) => agent === "codex" && Boolean(readOnly),
    signs: NETWORK_SIGNS,
    message: (sign) =>
      `Codex read-only runs in an offline sandbox — brief mentions "${sign}"; for network or local-service access use write mode with \`--cd <dir>\` and a brief that forbids edits (add \`--no-publish\` to deny pushes)`,
  },
  {
    id: "gemini-sandbox-web",
    when: (mode, cleaned) => mode.agent === "gemini" && Boolean(mode.sandbox) && !mode.offline && isResearchBrief(cleaned, mode),
    signs: [...WEB_RESEARCH_SIGNS, ...NETWORK_SIGNS],
    typeSign: "research",
    message: (sign) =>
      `Gemini --sandbox disables MCP tools and terminal network (${sign === "research" ? "research task" : `brief mentions "${sign}"`}) — start a fresh task without \`--sandbox\`, or run on Claude/Codex`,
  },
  {
    id: "offline-network",
    when: ({ offline }) => Boolean(offline),
    signs: NETWORK_SIGNS,
    message: (sign) =>
      `--offline blocks network access — brief mentions "${sign}"; drop \`--offline\` if the task needs the network or a local service`,
  },
  {
    id: "no-publish",
    when: ({ readOnly, offline, sandbox, noPublish }) => Boolean(noPublish || readOnly || sandbox || offline),
    signs: PUBLISH_SIGNS,
    message: (sign) =>
      `this mode cannot publish — brief mentions "${sign}"; use write mode without \`--no-publish\`, \`--read-only\`, \`--sandbox\`, or \`--offline\` to push or update pull requests`,
  },
];

// Strip quoted/reference sections and HTML comments so template examples, fixture metadata, and
// another task's brief or diff do not trigger false warnings.
function stripIgnoredSections(text) {
  return String(text || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^[ \t]*```(?:orch-result|diff)\b[^\n]*\r?\n[\s\S]*?^[ \t]*```[ \t]*$/gm, "")
    .replace(/^## (?:The author's brief|The author's final report)\b[\s\S]*?(?=^## |(?![\s\S]))/gm, "")
    .replace(/^## Testing skills\n+These are the repository's own skills[^\n]*The implementer was told[\s\S]*?(?=^## |(?![\s\S]))/gm, "");
}

// Strip "do not ..." / "never ..." prose clauses outside fenced code blocks, stopping at sentence
// or semicolon boundaries (keeping dots inside URLs/filenames and abbreviations like e.g.).
const NEGATED_CLAUSE_RE =
  /\b(?:do\s+not|don't|never|must\s+not|should\s+not|must\s+never|should\s+never)\b(?:(?:\b(?:e\.g|i\.e|vs|etc)\.)|[^.!?\r\n;]|\.(?=\S))*/gi;

function stripNegatedProse(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    out.push(inFence ? line : line.replace(NEGATED_CLAUSE_RE, ""));
  }
  return out.join("\n");
}

function firstMatch(text, signs) {
  let best = null;
  for (const sign of signs) {
    const m = sign.re.exec(text);
    if (!m) continue;
    const label = sign.format ? sign.format(m) : m[0];
    if (!best || m.index < best.index) best = { index: m.index, sign: label };
  }
  return best ? best.sign : null;
}

export function briefModeWarnings(briefText, mode) {
  const cleaned = stripNegatedProse(stripIgnoredSections(briefText));
  const out = [];
  for (const rule of BRIEF_MODE_RULES) {
    if (!rule.when(mode, cleaned)) continue;
    const sign = firstMatch(cleaned, rule.signs) || (rule.typeSign && mode.type === rule.typeSign ? rule.typeSign : null);
    if (!sign) continue;
    out.push({ id: rule.id, sign, message: rule.message(sign, mode) });
  }
  return out;
}

const MODE_BLOCK_WINDOW_MS = 5 * 60_000;
const MISSING_TOOL_OR_PERM_RE =
  /\b(?:bash\b[^.\n]{0,30}\bdisabled|disabled\b[^.\n]{0,20}\bbash|plan\s+mode|no\s+shell|shell\b[^.\n]{0,30}\b(?:disabled|denied|blocked|unavailable)|sandbox(?:ed)?(?!\.[a-z])|network(?!\.[a-z])|permission\s+denied|read-only\s+(?:mode|filesystem|file\s+system|sandbox)|tools?\s+(?:is|are)?\s*(?:disabled|missing|unavailable|not\s+available))\b/i;

export function modeBlockedHint(run, task, row, resumeFn) {
  if (!task || row.legacyGemini || (!task.readOnly && !task.offline && !task.noPublish && task.network !== "off")) return null;
  const isBlockedOutcome =
    row.report?.outcome === "blocked" ||
    row.state === "needs-decision" ||
    ["failed", "aborted"].includes(row.state);
  if (!isBlockedOutcome) return null;

  const startedAt = task.startedAt ? Date.parse(task.startedAt) : NaN;
  const finishedAt = row.result?.finishedAt ? Date.parse(row.result.finishedAt) : NaN;
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt)) return null;
  const elapsedMs = finishedAt - startedAt;
  if (elapsedMs < 0 || elapsedMs > MODE_BLOCK_WINDOW_MS) return null;

  const text = [row.result?.finalMessage, row.result?.error].filter(Boolean).join("\n");
  if (!MISSING_TOOL_OR_PERM_RE.test(text)) return null;

  if (task.agent === "gemini" && task.sandboxed && task.network === "off" && (!task.readOnly || /\bnetwork\b/i.test(text))) {
    // A follow-up on the same task inherits --sandbox.
    const reason = "Antigravity's sandbox has no terminal network";
    return { flag: "--sandbox", reason, resume: null, line: `${reason}; if network access is needed, start a new task without --sandbox` };
  }
  let flag;
  let reason;
  if (task.readOnly) {
    flag = "--read-only";
    if (task.agent === "claude") reason = "blocked on read-only mode (Claude read-only has no shell or web)";
    else if (task.agent === "codex") reason = "blocked on read-only mode (Codex read-only sandbox is offline)";
    else if (task.agent === "gemini") reason = "blocked on read-only mode (Gemini read-only denies writes)";
    else reason = "blocked on read-only mode";
  } else if (task.offline || task.network === "off") {
    flag = "--offline";
    reason = "blocked on --offline (network disabled)";
  } else {
    flag = "--no-publish";
    reason = "blocked on --no-publish (commits, pushes, and gh writes denied)";
  }

  const resume = resumeFn(run, row, { readOnly: false, brief: task.briefSource || "<same>" });
  return {
    flag,
    reason,
    resume,
    line: `${reason}; resume without ${flag}: ${resume}`,
  };
}
