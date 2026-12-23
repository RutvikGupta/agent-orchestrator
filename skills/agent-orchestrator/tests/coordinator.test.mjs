import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson } from './helpers.mjs';

const SKILL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

test('start --coordinator reads model and effort from launcher transcript, appends coordinator note, resolves retired 5.5 models, and runs unknown models', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-basic');
  const { env, file } = seedClaudeLauncher(f, run, 'claude-main-1', [
    { type: 'system', subtype: 'init', session_id: 'claude-main-1', model: 'claude-sonnet-5-6' },
    assistantEntry('claude-opus-5-6', 'xhigh'),
  ]);

  const started = await f.json([
    'start', run.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Multi-task feature build needs a dedicated coordinator',
    '--brief', f.brief('coord'),
  ], { env });
  assert.equal(started.coordinator, true);
  assert.equal(started.agent, 'claude');
  assert.equal(started.tier, null);
  assert.equal(started.model, 'claude-opus-5-6');
  assert.equal(started.effort, 'xhigh');
  assert.deepEqual(started.attemptModels, { 1: 'claude-opus-5-6' });

  await f.finished(run, 'coord');
  const inv = readJson(path.join(started.outDir, 'invocation.json'));
  assert.equal(inv.argv[inv.argv.indexOf('--model') + 1], 'claude-opus-5-6');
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
  assert.match(brief, /You are a lead.*SKILL\.md first, then its .references\/coordinator\.md/);
  assert.match(brief, /Run up to 10 workers at a time, within the machine-wide agent limit/);
  assert.match(brief, /Stay active\. Keep the team full.*small pieces that no worker holds\. Never edit a worker's files or review your own work/);
  assert.ok(brief.includes(`${path.dirname(run.dir)}/$AGENT_ORCH_RUN/reports.md`), 'the report path is under this state root');
  assert.match(brief, /Each hour, .*\/\$AGENT_ORCH_RUN\/reports\.md.*slow <run>.*Every second report also answers.*under an hour, write one report at the end/);
  assert.match(brief, /You run `claude-opus-5-6` \(coordinator\)/);
  assert.doesNotMatch(brief, /Never forward your whole task/i);
  assert.doesNotMatch(brief, /Never pass its work to a stronger model/i);

  // Retired 5.5 launcher model resolves to 5.6.
  appendJsonl(file, [assistantEntry('claude-opus-5-5', 'high')]);
  const retired = await f.json([
    'start', run.id, 'coord-retired', '--coordinator', '--agent', 'claude',
    '--why', 'Retired 5.5 main session resolves to 5.6',
    '--brief', f.brief('coord-retired'),
  ], { env });
  assert.deepEqual([retired.model, retired.effort], ['claude-opus-5-6', 'high']);
  await f.finished(run, 'coord-retired');

  // Unknown model IDs outside policy.json still run and are priced as unknown.
  appendJsonl(file, [assistantEntry('claude-custom-preview-9')]);
  const unknown = await f.json([
    'start', run.id, 'coord-custom', '--coordinator', '--agent', 'claude',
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
    assistantEntry('claude-sonnet-5-6', 'medium'),
  ]);

  // Attempt 1: claude-sonnet-5-6 / medium
  const a1 = await f.json([
    'start', run.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Coordinates multi-task work',
    '--brief', f.brief('coord-a1'),
  ], { env });
  assert.equal(a1.model, 'claude-sonnet-5-6');
  assert.equal(a1.effort, 'medium');
  const r1 = await f.finished(run, 'coord');
  assert.ok(r1.session);

  // Main session changes model; manual resume (attempt 2) runs the new model.
  appendJsonl(file, [assistantEntry('claude-opus-5-6', 'high')]);
  const a2 = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--brief', f.brief('coord-a2', { hold: true }),
    '--', '--session', r1.session,
  ], { env });
  assert.equal(a2.attempt, 2);
  assert.equal(a2.model, 'claude-opus-5-6');
  assert.equal(a2.effort, 'high');
  await f.ready(a2);

  // Main session moves to Fable 5.2, which is retired, so the coordinator runs its replacement at the
  // main session's effort; an interrupting message (`send --steer`) resumes attempt 3 on the new model.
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
  assert.equal(a3Task.model, 'claude-opus-5-6');
  assert.equal(a3Task.effort, 'xhigh');
  await f.finished(run, 'coord');
  const inv3 = readJson(path.join(a3Task.outDir, 'invocation.json'));
  assert.equal(inv3.argv[inv3.argv.indexOf('--model') + 1], 'claude-opus-5-6');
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
    1: 'claude-sonnet-5-6',
    2: 'claude-opus-5-6',
    3: 'claude-opus-5-6',
    4: 'claude-haiku-5-5',
  });
  const row = (await f.json(['status', run.id], { env })).tasks.find((task) => task.id === 'coord');
  const modelsByAttempt = Object.fromEntries(row.attempts.map((a) => [a.n, a.model]));
  assert.deepEqual(modelsByAttempt, {
    1: 'claude-sonnet-5-6',
    2: 'claude-opus-5-6',
    3: 'claude-opus-5-6',
    4: 'claude-haiku-5-5',
  });
});

