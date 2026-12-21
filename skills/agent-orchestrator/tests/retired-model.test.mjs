import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';
import { attemptModel } from '../scripts/lib/cost.mjs';
import { ceilingEnv, loadPolicy, modelExceedsCeiling, resolveModel, resolveRetiredEnv } from '../scripts/lib/policy.mjs';

const OLD_MODEL = 'gpt-6.2-astra';
const NEW_MODEL = 'gpt-6.3-astra';
const attemptDir = (run, id, n) => path.join(run.dir, 'tasks', id, `attempt-${n}`);
const rowOf = async (f, run, id) => (await f.json(['status', run.id])).tasks.find((t) => t.id === id);
const valueOf = (argv, flag) => argv[argv.indexOf(flag) + 1];

// Rewrite a freshly started Codex task's record and attempt-1 artifacts to look like a task
// started before the retirement of its old model.
function stampOldModel(f, run, id, { model = OLD_MODEL, effort = null, subagentModel = false, variant = null } = {}) {
  const file = f.taskFile(run, id);
  const task = readJson(file);
  const argv = (task.argv || []).map((word, i, list) =>
    word === task.model ? model
    : effort && list[i - 1] === '--effort' ? effort
    : word);
  if (subagentModel) argv.push('--subagent-model', model);
  writeJson(file, { ...task, model, ...(effort ? { effort } : {}), ...(variant ? { variant, attemptVariants: { 1: variant } } : {}), argv });
  const resFile = path.join(task.outDir, 'result.json');
  if (fs.existsSync(resFile)) {
    const res = readJson(resFile);
    writeJson(resFile, { ...res, model, ...(effort ? { effort } : {}) });
  }
}

test('a task whose record names gpt-6.2-astra runs its next attempt on gpt-6.3-astra after resume, rework and automatic retry', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  // 1. Plain resume (`start`).
  const first = await f.start(run, 'resumed', { agent: 'codex', flags: ['--tier', 'complex'] });
  await f.finished(run, 'resumed');
  stampOldModel(f, run, 'resumed');
  const resumed = await f.json(['start', run.id, 'resumed', '--agent', 'codex', '--brief', f.brief('resume-next'), '--', '--session', 'fixture-codex']);
  await f.finished(run, 'resumed');
  assert.equal(resumed.model, NEW_MODEL);
  assert.deepEqual(resumed.attemptModels, { 1: OLD_MODEL, 2: NEW_MODEL });
  assert.equal(valueOf(readJson(path.join(resumed.outDir, 'invocation.json')).argv, '--model'), NEW_MODEL);
  const resumedRow = await rowOf(f, run, 'resumed');
  assert.equal(resumedRow.model, NEW_MODEL);
  assert.equal(resumedRow.modelLabel, '6.3-astra high');
  assert.deepEqual(resumedRow.attempts.map((a) => [a.n, a.model]), [[2, NEW_MODEL], [1, OLD_MODEL]]);

  // 2. `rework` after a review with VERDICT: changes.
  const wt = await f.json(['worktree', run.id, 'reworked']);
  const revFirst = await f.start(run, 'reworked', { agent: 'codex', flags: ['--tier', 'complex', '--cd', wt.path] });
  await f.finished(run, 'reworked');
  fs.writeFileSync(path.join(wt.path, 'change.txt'), 'draft\n');
  stampOldModel(f, run, 'reworked');
  await f.start(run, 'review-reworked', {
    agent: 'claude',
    flags: ['--tier', 'standard', '--read-only'],
    config: {
      finalMessage: 'Found one defect.\n\nVERDICT: changes\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":["fix change.txt"]}\n```',
    },
  });
  await f.finished(run, 'review-reworked');
  writeJson(f.taskFile(run, 'review-reworked'), {
    ...readJson(f.taskFile(run, 'review-reworked')),
    reviews: { task: 'reworked', attempt: 1, round: 1 },
  });
  const reworked = await f.json(['rework', run.id, 'reworked', '--from', 'review-reworked']);
  await f.finished(run, 'reworked');
  assert.equal(reworked.started.model, NEW_MODEL);
  assert.deepEqual(reworked.started.attemptModels, { 1: OLD_MODEL, 2: NEW_MODEL });
  assert.equal(valueOf(readJson(path.join(reworked.started.outDir, 'invocation.json')).argv, '--model'), NEW_MODEL);
  const reworkedRow = await rowOf(f, run, 'reworked');
  assert.equal(reworkedRow.model, NEW_MODEL);
  assert.deepEqual(reworkedRow.attempts.map((a) => [a.n, a.model]), [[2, NEW_MODEL], [1, OLD_MODEL]]);
  assert.equal(reworkedRow.cd, revFirst.cd);

  // 3. Automatic transient-error retry via `wait`.
  await f.start(run, 'retried', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--read-only'],
    config: { status: 'failed', error: 'HTTP 503 provider unavailable' },
  });
  await f.finished(run, 'retried');
  stampOldModel(f, run, 'retried');
  const waited = await f.json(['wait', run.id, 'retried', '--timeout', '10s']);
  const retriedRow = waited.tasks.find((row) => row.id === 'retried');
  assert.equal(retriedRow.attempt, 2);
  assert.equal(retriedRow.model, NEW_MODEL);
  assert.deepEqual(retriedRow.attempts.map((a) => [a.n, a.model]), [[2, NEW_MODEL], [1, OLD_MODEL]]);
  const retriedTask = readJson(f.taskFile(run, 'retried'));
  assert.deepEqual(retriedTask.attemptModels, { 1: OLD_MODEL, 2: NEW_MODEL });
  assert.equal(valueOf(readJson(path.join(retriedTask.outDir, 'invocation.json')).argv, '--model'), NEW_MODEL);
});

