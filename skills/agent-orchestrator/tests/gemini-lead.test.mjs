import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';
import { parallelAt } from '../scripts/lib/config.mjs';

const SKILL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(SKILL, 'scripts', 'orch.mjs');

const SLOW = 20_000;
const PARKED = (what) => [
  `PARKED: waits for ${what}`,
  '```orch-result',
  '{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}',
  '```',
].join('\n');

function seedClaudeLauncher(f, run, sessionId, model = 'claude-opus-5-6', effort = 'high') {
  const env = f.launchingSession(run, sessionId, 'claude');
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', `${sessionId}.jsonl`), [{
    type: 'assistant',
    timestamp: new Date().toISOString(),
    perTurnEffort: effort,
    message: { id: `msg-${sessionId}`, model, content: [{ type: 'text', text: 'working' }] },
  }]);
  return env;
}

// Build a fake PATH whose `agy` binary overrides the fixture's default ready `agy`.
function fakeAgyPath(f, name, scriptBody) {
  const bin = path.join(f.root, `bin-${name}`);
  fs.mkdirSync(bin, { recursive: true });
  if (scriptBody !== null) {
    fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  }
  const rest = f.env.PATH.split(path.delimiter).filter((dir) => !dir.endsWith('probe-bin'));
  // Copy fake claude and codex so readiness for them stays intact when probe-bin is omitted.
  const probeBin = path.join(f.root, 'probe-bin');
  for (const tool of ['claude', 'codex']) {
    fs.copyFileSync(path.join(probeBin, tool), path.join(bin, tool));
    fs.chmodSync(path.join(bin, tool), 0o755);
  }
  // When testing missing `agy`, remove any real `agy` directories from PATH too.
  const filtered = scriptBody === null
    ? rest.filter((dir) => !fs.existsSync(path.join(dir, 'agy')))
    : rest;
  return [bin, ...filtered].join(path.delimiter);
}

test('start --coordinator --agent gemini launches the Gemini relay with coordinator environment and full standing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('gemini-lead-standing');
  // A Gemini lead needs no Claude launcher transcript: a Codex main session can launch it.
  const codexEnv = f.launchingSession(run, 'codex-main-lead', 'codex');

  const started = await f.json([
    'start', run.id, 'lead', '--coordinator', '--agent', 'gemini',
    '--why', 'Multi-task job run by a Gemini Neon lead',
    '--brief', f.brief('gemini-lead', { hold: true }),
  ], { env: { ...codexEnv, AGENT_ORCH_MAX_TIER: 'light', AGENT_ORCH_MAX_EFFORT: 'low' } });
  assert.equal(started.coordinator, true);
  assert.equal(started.agent, 'gemini');
  assert.equal(started.tier, null);
  assert.equal(started.model, 'gemini-4-neon');
  assert.equal(started.effort, 'xhigh');
  assert.match(started.relay, /antigravity-delegate[\\/]scripts[\\/]relay\.mjs$/);

  await f.ready(started);
  const inv = readJson(path.join(started.outDir, 'invocation.json'));
  assert.equal(inv.coordinator, '1');
  assert.equal(inv.depth, '1');
  assert.equal(inv.run, run.id);
  assert.equal(inv.task, 'lead');
  assert.equal(inv.maxTier, null);
  assert.equal(inv.maxEffort, null);
  assert.ok(inv.envKeys.includes('AGENT_ORCH_COORDINATOR_ATTEMPT'));
  assert.ok(inv.envKeys.includes('AGENT_ORCH_INBOX_HOOK'));
  assert.equal(inv.argv[inv.argv.indexOf('--model') + 1], 'gemini-4-neon');
  assert.equal(inv.argv[inv.argv.indexOf('--effort') + 1], 'xhigh');

  // Inside the running Gemini lead: any tier (including frontier) succeeds and ceilings are ignored.
  const leadEnv = {
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_COORDINATOR: '1',
    AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: run.id,
    AGENT_ORCH_TASK: 'lead',
    AGENT_ORCH_MAX_TIER: 'light',
  };
  const nested = await f.newRun('from-gemini-lead', leadEnv);
  const frontier = await f.json([
    'start', nested.id, 'w-frontier', '--agent', 'claude', '--tier', 'frontier', '--read-only',
    '--why', 'Gemini lead can start frontier workers', '--brief', f.brief('w-frontier'),
  ], { env: leadEnv });
  assert.equal(frontier.tier, 'frontier');
  assert.equal(frontier.startDepth, 0);
  await f.finished(nested, 'w-frontier');
  const childInv = readJson(path.join(frontier.outDir, 'invocation.json'));
  assert.equal(childInv.depth, '1');
  assert.equal(childInv.coordinator, null);

  // Main parallel limit (parallelAt(0)) holds inside a Gemini lead, above depth-1's limit of 6.
  const limit = parallelAt(0);
  const held = [];
  for (let i = 1; i <= limit; i++) {
    const w = await f.json([
      'start', nested.id, `p-${i}`, '--agent', 'claude', '--tier', 'light', '--read-only',
      '--why', 'Verify main parallel limit for Gemini lead', '--brief', f.brief(`p-${i}`, { hold: true }),
    ], { env: leadEnv });
    held.push(w);
  }
  for (const w of held) await f.ready(w);
  const overLimit = await f.command([
    'start', nested.id, 'p-over', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'Exceeds main parallel limit', '--brief', f.brief('p-over'),
  ], { code: 1, env: leadEnv });
  assert.match(overLimit.stderr, new RegExp(`limit ${limit}`));
  for (const w of held) f.release(w);
  for (let i = 1; i <= limit; i++) await f.finished(nested, `p-${i}`);

  // One coordinator per run: a second coordinator is refused even with --force.
  const second = await f.command([
    'start', run.id, 'lead2', '--coordinator', '--agent', 'gemini', '--force',
    '--why', 'Second lead in same run', '--brief', f.brief('lead2'),
  ], { code: 1, env: codexEnv });
  assert.match(second.stderr, /coordinator lead already runs in run/);

  f.release(started);
  await f.finished(run, 'lead');
});

