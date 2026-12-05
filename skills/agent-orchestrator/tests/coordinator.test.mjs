import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { eventually, fixture, jsonl, readJson } from './helpers.mjs';

function seedClaudeLauncher(f, run, sessionId, entries) {
  const env = f.launchingSession(run, sessionId, 'claude');
  const file = path.join(f.claude, 'projects', 'fixture-proj', `${sessionId}.jsonl`);
  jsonl(file, entries);
  return { env, file };
}

function appendJsonl(file, entries) {
  fs.appendFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function assistantEntry(model, effort = undefined) {
  return {
    type: 'assistant',
    timestamp: new Date().toISOString(),
    ...(effort ? { perTurnEffort: effort } : {}),
    message: {
      id: `msg-${Math.random().toString(16).slice(2, 8)}`,
      model,
      content: [{ type: 'text', text: 'working' }],
    },
  };
}

test('start --coordinator reads model and effort from launcher transcript, appends coordinator note, and runs unknown models', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-basic');
  const { env, file } = seedClaudeLauncher(f, run, 'claude-main-1', [
    { type: 'system', subtype: 'init', session_id: 'claude-main-1', model: 'claude-sonnet-5-5' },
    assistantEntry('claude-opus-5-5', 'xhigh'),
  ]);

  const started = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--why', 'Multi-task feature build needs a dedicated coordinator',
    '--brief', f.brief('coord'),
  ], { env });
  assert.equal(started.coordinator, true);
  assert.equal(started.agent, 'claude');
  assert.equal(started.tier, null);
  assert.equal(started.model, 'claude-opus-5-5');
  assert.equal(started.effort, 'xhigh');
  assert.deepEqual(started.attemptModels, { 1: 'claude-opus-5-5' });

  await f.finished(run, 'coord');
  const inv = readJson(path.join(started.outDir, 'invocation.json'));
  assert.equal(inv.argv[inv.argv.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(inv.argv[inv.argv.indexOf('--effort') + 1], 'xhigh');
  assert.equal(inv.depth, '1');
  assert.equal(inv.coordinator, '1');
  assert.equal(inv.run, run.id);
  assert.equal(inv.task, 'coord');

  // Coordinator brief gets coordinator note, not delegated nesting limits.
  const brief = fs.readFileSync(path.join(started.outDir, 'orch-brief.md'), 'utf8');
  assert.match(brief, /## Working as a coordinator/);
  assert.match(brief, /Pull request:/);
  assert.match(brief, /Decisions for the user:/);
  assert.match(brief, /Main-session steps:/);
  assert.match(brief, /close every agent you started before you finish/i);
  assert.match(brief, /You run `claude-opus-5-5` \(coordinator\)/);
  assert.doesNotMatch(brief, /Never forward your whole task/i);
  assert.doesNotMatch(brief, /Never pass its work to a stronger model/i);

  // Unknown model IDs outside policy.json still run and are priced as unknown.
  appendJsonl(file, [assistantEntry('claude-custom-preview-9')]);
  const unknown = await f.json([
    'start', run.id, 'coord-custom', '--coordinator',
    '--why', 'Runs on a preview model outside policy.json',
    '--brief', f.brief('coord-custom', { noCost: true }),
  ], { env });
  assert.equal(unknown.model, 'claude-custom-preview-9');
  assert.equal(unknown.tier, null);
  const doneUnknown = await f.finished(run, 'coord-custom');
  assert.equal(doneUnknown.costUsd, null);

  const costText = (await f.command(['cost', run.id, 'coord-custom'], { env })).stdout;
  assert.match(costText, /coord-custom \(coordinator, claude-custom-preview-9, attempt 1\): unknown itself/);
  assert.match(costText, /budget: none/);
});

test('coordinator re-resolves model at every new attempt (resume, steer interrupt, rework) and records each attempt model', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-model-change');
  const { env, file } = seedClaudeLauncher(f, run, 'claude-main-2', [
    assistantEntry('claude-sonnet-5-5', 'medium'),
  ]);

  // Attempt 1: claude-sonnet-5-5 / medium
  const a1 = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--why', 'Coordinates multi-task work',
    '--brief', f.brief('coord-a1'),
  ], { env });
  assert.equal(a1.model, 'claude-sonnet-5-5');
  assert.equal(a1.effort, 'medium');
  const r1 = await f.finished(run, 'coord');
  assert.ok(r1.session);

  // Main session changes model; manual resume (attempt 2) runs the new model.
  appendJsonl(file, [assistantEntry('claude-opus-5-5', 'high')]);
  const a2 = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--brief', f.brief('coord-a2', { hold: true }),
    '--', '--session', r1.session,
  ], { env });
  assert.equal(a2.attempt, 2);
  assert.equal(a2.model, 'claude-opus-5-5');
  assert.equal(a2.effort, 'high');
  await f.ready(a2);

  // Main session changes model again; an interrupting message (`send --steer`) resumes attempt 3 on the new model.
  appendJsonl(file, [assistantEntry('claude-fable-5-2', 'xhigh')]);
  const steerRes = await f.json(
    ['send', run.id, 'coord', 'Please include the docs update', '--steer'],
    { env: { ...env, FAKE_RELAY_CONFIG: JSON.stringify({}) } },
  );
  assert.ok(steerRes.steer?.resumed || steerRes.steer?.resuming, `expected steer to resume coordinator: ${JSON.stringify(steerRes)}`);
  const a3Task = await eventually(() => {
    const rec = readJson(f.taskFile(run, 'coord'));
    return rec.attempt === 3 ? rec : null;
  }, 'interrupt did not start attempt 3');
  assert.equal(a3Task.model, 'claude-fable-5-2');
  assert.equal(a3Task.effort, 'xhigh');
  await f.finished(run, 'coord');
  const inv3 = readJson(path.join(a3Task.outDir, 'invocation.json'));
  assert.equal(inv3.argv[inv3.argv.indexOf('--model') + 1], 'claude-fable-5-2');
  assert.equal(inv3.argv[inv3.argv.indexOf('--effort') + 1], 'xhigh');

  // Rework (attempt 4) also re-resolves the main session's latest model.
  await f.start(run, 'rev', {
    agent: 'codex',
    flags: ['--read-only'],
    config: { finalMessage: 'VERDICT: changes\n\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":["fix edge case"]}\n```' },
    env,
  });
  await f.finished(run, 'rev');

  appendJsonl(file, [assistantEntry('claude-haiku-5-5', 'low')]);
  const reworked = await f.json(['rework', run.id, 'coord', '--from', 'rev'], { env });
  assert.equal(reworked.started.attempt, 4);
  assert.equal(reworked.started.model, 'claude-haiku-5-5');
  assert.equal(reworked.started.effort, 'low');
  await f.finished(run, 'coord');

  const finalRecord = readJson(f.taskFile(run, 'coord'));
  assert.deepEqual(finalRecord.attemptModels, {
    1: 'claude-sonnet-5-5',
    2: 'claude-opus-5-5',
    3: 'claude-fable-5-2',
    4: 'claude-haiku-5-5',
  });
  const row = (await f.json(['status', run.id], { env })).tasks.find((task) => task.id === 'coord');
  const modelsByAttempt = Object.fromEntries(row.attempts.map((a) => [a.n, a.model]));
  assert.deepEqual(modelsByAttempt, {
    1: 'claude-sonnet-5-5',
    2: 'claude-opus-5-5',
    3: 'claude-fable-5-2',
    4: 'claude-haiku-5-5',
  });
});