test('coordinator has main-session standing (any tier, parallel limit 10, fresh nesting) and cannot pass it down', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('coord-standing');
  const { env } = seedClaudeLauncher(f, parent, 'claude-main-3', [
    assistantEntry('claude-haiku-5-5', 'low'),
  ]);

  // Coordinator runs on Haiku (light model), yet holds main-session standing while running.
  const coord = await f.json([
    'start', parent.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Coordinates several tasks even when main session runs Haiku',
    '--brief', f.brief('coord-standing', { hold: true }),
  ], { env });
  await f.ready(coord);

  // Compare with a regular delegated light task.
  await f.start(parent, 'light-worker', { agent: 'claude', flags: ['--tier', 'light', '--read-only'], env });
  await f.finished(parent, 'light-worker');

  const lightEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'light-worker' };
  const lightChildRun = await f.newRun('from-light', lightEnv);
  const refusedComplex = await f.command([
    'start', lightChildRun.id, 'too-strong', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Should be refused for light delegated agent', '--brief', f.brief('too-strong'),
  ], { code: 2, env: lightEnv });
  assert.match(refusedComplex.stderr, /stronger/);

  // Inside the running coordinator (even with an inherited AGENT_ORCH_MAX_TIER=light), complex and frontier succeed!
  const coordEnv = {
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_COORDINATOR: '1',
    AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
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

  // Once the coordinator exits, its standing ends (fails closed).
  f.release(coord);
  await f.finished(parent, 'coord');
  const afterExit = await f.command([
    'start', coordRun.id, 'after-exit', '--agent', 'codex', '--tier', 'complex', '--read-only',
    '--why', 'Finished coordinator must not keep standing', '--brief', f.brief('after-exit'),
  ], { code: 2, env: coordEnv });
  assert.match(afterExit.stderr, /stronger|ceiling/i);
});

test('a running coordinator manages its own run and its descendants and survives close --all', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-owner');
  const { env } = seedClaudeLauncher(f, run, 'claude-owner', [assistantEntry('claude-sonnet-5-5')]);
  const unrelated = await f.newRun('unrelated');
  f.launchingSession(unrelated, 'claude-owner');
  await f.start(run, 'worker', { env, flags: ['--read-only'] });
  await f.finished(run, 'worker');
  const workerEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'worker' };
  const nested = await f.newRun('from-worker', workerEnv);
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--handover', '--why', 'Manage existing tasks',
    '--brief', f.brief('coord', { hold: true }),
  ], { env });
  await f.ready(coord);
  const coordEnv = {
    ...workerEnv, AGENT_ORCH_TASK: 'coord', AGENT_ORCH_COORDINATOR: '1',
    AGENT_ORCH_COORDINATOR_ATTEMPT: String(coord.attempt),
  };

  const accept = ['accept', run.id, 'worker'];
  await f.command(accept, { code: 4, env: workerEnv });
  await f.command(accept, { code: 4, env: { ...coordEnv, AGENT_ORCH_COORDINATOR_ATTEMPT: '0' } });
  await f.command(accept, { env: coordEnv });
  assert.deepEqual(readJson(f.taskFile(run, 'worker')).acceptedActor, {
    agent: 'delegated-agent', run: run.id, task: 'coord',
  });
  await f.command(['worktree', unrelated.id, 'outside', '--no-prep'], { code: 4, env: coordEnv });

  // A RUN directory can be an alias for this run or a separate copy carrying the same id.
  const alias = path.join(f.root, 'run-link');
  fs.symlinkSync(run.dir, alias, 'dir');
  assert.equal((await f.json(['status', alias], { env: coordEnv })).ownership.mine, true);
  const copy = path.join(f.root, 'archived-run');
  fs.mkdirSync(copy);
  fs.copyFileSync(path.join(run.dir, 'run.json'), path.join(copy, 'run.json'));
  await f.command(['worktree', copy, 'outside', '--no-prep'], { code: 4, env: coordEnv });

  // The same task id in a sibling's nested run is an ordinary close target.
  await f.command(['worktree', nested.id, 'coord', '--no-prep'], { env: coordEnv });
  assert.deepEqual((await f.json(['close', nested.id, '--all'], { env: coordEnv })).closed, ['coord']);
  assert.deepEqual((await f.json(['close', run.id, '--all'], { env: coordEnv })).closed, ['worker']);
  assert.ok(readJson(f.taskFile(run, 'worker')).closedAt);
  assert.ok(!readJson(f.taskFile(run, 'coord')).closedAt);

  f.release(coord);
  assert.equal((await f.finished(run, 'coord')).state, 'completed');
  await f.command(['worktree', run.id, 'late', '--no-prep'], { code: 4, env: coordEnv });
});

test('a coordinator waiting on its run claims a held sibling and leaves its own hold for the launcher', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-hold-notice');
  const { env } = seedClaudeLauncher(f, run, 'claude-holds', [assistantEntry('claude-sonnet-5-5')]);
  await f.command(['worktree', run.id, 'worker', '--no-prep'], { env });
  const worker = await f.start(run, 'worker', { env, config: { hold: true } });
  await f.ready(worker);
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--handover', '--why', 'Manage the worker',
    '--brief', f.brief('coord', { hold: true }),
  ], { env });
  await f.ready(coord);

  const waitEnv = { ...env, AGENT_ORCH_HOLD_AFTER: '1ms' };
  const coordEnv = {
    ...waitEnv, AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: coord.id,
    AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: String(coord.attempt),
  };
  const wait = ['wait', run.id, '--timeout', '100ms'];
  const coordWait = await f.json(wait, { env: coordEnv, code: 5 });
  assert.ok(coordWait.tasks.find((task) => task.id === coord.id)?.held);
  assert.deepEqual(coordWait.attention.filter((a) => a.kind === 'held').map((a) => a.task), ['worker']);
  const launcherWait = await f.json(wait, { env: waitEnv, code: 5 });
  assert.deepEqual(launcherWait.attention.filter((a) => a.kind === 'held').map((a) => a.task), ['coord']);
});