test('default --coordinator selects Gemini when ready, falls back to Claude when not ready, and prints one line saying which and why', async (t) => {
  const f = await fixture(t);

  // 1. Gemini ready -> default picks Gemini and prints why.
  const runReady = await f.newRun('default-gemini');
  const claudeEnv = seedClaudeLauncher(f, runReady, 'claude-default-ready', 'claude-opus-5-6', 'high');
  const plainReady = await f.command([
    'start', runReady.id, 'lead', '--coordinator',
    '--why', 'Default lead when Gemini is ready',
    '--brief', f.brief('default-ready'),
  ], { env: claudeEnv });
  assert.match(plainReady.stdout, /^\s+lead: gemini \(default: Gemini is ready\)$/m, plainReady.stdout);
  const readyTask = readJson(f.taskFile(runReady, 'lead'));
  assert.equal(readyTask.agent, 'gemini');
  assert.equal(readyTask.model, 'gemini-4-neon');
  assert.equal(readyTask.effort, 'xhigh');
  await f.finished(runReady, 'lead');

  // Explicit --agent claude forces Claude even when Gemini is ready.
  const plainExplicitClaude = await f.command([
    'start', runReady.id, 'lead-claude', '--coordinator', '--agent', 'claude',
    '--why', 'Explicit Claude lead while Gemini is ready',
    '--brief', f.brief('explicit-claude'),
  ], { env: claudeEnv });
  assert.doesNotMatch(plainExplicitClaude.stdout, /^\s+lead:/m);
  const explicitClaudeTask = readJson(f.taskFile(runReady, 'lead-claude'));
  assert.equal(explicitClaudeTask.agent, 'claude');
  assert.equal(explicitClaudeTask.model, 'claude-opus-5-6');
  assert.equal(explicitClaudeTask.effort, 'high');
  await f.finished(runReady, 'lead-claude');

  // 2. Gemini not ready (logged out, missing agy, and missing gemini-4-neon-xhigh model).
  const cases = [
    ['logged-out', 'case "$1" in --version) echo 1.5.30-fixture ;; login) exit 1 ;; *) exit 1 ;; esac', /logged out/],
    ['missing-agy', null, /missing agy CLI/],
    ['missing-model', 'case "$1" in --version) echo 1.5.30-fixture ;; login) exit 0 ;; models) printf "gemini-helium-low\\tGemini Helium (Low)\\n" ;; *) exit 1 ;; esac', /does not list gemini-4-neon-xhigh/],
  ];
  for (const [label, agyScript, reasonRe] of cases) {
    const runFallback = await f.newRun(`fallback-${label}`);
    const env = { ...seedClaudeLauncher(f, runFallback, `claude-${label}`, 'claude-sonnet-5-6', 'medium'), PATH: fakeAgyPath(f, label, agyScript) };

    // Explicit --agent gemini refuses with exit 2 and the reason.
    const refused = await f.command([
      'start', runFallback.id, 'bad-gem', '--coordinator', '--agent', 'gemini',
      '--why', 'Should refuse when Gemini is not ready',
      '--brief', f.brief(`bad-gem-${label}`),
    ], { code: 2, env });
    assert.match(refused.stderr, /cannot start a Gemini lead/);
    assert.match(refused.stderr, reasonRe);

    // No --agent falls back to Claude on the launching session's model and prints one line saying which and why.
    const plainFallback = await f.command([
      'start', runFallback.id, 'lead', '--coordinator',
      '--why', 'Default lead falls back to Claude',
      '--brief', f.brief(`fallback-${label}`),
    ], { env });
    const leadLines = plainFallback.stdout.split('\n').filter((line) => /^\s+lead: /.test(line));
    assert.equal(leadLines.length, 1, plainFallback.stdout);
    assert.match(leadLines[0], /^\s+lead: claude \(fallback: Gemini is not ready/);
    assert.match(leadLines[0], reasonRe);
    const task = readJson(f.taskFile(runFallback, 'lead'));
    assert.equal(task.agent, 'claude');
    assert.equal(task.model, 'claude-sonnet-5-6');
    assert.equal(task.effort, 'medium');
    await f.finished(runFallback, 'lead');
  }

  // Fallback from a non-Claude launcher refuses with both Gemini readiness and Claude launcher reasons.
  const runCodex = await f.newRun('fallback-codex-host');
  const codexEnv = { ...f.launchingSession(runCodex, 'codex-host-2', 'codex'), PATH: fakeAgyPath(f, 'codex-logged-out', 'case "$1" in --version) echo 1.5.30-fixture ;; login) exit 1 ;; *) exit 1 ;; esac') };
  const bothFailed = await f.command([
    'start', runCodex.id, 'lead', '--coordinator',
    '--why', 'Fallback from Codex fails cleanly',
    '--brief', f.brief('fallback-codex'),
  ], { code: 2, env: codexEnv });
  assert.match(bothFailed.stderr, /Gemini is not ready \(logged out\)/);
  assert.match(bothFailed.stderr, /not Claude Code/);
});

test('--coordinator refusals: codex, unknown agent, tier/model/effort/variant/scores, and switching agents on resume', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('gemini-lead-refusals');
  const env = seedClaudeLauncher(f, run, 'claude-refusals');
  const brief = f.brief('refuse');

  const codex = await f.command(['start', run.id, 'r-codex', '--coordinator', '--agent', 'codex', '--why', 'bad', '--brief', brief], { code: 2, env });
  assert.match(codex.stderr, /cannot run on --agent codex/);
  assert.match(codex.stderr, /inbox hook/i);

  const cmd = await f.command(['start', run.id, 'r-cmd', '--coordinator', '--agent', 'command', '--why', 'bad', '--brief', brief], { code: 2, env });
  assert.match(cmd.stderr, /--coordinator supports --agent gemini or --agent claude/);

  for (const [id, extraFlags, pattern] of [
    ['r-tier', ['--agent', 'gemini', '--tier', 'complex'], /cannot be combined with --tier/],
    ['r-model', ['--agent', 'gemini', '--model', 'gemini-4-neon'], /takes no --model or --effort/],
    ['r-effort', ['--agent', 'gemini', '--effort', 'medium'], /takes no --model or --effort/],
    ['r-variant', ['--agent', 'gemini', '--variant', 'helium-xhigh'], /cannot be combined with --variant/],
    ['r-scores', ['--agent', 'gemini', '--scope', '2', '--knowledge', '2', '--ambiguity', '2'], /cannot be combined with score flags/],
    ['r-area', ['--agent', 'gemini', '--area', 'security-research'], /a coordinator takes no --area/],
  ]) {
    const res = await f.command(['start', run.id, id, '--coordinator', ...extraFlags, '--why', 'bad', '--brief', brief], { code: 2, env });
    assert.match(res.stderr, pattern, id);
  }

  // Switching an existing Gemini lead to Claude (or passing --tier/--variant/--model/scores) is refused.
  await f.json(['start', run.id, 'gem-lead', '--coordinator', '--agent', 'gemini', '--why', 'Gemini lead', '--brief', brief], { env });
  await f.finished(run, 'gem-lead');

  for (const flags of [['--coordinator', '--agent', 'claude'], ['--agent', 'claude']]) {
    const sw = await f.command(['start', run.id, 'gem-lead', ...flags, '--brief', brief], { code: 2, env });
    assert.match(sw.stderr, /is a gemini coordinator and cannot switch to --agent claude/);
  }
  const gemTier = await f.command(['start', run.id, 'gem-lead', '--tier', 'complex', '--brief', brief], { code: 2, env });
  assert.match(gemTier.stderr, /runs policy\.json's gemini complex tier/);

  // Switching an existing Claude lead to Gemini is also refused.
  await f.json(['start', run.id, 'cl-lead', '--coordinator', '--agent', 'claude', '--why', 'Claude lead', '--brief', brief], { env });
  await f.finished(run, 'cl-lead');
  for (const flags of [['--coordinator', '--agent', 'gemini'], ['--agent', 'gemini']]) {
    const sw = await f.command(['start', run.id, 'cl-lead', ...flags, '--brief', brief], { code: 2, env });
    assert.match(sw.stderr, /is a claude coordinator and cannot switch to --agent gemini/);
  }
});

test('resume, steer interrupt, rework, park wake (children and park-until), and automatic retry keep Gemini lead and rebuild coordinator env', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('gemini-lead-lifecycle');

  // Attempt 1: Gemini lead finishes cleanly.
  const a1 = await f.json([
    'start', run.id, 'lead', '--coordinator', '--agent', 'gemini',
    '--why', 'Lifecycle test for Gemini lead',
    '--brief', f.brief('lead-a1'),
  ]);
  const r1 = await f.finished(run, 'lead');
  assert.equal(r1.session, 'fixture-gemini');

  // Attempt 2: manual resume without --agent keeps Gemini and coordinator env.
  const a2 = await f.json([
    'start', run.id, 'lead', '--brief', f.brief('lead-a2', { hold: true }), '--', '--session', r1.session,
  ]);
  assert.equal(a2.attempt, 2);
  assert.equal(a2.agent, 'gemini');
  assert.equal(a2.model, 'gemini-4-neon');
  assert.equal(a2.effort, 'xhigh');
  assert.match(a2.relay, /antigravity-delegate[\\/]scripts[\\/]relay\.mjs$/);
  await f.ready(a2);
  const inv2 = readJson(path.join(a2.outDir, 'invocation.json'));
  assert.equal(inv2.coordinator, '1');
  assert.equal(inv2.depth, '1');

  // Attempt 3: send --steer interrupt keeps Gemini and rebuilds coordinator env.
  const steerRes = await f.json(
    ['send', run.id, 'lead', 'Adjust the plan for module B', '--steer'],
    { env: { FAKE_RELAY_CONFIG: JSON.stringify({}) } },
  );
  assert.ok(steerRes.steer?.resumed || steerRes.steer?.resuming, JSON.stringify(steerRes));
  const a3 = await eventually(() => {
    const rec = readJson(f.taskFile(run, 'lead'));
    return rec.attempt === 3 ? rec : null;
  }, 'steer interrupt did not start attempt 3', SLOW);
  assert.equal(a3.agent, 'gemini');
  assert.equal(a3.model, 'gemini-4-neon');
  assert.equal(a3.effort, 'xhigh');
  assert.match(a3.relay, /antigravity-delegate[\\/]scripts[\\/]relay\.mjs$/);
  await f.finished(run, 'lead');
  const inv3 = readJson(path.join(a3.outDir, 'invocation.json'));
  assert.equal(inv3.coordinator, '1');
  assert.equal(inv3.argv[inv3.argv.indexOf('--session') + 1], 'fixture-gemini');

  // Attempt 4: rework from reviewer verdict keeps Gemini and coordinator env.
  await f.start(run, 'rev', {
    agent: 'codex',
    flags: ['--read-only'],
    config: { finalMessage: 'VERDICT: changes\n\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":["address review comment"]}\n```' },
  });
  await f.finished(run, 'rev');
  const reworked = await f.json(['rework', run.id, 'lead', '--from', 'rev']);
  assert.equal(reworked.started.attempt, 4);
  assert.equal(reworked.started.agent, 'gemini');
  assert.equal(reworked.started.model, 'gemini-4-neon');
  assert.equal(reworked.started.effort, 'xhigh');
  assert.match(reworked.started.relay, /antigravity-delegate[\\/]scripts[\\/]relay\.mjs$/);
  await f.finished(run, 'lead');
  assert.equal(readJson(path.join(reworked.started.outDir, 'invocation.json')).coordinator, '1');

  // Attempt 5 -> 6: park wake via running child worker rebuilds Gemini coordinator env.
  f.env.FAKE_RELAY_CONFIG = JSON.stringify({ hold: true, finalMessage: 'Woke from worker finish.' });
  const a5 = await f.json([
    'start', run.id, 'lead', '--coordinator',
    '--brief', f.brief('lead-a5', { hold: true, finalMessage: PARKED('running worker') }),
  ]);
  assert.equal(a5.attempt, 5);
  await f.ready(a5);
  const leadEnv5 = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '5',
    AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'lead',
  };
  const nested = await f.newRun('lead-park-child', leadEnv5);
  const worker = await f.start(nested, 'worker', { agent: 'codex', flags: ['--read-only'], config: { hold: true }, env: leadEnv5 });
  await f.ready(worker);
  f.release(a5);
  await eventually(async () => {
    const row = (await f.json(['status', run.id])).tasks.find((x) => x.id === 'lead');
    return row?.phase === 'parked' ? row : null;
  }, 'Gemini lead did not park while child ran', SLOW);
  f.release(worker);
  await f.finished(nested, 'worker');
  const a6 = await eventually(() => {
    const rec = readJson(f.taskFile(run, 'lead'));
    return rec.attempt === 6 ? rec : null;
  }, 'Gemini lead was not woken by finished child', SLOW);
  await f.ready(a6);
  assert.equal(a6.agent, 'gemini');
  assert.equal(a6.model, 'gemini-4-neon');
  assert.equal(a6.effort, 'xhigh');
  assert.match(a6.relay, /antigravity-delegate[\\/]scripts[\\/]relay\.mjs$/);
  const inv6 = readJson(path.join(a6.outDir, 'invocation.json'));
  assert.equal(inv6.coordinator, '1');
  assert.equal(inv6.depth, '1');
  assert.ok(inv6.envKeys.includes('AGENT_ORCH_COORDINATOR_ATTEMPT'));
  assert.ok(inv6.envKeys.includes('AGENT_ORCH_INBOX_HOOK'));
  assert.equal(inv6.argv[inv6.argv.indexOf('--session') + 1], 'fixture-gemini');
  f.release(a6);
  await f.finished(run, 'lead');

  // Park wake via park-until: condition runs without coordinator env, wake rebuilds Gemini coordinator env.
  const runParkUntil = await f.newRun('gemini-lead-park-until');
  const condDump = path.join(f.root, 'gem-cond-env.txt');
  const pu1 = await f.json([
    'start', runParkUntil.id, 'lead', '--coordinator', '--agent', 'gemini',
    '--why', 'Parks on wake condition',
    '--brief', f.brief('lead-pu1', { hold: true, finalMessage: PARKED('condition') }),
  ]);
  await f.ready(pu1);
  const puEnv = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: runParkUntil.id, AGENT_ORCH_TASK: 'lead',
  };
  await f.command([
    'park-until', '--every', '30s', '--',
    'sh', '-c', `printf '%s|%s' "\${AGENT_ORCH_COORDINATOR:-}" "\${AGENT_ORCH_COORDINATOR_ATTEMPT:-}" > ${JSON.stringify(condDump)}; exit 0`,
  ], { env: puEnv });
  f.release(pu1);
  const pu2 = await eventually(() => {
    const rec = readJson(f.taskFile(runParkUntil, 'lead'));
    return rec.attempt === 2 ? rec : null;
  }, 'Gemini lead was not woken by park-until', SLOW);
  await f.ready(pu2);
  assert.equal(fs.readFileSync(condDump, 'utf8'), '|', 'park-until condition must not inherit coordinator standing');
  assert.equal(pu2.agent, 'gemini');
  assert.match(pu2.relay, /antigravity-delegate[\\/]scripts[\\/]relay\.mjs$/);
  const pu2Inv = readJson(path.join(pu2.outDir, 'invocation.json'));
  assert.equal(pu2Inv.coordinator, '1');
  assert.ok(pu2Inv.envKeys.includes('AGENT_ORCH_COORDINATOR_ATTEMPT'));
  assert.ok(pu2Inv.envKeys.includes('AGENT_ORCH_INBOX_HOOK'));
  f.release(pu2);
  await f.finished(runParkUntil, 'lead');

  // Automatic retry on transient error keeps Gemini lead and coordinator env.
  delete f.env.FAKE_RELAY_CONFIG;
  const runRetry = await f.newRun('gemini-lead-retry');
  const rt1 = await f.json([
    'start', runRetry.id, 'lead', '--coordinator', '--agent', 'gemini',
    '--why', 'Transient error retry test',
    '--brief', f.brief('lead-retry', { status: 'failed', error: '503 Service Unavailable' }),
  ]);
  await f.finished(runRetry, 'lead');
  const waited = await f.command(['wait', runRetry.id, 'lead', '--timeout', '15s']);
  assert.match(waited.stdout, /retried lead after a transient error/);
  const rt2 = readJson(f.taskFile(runRetry, 'lead'));
  assert.equal(rt2.attempt, 2);
  assert.equal(rt2.agent, 'gemini');
  assert.equal(rt2.model, 'gemini-4-neon');
  assert.equal(rt2.effort, 'xhigh');
  assert.match(rt2.relay, /antigravity-delegate[\\/]scripts[\\/]relay\.mjs$/);
  await f.finished(runRetry, 'lead');
  const rt2Inv = readJson(path.join(rt2.outDir, 'invocation.json'));
  assert.equal(rt2Inv.coordinator, '1');
  assert.equal(rt2Inv.argv[rt2Inv.argv.indexOf('--session') + 1], 'fixture-gemini');
  assert.equal(rt1.attempt, 1);
});