test('park wake and steer interrupt replace gpt-6.2-astra (and retired subagent-model) on resume', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  // 1. Park wake (`park.mjs` -> `startTask` with `relayFrom`).
  const PARKED = 'PARKED: waits for wake\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const parked = await f.start(run, 'parked', { agent: 'codex', flags: ['--tier', 'complex'], config: { hold: true, finalMessage: PARKED } });
  await f.ready(parked);
  const flag = path.join(f.root, 'wake-now');
  await f.command(['park-until', '--every', '30s', '--why', 'wake', '--', process.execPath, '-e', `process.exit(require("node:fs").existsSync(${JSON.stringify(flag)}) ? 0 : 1)`], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'parked' },
  });
  const condFile = path.join(parked.outDir, 'park-until.json');
  writeJson(condFile, { ...readJson(condFile), every: 500 });
  f.release(parked);
  await eventually(async () => {
    const row = await rowOf(f, run, 'parked');
    return row?.phase === 'parked' && row.parked.watcher === 'alive' ? row : null;
  }, 'parked task did not park with a live watcher', 20_000);
  // Stamp attempt 1 as gpt-6.2-astra (including in argv and --subagent-model) before waking.
  stampOldModel(f, run, 'parked', { subagentModel: true });
  fs.writeFileSync(flag, 'go');
  await eventually(async () => {
    const row = await rowOf(f, run, 'parked');
    return row?.attempt === 2 && row.state === 'completed' ? row : null;
  }, 'parked task did not resume and complete on attempt 2', 20_000);
  const parkedTask = readJson(f.taskFile(run, 'parked'));
  assert.equal(parkedTask.model, NEW_MODEL);
  assert.deepEqual(parkedTask.attemptModels, { 1: OLD_MODEL, 2: NEW_MODEL });
  const parkedArgv = readJson(path.join(attemptDir(run, 'parked', 2), 'invocation.json')).argv;
  assert.equal(valueOf(parkedArgv, '--model'), NEW_MODEL);
  assert.equal(valueOf(parkedArgv, '--subagent-model'), NEW_MODEL);
  assert.equal(parkedArgv.includes(OLD_MODEL), false);

  // 2. Steer / interrupt (`send --steer` -> `steer.mjs` -> `startTask` with `relayFrom`).
  const steered = await f.start(run, 'steered', { agent: 'codex', flags: ['--tier', 'complex'], config: { hold: true } });
  await f.ready(steered);
  stampOldModel(f, run, 'steered');
  await f.command(['send', run.id, 'steered', 'Continue on the current model.', '--steer'], {
    env: { FAKE_RELAY_CONFIG: JSON.stringify({ hold: true }) },
  });
  await eventually(() => fs.existsSync(path.join(attemptDir(run, 'steered', 2), 'ready')), 'steered attempt 2 did not start');
  // The fake relay's SIGTERM handler wrote attempt-1/result.json from its initial argv; keep attempt 1 stamped as 6.2.
  const steeredRes1 = path.join(steered.outDir, 'result.json');
  if (fs.existsSync(steeredRes1)) writeJson(steeredRes1, { ...readJson(steeredRes1), model: OLD_MODEL });
  const steeredTask = readJson(f.taskFile(run, 'steered'));
  assert.equal(steeredTask.model, NEW_MODEL);
  assert.deepEqual(steeredTask.attemptModels, { 1: OLD_MODEL, 2: NEW_MODEL });
  const steeredArgv = readJson(path.join(attemptDir(run, 'steered', 2), 'invocation.json')).argv;
  assert.equal(valueOf(steeredArgv, '--model'), NEW_MODEL);
  assert.equal(steeredArgv.includes(OLD_MODEL), false);
  f.release({ outDir: attemptDir(run, 'steered', 2) });
  const steeredDone = await f.finished(run, 'steered');
  assert.deepEqual(steeredDone.attempts.map((a) => [a.n, a.model]), [[2, NEW_MODEL], [1, OLD_MODEL]]);
});

test('moving a running gpt-6.2-astra task with stop then start keeps the same session and worktree on gpt-6.3-astra', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const wt = await f.json(['worktree', run.id, 'moving']);
  const first = await f.start(run, 'moving', { agent: 'codex', flags: ['--tier', 'complex', '--cd', wt.path], config: { hold: true } });
  await f.ready(first);
  // Simulate a task currently running on the retired model.
  stampOldModel(f, run, 'moving');

  await f.command(['stop', run.id, 'moving']);
  // The fake relay's SIGTERM handler wrote result.json with its invocation model; keep attempt 1 stamped as 6.2.
  const resFile = path.join(first.outDir, 'result.json');
  if (fs.existsSync(resFile)) writeJson(resFile, { ...readJson(resFile), model: OLD_MODEL });
  const stoppedRow = await rowOf(f, run, 'moving');
  assert.equal(stoppedRow.state, 'stopped');
  assert.equal(stoppedRow.session, 'fixture-codex');

  const moved = await f.json(['start', run.id, 'moving', '--agent', 'codex', '--brief', f.brief('continue-on-6.3'), '--', '--session', stoppedRow.session]);
  await f.finished(run, 'moving');
  assert.equal(moved.attempt, 2);
  assert.equal(moved.model, NEW_MODEL);
  assert.equal(moved.cd, wt.path);
  assert.deepEqual(moved.attemptModels, { 1: OLD_MODEL, 2: NEW_MODEL });
  const argv = readJson(path.join(moved.outDir, 'invocation.json')).argv;
  assert.equal(valueOf(argv, '--model'), NEW_MODEL);
  assert.equal(valueOf(argv, '--session'), 'fixture-codex');
  assert.equal(valueOf(argv, '--cd'), wt.path);
  const row = await rowOf(f, run, 'moving');
  assert.equal(row.session, 'fixture-codex');
  assert.equal(row.cd, wt.path);
  assert.equal(row.model, NEW_MODEL);
  assert.deepEqual(row.attempts.map((a) => [a.n, a.model]), [[2, NEW_MODEL], [1, OLD_MODEL]]);
});

// Claude frontier offered Fable 5.2 as its `fable-high` variant until 2026-12-22. The last case is a
// variant policy.json dropped whose model another tier still runs.
for (const [name, old] of [
  ['Fable 5.2 with the fable-high variant', { model: 'claude-fable-5-2', effort: 'high', variant: 'fable-high' }],
  ['Fable 5.2 without a variant', { model: 'claude-fable-5-2', effort: 'high' }],
  ['a dropped variant on a current model', { model: 'claude-sonnet-5-6', effort: 'high', variant: 'sonnet-high' }],
]) {
  test(`a frontier task that ran on ${name} goes on at Opus 5.6 max after resume, rework, retry and interrupt`, async (t) => {
    const f = await fixture(t);
    const run = await f.newRun();
    const flags = ['--tier', 'frontier'];
    const continued = (id) => {
      const task = readJson(f.taskFile(run, id));
      assert.deepEqual([task.attempt, task.tier, task.model, task.effort, task.variant ?? null], [2, 'frontier', 'claude-opus-5-6', 'max', null], id);
      assert.deepEqual(task.attemptModels, { 1: old.model, 2: 'claude-opus-5-6' }, id);
      const { argv } = readJson(path.join(attemptDir(run, id, 2), 'invocation.json'));
      assert.deepEqual([valueOf(argv, '--model'), valueOf(argv, '--effort')], ['claude-opus-5-6', 'max'], id);
      assert.equal(argv.includes(old.model), false, id);
    };

    await f.start(run, 'resumed', { flags });
    await f.finished(run, 'resumed');
    stampOldModel(f, run, 'resumed', old);
    await f.json(['start', run.id, 'resumed', '--agent', 'claude', '--brief', f.brief('resumed-2')]);
    await f.finished(run, 'resumed');
    continued('resumed');

    const { cd } = await f.start(run, 'reworked', { flags });
    await f.finished(run, 'reworked');
    stampOldModel(f, run, 'reworked', old);
    fs.writeFileSync(path.join(cd, 'change.txt'), 'draft\n');
    const review = await f.json(['review', run.id, 'reworked', '--agent', 'codex', '--tier', 'standard']);
    await f.finished(run, review.started.id);
    const verdict = path.join(review.started.outDir, 'result.json');
    writeJson(verdict, { ...readJson(verdict), finalMessage: 'VERDICT: changes\n- fix change.txt\n' });
    await f.json(['rework', run.id, 'reworked', '--note', 'fix change.txt']);
    await f.finished(run, 'reworked');
    continued('reworked');

    await f.start(run, 'retried', { flags: [...flags, '--read-only'], config: { status: 'failed', error: 'HTTP 503 provider unavailable' } });
    await f.finished(run, 'retried');
    stampOldModel(f, run, 'retried', old);
    await f.json(['wait', run.id, 'retried', '--timeout', '10s']);
    continued('retried');

    const steered = await f.start(run, 'steered', { flags, config: { hold: true } });
    await f.ready(steered);
    stampOldModel(f, run, 'steered', old);
    await f.command(['send', run.id, 'steered', 'Go on.', '--steer'], { env: { FAKE_RELAY_CONFIG: JSON.stringify({ hold: true }) } });
    await eventually(() => fs.existsSync(path.join(attemptDir(run, 'steered', 2), 'ready')), 'steered attempt 2 did not start');
    continued('steered');
    f.release({ outDir: attemptDir(run, 'steered', 2) });
    await f.finished(run, 'steered');
  });
}