test('coordinator has main-session standing (any tier, parallel limit 8, fresh nesting) and cannot pass it down', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('coord-standing');
  const { env } = seedClaudeLauncher(f, parent, 'claude-main-3', [
    assistantEntry('claude-haiku-5-5', 'low'),
  ]);

  // Coordinator runs on Haiku (light model), yet holds main-session standing.
  const coord = await f.json([
    'start', parent.id, 'coord', '--coordinator',
    '--why', 'Coordinates several tasks even when main session runs Haiku',
    '--brief', f.brief('coord-standing'),
  ], { env });
  await f.finished(parent, 'coord');

  // Compare with a regular delegated light task.
  await f.start(parent, 'light-worker', { agent: 'claude', flags: ['--tier', 'light'], env });
  await f.finished(parent, 'light-worker');

  const lightEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'light-worker' };
  const lightChildRun = await f.newRun('from-light', lightEnv);
  const refusedComplex = await f.command([
    'start', lightChildRun.id, 'too-strong', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Should be refused for light delegated agent', '--brief', f.brief('too-strong'),
  ], { code: 2, env: lightEnv });
  assert.match(refusedComplex.stderr, /stronger/);

  // Inside the coordinator (even with an inherited AGENT_ORCH_MAX_TIER=light), complex and frontier succeed!
  const coordEnv = {
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_COORDINATOR: '1',
    AGENT_ORCH_RUN: parent.id,
    AGENT_ORCH_TASK: 'coord',
    AGENT_ORCH_MAX_TIER: 'light',
  };
  const coordRun = await f.newRun('from-coord', coordEnv);
  const complexTask = await f.json([
    'start', coordRun.id, 'w-complex', '--agent', 'codex', '--tier', 'complex', '--read-only',
    '--why', 'Coordinator can start complex tasks', '--brief', f.brief('w-complex'),
  ], { env: coordEnv });
  assert.equal(complexTask.tier, 'complex');
  assert.equal(complexTask.startDepth, 0);
  await f.finished(coordRun, 'w-complex');

  const frontierTask = await f.json([
    'start', coordRun.id, 'w-frontier', '--agent', 'claude', '--tier', 'frontier', '--read-only',
    '--why', 'Coordinator can start frontier tasks', '--brief', f.brief('w-frontier'),
  ], { env: coordEnv });
  assert.equal(frontierTask.tier, 'frontier');
  await f.finished(coordRun, 'w-frontier');

  // Child of coordinator gets depth 1 and NO coordinator standing, and its brief counts depth from coordinator.
  const childLight = await f.json([
    'start', coordRun.id, 'w-light', '--agent', 'claude', '--tier', 'light',
    '--why', 'Child task under coordinator', '--brief', f.brief('w-light'),
  ], { env: coordEnv });
  await f.finished(coordRun, 'w-light');
  const childInv = readJson(path.join(childLight.outDir, 'invocation.json'));
  assert.equal(childInv.depth, '1');
  assert.equal(childInv.coordinator, null);
  const childBrief = fs.readFileSync(path.join(childLight.outDir, 'orch-brief.md'), 'utf8');
  assert.match(childBrief, /Run at most 6 at a time/);
  assert.match(childBrief, /You are 1 level below the user's session/);

  // Even if the child tries setting AGENT_ORCH_COORDINATOR=1, its task record is not a coordinator, so its rank cap holds!
  const forgedEnv = {
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_COORDINATOR: '1',
    AGENT_ORCH_RUN: coordRun.id,
    AGENT_ORCH_TASK: 'w-light',
  };
  const grandRun = await f.newRun('from-child', forgedEnv);
  const forgedRefusal = await f.command([
    'start', grandRun.id, 'grand', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Child must not forge coordinator standing', '--brief', f.brief('grand'),
  ], { code: 2, env: forgedEnv });
  assert.match(forgedRefusal.stderr, /stronger/);

  // Coordinator gets the main parallel limit (8), whereas a depth-1 delegated agent is capped at 6.
  const held = [];
  for (let i = 1; i <= 7; i++) {
    const task = await f.json([
      'start', coordRun.id, `p-${i}`, '--agent', 'claude', '--tier', 'light', '--read-only',
      '--why', 'Check parallel limit of 8 inside coordinator', '--brief', f.brief(`p-${i}`, { hold: true }),
    ], { env: coordEnv });
    held.push(task);
  }
  for (const task of held) await f.ready(task);
  assert.equal(held.length, 7);
  for (const task of held) f.release(task);
  for (let i = 1; i <= 7; i++) await f.finished(coordRun, `p-${i}`);
});