test('a legacy Claude coordinator started before this change still resumes as Claude when Gemini is ready', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('legacy-claude-lead');
  const env = seedClaudeLauncher(f, run, 'claude-legacy-main', 'claude-opus-5-6', 'high');

  // Seed a pre-change coordinator task.json (no attemptAgents, no handover marker, Claude relay).
  const outDir = path.join(run.dir, 'tasks', 'lead', 'attempt-1');
  const claudeRelay = path.join(f.skills, 'claude-delegate', 'scripts', 'relay.mjs');
  const briefPath = f.brief('legacy-a1');
  writeJson(f.taskFile(run, 'lead'), {
    id: 'lead',
    createdAt: new Date().toISOString(),
    coordinator: true,
    agent: 'claude',
    tier: null,
    model: 'claude-opus-5-6',
    effort: 'high',
    why: 'Started before Gemini lead existed',
    relay: claudeRelay,
    cd: f.repo,
    briefSource: briefPath,
    readOnly: false,
    noEdit: false,
    offline: false,
    sandboxRequested: false,
    confine: false,
    noPublish: false,
    sandboxed: false,
    closedAt: null,
    stoppedAt: null,
    network: 'on',
    attempt: 1,
    outDir,
    pid: 999999,
    argv: ['--brief', briefPath, '--cd', f.repo, '--out-dir', outDir, '--model', 'claude-opus-5-6', '--effort', 'high'],
    startedAt: new Date().toISOString(),
    startDepth: 0,
    startedBy: null,
  });
  writeJson(path.join(outDir, 'result.json'), {
    schema: 'delegate-relay.result.v1',
    status: 'failed',
    exitCode: 1,
    signal: null,
    finalMessage: '503 Service Unavailable',
    error: '503 Service Unavailable',
    sessionId: 'fixture-claude',
    model: 'claude-opus-5-6',
    effort: 'high',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  });

  // 1. Automatic retry keeps Claude even though Gemini is ready.
  const waited = await f.command(['wait', run.id, 'lead', '--timeout', '15s'], { env });
  assert.match(waited.stdout, /retried lead after a transient error/);
  const a2 = readJson(f.taskFile(run, 'lead'));
  assert.equal(a2.attempt, 2);
  assert.equal(a2.agent, 'claude');
  assert.equal(a2.model, 'claude-opus-5-6');
  assert.match(a2.relay, /claude-delegate[\\/]scripts[\\/]relay\.mjs$/);
  await f.finished(run, 'lead');

  // 2. Manual resume without --agent keeps Claude.
  const a3 = await f.json(['start', run.id, 'lead', '--coordinator', '--brief', f.brief('legacy-a3')], { env });
  assert.equal(a3.attempt, 3);
  assert.equal(a3.agent, 'claude');
  assert.match(a3.relay, /claude-delegate[\\/]scripts[\\/]relay\.mjs$/);
  await f.finished(run, 'lead');

  // 3. Rework keeps Claude.
  await f.start(run, 'rev', {
    agent: 'codex',
    flags: ['--read-only'],
    config: { finalMessage: 'VERDICT: changes\n\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":["fix"]}\n```' },
    env,
  });
  await f.finished(run, 'rev');
  const a4 = await f.json(['rework', run.id, 'lead', '--from', 'rev'], { env });
  assert.equal(a4.started.attempt, 4);
  assert.equal(a4.started.agent, 'claude');
  assert.match(a4.started.relay, /claude-delegate[\\/]scripts[\\/]relay\.mjs$/);
  await f.finished(run, 'lead');

  // 4. Park wake keeps Claude.
  const a5 = await f.json([
    'start', run.id, 'lead', '--coordinator',
    '--brief', f.brief('legacy-a5', { hold: true, finalMessage: PARKED('legacy wake') }),
  ], { env });
  assert.equal(a5.agent, 'claude');
  await f.ready(a5);
  await f.command(['park-until', '--every', '30s', '--', 'true'], {
    env: { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '5', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'lead' },
  });
  f.release(a5);
  const a6 = await eventually(() => {
    const rec = readJson(f.taskFile(run, 'lead'));
    return rec.attempt === 6 ? rec : null;
  }, 'legacy Claude lead was not woken by park-until', SLOW);
  assert.equal(a6.agent, 'claude');
  assert.match(a6.relay, /claude-delegate[\\/]scripts[\\/]relay\.mjs$/);
  await f.finished(run, 'lead');
});