test('a new start that names the removed fable-high variant is refused', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const r = await f.command(['start', run.id, 'fable', '--agent', 'claude', '--tier', 'frontier', '--variant', 'fable-high', '--why', 'Removed variant', '--brief', f.brief('fable')], { code: 2 });
  assert.match(r.stderr, /unknown --variant "fable-high" for the claude frontier tier \(it has no variants\)/);
});

test('explicit retired relay flags are refused and inherited retired ceilings are replaced', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const badModel = await f.command(['start', run.id, 'bad-model', '--agent', 'codex', '--tier', 'complex',
    '--why', 'Retired model flag', '--brief', f.brief('bad-model'), '--', '--model', OLD_MODEL], { code: 2 });
  assert.match(badModel.stderr, /choose the Codex model with --tier/);

  const badSub = await f.command(['start', run.id, 'bad-sub', '--agent', 'codex', '--tier', 'complex',
    '--why', 'Retired subagent model flag', '--brief', f.brief('bad-sub'), '--', '--subagent-model', OLD_MODEL], { code: 2 });
  assert.match(badSub.stderr, /--subagent-model "gpt-6\.2-astra" is retired; use "gpt-6\.3-astra" instead/);

  // Inherited AGENT_ORCH_MAX_MODEL_CODEX=gpt-6.2-astra from an older parent is replaced in children.
  assert.equal(resolveModel(OLD_MODEL), NEW_MODEL);
  assert.equal(resolveModel('gpt-6.2-sol'), NEW_MODEL);
  assert.equal(resolveModel('gpt-6.1-terra'), NEW_MODEL);
  assert.equal(resolveModel('gpt-6-luna'), NEW_MODEL);
  assert.equal(resolveRetiredEnv({ AGENT_ORCH_MAX_MODEL_CODEX: OLD_MODEL }).AGENT_ORCH_MAX_MODEL_CODEX, NEW_MODEL);
  assert.equal(ceilingEnv('complex', { AGENT_ORCH_MAX_MODEL_CODEX: OLD_MODEL }).AGENT_ORCH_MAX_MODEL_CODEX, NEW_MODEL);
  assert.equal(modelExceedsCeiling('codex', OLD_MODEL, 'light', undefined, 'high'), true);
  assert.equal(modelExceedsCeiling('codex', OLD_MODEL, 'standard', undefined, 'high'), true);
  assert.equal(modelExceedsCeiling('codex', OLD_MODEL, 'complex', undefined, 'high'), false);

  const probe = ['node', '-e', 'console.log(process.env.AGENT_ORCH_MAX_MODEL_CODEX || "")'];
  await f.command(['start', run.id, 'cmd-inherited', '--agent', 'command', '--why', 'Check retired inherited ceiling',
    '--', ...probe], { env: { AGENT_ORCH_MAX_MODEL_CODEX: OLD_MODEL } });
  const cmdRow = await f.finished(run, 'cmd-inherited');
  assert.equal(cmdRow.result.finalMessage.trim(), NEW_MODEL);
});

test('finished gpt-6.2-astra tasks keep their recorded model and price in stats and cost', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await f.start(run, 'historical', { agent: 'codex', flags: ['--tier', 'complex'] });
  await f.finished(run, 'historical');
  stampOldModel(f, run, 'historical');
  jsonl(path.join(task.outDir, 'events.jsonl'), [
    { type: 'thread.started', thread_id: 'fixture-codex' },
    { type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 100_000 } },
  ]);
  const row = await rowOf(f, run, 'historical');
  assert.equal(row.model, OLD_MODEL);
  assert.equal(row.modelLabel, '6.2-astra high');
  // 1M input ($8) + 0.1M output ($4) = $12.
  assert.ok(Math.abs(row.costUsd - 12) < 1e-9, `expected $12, got ${row.costUsd}`);
  const cost = await f.json(['cost', run.id, 'historical']);
  assert.ok(Math.abs(cost.ownUsd - 12) < 1e-9, `expected $12, got ${cost.ownUsd}`);
  const stats = await f.json(['stats']);
  const group = stats.byAgent.find((g) => g.agent === 'codex' && g.modelLabel === '6.2-astra high');
  assert.ok(group, 'stats keeps historical gpt-6.2-astra group');
  assert.ok(Math.abs(group.costUsd - 12) < 1e-9);
});