test('coordinator refusals: delegated agent, nested coordinator, --agent/--tier, non-Claude host, missing model', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-refusals');
  const { env } = seedClaudeLauncher(f, run, 'claude-main-4', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  const brief = f.brief('refuse-brief');

  // --coordinator with --agent is refused
  const withAgent = await f.command([
    'start', run.id, 'bad1', '--coordinator', '--agent', 'claude', '--why', 'bad', '--brief', brief,
  ], { code: 2, env });
  assert.match(withAgent.stderr, /--coordinator cannot be combined with --agent/);

  // --coordinator with --tier is refused
  const withTier = await f.command([
    'start', run.id, 'bad2', '--coordinator', '--tier', 'complex', '--why', 'bad', '--brief', brief,
  ], { code: 2, env });
  assert.match(withTier.stderr, /--coordinator cannot be combined with --tier/);

  // --coordinator with --model or --effort is refused
  const withModel = await f.command([
    'start', run.id, 'bad3', '--coordinator', '--model', 'claude-opus-5-5', '--why', 'bad', '--brief', brief,
  ], { code: 2, env });
  assert.match(withModel.stderr, /takes no --model or --effort/);

  // Delegated agent (depth > 0) cannot start a coordinator
  const delegatedEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'some-task' };
  const nestedRun = await f.newRun('from-delegated', delegatedEnv);
  const fromDelegated = await f.command([
    'start', nestedRun.id, 'bad4', '--coordinator', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: delegatedEnv });
  assert.match(fromDelegated.stderr, /only a main session \(depth 0\) may start a coordinator/);

  // Another coordinator cannot start a coordinator
  const coordEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord' };
  const fromCoord = await f.command([
    'start', nestedRun.id, 'bad5', '--coordinator', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: coordEnv });
  assert.match(fromCoord.stderr, /only a main session \(depth 0\) may start a coordinator/);

  // Non-Claude launcher (Codex) is refused
  const codexRun = await f.newRun('codex-host');
  const codexEnv = f.launchingSession(codexRun, 'codex-main-1', 'codex');
  const fromCodex = await f.command([
    'start', codexRun.id, 'bad6', '--coordinator', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: codexEnv });
  assert.match(fromCodex.stderr, /not Claude Code/);

  // Claude launcher with missing transcript is refused
  const noTranscriptRun = await f.newRun('no-transcript');
  const noTranscriptEnv = f.launchingSession(noTranscriptRun, 'missing-session-id', 'claude');
  const missing = await f.command([
    'start', noTranscriptRun.id, 'bad7', '--coordinator', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: noTranscriptEnv });
  assert.match(missing.stderr, /transcript for session missing-session-id was not found/);

  // Claude launcher with transcript that has no model entry is refused
  const emptyModelRun = await f.newRun('no-model');
  const { env: emptyEnv } = seedClaudeLauncher(f, emptyModelRun, 'claude-empty-1', [
    { type: 'user', message: { role: 'user', content: 'hello' } },
  ]);
  const noModel = await f.command([
    'start', emptyModelRun.id, 'bad8', '--coordinator', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: emptyEnv });
  assert.match(noModel.stderr, /no assistant model entry found/);
});

