#!/usr/bin/env node
// Opt-in per-task Stop hook (`start --verify-on-stop "<cmd>"`):
// when the agent tries to finish, run the configured command; if it fails, send the agent
// back with the failure output, at most `maxTries` (default 3) times. Retry state lives in
// `<outDir>/verify-stop-tries.json` so parallel tasks and attempts never collide.
//
// Protocol:
//   Claude Code & Codex: stdout `{"decision":"block","reason":"..."}`, exit 0
//   Antigravity (agy):   stdout `{"decision":"continue","reason":"..."}`, exit 0
//   Allow stop:          empty stdout, exit 0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../lib/park.mjs";

const MAX_OUTPUT_CHARS = 4000;
const DEFAULT_MAX_TRIES = 3;
const DEFAULT_TIMEOUT_MS = 120_000;

async function readStdin() {
  if (process.stdin.isTTY) return {};
  const text = await new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      process.stdin.destroy();
      resolve(data);
    };
    const timer = setTimeout(done, 1000);
    process.stdin.setEncoding("utf8").on("data", (chunk) => { data += chunk; }).on("end", done).on("error", done);
  });
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function trimOutput(text) {
  const clean = redactSecrets(String(text ?? "")).trim();
  if (!clean) return "(no output)";
  return clean.length <= MAX_OUTPUT_CHARS ? clean : `...(truncated)\n${clean.slice(-MAX_OUTPUT_CHARS)}`;
}

async function main() {
  process.on("uncaughtException", () => process.exit(0));
  process.stdout.on("error", () => {});

  const configPath = process.argv[2];
  if (!configPath) return;
  const config = readJson(configPath);
  if (!config || typeof config.cmd !== "string" || !config.cmd.trim()) return;

  const input = await readStdin();
  const isAgy = Boolean(input.conversationId) || (input.hookEventName === "Stop" && !input.session_id) || config.agent === "gemini";
  // On Antigravity, only continue after a normal turn end; let errors, cancellations and caps stop.
  if (isAgy && input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return;

  const outDir = config.outDir || path.dirname(configPath);
  const stateFile = path.join(outDir, "verify-stop-tries.json");
  const maxTries = Number.isInteger(config.maxTries) && config.maxTries > 0 ? config.maxTries : DEFAULT_MAX_TRIES;
  const envTimeout = Number(process.env.AGENT_ORCH_VERIFY_STOP_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0
    ? envTimeout
    : Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  const state = readJson(stateFile) || { tries: 0, history: [] };
  const tries = Number.isInteger(state.tries) ? state.tries : 0;
  const history = Array.isArray(state.history) ? state.history : [];

  // Already sent the agent back `maxTries` times: allow the stop so it never loops.
  if (tries >= maxTries) {
    history.push({ at: new Date().toISOString(), capped: true });
    try { writeJson(stateFile, { tries, maxTries, capped: true, history }); } catch {}
    return;
  }

  const cwd = config.cwd && fs.existsSync(config.cwd) ? config.cwd : process.cwd();
  const run = spawnSync(config.cmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const timedOut = Boolean(run.error && run.error.code === "ETIMEDOUT");
  const passed = !run.error && run.status === 0;
  const combined = [run.stdout || "", run.stderr || ""].filter(Boolean).join(run.stdout && run.stderr ? "\n" : "");

  if (passed) {
    history.push({ at: new Date().toISOString(), try: tries + 1, exitCode: 0, passed: true });
    try { writeJson(stateFile, { tries, maxTries, passed: true, history }); } catch {}
    return;
  }

  const nextTries = tries + 1;
  const exitLabel = timedOut
    ? `timed out after ${Math.round(timeoutMs / 1000)}s`
    : run.error
      ? `error: ${run.error.message}`
      : `exit ${run.status ?? "unknown"}${run.signal ? ` (${run.signal})` : ""}`;
  const snippet = trimOutput(combined);
  history.push({ at: new Date().toISOString(), try: nextTries, exitCode: run.status ?? null, timedOut, passed: false });
  try { writeJson(stateFile, { tries: nextTries, maxTries, passed: false, history }); } catch {}

  const remaining = maxTries - nextTries;
  const tailNote = remaining > 0
    ? `Fix the failure and re-run the check before finishing (${remaining} retr${remaining === 1 ? "y" : "ies"} remaining).`
    : "This was the final verify-on-stop retry (3/3); fix the failure or report the remaining issue clearly.";
  const reason = `verify-on-stop check failed (${exitLabel}, retry ${nextTries}/${maxTries}): \`${redactSecrets(config.cmd)}\`\n\n${snippet}\n\n${tailNote}`;
  process.stdout.write(`${JSON.stringify({ decision: isAgy ? "continue" : "block", reason })}\n`);
}

await main();
process.exitCode = 0;