test('takeover, close, stop, status, and cost work for a Gemini lead', async (t) => {
  const f = await fixture(t);

  // 1. status, cost, and stop (stops Gemini lead and its nested worker).
  const runStop = await f.newRun('gemini-lead-ops');
  const launcherEnv = f.launchingSession(runStop, 'codex-ops-1', 'codex');
  const lead = await f.json([
    'start', runStop.id, 'lead', '--coordinator', '--agent', 'gemini',
    '--why', 'Coordinates operations test',
    '--brief', f.brief('ops-lead', { hold: true }),
  ], { env: launcherEnv });
  await f.ready(lead);

  const leadEnv = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: runStop.id, AGENT_ORCH_TASK: 'lead',
  };
  const nestedStop = await f.newRun('ops-children', leadEnv);
  const workerStop = await f.json([
    'start', nestedStop.id, 'sub', '--agent', 'codex', '--tier', 'standard', '--read-only',
    '--why', 'Nested worker under Gemini lead', '--brief', f.brief('ops-sub', { hold: true }),
  ], { env: leadEnv });
  await f.ready(workerStop);

  // status shows Gemini coordinator and its model/effort.
  const statusOut = (await f.command(['status', runStop.id], { env: launcherEnv })).stdout;
  assert.match(statusOut, /\blead\b.*\bcoordinator\b.*4-neon xhigh/, statusOut);
  assert.match(statusOut, /gemini coordinator: Coordinates operations test/, statusOut);
  assert.match(statusOut, /attempts: 1 gemini coordinator gemini-4-neon/, statusOut);

  // stop stops both Gemini lead and its running nested worker.
  const stopped = await f.command(['stop', runStop.id, 'lead'], { env: launcherEnv });
  assert.match(stopped.stdout, /stopped lead/);
  await eventually(async () => {
    const row = (await f.json(['status', nestedStop.id], { env: launcherEnv })).tasks.find((x) => x.id === 'sub');
    return row?.state === 'stopped' ? row : null;
  }, 'nested worker did not stop when Gemini lead was stopped');

  // 2. cost on a completed Gemini lead with a completed child worker.
  const doneLead = await f.json([
    'start', runStop.id, 'lead-done', '--coordinator', '--agent', 'gemini',
    '--why', 'Measures Gemini lead cost',
    '--brief', f.brief('ops-done', { hold: true }),
  ], { env: launcherEnv });
  await f.ready(doneLead);
  const doneEnv = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: runStop.id, AGENT_ORCH_TASK: 'lead-done',
  };
  const costChildRun = await f.newRun('ops-cost-child', doneEnv);
  await f.json([
    'start', costChildRun.id, 'helper', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'Child spend for Gemini lead cost', '--brief', f.brief('ops-helper', { costUsd: 0.05 }),
  ], { env: doneEnv });
  await f.finished(costChildRun, 'helper');
  f.release(doneLead);
  await f.finished(runStop, 'lead-done');

  const costJson = await f.json(['cost', runStop.id, 'lead-done'], { env: launcherEnv });
  assert.equal(costJson.coordinator, true);
  assert.equal(costJson.tier, null);
  assert.equal(costJson.model, 'gemini-4-neon');
  assert.ok(costJson.ownUsd > 0, `expected positive ownUsd, got ${costJson.ownUsd}`);
  assert.ok(costJson.usd > costJson.ownUsd, `expected total usd (${costJson.usd}) > ownUsd (${costJson.ownUsd})`);
  assert.equal(costJson.tasks, 2);
  const costOut = (await f.command(['cost', runStop.id, 'lead-done'], { env: launcherEnv })).stdout;
  assert.match(costOut, /lead-done \(coordinator, gemini-4-neon, attempt 1\):/);

  // 3. close stops an exited Gemini lead's running child worker; close --all inside lead skips self.
  const runClose = await f.newRun('gemini-lead-close');
  const closeLauncher = f.launchingSession(runClose, 'codex-close-1', 'codex');
  const closeLead = await f.json([
    'start', runClose.id, 'lead', '--coordinator', '--agent', 'gemini',
    '--why', 'Tests close on Gemini lead', '--brief', f.brief('close-lead', { hold: true }),
  ], { env: closeLauncher });
  await f.ready(closeLead);
  const closeEnv = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: runClose.id, AGENT_ORCH_TASK: 'lead',
  };
  await f.json([
    'start', runClose.id, 'own-worker', '--agent', 'codex', '--tier', 'light', '--read-only',
    '--why', 'Own worker in same run', '--brief', f.brief('own-worker'),
  ], { env: closeEnv });
  await f.finished(runClose, 'own-worker');
  assert.deepEqual((await f.json(['close', runClose.id, '--all'], { env: closeEnv })).closed, ['own-worker']);
  assert.equal(readJson(f.taskFile(runClose, 'lead')).closedAt, null);

  const closeNested = await f.newRun('close-nested', closeEnv);
  const liveChild = await f.json([
    'start', closeNested.id, 'live-sub', '--agent', 'codex', '--tier', 'light', '--read-only',
    '--why', 'Still running when lead closes', '--brief', f.brief('live-sub', { hold: true }),
  ], { env: closeEnv });
  await f.ready(liveChild);
  await f.command(['close', runClose.id, 'lead'], { env: closeLauncher });
  assert.ok(readJson(f.taskFile(runClose, 'lead')).closedAt);
  await eventually(async () => {
    const row = (await f.json(['status', closeNested.id], { env: closeLauncher })).tasks.find((x) => x.id === 'live-sub');
    return row?.state === 'stopped' ? row : null;
  }, 'running child was not stopped when Gemini lead closed');

  // 4. takeover stops Gemini lead alone, keeps its running child alive, reparents nested run, and blocks restart.
  const runTakeover = await f.newRun('gemini-lead-takeover');
  const toLauncher = f.launchingSession(runTakeover, 'codex-takeover-1', 'codex');
  const toLead = await f.json([
    'start', runTakeover.id, 'lead', '--coordinator', '--agent', 'gemini', '--handover',
    '--why', 'Takeover test for Gemini lead', '--brief', f.brief('to-lead', { hold: true }),
  ], { env: toLauncher });
  await f.ready(toLead);
  const toEnv = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: runTakeover.id, AGENT_ORCH_TASK: 'lead',
  };
  const toNested = await f.newRun('to-nested', toEnv);
  const toChild = await f.json([
    'start', toNested.id, 'worker', '--agent', 'codex', '--tier', 'light', '--read-only',
    '--why', 'Must survive takeover of Gemini lead', '--brief', f.brief('to-worker', { hold: true }),
  ], { env: toEnv });
  await f.ready(toChild);

  const taken = await f.json(['takeover', runTakeover.id, 'lead'], { env: toLauncher });
  assert.equal(taken.stopped, true);
  assert.deepEqual(taken.reparented, [toNested.id]);
  assert.equal(readJson(path.join(runTakeover.dir, 'run.json')).handover, undefined);
  const childRow = (await f.json(['status', toNested.id], { env: toLauncher })).tasks.find((x) => x.id === 'worker');
  assert.equal(childRow.state, 'running');
  const restart = await f.command(['start', runTakeover.id, 'lead', '--coordinator', '--brief', f.brief('to-again')], { code: 2, env: toLauncher });
  assert.match(restart.stderr, /taken over/);

  f.release(toChild);
  await f.finished(toNested, 'worker');
});