test('status, stats, cost, wait, result, stop/close tree, and dashboard handle coordinator tasks cleanly', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-views');
  const { env } = seedClaudeLauncher(f, run, 'claude-main-5', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);

  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--why', 'Coordinates a multi-task run',
    '--brief', f.brief('coord-hold', { hold: true, finalMessage: 'Coordinator hand-back complete.' }),
  ], { env });
  await f.ready(coord);

  // Start a held child task inside a nested run owned by the coordinator.
  const coordEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord' };
  const childRun = await f.newRun('coord-children', coordEnv);
  const child = await f.json([
    'start', childRun.id, 'sub', '--agent', 'codex', '--tier', 'standard', '--read-only',
    '--why', 'Subtask started by coordinator', '--brief', f.brief('sub-hold', { hold: true }),
  ], { env: coordEnv });
  await f.ready(child);

  // Dashboard /api/state exposes the coordinator cleanly with coordinator: true and its model.
  const dash = await f.dashboard();
  const state = await dash.json('/api/state');
  const section = state.find((s) => s.tasks.some((task) => task.id === 'coord'));
  assert.ok(section, 'coordinator appears on the dashboard');
  const dashCoord = section.tasks.find((task) => task.id === 'coord');
  assert.equal(dashCoord.coordinator, true);
  assert.equal(dashCoord.tier, null);
  assert.equal(dashCoord.model, 'claude-opus-5-5');

  // status shows coordinator with its model
  const statusOut = (await f.command(['status', run.id], { env })).stdout;
  assert.match(statusOut, /\bcoord\b.*\bcoordinator\b.*opus-5-5 high/);
  assert.match(statusOut, /claude coordinator: Coordinates a multi-task run/);

  // stop on the coordinator stops both the coordinator and the task it started!
  const stopped = await f.command(['stop', run.id, 'coord'], { env });
  assert.match(stopped.stdout, /stopped coord/);
  const childStatus = await eventually(async () => {
    const row = (await f.json(['status', childRun.id], { env })).tasks.find((task) => task.id === 'sub');
    return row && row.state !== 'running' ? row : null;
  }, 'child task did not stop when coordinator was stopped');
  assert.equal(childStatus.state, 'stopped');

  // Run a second coordinator to completion to verify wait, result, stats, and cost.
  const coord2 = await f.json([
    'start', run.id, 'coord-done', '--coordinator',
    '--why', 'Finishes cleanly for wait, result, stats and cost checks',
    '--brief', f.brief('coord-done', { finalMessage: 'PR #1 opened; all gates passed.' }),
  ], { env });
  const waited = await f.command(['wait', run.id, 'coord-done', '--timeout', '15s'], { env });
  assert.match(waited.stdout, /coord-done/);

  const resOut = (await f.command(['result', run.id, 'coord-done'], { env })).stdout;
  assert.match(resOut, /task coord-done → coordinator/);
  assert.match(resOut, /PR #1 opened; all gates passed\./);

  const statsJson = await f.json(['stats', run.id], { env });
  const coordGroup = statsJson.byAgentTierType.find((g) => g.tier === 'coordinator');
  assert.ok(coordGroup, 'stats groups coordinator tasks under tier "coordinator"');
  assert.equal(coordGroup.agent, 'claude');

  const statsOut = (await f.command(['stats', run.id], { env })).stdout;
  assert.match(statsOut, /claude coordinator write/);

  const costJson = await f.json(['cost', run.id, 'coord-done'], { env });
  assert.equal(costJson.coordinator, true);
  assert.equal(costJson.tier, null);
  assert.equal(costJson.model, 'claude-opus-5-5');
  assert.ok(costJson.ownUsd > 0);
  const costOut = (await f.command(['cost', run.id, 'coord-done'], { env })).stdout;
  assert.match(costOut, /coord-done \(coordinator, claude-opus-5-5, attempt 1\): \$0\.01 itself/);
});

