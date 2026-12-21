// `agents`: installed agent CLIs, their relays and login state, the model policy, and usage limits.

import { admissionSettingsError, machineStatus } from "../admission.mjs";
import path from "node:path";
import { AGENTS, HOME, POLICY_PATH, SKILL_ROOTS, STATE_ROOT, USAGE_CACHE } from "../config.mjs";
import { outsideTerminal } from "../detach.mjs";
import { table } from "../format.mjs";
import { codexLimits, limitsText, probeClaudeLimits } from "../limits.mjs";
import { relayHasNetworkPatch } from "../permissions.mjs";
import { POLICY_AGENTS, loadPolicy } from "../policy.mjs";
import { agentReadiness, effectiveAgentEnv } from "../readiness.mjs";
import { apiFallback, apiFallbackText } from "../api-billing.mjs";
import { evidenceNote, tierEvidence } from "../stats.mjs";
import { cliVersion, die, emit, findRelay, readJson } from "../util.mjs";

export function cmdAgents(args) {
  const badSetting = admissionSettingsError();
  if (badSetting) die(badSetting, 2);
  const readiness = agentReadiness(Object.keys(AGENTS), { refresh: true });
  const rows = [];
  for (const key of Object.keys(AGENTS)) {
    const r = readiness[key];
    if (!r.bin && !r.relay) continue;
    const version = r.bin ? cliVersion(r.bin) : null;
    rows.push({
      key,
      vendor: r.vendor,
      bin: r.bin || "-",
      version: version || "-",
      relay: r.relay || "-",
      auth: r.auth,
      ready: r.ready,
      // Policy model ids the CLI does not list while it lists others: the tiers and variants that run them are out.
      ...(r.missingModels ? { missingModels: r.missingModels } : {}),
    });
  }
  const policy = loadPolicy();
  const known = new Set((readJson(path.join(process.env.CODEX_HOME || path.join(HOME, ".codex"), "models_cache.json"))?.models || []).map((m) => m.slug));
  const flag = (m) => (known.size && !known.has(m) ? "  (not in this account's Codex model list!)" : "");
  const effortText = (v) => (v.effort ? `effort ${v.effort}` : "default effort");
  // How each tier has done on this machine in the last 30 days, beside the tier it describes. The
  // numbers are left out when they cannot be read.
  const evidence = tierEvidence(policy);
  // Only Codex keeps a list of the models this account may use.
  // A tier's variants (start --variant) follow it, one line each.
  const lines = POLICY_AGENTS.flatMap((agent) => Object.entries(policy[agent]?.tiers || {}).flatMap(([t, v]) => [
    `${agent} --tier ${t.padEnd(8)} → ${v.model}, ${effortText(v)}${evidenceNote(evidence, agent, t)}: ${v.use || ""}${agent === "codex" ? flag(v.model) : ""}`,
    ...(Array.isArray(v.variants) ? v.variants : []).map((x) =>
      `${agent} --tier ${t} --variant ${x.id} → ${x.model}, ${effortText(x)}: ${x.use || ""}${agent === "codex" ? flag(x.model) : ""}`),
  ]));

  const installed = new Set(rows.filter((r) => r.bin !== "-").map((r) => r.key));
  const claudeBin = rows.find((r) => r.key === "claude" && r.bin !== "-")?.bin || null;
  let refreshNote = "";
  if (args.refresh && claudeBin && !probeClaudeLimits(claudeBin)) {
    refreshNote = " (refresh failed: Claude reported no limits)";
  }
  // Gemini has no source of usage readings, so it always reads unknown.
  const usage = {
    claude: installed.has("claude") ? readJson(USAGE_CACHE)?.claude || null : null,
    codex: installed.has("codex") ? codexLimits() : null,
    gemini: null,
  };
  const hints = { claude: "run: agents --refresh", codex: "no recent Codex session logs", gemini: "agy usage gives no quota summary for this account type" };
  const usageLines = [...installed].map((key) => {
    const text = limitsText(usage[key] ?? null);
    const hint = hints[key] || "no usage source";
    return `${key.padEnd(6)} ${text || `unknown (${hint})`}${key === "claude" ? refreshNote : ""}`;
  });
  const claudeRelay = findRelay("claude");
  const networkReady = relayHasNetworkPatch(claudeRelay);
  const githubNote =
    claudeRelay && !networkReady ? `\n\nnote: Claude tasks run without network until references/claude-delegate-network.patch is re-applied to ${claudeRelay}` : "";
  // Whether a Claude or Codex task stopped by its plan's limit can continue on API billing
  // (configured, absent, off, or not needed on API billing; never the key; api-billing.mjs).
  const claudeEnv = effectiveAgentEnv();
  const claudeFallback = installed.has("claude") ? apiFallback("claude", claudeEnv) : null;
  const codexFallback = installed.has("codex") ? apiFallback("codex") : null;
  const fallbackLines = [
    claudeFallback ? apiFallbackText("claude", claudeEnv, claudeFallback) : null,
    codexFallback ? apiFallbackText("codex", process.env, codexFallback) : null,
  ].filter(Boolean);
  const fallbackLine = fallbackLines.length ? `\n${fallbackLines.join("\n")}` : "";
  const machine = machineStatus();
  // Whether quitting the terminal application ends the agents started from here (detach.mjs).
  const outside = outsideTerminal(process.env, process.platform, [process.cwd()]);
  emit(
    args,
    {
      agents: rows, machine, outsideTerminal: outside, policy, policyPath: POLICY_PATH, tierEvidence: evidence, usage,
      ...(claudeFallback ? { claudeApiFallback: { home: claudeFallback.home, configured: claudeFallback.configured, off: claudeFallback.off, signIn: claudeFallback.signIn, ready: claudeFallback.ready, ...(claudeFallback.insecure ? { insecure: true } : {}) } } : {}),
      ...(codexFallback ? { codexApiFallback: { home: codexFallback.home, configured: codexFallback.configured, off: codexFallback.off } } : {}),
      claudeNetwork: networkReady, skillRoots: SKILL_ROOTS, stateRoot: STATE_ROOT,
    },
    `machine: ${machine.running} agent tasks running; limit ${machine.limit || "off"}; available memory ${machine.availableBytes === null ? "unknown" : `${(machine.availableBytes / 1e9).toFixed(2)}GB`}\nagents outside the terminal: ${outside.text}\n\n${table(rows, ["key", "vendor", "version", "auth", "ready"])}${fallbackLine}\n\nmodels (${POLICY_PATH}):\n  ${lines.join("\n  ")}` +
      `\n\nusage limits (share of each rolling window used; for information only: do not weigh them when choosing an agent; even 100% is not a reached limit, only a task stopped by a usage-limit error is):\n  ${usageLines.join("\n  ")}${githubNote}`,
  );
}