test('coordinator refusals: delegated agent, nested coordinator, --agent/--tier, non-Claude host, missing model', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-refusals');
  const { env } = seedClaudeLauncher(f, run, 'claude-main-4', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  const brief = f.brief('refuse-brief');

  // --coordinator with --agent codex is refused with a reason
  const withAgent = await f.command([
    'start', run.id, 'bad1', '--coordinator', '--agent', 'codex', '--why', 'bad', '--brief', brief,
  ], { code: 2, env });
  assert.match(withAgent.stderr, /--coordinator cannot run on --agent codex/);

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
  const coordEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord' };
  const fromCoord = await f.command([
    'start', nestedRun.id, 'bad5', '--coordinator', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: coordEnv });
  assert.match(fromCoord.stderr, /only a main session \(depth 0\) may start a coordinator/);

  // Non-Claude launcher (Codex) is refused for a Claude coordinator
  const codexRun = await f.newRun('codex-host');
  const codexEnv = f.launchingSession(codexRun, 'codex-main-1', 'codex');
  const fromCodex = await f.command([
    'start', codexRun.id, 'bad6', '--coordinator', '--agent', 'claude', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: codexEnv });
  assert.match(fromCodex.stderr, /not Claude Code/);

  // Claude launcher with missing transcript is refused for a Claude coordinator
  const noTranscriptRun = await f.newRun('no-transcript');
  const noTranscriptEnv = f.launchingSession(noTranscriptRun, 'missing-session-id', 'claude');
  const missing = await f.command([
    'start', noTranscriptRun.id, 'bad7', '--coordinator', '--agent', 'claude', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: noTranscriptEnv });
  assert.match(missing.stderr, /transcript for session missing-session-id was not found/);

  // Claude launcher with transcript that has no model entry is refused for a Claude coordinator
  const emptyModelRun = await f.newRun('no-model');
  const { env: emptyEnv } = seedClaudeLauncher(f, emptyModelRun, 'claude-empty-1', [
    { type: 'user', message: { role: 'user', content: 'hello' } },
  ]);
  const noModel = await f.command([
    'start', emptyModelRun.id, 'bad8', '--coordinator', '--agent', 'claude', '--why', 'bad', '--brief', brief,
  ], { code: 2, env: emptyEnv });
  assert.match(noModel.stderr, /no assistant model entry found/);
});

test('status, stats, cost, wait, result, stop/close tree, and dashboard handle coordinator tasks cleanly', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-views');
  const { env } = seedClaudeLauncher(f, run, 'claude-main-5', [
    assistantEntry('claude-opus-5-6', 'high'),
  ]);

  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Coordinates a multi-task run',
    '--brief', f.brief('coord-hold', { hold: true, finalMessage: 'Coordinator hand-back complete.' }),
  ], { env });
  await f.ready(coord);

  // Start a held child task inside a nested run owned by the coordinator.
  const coordEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord' };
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
  assert.equal(dashCoord.model, 'claude-opus-5-6');

  // status shows coordinator with its model
  const statusOut = (await f.command(['status', run.id], { env })).stdout;
  assert.match(statusOut, /\bcoord\b.*\bcoordinator\b.*opus-5-6 high/);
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
    'start', run.id, 'coord-done', '--coordinator', '--agent', 'claude',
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
  assert.equal(costJson.model, 'claude-opus-5-6');
  assert.ok(costJson.ownUsd > 0);
  const costOut = (await f.command(['cost', run.id, 'coord-done'], { env })).stdout;
  assert.match(costOut, /coord-done \(coordinator, claude-opus-5-6, attempt 1\): \$0\.01 itself/);
});

test('parked coordinator resumed by a message re-resolves model, and coordinator dispatch runs at main standing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-park-dispatch');
  const { env, file } = seedClaudeLauncher(f, run, 'claude-main-6', [
    assistantEntry('claude-sonnet-5-6', 'medium'),
  ]);

  // Start a coordinator that parks (waiting on a condition that never triggers on its own).
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Parks while waiting for work, then resumes on message',
    '--brief', f.brief('coord-park', {
      hold: true,
      finalMessage: 'PARKED: waits for external check\n\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```',
    }),
  ], { env });
  await f.ready(coord);
  const coordEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord' };
  await f.command(['park-until', '--every', '1m', '--', 'false'], { env: coordEnv });
  f.release(coord);

  await eventually(async () => {
    const row = (await f.json(['status', run.id], { env })).tasks.find((task) => task.id === 'coord');
    return row?.phase === 'parked' ? row : null;
  }, 'coordinator did not enter parked state');

  // Switch the main session's model, then send a message to wake the parked coordinator.
  appendJsonl(file, [assistantEntry('claude-opus-5-6', 'high')]);
  await f.command(['send', run.id, 'coord', 'Carry on with the updated plan'], {
    env: { ...env, FAKE_RELAY_CONFIG: JSON.stringify({ hold: true }) },
  });
  // `status` triggers park revival/check if watcher hasn't woken yet; wait for attempt 2.
  const resumed = await eventually(async () => {
    const rec = readJson(f.taskFile(run, 'coord'));
    return rec.attempt === 2 ? rec : null;
  }, 'parked coordinator was not resumed by message');
  await f.ready({ outDir: resumed.outDir });
  assert.equal(resumed.model, 'claude-opus-5-6');
  assert.equal(resumed.effort, 'high');
  assert.deepEqual(resumed.attemptModels, { 1: 'claude-sonnet-5-6', 2: 'claude-opus-5-6' });

  // Coordinator can `dispatch` a planned run containing complex and frontier tasks while running.
  const resumedCoordEnv = {
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_COORDINATOR: '1',
    AGENT_ORCH_COORDINATOR_ATTEMPT: '2',
    AGENT_ORCH_RUN: run.id,
    AGENT_ORCH_TASK: 'coord',
  };
  const childRun = await f.newRun('coord-plan', resumedCoordEnv);
  const planFile = path.join(f.root, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({
    goal: 'Dispatch test under coordinator',
    acceptance: ['both tasks finish'],
    tasks: [
      { id: 't-complex', goal: 'Run complex analysis', agent: 'codex', tier: 'complex', why: 'complex work', type: 'research', readOnly: true, owns: [], brief: f.brief('t-complex'), check: 'exit 0' },
      { id: 't-frontier', goal: 'Run frontier analysis', agent: 'claude', tier: 'frontier', why: 'frontier work', type: 'research', readOnly: true, owns: [], brief: f.brief('t-frontier'), check: 'exit 0' },
    ],
  }));
  await f.command(['plan', childRun.id, planFile], { env: resumedCoordEnv });
  const dispatched = await f.json(['dispatch', childRun.id], { env: resumedCoordEnv });
  assert.deepEqual(dispatched.started.map((s) => s.id).sort(), ['t-complex', 't-frontier']);
  await f.finished(childRun, 't-complex');
  await f.finished(childRun, 't-frontier');
  f.release({ outDir: resumed.outDir });
  await f.finished(run, 'coord');
});