test('strong tasks on gpt-6.2-sol and standard tasks on gpt-6.1-terra continue on gpt-6.3-astra at their tier effort', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  // 1. strong task recorded on gpt-6.2-sol medium -> resume continues on gpt-6.3-astra medium.
  await f.start(run, 'from-sol', { agent: 'codex', flags: ['--tier', 'strong'] });
  await f.finished(run, 'from-sol');
  stampOldModel(f, run, 'from-sol', { model: 'gpt-6.2-sol', effort: 'medium' });
  const solResumed = await f.json(['start', run.id, 'from-sol', '--agent', 'codex',
    '--brief', f.brief('sol-resume'), '--json']);
  await f.finished(run, 'from-sol');
  assert.equal(solResumed.tier, 'strong');
  assert.equal(solResumed.model, NEW_MODEL);
  assert.equal(solResumed.effort, 'medium');
  assert.deepEqual(solResumed.attemptModels, { 1: 'gpt-6.2-sol', 2: NEW_MODEL });
  const solArgv = readJson(path.join(solResumed.outDir, 'invocation.json')).argv;
  assert.equal(valueOf(solArgv, '--model'), NEW_MODEL);
  assert.equal(valueOf(solArgv, '--effort'), 'medium');

  // 2. standard task recorded on gpt-6.1-terra medium -> resume AND park wake continue on gpt-6.3-astra low.
  await f.start(run, 'from-terra', { agent: 'codex', flags: ['--tier', 'standard'] });
  await f.finished(run, 'from-terra');
  stampOldModel(f, run, 'from-terra', { model: 'gpt-6.1-terra', effort: 'medium' });
  const terraResumed = await f.json(['start', run.id, 'from-terra', '--agent', 'codex',
    '--brief', f.brief('terra-resume'), '--json']);
  await f.finished(run, 'from-terra');
  assert.equal(terraResumed.tier, 'standard');
  assert.equal(terraResumed.model, NEW_MODEL);
  assert.equal(terraResumed.effort, 'low');
  assert.deepEqual(terraResumed.attemptModels, { 1: 'gpt-6.1-terra', 2: NEW_MODEL });
  const terraArgv = readJson(path.join(terraResumed.outDir, 'invocation.json')).argv;
  assert.equal(valueOf(terraArgv, '--model'), NEW_MODEL);
  assert.equal(valueOf(terraArgv, '--effort'), 'low');

  // 3. light task recorded on gpt-6-luna medium -> resume continues on gpt-6.3-astra low.
  await f.start(run, 'from-luna', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(run, 'from-luna');
  stampOldModel(f, run, 'from-luna', { model: 'gpt-6-luna', effort: 'medium' });
  const lunaResumed = await f.json(['start', run.id, 'from-luna', '--agent', 'codex',
    '--brief', f.brief('luna-resume'), '--json']);
  await f.finished(run, 'from-luna');
  assert.equal(lunaResumed.tier, 'light');
  assert.equal(lunaResumed.model, NEW_MODEL);
  assert.equal(lunaResumed.effort, 'low');
  assert.deepEqual(lunaResumed.attemptModels, { 1: 'gpt-6-luna', 2: NEW_MODEL });
  const lunaArgv = readJson(path.join(lunaResumed.outDir, 'invocation.json')).argv;
  assert.equal(valueOf(lunaArgv, '--model'), NEW_MODEL);
  assert.equal(valueOf(lunaArgv, '--effort'), 'low');

  // Park wake on a standard task whose relayFrom carried --model gpt-6.1-terra --effort medium
  // must replace both model and effort with the tier's current gpt-6.3-astra low.
  const PARKED = 'PARKED: waiting on terra wake flag\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const flag = path.join(f.root, 'terra-wake-flag');
  const parked = await f.start(run, 'terra-parked', { agent: 'codex', flags: ['--tier', 'standard'], config: { hold: true, finalMessage: PARKED } });
  await f.ready(parked);
  await f.command(['park-until', '--every', '30s', '--why', 'wake', '--', process.execPath, '-e', `process.exit(require("node:fs").existsSync(${JSON.stringify(flag)}) ? 0 : 1)`], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'terra-parked' },
  });
  const condFile = path.join(parked.outDir, 'park-until.json');
  writeJson(condFile, { ...readJson(condFile), every: 500 });
  f.release(parked);
  await eventually(async () => {
    const row = await rowOf(f, run, 'terra-parked');
    return row?.phase === 'parked' && row.parked.watcher === 'alive' ? row : null;
  }, 'terra-parked did not park with a live watcher', 20_000);
  stampOldModel(f, run, 'terra-parked', { model: 'gpt-6.1-terra', effort: 'medium' });
  fs.writeFileSync(flag, 'go');
  await eventually(async () => {
    const r = await rowOf(f, run, 'terra-parked');
    return r && r.attempt === 2 && r.state === 'completed' ? r : null;
  }, 'terra-parked did not resume and complete on attempt 2', 20_000);
  const woken = readJson(f.taskFile(run, 'terra-parked'));
  assert.equal(woken.model, NEW_MODEL);
  assert.equal(woken.effort, 'low');
  const wokenArgv = readJson(path.join(woken.outDir, 'invocation.json')).argv;
  assert.equal(valueOf(wokenArgv, '--model'), NEW_MODEL);
  assert.equal(valueOf(wokenArgv, '--effort'), 'low');
});

test('stats, status, cost and pick tell all four Codex tiers apart, including light and standard on gpt-6.3-astra low', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const tier of ['light', 'standard', 'strong', 'complex']) {
    await f.start(run, `astra-${tier}`, { agent: 'codex', flags: ['--tier', tier] });
    await f.finished(run, `astra-${tier}`);
  }

  const statusText = (await f.command(['status', run.id])).stdout;
  assert.match(statusText, /6\.3-astra low \(light\)/);
  assert.match(statusText, /6\.3-astra low \(standard\)/);
  assert.match(statusText, /6\.3-astra medium\b/);
  assert.match(statusText, /6\.3-astra high\b/);

  const statsJson = await f.json(['stats']);
  for (const tier of ['light', 'standard', 'strong', 'complex']) {
    const g = statsJson.byAgent.find((row) => row.agent === 'codex' && row.tier === tier);
    assert.ok(g, `stats.byAgent has its own row for codex ${tier}`);
    assert.equal(g.tasks, 1);
  }
  const statsText = (await f.command(['stats'])).stdout;
  assert.match(statsText, /codex 6\.3-astra low \(light\)/);
  assert.match(statsText, /codex 6\.3-astra low \(standard\)/);
  assert.match(statsText, /codex 6\.3-astra medium \(strong\)/);
  assert.match(statsText, /codex 6\.3-astra high \(complex\)/);

  const costJson = await f.json(['cost']);
  const costRow = (tier) => costJson.tiers.find((r) => r.agent === 'codex' && r.tier === tier);
  assert.deepEqual([costRow('light').tasks, costRow('light').budget], [1, 1]);
  assert.deepEqual([costRow('standard').tasks, costRow('standard').budget], [1, 2]);
  assert.deepEqual([costRow('strong').tasks, costRow('strong').budget], [1, 5]);
  assert.deepEqual([costRow('complex').tasks, costRow('complex').budget], [1, 15]);
  const costText = (await f.command(['cost'])).stdout;
  assert.match(costText, /codex light\s+gpt-6\.3-astra low/);
  assert.match(costText, /codex standard\s+gpt-6\.3-astra low/);
  assert.match(costText, /codex strong\s+gpt-6\.3-astra medium/);
  assert.match(costText, /codex complex\s+gpt-6\.3-astra high/);

  for (const [tier, effort] of [['light', 'low'], ['standard', 'low'], ['strong', 'medium'], ['complex', 'high']]) {
    const pickText = (await f.command(['pick', '--type', 'implement', '--tier', tier])).stdout;
    assert.match(pickText, new RegExp(`codex ${tier} \\(gpt-6\\.3-astra ${effort}\\)`));
  }
});