test('queued --coordinator --wait refuses cleanly when Gemini readiness changes before launch', async (t) => {
  const f = await fixture(t);
  const flagFile = path.join(f.root, 'agy-is-ready');
  const toggleScript = [
    'case "$1" in',
    '  --version) echo 1.5.30-fixture ;;',
    `  login) [ -f ${JSON.stringify(flagFile)} ] && exit 0 || exit 1 ;;`,
    '  models) printf "gemini-helium-low\\tGemini Helium (Low)\\ngemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\n" ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n');
  const togglePath = fakeAgyPath(f, 'toggle-ready', toggleScript);

  const spawnQueued = (args, env) => {
    const proc = spawn(process.execPath, [CLI, ...args], {
      cwd: f.repo,
      env: { ...f.env, AGENT_ORCH_MAX_TOTAL: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    const done = new Promise((resolve, reject) => {
      proc.on('error', reject);
      proc.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    t.after(async () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); await done; });
    return { done, stderr: () => stderr };
  };

  // 1. Default lead prepared while Gemini is ready; Gemini becomes unavailable before admission.
  fs.writeFileSync(flagFile, '1');
  const run1 = await f.newRun('queue-gem-to-claude');
  const env1 = { ...seedClaudeLauncher(f, run1, 'claude-queue-1'), PATH: togglePath };
  const blocker1 = await f.start(run1, 'blocker', { agent: 'claude', flags: ['--tier', 'light', '--read-only'], config: { hold: true }, env: env1 });
  await f.ready(blocker1);
  const q1 = spawnQueued(['start', run1.id, 'lead', '--coordinator', '--wait', '1m', '--why', 'Queued lead', '--brief', f.brief('q1')], env1);
  await eventually(() => (q1.stderr().includes('waiting:') ? true : null), 'queued lead did not wait', SLOW);
  fs.rmSync(flagFile);
  f.release(blocker1);
  const res1 = await q1.done;
  await f.finished(run1, 'blocker');
  assert.equal(res1.code, 2, res1.stderr);
  assert.match(res1.stderr, /Gemini became unavailable while waiting \(logged out\), so lead would now run on Claude instead of Gemini; start lead again/);
  assert.equal(fs.existsSync(f.taskFile(run1, 'lead')), false);

  // 2. Default lead prepared while Gemini is unavailable (fallback to Claude); Gemini becomes ready before admission.
  const run2 = await f.newRun('queue-claude-to-gem');
  const env2 = { ...seedClaudeLauncher(f, run2, 'claude-queue-2'), PATH: togglePath };
  const blocker2 = await f.start(run2, 'blocker', { agent: 'claude', flags: ['--tier', 'light', '--read-only'], config: { hold: true }, env: env2 });
  await f.ready(blocker2);
  const q2 = spawnQueued(['start', run2.id, 'lead', '--coordinator', '--wait', '1m', '--why', 'Queued fallback lead', '--brief', f.brief('q2')], env2);
  await eventually(() => (q2.stderr().includes('waiting:') ? true : null), 'queued fallback lead did not wait', SLOW);
  fs.writeFileSync(flagFile, '1');
  f.release(blocker2);
  const res2 = await q2.done;
  await f.finished(run2, 'blocker');
  assert.equal(res2.code, 2, res2.stderr);
  assert.match(res2.stderr, /Gemini became ready while waiting, so lead would now run on Gemini instead of Claude; start lead again/);
  assert.equal(fs.existsSync(f.taskFile(run2, 'lead')), false);

  // 3. Explicit --agent gemini prepared while ready; Gemini becomes unavailable before admission.
  const run3 = await f.newRun('queue-explicit-gem');
  const env3 = { ...seedClaudeLauncher(f, run3, 'claude-queue-3'), PATH: togglePath };
  const blocker3 = await f.start(run3, 'blocker', { agent: 'claude', flags: ['--tier', 'light', '--read-only'], config: { hold: true }, env: env3 });
  await f.ready(blocker3);
  const q3 = spawnQueued(['start', run3.id, 'lead', '--coordinator', '--agent', 'gemini', '--wait', '1m', '--why', 'Queued Gemini lead', '--brief', f.brief('q3')], env3);
  await eventually(() => (q3.stderr().includes('waiting:') ? true : null), 'queued explicit Gemini lead did not wait', SLOW);
  fs.rmSync(flagFile);
  f.release(blocker3);
  const res3 = await q3.done;
  await f.finished(run3, 'blocker');
  assert.equal(res3.code, 2, res3.stderr);
  assert.match(res3.stderr, /Gemini became unavailable while waiting \(logged out\); start lead again/);
  assert.equal(fs.existsSync(f.taskFile(run3, 'lead')), false);
});

test('default --coordinator chooses Claude for --offline, --confine, --auto, and non-session relay args; explicit --agent gemini refuses them upfront', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('claude-only-lead-options');
  const env = seedClaudeLauncher(f, run, 'claude-compat-lead', 'claude-opus-5-6', 'high');

  for (const [id, extraFlags, expectedLeadLine, checkArgv] of [
    ['lead-offline', ['--offline'], /lead: claude \(--offline requires Claude\)/, () => {}],
    ['lead-confine', ['--confine'], /lead: claude \(--confine requires Claude\)/, () => {}],
    ['lead-auto', ['--auto'], /lead: claude \(--auto requires Claude\)/, (argv) => assert.ok(argv.includes('--auto'))],
    ['lead-turns', ['--', '--max-turns', '3'], /lead: claude \(relay argument --max-turns after -- requires Claude\)/, (argv) => assert.equal(argv[argv.indexOf('--max-turns') + 1], '3')],
  ]) {
    const out = await f.command([
      'start', run.id, id, '--coordinator', '--why', `Claude option ${id}`, '--brief', f.brief(id), ...extraFlags,
    ], { env });
    assert.match(out.stdout, expectedLeadLine, out.stdout);
    const task = readJson(f.taskFile(run, id));
    assert.equal(task.agent, 'claude');
    assert.match(task.relay, /claude-delegate[\\/]scripts[\\/]relay\.mjs$/);
    await f.finished(run, id);
    checkArgv(readJson(path.join(task.outDir, 'invocation.json')).argv);
  }

  // Passing only `-- --session <id>` still selects Gemini when Gemini is ready.
  const withSession = await f.command([
    'start', run.id, 'lead-session', '--coordinator', '--why', 'Session passthrough stays Gemini',
    '--brief', f.brief('lead-session'), '--', '--session', 'fixture-gemini',
  ], { env });
  assert.match(withSession.stdout, /lead: gemini \(default: Gemini is ready\)/, withSession.stdout);
  assert.equal(readJson(f.taskFile(run, 'lead-session')).agent, 'gemini');
  await f.finished(run, 'lead-session');

  // With explicit --agent gemini, those options and unsupported relay args refuse exit 2 before recording anything.
  for (const [id, extraFlags, pattern] of [
    ['gem-offline', ['--offline'], /--offline is not supported for gemini/],
    ['gem-confine', ['--confine'], /--confine applies to Claude tasks only/],
    ['gem-auto', ['--auto'], /--auto applies to Claude tasks only/],
    ['gem-turns', ['--', '--max-turns', '3'], /antigravity-delegate does not support relay argument --max-turns after --/],
  ]) {
    const refused = await f.command([
      'start', run.id, id, '--coordinator', '--agent', 'gemini', '--why', `Refused ${id}`, '--brief', f.brief(id), ...extraFlags,
    ], { code: 2, env });
    assert.match(refused.stderr, pattern, refused.stderr);
    assert.equal(fs.existsSync(f.taskFile(run, id)), false, `${id} should not be recorded`);
  }
});

test('ordinary start without --agent on a planned run still checks the plan first and exits 1', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('plan-order-ordinary');
  const planFile = path.join(f.root, 'plan.json');
  writeJson(planFile, {
    goal: 'Planned run validation order',
    tasks: [{
      id: 'planned-task',
      goal: 'Do planned work',
      type: 'research',
      agent: 'claude',
      tier: 'light',
      why: 'Planned work',
      readOnly: true,
      owns: [],
      brief: f.brief('planned-task'),
    }],
  });
  await f.command(['plan', run.id, planFile]);
  const res = await f.command(['start', run.id, 'missing', '--brief', f.brief('missing'), '--why', 'work'], { code: 1 });
  assert.match(res.stderr, /task missing is not in the plan/);
  assert.doesNotMatch(res.stderr, /--agent is required/);
});

test('invalid policy.json reports the policy validation error on --coordinator instead of claiming gemini complex tier is missing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('invalid-policy-lead');
  const env = seedClaudeLauncher(f, run, 'claude-bad-policy');

  const copy = path.join(f.root, 'skill-copy');
  fs.cpSync(path.join(SKILL, 'scripts'), path.join(copy, 'scripts'), { recursive: true });
  const badPolicy = readJson(path.join(SKILL, 'policy.json'));
  badPolicy.claude.tiers.light.model = '';
  writeJson(path.join(copy, 'policy.json'), badPolicy);
  const copyCli = path.join(copy, 'scripts', 'orch.mjs');

  for (const extraFlags of [[], ['--agent', 'gemini']]) {
    const res = spawnSync(
      process.execPath,
      [copyCli, 'start', run.id, 'lead', '--coordinator', ...extraFlags, '--why', 'Bad policy test', '--brief', f.brief('bad-pol')],
      { cwd: f.repo, env: { ...f.env, ...env }, encoding: 'utf8' },
    );
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /claude\.tiers\.light\.model must be a model name/);
    assert.doesNotMatch(res.stderr, /defines no gemini complex tier/);
  }
  assert.equal(fs.existsSync(f.taskFile(run, 'lead')), false);
});