test('Finding 1: coordinator standing fails closed on missing identity or stale attempt', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-f1');
  const { env } = seedClaudeLauncher(f, run, 'claude-f1', [
    assistantEntry('claude-haiku-5-5', 'low'),
  ]);

  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--why', 'Standing boundary test',
    '--brief', f.brief('coord-f1', { hold: true }),
  ], { env });
  await f.ready(coord);

  const childRun = await f.newRun('f1-child', {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord',
  });
  const refusedMissing = await f.command([
    'start', childRun.id, 'no-id', '--agent', 'codex', '--tier', 'complex', '--read-only',
    '--why', 'Incomplete identity must not bypass ceiling', '--brief', f.brief('no-id'),
  ], { code: 2, env: { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_MAX_TIER: 'light' } });
  assert.match(refusedMissing.stderr, /ceiling|stronger/i);

  const refusedStale = await f.command([
    'start', childRun.id, 'stale-attempt', '--agent', 'codex', '--tier', 'complex', '--read-only',
    '--why', 'Stale attempt must not grant standing', '--brief', f.brief('stale-attempt'),
  ], {
    code: 2,
    env: {
      AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '99',
      AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord', AGENT_ORCH_MAX_TIER: 'light',
    },
  });
  assert.match(refusedStale.stderr, /ceiling|stronger/i);

  f.release(coord);
  await f.finished(run, 'coord');
});

test('Finding 3: parked coordinator condition runs without coordinator standing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-f3');
  const { env } = seedClaudeLauncher(f, run, 'claude-f3', [
    assistantEntry('claude-haiku-5-5', 'low'),
  ]);
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--why', 'Park condition standing check',
    '--brief', f.brief('coord-f3', {
      hold: true,
      finalMessage: 'PARKED: waiting\n\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```',
    }),
  ], { env });
  await f.ready(coord);

  const condDump = path.join(f.root, 'cond-env.txt');
  const coordEnv = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord',
  };
  await f.command([
    'park-until', '--every', '30s', '--',
    'sh', '-c', `printf '%s|%s' "\${AGENT_ORCH_COORDINATOR:-}" "\${AGENT_ORCH_COORDINATOR_ATTEMPT:-}" > ${JSON.stringify(condDump)}; exit 1`,
  ], { env: coordEnv });
  f.release(coord);
  await eventually(() => (fs.existsSync(condDump) ? fs.readFileSync(condDump, 'utf8') : null), 'park condition did not run');
  assert.equal(fs.readFileSync(condDump, 'utf8'), '|', 'park condition must not receive coordinator env vars');
  await f.command(['stop', run.id, 'coord'], { env });
});