test('tier records (agents, cost budget, pick) count only the tier\'s current model and effort while stats keeps older baselines', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  // Seed 6 accepted Codex light implement tasks on retired gpt-6-luna ($0.10/M input, vs $8/M astra)
  // plus 1 crashed gpt-6-luna task with no result.json.
  for (let i = 1; i <= 6; i++) {
    const id = `luna-${i}`;
    const started = await f.start(run, id, { agent: 'codex', flags: ['--tier', 'light'] });
    await f.finished(run, id);
    stampOldModel(f, run, id, { model: 'gpt-6-luna', effort: 'medium' });
    jsonl(path.join(started.outDir, 'events.jsonl'), [
      { type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 } },
    ]);
    const file = f.taskFile(run, id);
    writeJson(file, { ...readJson(file), plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 1 });
  }
  const crashed = await f.start(run, 'luna-crashed', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(run, 'luna-crashed');
  stampOldModel(f, run, 'luna-crashed', { model: 'gpt-6-luna', effort: 'medium' });
  fs.unlinkSync(path.join(crashed.outDir, 'result.json'));

  // 1. agents and cost see 0 finished tasks for Codex light and fall back to its $1.00 default budget.
  const bin = path.join(f.root, 'only-ps');
  fs.mkdirSync(bin, { recursive: true });
  const ps = ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p));
  if (ps && !fs.existsSync(path.join(bin, 'ps'))) fs.symlinkSync(ps, path.join(bin, 'ps'));
  const agentsJson = await f.json(['agents'], { env: { PATH: bin } });
  const lightEv = agentsJson.tierEvidence.find((e) => e.agent === 'codex' && e.tier === 'light');
  assert.equal(lightEv.tasks, 0);
  const costJson = await f.json(['cost']);
  const lightCost = costJson.tiers.find((r) => r.agent === 'codex' && r.tier === 'light');
  assert.equal(lightCost.tasks, 0);
  assert.equal(lightCost.costPerAccepted, null);
  assert.equal(lightCost.budget, 1);

  const live = await f.start(run, 'astra-light-new', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(run, 'astra-light-new');
  // 50k input tokens on gpt-6.3-astra = $0.40: under the $1.00 default budget, would be over luna's $0.10!
  jsonl(path.join(live.outDir, 'events.jsonl'), [
    { type: 'turn.completed', usage: { input_tokens: 50_000, cached_input_tokens: 0, output_tokens: 0 } },
  ]);
  const taskCost = await f.json(['cost', run.id, 'astra-light-new']);
  assert.equal(taskCost.budget, 1);
  assert.match(taskCost.budgetFrom, /default in policy\.json/);
  assert.equal(taskCost.over, false);

  // 2. pick sees 0 finished tasks for codex light (benchmark only under capability, alternate under cost).
  for (const prefer of ['capability', 'cost']) {
    const pick = await f.json(['pick', '--prefer', prefer, '--type', 'implement', '--tier', 'light']);
    const codex = pick.candidates.find((c) => c.agent === 'codex');
    assert.equal(codex.finished, 0);
    assert.equal(codex.firstTryPct, null);
    assert.equal(codex.costPerAccepted, null);
  }

  // 3. stats still keeps all old gpt-6-luna tasks under their own model label and price ($0.10 each).
  const stats = await f.json(['stats']);
  const lunaGroup = stats.byAgent.find((g) => g.agent === 'codex' && g.modelLabel === '6-luna medium');
  assert.ok(lunaGroup, 'stats keeps gpt-6-luna baseline group');
  assert.equal(lunaGroup.tasks, 7);
  assert.equal(lunaGroup.accepted, 6);
  assert.ok(lunaGroup.costPerAccepted > 0.09 && lunaGroup.costPerAccepted < 0.12, `expected luna pricing (~$0.10), got ${lunaGroup.costPerAccepted}`);

  // 4. Same rule holds when a Claude or Gemini tier changes model or effort: prior-model tasks
  // give the tier no record in cost/pick, while staying in stats under their own model label.
  for (let i = 1; i <= 5; i++) {
    const cid = `haiku-${i}`;
    await f.start(run, cid, { agent: 'claude', flags: ['--tier', 'light'] });
    await f.finished(run, cid);
    const cfile = f.taskFile(run, cid);
    writeJson(cfile, { ...readJson(cfile), plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 1 });
    const gid = `hydro-${i}`;
    await f.start(run, gid, { agent: 'gemini', flags: ['--tier', 'light'] });
    await f.finished(run, gid);
    const gfile = f.taskFile(run, gid);
    writeJson(gfile, { ...readJson(gfile), plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 1 });
  }
  const copy = path.join(f.root, 'shifted-skill');
  fs.cpSync(fileURLToPath(new URL('../scripts', import.meta.url)), path.join(copy, 'scripts'), { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL('../prices.json', import.meta.url)), path.join(copy, 'prices.json'));
  const shiftedPolicy = structuredClone(loadPolicy());
  shiftedPolicy.claude.tiers.light = { ...shiftedPolicy.claude.tiers.light, model: 'claude-opus-5-6', effort: 'low', budget: 4 };
  // A model the fixture's fake agy lists (gemini-4-neon-medium): readiness checks each policy model id,
  // and one it does not list would leave Gemini light out of pick.
  shiftedPolicy.gemini.tiers.light = { ...shiftedPolicy.gemini.tiers.light, model: 'gemini-4-neon', effort: 'medium', budget: 5 };
  writeJson(path.join(copy, 'policy.json'), shiftedPolicy);
  const shiftedCli = path.join(copy, 'scripts', 'orch.mjs');
  const shiftedJson = (argv) => {
    const out = spawnSync(process.execPath, [shiftedCli, ...argv, '--json'], { env: f.env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  const shiftedCost = shiftedJson(['cost']);
  const claudeLight = shiftedCost.tiers.find((r) => r.agent === 'claude' && r.tier === 'light');
  const geminiLight = shiftedCost.tiers.find((r) => r.agent === 'gemini' && r.tier === 'light');
  assert.deepEqual([claudeLight.tasks, claudeLight.budget], [0, 4]);
  assert.deepEqual([geminiLight.tasks, geminiLight.budget], [0, 5]);
  const shiftedPick = shiftedJson(['pick', '--type', 'implement', '--tier', 'light']);
  for (const agent of ['claude', 'gemini']) {
    const cand = shiftedPick.candidates.find((c) => c.agent === agent);
    assert.equal(cand.finished, 0, `${agent} light drops old-model tasks in pick`);
    assert.equal(cand.firstTryPct, null);
  }
  const shiftedStats = shiftedJson(['stats']);
  assert.ok(shiftedStats.byAgent.some((g) => g.agent === 'claude' && g.modelLabel.includes('sonnet-5-6') && g.tasks === 5));
  assert.ok(shiftedStats.byAgent.some((g) => g.agent === 'gemini' && g.modelLabel.includes('helium') && g.tasks === 5));
});

test('attemptModel preserves task.model for a running or crashed old-model attempt without attemptModels or result.json', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const policy = loadPolicy();

  // Direct check: current attempt on gpt-6-luna with attemptTiers[1]='light' and no attemptModels/result.json.
  assert.equal(
    attemptModel({ attempt: 1, model: 'gpt-6-luna', attemptTiers: { 1: 'light' } }, 1, 'codex', policy),
    'gpt-6-luna',
  );

  // End-to-end: a crashed task recorded before attemptModels existed keeps gpt-6-luna's price ($0.10, not $8.00).
  const started = await f.start(run, 'luna-no-result', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(run, 'luna-no-result');
  stampOldModel(f, run, 'luna-no-result', { model: 'gpt-6-luna', effort: 'medium' });
  const file = f.taskFile(run, 'luna-no-result');
  const rec = readJson(file);
  delete rec.attemptModels;
  writeJson(file, rec);
  fs.unlinkSync(path.join(started.outDir, 'result.json'));
  jsonl(path.join(started.outDir, 'events.jsonl'), [
    { type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 } },
  ]);
  const row = await rowOf(f, run, 'luna-no-result');
  assert.ok(Math.abs(row.costUsd - 0.1) < 0.001, `expected $0.10 luna cost, got ${row.costUsd}`);
});

test('park wake replaces retired model and old effort from relayFrom even when task.model is missing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PARKED = 'PARKED: waiting on missing-model wake flag\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const flag = path.join(f.root, 'missing-model-flag');
  const parked = await f.start(run, 'no-model-parked', { agent: 'codex', flags: ['--tier', 'standard'], config: { hold: true, finalMessage: PARKED } });
  await f.ready(parked);
  await f.command(['park-until', '--every', '30s', '--why', 'wake', '--', process.execPath, '-e', `process.exit(require("node:fs").existsSync(${JSON.stringify(flag)}) ? 0 : 1)`], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'no-model-parked' },
  });
  const condFile = path.join(parked.outDir, 'park-until.json');
  writeJson(condFile, { ...readJson(condFile), every: 500 });
  f.release(parked);
  await eventually(async () => {
    const row = await rowOf(f, run, 'no-model-parked');
    return row?.phase === 'parked' && row.parked.watcher === 'alive' ? row : null;
  }, 'no-model-parked did not park with a live watcher', 20_000);

  // Stamp argv with retired gpt-6.1-terra + old effort medium, and strip model/effort from task.json.
  stampOldModel(f, run, 'no-model-parked', { model: 'gpt-6.1-terra', effort: 'medium' });
  const file = f.taskFile(run, 'no-model-parked');
  const rec = readJson(file);
  delete rec.model;
  delete rec.effort;
  writeJson(file, rec);

  fs.writeFileSync(flag, 'go');
  await eventually(async () => {
    const r = await rowOf(f, run, 'no-model-parked');
    return r && r.attempt === 2 && r.state === 'completed' ? r : null;
  }, 'no-model-parked did not resume and complete on attempt 2', 20_000);

  const woken = readJson(file);
  assert.equal(woken.model, NEW_MODEL);
  assert.equal(woken.effort, 'low');
  const wokenArgv = readJson(path.join(woken.outDir, 'invocation.json')).argv;
  assert.equal(valueOf(wokenArgv, '--model'), NEW_MODEL);
  assert.equal(valueOf(wokenArgv, '--effort'), 'low');
});