test('lead brief, cost, and rework --tier strings are accurate for both Gemini and Claude leads', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('lead-strings');
  const env = seedClaudeLauncher(f, run, 'claude-strings');

  const gem = await f.json(['start', run.id, 'gem-lead', '--coordinator', '--agent', 'gemini', '--why', 'Gemini strings', '--brief', f.brief('gem-str')], { env });
  await f.finished(run, 'gem-lead');
  const cl = await f.json(['start', run.id, 'cl-lead', '--coordinator', '--agent', 'claude', '--why', 'Claude strings', '--brief', f.brief('cl-str')], { env });
  await f.finished(run, 'cl-lead');

  for (const [id, task] of [['gem-lead', gem], ['cl-lead', cl]]) {
    const brief = fs.readFileSync(path.join(task.outDir, 'orch-brief.md'), 'utf8');
    assert.match(brief, /A lead has no fixed tier budget\./, id);
    assert.doesNotMatch(brief, /follows the main session's model/, id);
    const costOut = (await f.command(['cost', run.id, id], { env })).stdout;
    assert.match(costOut, /budget: none \(a lead has no fixed tier budget\)/, id);
    assert.doesNotMatch(costOut, /coordinator follows the main session's model/, id);
  }

  await f.start(run, 'rev', {
    agent: 'codex',
    flags: ['--read-only'],
    config: { finalMessage: 'VERDICT: changes\n\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":["fix"]}\n```' },
    env,
  });
  await f.finished(run, 'rev');

  const gemRework = await f.command(['rework', run.id, 'gem-lead', '--from', 'rev', '--tier', 'complex'], { code: 2, env });
  assert.match(gemRework.stderr, /runs policy\.json's gemini complex tier/);
  assert.doesNotMatch(gemRework.stderr, /follows the main session's model/);

  const clRework = await f.command(['rework', run.id, 'cl-lead', '--from', 'rev', '--tier', 'complex'], { code: 2, env });
  assert.match(clRework.stderr, /follows the main session's model/);
});