test('Finding 4: sidechain replies do not supply launcher model or effort', async (t) => {
  const f = await fixture(t);
  const r4 = await f.newRun('f4-sidechain');
  const { env: env4 } = seedClaudeLauncher(f, r4, 'claude-f4', [
    assistantEntry('claude-opus-5-6', 'high'),
    {
      type: 'assistant',
      isSidechain: true,
      message: {
        id: 'msg-side',
        model: 'claude-haiku-5-5',
        effort: 'low',
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
  ]);
  const c4 = await f.json([
    'start', r4.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Sidechain must not override launcher model', '--brief', f.brief('f4'),
  ], { env: env4 });
  assert.equal(c4.model, 'claude-opus-5-6');
  assert.equal(c4.effort, 'high');
  await f.finished(r4, 'coord');

  const r4b = await f.newRun('f4-sidechain-only');
  const { env: env4b } = seedClaudeLauncher(f, r4b, 'claude-f4b', [
    {
      type: 'assistant',
      isSidechain: true,
      message: {
        id: 'msg-side-only',
        model: 'claude-haiku-5-5',
        effort: 'low',
        usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
  ]);
  const refused4b = await f.command([
    'start', r4b.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Sidechain-only transcript must be refused', '--brief', f.brief('f4b'),
  ], { code: 2, env: env4b });
  assert.match(refused4b.stderr, /no assistant model entry/i);
});

test('Finding 5: closing an exited coordinator stops its running children', async (t) => {
  const f = await fixture(t);
  const r5 = await f.newRun('f5-close-exited');
  const { env: env5 } = seedClaudeLauncher(f, r5, 'claude-f5', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  const coord5 = await f.json([
    'start', r5.id, 'coord', '--coordinator',
    '--why', 'Coordinator whose child outlives it', '--brief', f.brief('f5-coord', { hold: true }),
  ], { env: env5 });
  await f.ready(coord5);
  const coord5Env = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: r5.id, AGENT_ORCH_TASK: 'coord',
  };
  const childRun5 = await f.newRun('f5-child-run', coord5Env);
  const child5 = await f.json([
    'start', childRun5.id, 'live-child', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'Still running when coordinator exits', '--brief', f.brief('f5-child', { hold: true }),
  ], { env: coord5Env });
  await f.ready(child5);
  f.release(coord5);
  await f.finished(r5, 'coord');
  await f.command(['close', r5.id, 'coord'], { env: env5 });
  await eventually(async () => {
    const row = (await f.json(['status', childRun5.id])).tasks.find((x) => x.id === 'live-child');
    return row?.phase === 'stopped' ? row : null;
  }, 'child of exited coordinator was not stopped by close');
});

test('Finding 6: coordinator clears inherited ceilings for itself and its children', async (t) => {
  const f = await fixture(t);
  const r6 = await f.newRun('f6-ceilings');
  const { env: env6 } = seedClaudeLauncher(f, r6, 'claude-f6', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  const coord6 = await f.json([
    'start', r6.id, 'coord', '--coordinator',
    '--why', 'Discard inherited ceilings at coordinator boundary',
    '--brief', f.brief('f6-coord', { hold: true }),
  ], { env: { ...env6, AGENT_ORCH_MAX_TIER: 'light', AGENT_ORCH_MAX_EFFORT: 'low' } });
  await f.ready(coord6);
  const coord6Inv = readJson(path.join(coord6.outDir, 'invocation.json'));
  assert.equal(coord6Inv.maxTier, null, 'coordinator relay must not inherit AGENT_ORCH_MAX_TIER');
  assert.equal(coord6Inv.maxEffort, null, 'coordinator relay must not inherit AGENT_ORCH_MAX_EFFORT');

  const coord6Env = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: r6.id, AGENT_ORCH_TASK: 'coord',
    AGENT_ORCH_MAX_TIER: 'light', AGENT_ORCH_MAX_EFFORT: 'low',
  };
  const childRun6 = await f.newRun('f6-child-run', coord6Env);
  const child6 = await f.json([
    'start', childRun6.id, 'c-complex', '--agent', 'codex', '--tier', 'complex', '--read-only',
    '--why', 'Complex child under coordinator must not inherit light ceiling', '--brief', f.brief('f6-child'),
  ], { env: coord6Env });
  await f.finished(childRun6, 'c-complex');
  const child6Inv = readJson(path.join(child6.outDir, 'invocation.json'));
  assert.equal(child6Inv.maxTier, null, 'complex child of coordinator must not inherit discarded AGENT_ORCH_MAX_TIER');
  assert.equal(child6Inv.maxEffort, null, 'complex child of coordinator must not inherit discarded AGENT_ORCH_MAX_EFFORT');

  const cmdOut6 = path.join(f.root, 'cmd6-env.txt');
  await f.json([
    'start', childRun6.id, 'c-cmd', '--agent', 'command',
    '--why', 'Command child under coordinator must not inherit discarded ceiling',
    '--', 'sh', '-c', `printf '%s|%s' "\${AGENT_ORCH_MAX_TIER:-}" "\${AGENT_ORCH_MAX_EFFORT:-}" > ${JSON.stringify(cmdOut6)}`,
  ], { env: coord6Env });
  await f.finished(childRun6, 'c-cmd');
  assert.equal(fs.readFileSync(cmdOut6, 'utf8'), '|', 'command child of coordinator must not inherit discarded ceilings');
  f.release(coord6);
  await f.finished(r6, 'coord');
});

test('Finding 7: queued coordinator start resolves model after admission', async (t) => {
  const f = await fixture(t);
  const r7 = await f.newRun('f7-wait');
  const { env: env7, file: file7 } = seedClaudeLauncher(f, r7, 'claude-f7', [
    assistantEntry('claude-haiku-5-5', 'low'),
  ]);
  const blocker = await f.start(r7, 'blocker', { agent: 'claude', flags: ['--tier', 'light', '--read-only'], config: { hold: true }, env: env7 });
  await f.ready(blocker);
  const queued = spawn(process.execPath, [
    path.join(SKILL, 'scripts/orch.mjs'),
    'start', r7.id, 'coord', '--coordinator', '--agent', 'claude', '--wait', '1m', '--json',
    '--why', 'Wait for admission and resolve current model',
    '--brief', f.brief('f7-coord'),
  ], {
    cwd: f.repo,
    env: { ...f.env, AGENT_ORCH_MAX_TOTAL: '1', ...env7 },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let queuedOut = '';
  let queuedErr = '';
  queued.stdout.on('data', (d) => { queuedOut += d; });
  queued.stderr.on('data', (d) => { queuedErr += d; });
  await eventually(() => (queuedErr.includes('waiting:') ? true : null), 'queued coordinator did not enter admission wait');
  appendJsonl(file7, [assistantEntry('claude-opus-5-6', 'high')]);
  f.release(blocker);
  const qCode = await new Promise((resolve) => queued.once('exit', resolve));
  assert.equal(qCode, 0, `queued start failed: ${queuedErr}`);
  const c7 = JSON.parse(queuedOut);
  assert.equal(c7.model, 'claude-opus-5-6', 'queued start must resolve launcher model after admission');
  assert.equal(c7.effort, 'high');
  await f.finished(r7, 'coord');
});

test('Finding 8: agent-env CLAUDE_CODE_EFFORT_LEVEL cannot override coordinator resolved effort', async (t) => {
  const f = await fixture(t);
  const r8 = await f.newRun('f8-effort-env');
  const { env: env8 } = seedClaudeLauncher(f, r8, 'claude-f8', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  const xdgConfig = path.join(f.root, 'xdg-config');
  fs.mkdirSync(path.join(xdgConfig, 'agent-orchestrator'), { recursive: true });
  fs.writeFileSync(path.join(xdgConfig, 'agent-orchestrator', 'agent-env.json'), JSON.stringify({
    CLAUDE_CODE_EFFORT_LEVEL: 'low',
  }));
  const c8 = await f.json([
    'start', r8.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Resolved effort must override agent-env CLAUDE_CODE_EFFORT_LEVEL',
    '--brief', f.brief('f8-coord'),
  ], { env: { ...env8, XDG_CONFIG_HOME: xdgConfig } });
  await f.finished(r8, 'coord');
  const inv8 = readJson(path.join(c8.outDir, 'invocation.json'));
  assert.equal(inv8.effortEnv, 'high', 'relay env must carry authoritative resolved effort');
});

test('a Claude child runs at its own tier effort even when its coordinator or caller environment sets CLAUDE_CODE_EFFORT_LEVEL=max', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-child-effort');
  const { env } = seedClaudeLauncher(f, run, 'claude-max-coord', [
    assistantEntry('claude-opus-5-6', 'max'),
  ]);
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Coordinator at max effort',
    '--brief', f.brief('coord-max', { hold: true }),
  ], { env });
  await f.ready(coord);
  const coordInv = readJson(path.join(coord.outDir, 'invocation.json'));
  assert.equal(coordInv.effortEnv, 'max');

  // Inside the coordinator (which runs with CLAUDE_CODE_EFFORT_LEVEL=max in its environment),
  // a strong child must receive CLAUDE_CODE_EFFORT_LEVEL=high and a light child must receive low.
  const coordEnv = {
    AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: '1',
    AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'coord',
    CLAUDE_CODE_EFFORT_LEVEL: 'max',
  };
  const strongChild = await f.json([
    'start', run.id, 'strong-child', '--agent', 'claude', '--tier', 'strong', '--read-only',
    '--why', 'Strong child under max coordinator', '--brief', f.brief('strong-child'),
  ], { env: coordEnv });
  await f.finished(run, 'strong-child');
  assert.equal(readJson(path.join(strongChild.outDir, 'invocation.json')).effortEnv, 'high');

  const lightChild = await f.json([
    'start', run.id, 'light-child', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'Light child under max coordinator', '--brief', f.brief('light-child'),
  ], { env: coordEnv });
  await f.finished(run, 'light-child');
  assert.equal(readJson(path.join(lightChild.outDir, 'invocation.json')).effortEnv, 'low');

  f.release(coord);
  await f.finished(run, 'coord');
});

test('Finding 9: /model preserves context-window suffix like [1m]', async (t) => {
  const f = await fixture(t);
  const r9 = await f.newRun('f9-suffix');
  const { env: env9 } = seedClaudeLauncher(f, r9, 'claude-f9', [
    assistantEntry('claude-opus-5-5', 'high'),
    {
      type: 'user',
      message: { role: 'user', content: '<local-command-stdout>Set model to claude-haiku-5-5[1m]</local-command-stdout>' },
    },
  ]);
  const c9 = await f.json([
    'start', r9.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Preserve [1m] suffix from /model', '--brief', f.brief('f9'),
  ], { env: env9 });
  assert.equal(c9.model, 'claude-haiku-5-5[1m]');
  await f.finished(r9, 'coord');
});

test('Finding 10: transcript lookup prefers recorded hostRoot over caller CLAUDE_CONFIG_DIR', async (t) => {
  const f = await fixture(t);
  const r10 = await f.newRun('f10-hostroot');
  const hostRoot = path.join(f.root, 'claude-host-root');
  const callerRoot = path.join(f.root, 'claude-caller-root');
  const sid10 = 'shared-session-10';
  jsonl(path.join(hostRoot, 'projects', 'proj-a', `${sid10}.jsonl`), [assistantEntry('claude-opus-5-6', 'high')]);
  jsonl(path.join(callerRoot, 'projects', 'proj-b', `${sid10}.jsonl`), [assistantEntry('claude-haiku-5-5', 'low')]);
  const runPath10 = path.join(f.state, 'runs', r10.id, 'run.json');
  const runRec10 = readJson(runPath10);
  runRec10.orchestrator = { agent: 'claude', sessionId: sid10, hostRoot };
  fs.writeFileSync(runPath10, JSON.stringify(runRec10, null, 2));
  const c10 = await f.json([
    'start', r10.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Prefer recorded hostRoot over caller root', '--brief', f.brief('f10'),
  ], { env: { CLAUDE_CONFIG_DIR: callerRoot } });
  assert.equal(c10.model, 'claude-opus-5-6');
  await f.finished(r10, 'coord');
});

test('Finding 11: pre-upgrade v6 summary cache ending in <synthetic> is invalidated', async (t) => {
  const f = await fixture(t);
  const r11 = await f.newRun('f11-cache');
  const { env: env11, file: file11 } = seedClaudeLauncher(f, r11, 'claude-f11', [
    assistantEntry('claude-opus-5-6', 'high'),
    { type: 'user', message: { role: 'user', content: 'x'.repeat(1_100_000) } },
    assistantEntry('<synthetic>', null),
  ]);
  const stat11 = fs.statSync(file11);
  const key11 = crypto.createHash('sha1').update(`events:claude:${file11}`).digest('hex');
  const cacheDir = path.join(f.state, 'cache', 'summaries');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, `${key11}.json`), JSON.stringify({
    version: 6,
    file: file11,
    ino: stat11.ino,
    offset: stat11.size,
    summary: { model: '<synthetic>', effort: null, lines: 3, actions: [], pendingTools: {}, streaks: {}, messages: { $map: [] }, seen: { $set: [] }, tokens: { input: 0, cached: 0, output: 0 } },
  }));
  const c11 = await f.json([
    'start', r11.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Stale v6 summary cache must be invalidated', '--brief', f.brief('f11'),
  ], { env: env11 });
  assert.equal(c11.model, 'claude-opus-5-6');
  await f.finished(r11, 'coord');
});

test('Finding 12: stats preserves unknown cost and marks partial totals for unpriced coordinators', async (t) => {
  const f = await fixture(t);
  const r12 = await f.newRun('f12-stats');
  const { env: env12 } = seedClaudeLauncher(f, r12, 'claude-f12', [
    assistantEntry('claude-preview-unpriced-99', 'medium'),
  ]);
  await f.json([
    'start', r12.id, 'coord-unpriced', '--coordinator', '--agent', 'claude',
    '--why', 'Unpriced preview model coordinator',
    '--brief', f.brief('f12-unpriced', {
      noCost: true,
      result: { outcome: 'done', changed: [], checks: [], decisions: [], unresolved: [] },
    }),
  ], { env: env12 });
  await f.finished(r12, 'coord-unpriced');
  await f.command(['accept', r12.id, 'coord-unpriced']);
  const statsOnlyUnpriced = await f.json(['stats']);
  const unpricedRow = statsOnlyUnpriced.byAgentTierType.find((row) => row.agent === 'claude' && row.tier === 'coordinator');
  assert.ok(unpricedRow, 'expected claude coordinator stats row');
  assert.equal(unpricedRow.costUsd, null, 'unpriced coordinator must report null costUsd, not 0');
  assert.equal(unpricedRow.costPerAccepted, null);
  const statsTable1 = (await f.command(['stats'])).stdout;
  assert.match(statsTable1, /^claude coordinator write[^\n]* +- +- +\d+s per accepted *$/m);

  const r12b = await f.newRun('f12-stats-mixed');
  const { env: env12b } = seedClaudeLauncher(f, r12b, 'claude-f12b', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  await f.json([
    'start', r12b.id, 'coord-priced', '--coordinator', '--agent', 'claude',
    '--why', 'Priced coordinator in same stats group',
    '--brief', f.brief('f12-priced', {
      result: { outcome: 'done', changed: [], checks: [], decisions: [], unresolved: [] },
      usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }),
  ], { env: env12b });
  await f.finished(r12b, 'coord-priced');
  await f.command(['accept', r12b.id, 'coord-priced']);
  const statsMixed = await f.json(['stats']);
  const mixedRow = statsMixed.byAgentTierType.find((row) => row.agent === 'claude' && row.tier === 'coordinator');
  assert.equal(mixedRow.costPartial, true, 'mixed priced+unpriced group must mark costPartial: true');
  assert.ok(mixedRow.costUsd > 0);
  const statsTable2 = (await f.command(['stats'])).stdout;
  assert.match(statsTable2, /claude coordinator write[^\n]*\$\d+\.\d+\+/);
});

test('Finding 13: ordinary tasks keep exact base cost, status, and task.json shapes', async (t) => {
  const f = await fixture(t);
  const r13 = await f.newRun('f13-ordinary');
  const gem = await f.json([
    'start', r13.id, 'gem-stopped', '--agent', 'gemini', '--tier', 'standard', '--read-only',
    '--why', 'Verify ordinary Gemini task without usage keeps base cost shape',
    '--brief', f.brief('f13-gem', { hold: true }),
  ]);
  await f.ready(gem);
  await f.command(['stop', r13.id, 'gem-stopped']);
  const ordTask = readJson(f.taskFile(r13, 'gem-stopped'));
  assert.equal('coordinator' in ordTask, false, 'ordinary task.json must not gain coordinator key');
  assert.equal('attemptModels' in ordTask, false, 'ordinary task.json must not gain attemptModels key');
  assert.equal('attemptEfforts' in ordTask, false, 'ordinary task.json must not gain attemptEfforts key');
  const ordStatus = (await f.json(['status', r13.id])).tasks.find((x) => x.id === 'gem-stopped');
  assert.equal('coordinator' in ordStatus, false, 'ordinary status row must not gain coordinator key');
  const ordCost = await f.json(['cost', r13.id, 'gem-stopped']);
  assert.equal(ordCost.usd, 0, 'ordinary unpriced task keeps numeric 0');
  assert.equal(ordCost.ownUsd, 0, 'ordinary unpriced task keeps numeric ownUsd 0');
  assert.equal(ordCost.exact, true, 'ordinary task keeps base exact: true');
  assert.equal('coordinator' in ordCost, false, 'ordinary cost row must not gain coordinator key');
  assert.equal('model' in ordCost, false, 'ordinary cost row must not gain model key');
});

test('Finding 14: restricted coordinator briefs (--read-only, --offline, --sandbox) include hand-back', async (t) => {
  const f = await fixture(t);
  const r14 = await f.newRun('f14-restricted');
  const { env: env14 } = seedClaudeLauncher(f, r14, 'claude-f14', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  for (const [id, flag] of [['c-ro', '--read-only'], ['c-off', '--offline'], ['c-sb', '--sandbox']]) {
    const started = await f.json([
      'start', r14.id, id, '--coordinator', '--agent', 'claude', flag,
      '--why', `Restricted coordinator with ${flag}`,
      '--brief', f.brief(`f14-${id}`),
    ], { env: env14 });
    await f.finished(r14, id);
    const brief = fs.readFileSync(path.join(started.outDir, 'orch-brief.md'), 'utf8');
    if (flag === '--read-only') assert.doesNotMatch(brief, /orch\.mjs|background command|\$TMPDIR/);
    assert.match(brief, /## Working as a coordinator/, `${flag} coordinator brief must include coordinator note`);
    assert.match(brief, /- \*\*Pull request:\*\*/, `${flag} coordinator brief must include Pull request hand-back`);
    assert.match(brief, /- \*\*Main-session steps:\*\*/, `${flag} coordinator brief must include Main-session steps`);
  }
});

test('Finding 15: SKILL.md qualifies coordinator and delegated-agent role rules within 300 lines', () => {
  const skillText = fs.readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8');
  const lines = skillText.split('\n').length;
  assert.ok(lines <= 300, `SKILL.md must stay <= 300 lines (got ${lines})`);
  assert.match(skillText, /main session.*--coordinator|--coordinator.*main session/i);
  assert.match(skillText, /Inside a delegated agent[^\n]*not a coordinator/i);
});

test('Finding 16: ordinary review brief retains authored How to work and Gates sections', async (t) => {
  const f = await fixture(t);
  const r16 = await f.newRun('f16-review-gates');
  const wt = (await f.json(['worktree', r16.id, 'worker', '--no-prep'])).path;
  const authoredBrief = path.join(f.root, 'f16-brief.md');
  fs.writeFileSync(authoredBrief, [
    '# Task',
    'Write a small file.',
    '',
    '---',
    '',
    '## How to work',
    'Keep edits tiny.',
    '',
    '## Gates',
    '- run special-custom-gate',
    '',
  ].join('\n'));
  await f.json([
    'start', r16.id, 'worker', '--agent', 'claude', '--tier', 'light', '--cd', wt,
    '--why', 'Ordinary worker with authored How to work and Gates sections',
    '--brief', authoredBrief,
  ], {
    env: {
      FAKE_RELAY_CONFIG: JSON.stringify({
        finalMessage: 'Done.\n\n```orch-result\n{"outcome":"done","changed":["note.txt"],"checks":[],"decisions":[],"unresolved":[]}\n```',
      }),
    },
  });
  await f.finished(r16, 'worker');
  fs.writeFileSync(path.join(wt, 'note.txt'), 'hello\n');
  await f.git(['-C', wt, 'add', '-A']);
  await f.git(['-C', wt, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add note.txt']);
  const rev16 = await f.json([
    'review', r16.id, 'worker', '--agent', 'codex', '--tier', 'light',
  ]);
  await f.finished(r16, rev16.review);
  const revBrief = fs.readFileSync(path.join(rev16.started.outDir, 'orch-brief.md'), 'utf8');
  assert.match(revBrief, /## Gates/, 'ordinary review brief must retain authored ## Gates');
  assert.match(revBrief, /run special-custom-gate/, 'ordinary review brief must retain authored gate content');
});

test('Finding 17: unreadable launcher transcript refuses cleanly instead of crashing', async (t) => {
  const f = await fixture(t);
  const r17 = await f.newRun('f17-unreadable');
  const { env: env17, file: file17 } = seedClaudeLauncher(f, r17, 'claude-f17', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  fs.chmodSync(file17, 0o000);
  try {
    const refused17 = await f.command([
      'start', r17.id, 'coord', '--coordinator', '--agent', 'claude',
      '--why', 'Unreadable transcript must refuse cleanly', '--brief', f.brief('f17'),
    ], { code: 2, env: env17 });
    assert.match(refused17.stderr, /cannot read the launching Claude Code session's model/i);
    assert.doesNotMatch(refused17.stderr, /at Object\.openSync|at Module\./);
  } finally {
    fs.chmodSync(file17, 0o600);
  }
});

test('Finding 18: refused coordinator rework --tier leaves run state unchanged', async (t) => {
  const f = await fixture(t);
  const r18 = await f.newRun('f18-rework');
  const { env: env18 } = seedClaudeLauncher(f, r18, 'claude-f18', [
    assistantEntry('claude-opus-5-5', 'high'),
  ]);
  await f.json([
    'start', r18.id, 'coord', '--coordinator',
    '--why', 'Coordinator for rework validation test',
    '--brief', f.brief('f18-coord'),
  ], { env: env18 });
  await f.finished(r18, 'coord');
  await f.start(r18, 'rev', {
    agent: 'codex',
    flags: ['--read-only'],
    config: { finalMessage: 'VERDICT: changes\n\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":["fix edge case"]}\n```' },
    env: env18,
  });
  await f.finished(r18, 'rev');
  const runDir18 = path.join(f.state, 'runs', r18.id);
  const reviewsDir18 = path.join(runDir18, 'reviews');
  const beforeReviews = fs.existsSync(reviewsDir18) ? fs.readdirSync(reviewsDir18).sort() : [];
  const roundsFile18 = path.join(runDir18, 'tasks', 'coord', 'reviews.jsonl');
  const beforeRounds = fs.existsSync(roundsFile18) ? fs.readFileSync(roundsFile18, 'utf8') : null;
  const refused18 = await f.command([
    'rework', r18.id, 'coord', '--from', 'rev', '--tier', 'complex',
  ], { code: 2, env: env18 });
  assert.match(refused18.stderr, /coordinator|tier/i);
  const afterReviews = fs.existsSync(reviewsDir18) ? fs.readdirSync(reviewsDir18).sort() : [];
  const afterRounds = fs.existsSync(roundsFile18) ? fs.readFileSync(roundsFile18, 'utf8') : null;
  assert.equal(afterRounds, beforeRounds, 'refused rework must not record a review round');
  assert.deepEqual(afterReviews, beforeReviews, 'refused rework must not write a rework brief file');
});