test('moving a --read-only or --no-edit retired task via steer or stop+start preserves its mode', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  // Documented guidance recommends --steer first and mode flags on stop+start.
  const tiersDoc = fs.readFileSync(new URL('../references/tiers.md', import.meta.url), 'utf8');
  assert.match(tiersDoc, /send <run> <task> "<message>" --steer/);
  assert.match(tiersDoc, /\[--read-only \| --no-edit\]/);

  // 1. One-command move with send --steer preserves --read-only on gpt-6.3-astra.
  const ro = await f.start(run, 'ro-steer', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--read-only'],
    config: { hold: true, session: 'sess-ro-steer' },
  });
  await f.ready(ro);
  stampOldModel(f, run, 'ro-steer');
  await f.command(['send', run.id, 'ro-steer', 'continue on 6.3', '--steer']);
  await eventually(async () => {
    const r = await rowOf(f, run, 'ro-steer');
    return r && r.attempt === 2 && r.state === 'completed' ? r : null;
  }, 'ro-steer did not resume on attempt 2', 20_000);
  const roAfter = readJson(f.taskFile(run, 'ro-steer'));
  assert.equal(roAfter.model, NEW_MODEL);
  assert.equal(roAfter.readOnly, true);
  const roArgv = readJson(path.join(roAfter.outDir, 'invocation.json')).argv;
  assert.ok(roArgv.includes('--read-only'), 'steer preserves --read-only');

  // 2. stop then start with --no-edit preserves --no-edit, session, and worktree on gpt-6.3-astra.
  const ne = await f.start(run, 'ne-stop', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--no-edit'],
    config: { hold: true, session: 'sess-ne-stop' },
  });
  await f.ready(ne);
  stampOldModel(f, run, 'ne-stop');
  await f.command(['stop', run.id, 'ne-stop']);
  const moved = await f.json([
    'start', run.id, 'ne-stop', '--agent', 'codex', '--no-edit',
    '--brief', f.brief('ne-delta'), '--', '--session', 'sess-ne-stop',
  ]);
  await f.finished(run, 'ne-stop');
  assert.equal(moved.model, NEW_MODEL);
  assert.equal(moved.noEdit, true);
  assert.equal(moved.cd, ne.cd);
  const neArgv = readJson(path.join(moved.outDir, 'invocation.json')).argv;
  assert.ok(neArgv.includes('--no-edit'), 'stop+start with --no-edit preserves --no-edit');
  assert.equal(valueOf(neArgv, '--session'), 'sess-ne-stop');
});