test('parked coordinator resumed by a message re-resolves model, and coordinator dispatch runs at main standing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-park-dispatch');
  const { env, file } = seedClaudeLauncher(f, run, 'claude-main-6', [
    assistantEntry('claude-sonnet-5-5', 'medium'),
  ]);

  // Start a coordinator that parks (waiting on a condition that never triggers on its own).
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--why', 'Parks while waiting for work, then resumes on message',
    '--brief', f.brief('coord-park', {
      hold: true,
      finalMessage: 'PARKED: waits for external check\n\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```',
    }),
  ], { env });
  await f.ready(coord);
  const coordEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord' };
  await f.command(['park-until', '--every', '1m', '--', 'false'], { env: coordEnv });
  f.release(coord);

  await eventually(async () => {
    const row = (await f.json(['status', run.id], { env })).tasks.find((task) => task.id === 'coord');
    return row?.phase === 'parked' ? row : null;
  }, 'coordinator did not enter parked state');

  // Switch the main session's model, then send a message to wake the parked coordinator.
  appendJsonl(file, [assistantEntry('claude-opus-5-5', 'high')]);
  await f.command(['send', run.id, 'coord', 'Carry on with the updated plan'], {
    env: { ...env, FAKE_RELAY_CONFIG: JSON.stringify({}) },
  });
  // `status` triggers park revival/check if watcher hasn't woken yet; wait for attempt 2.
  const resumed = await eventually(async () => {
    const rec = readJson(f.taskFile(run, 'coord'));
    return rec.attempt === 2 ? rec : null;
  }, 'parked coordinator was not resumed by message');
  assert.equal(resumed.model, 'claude-opus-5-5');
  assert.equal(resumed.effort, 'high');
  assert.deepEqual(resumed.attemptModels, { 1: 'claude-sonnet-5-5', 2: 'claude-opus-5-5' });
  await f.finished(run, 'coord');

  // Coordinator can `dispatch` a planned run containing complex and frontier tasks.
  const childRun = await f.newRun('coord-plan', coordEnv);
  const planFile = path.join(f.root, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
    goal: 'Dispatch test under coordinator',
    acceptance: ['both tasks finish'],
    tasks: [
      { id: 't-complex', goal: 'Run complex analysis', agent: 'codex', tier: 'complex', why: 'complex work', type: 'research', readOnly: true, owns: [], brief: f.brief('t-complex'), check: 'exit 0' },
      { id: 't-frontier', goal: 'Run frontier analysis', agent: 'claude', tier: 'frontier', why: 'frontier work', type: 'research', readOnly: true, owns: [], brief: f.brief('t-frontier'), check: 'exit 0' },
    ],
  }));
  await f.command(['plan', childRun.id, planFile], { env: coordEnv });
  const dispatched = await f.json(['dispatch', childRun.id], { env: coordEnv });
  assert.deepEqual(dispatched.started.map((s) => s.id).sort(), ['t-complex', 't-frontier']);
  await f.finished(childRun, 't-complex');
  await f.finished(childRun, 't-frontier');
});
