// Frozen from scripts/lib/runs.mjs at 0ec7c39, before agy host detection.
import path from 'node:path';

export function agentOfCommand(command) {
  const argv0 = String(command || "").trim().split(/\s+/).slice(0, 2).map((a) => path.basename(a));
  if (argv0.includes("codex") || argv0.includes("codex.js")) return "codex";
  if (argv0.includes("claude")) return "claude";
  return null;
}