test('pick and cost agree on resultless first attempts (including Gemini Antigravity model-effort ids) and cross-agent continuations', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  // For each agent: 4 accepted-first-try complex implement tasks + 1 task whose attempt 1 left no
  // result.json and succeeded on attempt 2 -> 5 finished, 80% first try in both pick and cost.
  for (const agent of ['claude', 'codex', 'gemini']) {
    for (let i = 1; i <= 4; i++) {
      const id = `${agent}-ok-${i}`;
      const started = await f.start(run, id, { agent, flags: ['--tier', 'complex'] });
      await f.finished(run, id);
      if (agent === 'gemini') {
        jsonl(path.join(started.outDir, 'events.jsonl'), [
          { type: 'system', subtype: 'init', model: 'gemini-4-neon-xhigh' },
          { type: 'result', subtype: 'success', usage: { input_tokens: 1_000_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
        ]);
      }
      const file = f.taskFile(run, id);
      writeJson(file, { ...readJson(file), plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 1 });
    }
    const crashId = `${agent}-crash`;
    const first = await f.start(run, crashId, { agent, flags: ['--tier', 'complex'] });
    await f.finished(run, crashId);
    fs.unlinkSync(path.join(first.outDir, 'result.json'));
    if (agent === 'gemini') {
      // Antigravity events record combined `<model>-<effort>` id (`gemini-4-neon-xhigh`).
      jsonl(path.join(first.outDir, 'events.jsonl'), [
        { type: 'system', subtype: 'init', model: 'gemini-4-neon-xhigh' },
        { type: 'result', subtype: 'success', usage: { input_tokens: 1_000_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
      ]);
    }
    const second = await f.start(run, crashId, { agent, flags: ['--tier', 'complex'] });
    await f.finished(run, crashId);
    if (agent === 'gemini') {
      jsonl(path.join(second.outDir, 'events.jsonl'), [
        { type: 'system', subtype: 'init', model: 'gemini-4-neon-xhigh' },
        { type: 'result', subtype: 'success', usage: { input_tokens: 1_000_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
      ]);
    }
    const cfile = f.taskFile(run, crashId);
    const crec = readJson(cfile);
    // Verify attemptModels/attemptEfforts are recorded on multi-attempt tasks.
    assert.ok(crec.attemptModels?.[1] && crec.attemptModels?.[2], `${agent} records attemptModels`);
    assert.ok(crec.attemptEfforts?.[1] && crec.attemptEfforts?.[2], `${agent} records attemptEfforts`);
    // For Gemini, strip attemptModels/attemptEfforts to verify pre-fix tasks with only
    // `gemini-4-neon-xhigh` in attempt-1/events.jsonl still resolve to gemini-4-neon at xhigh.
    if (agent === 'gemini') {
      delete crec.attemptModels;
      delete crec.attemptEfforts;
    }
    writeJson(cfile, { ...crec, plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 2 });
  }

  const pick = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  for (const agent of ['claude', 'codex', 'gemini']) {
    const cand = pick.candidates.find((c) => c.agent === agent);
    assert.equal(cand.finished, 5, `${agent} pick counts resultless first attempt`);
    assert.equal(cand.firstTryPct, 80, `${agent} pick first-try rate is 80%`);
  }
  const cost = await f.json(['cost']);
  const gemComplex = cost.tiers.find((r) => r.agent === 'gemini' && r.tier === 'complex');
  assert.equal(gemComplex.tasks, 5, 'cost counts Gemini task with gemini-4-neon-xhigh event log');
  // 6M total input tokens across 5 accepted tasks = 6 * $3 / 5 = $3.60 (measured budget, not $20 default).
  assert.ok(Math.abs(gemComplex.budget - 3.6) < 0.01, `expected ~$3.60 measured budget, got ${gemComplex.budget}`);

  // Cross-agent continuation: start complex implement on Codex, finish & accept attempt 2 on Claude.
  const run2 = await f.newRun('cross-agent');
  await f.start(run2, 'handoff', { agent: 'codex', flags: ['--tier', 'complex'] });
  await f.finished(run2, 'handoff');
  await f.start(run2, 'handoff', { agent: 'claude', flags: ['--tier', 'complex', '--why', 'hand off to claude'] });
  await f.finished(run2, 'handoff');
  const hfile = f.taskFile(run2, 'handoff');
  writeJson(hfile, { ...readJson(hfile), plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 2 });

  const pickAfter = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  const codexAfter = pickAfter.candidates.find((c) => c.agent === 'codex');
  const claudeAfter = pickAfter.candidates.find((c) => c.agent === 'claude');
  assert.equal(codexAfter.finished, 6, 'cross-agent task counts toward attempt 1 agent (codex)');
  assert.equal(claudeAfter.finished, 5, 'cross-agent task does not count toward attempt 2 agent (claude)');
  const costAfter = await f.json(['cost']);
  assert.equal(costAfter.tiers.find((r) => r.agent === 'codex' && r.tier === 'complex').tasks, 6);
  assert.equal(costAfter.tiers.find((r) => r.agent === 'claude' && r.tier === 'complex').tasks, 5);
});

test('two-attempt gpt-6-luna task with resultless attempt 1 keeps luna pricing in stats and does not count as astra', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const policy = loadPolicy();

  // Direct check: earlier attempt on same agent+tier with no attemptModels/result.json keeps task.model.
  assert.equal(
    attemptModel({ attempt: 2, agent: 'codex', tier: 'light', model: 'gpt-6-luna', attemptTiers: { 1: 'light', 2: 'light' } }, 1, 'codex', policy),
    'gpt-6-luna',
  );

  const a1 = await f.start(run, 'luna-two', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(run, 'luna-two');
  const a2 = await f.start(run, 'luna-two', { agent: 'codex', flags: ['--tier', 'light'] });
  await f.finished(run, 'luna-two');
  stampOldModel(f, run, 'luna-two', { model: 'gpt-6-luna', effort: 'medium' });
  const file = f.taskFile(run, 'luna-two');
  const rec = readJson(file);
  delete rec.attemptModels;
  delete rec.attemptEfforts;
  writeJson(file, { ...rec, plan: { type: 'implement' }, acceptedAt: new Date().toISOString(), acceptedAttempt: 2 });
  // Attempt 1 left no result.json; both attempts used 1M input tokens ($0.10 each at gpt-6-luna).
  fs.unlinkSync(path.join(a1.outDir, 'result.json'));
  for (const outDir of [a1.outDir, a2.outDir]) {
    jsonl(path.join(outDir, 'events.jsonl'), [
      { type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 } },
    ]);
  }

  const stats = await f.json(['stats', run.id]);
  const luna = stats.byAgent.find((g) => g.agent === 'codex' && g.modelLabel === '6-luna medium');
  assert.ok(luna, 'stats keeps 2-attempt luna task under 6-luna medium');
  assert.ok(Math.abs(luna.costUsd - 0.2) < 0.001, `expected $0.20 (both attempts at luna $0.10/M), got ${luna.costUsd}`);
  assert.ok(Math.abs(luna.costPerAccepted - 0.2) < 0.001);

  const cost = await f.json(['cost']);
  assert.equal(cost.tiers.find((r) => r.agent === 'codex' && r.tier === 'light').tasks, 0);
  const pick = await f.json(['pick', '--type', 'implement', '--tier', 'light']);
  assert.equal(pick.candidates.find((c) => c.agent === 'codex').finished, 0);
});

test('a retired gemini-4-hydrogen task resumes on gemini-helium at its tier effort (resume, park wake, and env)', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const policy = loadPolicy();

  assert.equal(resolveModel('gemini-4-hydrogen', policy), 'gemini-helium');
  assert.equal(
    resolveRetiredEnv({ AGENT_ORCH_MAX_MODEL_GEMINI: 'gemini-4-hydrogen', OTHER: 'gemini-4-hydrogen' }, policy).AGENT_ORCH_MAX_MODEL_GEMINI,
    'gemini-helium',
  );
  assert.equal(modelExceedsCeiling('gemini', 'gemini-4-hydrogen', 'light', policy, 'high'), true);
  assert.equal(modelExceedsCeiling('gemini', 'gemini-4-hydrogen', 'light', policy, 'low'), false);

  // 1. Plain resume at light (low) and standard (high).
  for (const [tier, expectedEffort] of [['light', 'low'], ['standard', 'high']]) {
    const id = `hydro-${tier}`;
    await f.start(run, id, { agent: 'gemini', flags: ['--tier', tier] });
    await f.finished(run, id);
    const file = f.taskFile(run, id);
    const rec = readJson(file);
    const argv = (rec.argv || []).map((w) => (w === 'gemini-helium' ? 'gemini-4-hydrogen' : w));
    writeJson(file, { ...rec, model: 'gemini-4-hydrogen', effort: expectedEffort, argv });
    const resFile = path.join(rec.outDir, 'result.json');
    writeJson(resFile, { ...readJson(resFile), model: 'gemini-4-hydrogen', effort: expectedEffort });

    const resumed = await f.json(['start', run.id, id, '--agent', 'gemini', '--brief', f.brief(`${id}-next`), '--', '--session', 'fixture-gemini']);
    await f.finished(run, id);
    assert.equal(resumed.model, 'gemini-helium');
    assert.equal(resumed.effort, expectedEffort);
    assert.deepEqual(resumed.attemptModels, { 1: 'gemini-4-hydrogen', 2: 'gemini-helium' });
    const invoked = readJson(path.join(resumed.outDir, 'invocation.json')).argv;
    assert.equal(valueOf(invoked, '--model'), 'gemini-helium');
    assert.equal(valueOf(invoked, '--effort'), expectedEffort);
  }

  // 2. Park wake (`relayFrom`) replaces retired gemini-4-hydrogen and restores the tier's effort.
  const PARKED = 'PARKED: waiting on hydrogen wake flag\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const flag = path.join(f.root, 'hydro-wake');
  const parked = await f.start(run, 'hydro-parked', { agent: 'gemini', flags: ['--tier', 'standard'], config: { hold: true, finalMessage: PARKED } });
  await f.ready(parked);
  await f.command(['park-until', '--every', '30s', '--why', 'wake', '--', process.execPath, '-e', `process.exit(require("node:fs").existsSync(${JSON.stringify(flag)}) ? 0 : 1)`], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'hydro-parked' },
  });
  const condFile = path.join(parked.outDir, 'park-until.json');
  writeJson(condFile, { ...readJson(condFile), every: 500 });
  f.release(parked);
  await eventually(async () => {
    const row = await rowOf(f, run, 'hydro-parked');
    return row?.phase === 'parked' && row.parked.watcher === 'alive' ? row : null;
  }, 'hydro-parked did not park with a live watcher', 20_000);

  // Stamp attempt 1 as retired gemini-4-hydrogen with a stale effort before waking.
  const pfile = f.taskFile(run, 'hydro-parked');
  const prec = readJson(pfile);
  const pargv = (prec.argv || []).map((w, i, list) =>
    w === 'gemini-helium' ? 'gemini-4-hydrogen'
    : list[i - 1] === '--effort' ? 'medium'
    : w);
  writeJson(pfile, { ...prec, model: 'gemini-4-hydrogen', effort: 'medium', argv: pargv });
  const presFile = path.join(prec.outDir, 'result.json');
  writeJson(presFile, { ...readJson(presFile), model: 'gemini-4-hydrogen', effort: 'medium' });
  fs.writeFileSync(flag, 'go');

  const woke = await eventually(async () => {
    const row = await rowOf(f, run, 'hydro-parked');
    return row?.attempt === 2 && row.state === 'completed' ? row : null;
  }, 'hydro-parked did not wake and complete on attempt 2', 20_000);
  assert.equal(woke.model, 'gemini-helium');
  const wokeTask = readJson(f.taskFile(run, 'hydro-parked'));
  assert.equal(wokeTask.effort, 'high');
  assert.deepEqual(wokeTask.attemptModels, { 1: 'gemini-4-hydrogen', 2: 'gemini-helium' });
  const wokeArgv = readJson(path.join(wokeTask.outDir, 'invocation.json')).argv;
  assert.equal(valueOf(wokeArgv, '--model'), 'gemini-helium');
  assert.equal(valueOf(wokeArgv, '--effort'), 'high');
});

test('retired claude-opus-5-5 and claude-sonnet-5-5 move to 5.6 on resume/rework/ceilings while keeping 5.5 prices; mid-session reroutes finish and price normally', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const policy = loadPolicy();

  assert.equal(resolveModel('claude-opus-5-5', policy), 'claude-opus-5-6');
  assert.equal(resolveModel('claude-opus-5-5[1m]', policy), 'claude-opus-5-6[1m]');
  assert.equal(resolveModel('claude-sonnet-5-5', policy), 'claude-sonnet-5-6');
  assert.equal(resolveModel('claude-sonnet-5-5[1m]', policy), 'claude-sonnet-5-6[1m]');
  const resolvedEnv = resolveRetiredEnv({
    AGENT_ORCH_MAX_MODEL_CLAUDE: 'claude-opus-5-5',
    ANTHROPIC_MODEL: 'claude-sonnet-5-5',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
  }, policy);
  assert.deepEqual(resolvedEnv, {
    AGENT_ORCH_MAX_MODEL_CLAUDE: 'claude-opus-5-6',
    ANTHROPIC_MODEL: 'claude-sonnet-5-6',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6',
  });
  assert.equal(ceilingEnv('standard', { ANTHROPIC_MODEL: 'claude-opus-5-5' }).ANTHROPIC_MODEL, 'claude-sonnet-5-6');
  assert.equal(ceilingEnv('strong', { ANTHROPIC_MODEL: 'claude-opus-5-5' }).ANTHROPIC_MODEL, 'claude-opus-5-6');
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-5', 'standard', policy, 'high'), true);
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-5', 'strong', policy, 'high'), false);
  assert.equal(modelExceedsCeiling('claude', 'claude-opus-5-5', 'strong', policy, 'xhigh'), true);
  assert.equal(modelExceedsCeiling('claude', 'claude-sonnet-5-5', 'light', policy, 'xhigh'), true);
  assert.equal(modelExceedsCeiling('claude', 'claude-sonnet-5-5', 'standard', policy, 'xhigh'), false);

  // 1. Resuming tasks recorded on retired claude-opus-5-5 and claude-sonnet-5-5 moves them to 5.6,
  //    while keeping attempt 1's recorded 5.5 model and pricing intact.
  for (const [id, tier, oldModel, newModel, effort] of [
    ['old-opus', 'complex', 'claude-opus-5-5', 'claude-opus-5-6', 'xhigh'],
    ['old-sonnet', 'standard', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'xhigh'],
  ]) {
    await f.start(run, id, { agent: 'claude', flags: ['--tier', tier] });
    await f.finished(run, id);
    stampOldModel(f, run, id, { model: oldModel, effort });
    const resumed = await f.json(['start', run.id, id, '--agent', 'claude', '--brief', f.brief(`${id}-next`), '--', '--session', 'fixture-claude']);
    await f.finished(run, id);
    assert.equal(resumed.model, newModel);
    assert.equal(resumed.effort, effort);
    assert.deepEqual(resumed.attemptModels, { 1: oldModel, 2: newModel });
    const invoked = readJson(path.join(resumed.outDir, 'invocation.json')).argv;
    assert.equal(valueOf(invoked, '--model'), newModel);
    assert.equal(valueOf(invoked, '--effort'), effort);
  }

  // 2. Mid-session Claude rerouting: a 5.6 task whose events.jsonl names claude-opus-5-5,
  //    claude-opus-5, and claude-sonnet-5-5 must finish, show, and price normally without refusal.
  const rerouted = await f.start(run, 'rerouted', { agent: 'claude', flags: ['--tier', 'complex'] });
  await f.finished(run, 'rerouted');
  // Write events with no total_cost_usd so attemptCost prices every call individually:
  //   msg-1 (claude-opus-5-6):   1M input ($4) + 0.1M out ($2)       = $6.00
  //   msg-2 (claude-opus-5-5):   1M input ($4) + 0.1M out ($2)       = $6.00
  //   msg-3 (claude-opus-5):     1M input ($5) + 0.1M out ($2.50)    = $7.50 (explicit Opus 5 price)
  //   msg-4 (claude-sonnet-5-5): 1M input ($2) + 0.1M out ($1)       = $3.00
  //   total = $22.50
  jsonl(path.join(rerouted.outDir, 'events.jsonl'), [
    { type: 'system', subtype: 'init', session_id: 'reroute-sess', model: 'claude-opus-5-6' },
    { type: 'assistant', message: { id: 'msg-1', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'step 1' }], usage: { input_tokens: 1_000_000, output_tokens: 100_000 } } },
    { type: 'assistant', message: { id: 'msg-2', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'step 2' }], usage: { input_tokens: 1_000_000, output_tokens: 100_000 } } },
    { type: 'assistant', message: { id: 'msg-3', model: 'claude-opus-5', content: [{ type: 'text', text: 'step 3' }], usage: { input_tokens: 1_000_000, output_tokens: 100_000 } } },
    { type: 'assistant', message: { id: 'msg-4', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1_000_000, output_tokens: 100_000 } } },
    { type: 'result', session_id: 'reroute-sess', usage: { input_tokens: 4_000_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 400_000 } },
  ]);
  const statusRow = (await f.json(['status', run.id])).tasks.find((x) => x.id === 'rerouted');
  assert.equal(statusRow.state, 'completed');
  assert.equal(statusRow.model, 'claude-opus-5-6');
  assert.ok(Math.abs(statusRow.costUsd - 22.5) < 1e-6, `expected $22.50 across rerouted calls, got ${statusRow.costUsd}`);
  const resultOut = await f.json(['result', run.id, 'rerouted']);
  assert.equal(resultOut.state, 'completed');
  assert.ok(Math.abs(resultOut.costUsd - 22.5) < 1e-6);
  const costOut = await f.json(['cost', run.id, 'rerouted']);
  assert.ok(Math.abs(costOut.usd - 22.5) < 1e-6);
  const statsOut = await f.json(['stats', run.id]);
  const opusGroup = statsOut.byAgent.find((g) => g.agent === 'claude' && g.modelLabel === 'opus-5-6 xhigh');
  assert.ok(opusGroup && opusGroup.tasks >= 1, 'rerouted task stays counted in stats cleanly');
});
