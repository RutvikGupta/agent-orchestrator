// The user's standing notes for the session that launched a run (Claude Code's memory folder: one
// note per file, with `name` and `description` in its frontmatter). `brief` copies the notes a task
// names into its brief, so an agent on any model gets them, not only the session that holds them.

import fs from "node:fs";
import path from "node:path";
import { CLAUDE_PROJECTS } from "./config.mjs";

// The folder: AGENT_ORCH_MEMORY_DIR, else `memory` beside the launching Claude session's
// transcript. Null when there is none (a Codex launcher, a delegated agent, no notes yet).
export function memoryDir(run) {
  const set = process.env.AGENT_ORCH_MEMORY_DIR;
  if (set) return fs.existsSync(set) ? path.resolve(set) : null;
  const o = run?.orchestrator;
  if (o?.agent !== "claude" || !o.sessionId) return null;
  let projects;
  try {
    projects = fs.readdirSync(CLAUDE_PROJECTS);
  } catch {
    return null;
  }
  const project = projects.find((p) => fs.existsSync(path.join(CLAUDE_PROJECTS, p, `${o.sessionId}.jsonl`)));
  const dir = project && path.join(CLAUDE_PROJECTS, project, "memory");
  return dir && fs.existsSync(dir) ? dir : null;
}

// How many notes the folder holds (the index, MEMORY.md, is not one).
export function memoryCount(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").length;
  } catch {
    return 0;
  }
}

// One note by name (its file name, with or without `.md`): { name, description, body }, or null.
// A name is a plain file name, so it cannot reach outside the folder.
export function readMemory(dir, name) {
  const base = String(name).replace(/\.md$/, "");
  if (!/^[\w.-]+$/.test(base) || base === "MEMORY") return null;
  let text;
  try {
    text = fs.readFileSync(path.join(dir, `${base}.md`), "utf8");
  } catch {
    return null;
  }
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const description = front ? (/^description:\s*(.+)$/m.exec(front[1])?.[1] || "").trim() : "";
  return { name: base, description, body: (front ? text.slice(front[0].length) : text).trim() };
}
