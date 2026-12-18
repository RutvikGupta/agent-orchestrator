import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';
import { policyProblems, persistentRefusal } from '../scripts/lib/policy.mjs';
import { tierSummary } from '../scripts/lib/stats.mjs';
import { attentionOf, heldAttention } from '../scripts/lib/dashboard-state.mjs';

const policy = readJson(new URL('../policy.json', import.meta.url));
const codexComplexModel = policy.codex.tiers.complex.model;
const codexComplexBudget = policy.codex.tiers.complex.budget;
const minCli = policy.codex.tiers.complex.persistent.minCli;
const REAL_CODEX_RELAY = fileURLToPath(new URL('../../codex-delegate/scripts/relay.mjs', import.meta.url));

function fakeCodexPath(f, versionLine, extraBody = '') {
  const bin = path.join(f.root, `bin-${versionLine.replace(/[^a-z0-9.-]+/gi, '_')}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(bin, { recursive: true });
  const file = path.join(bin, 'codex');
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(${JSON.stringify(versionLine)}); process.exit(0); }
${extraBody || 'process.exit(0);'}
`,
    { mode: 0o755 },
  );
  return `${bin}${path.delimiter}${f.env.PATH}`;
}

function planEntry(f, id, extra = {}, config = {}) {
  return {
    id, goal: `Build ${id}`, type: 'implement', owns: [`src/${id}/`], files: 2, dependsOn: [],
    agent: 'codex', tier: 'complex', why: 'Fixture persistent plan', readOnly: false,
    checkpoint: `checkpoint for ${id} committed`, check: 'node --test', brief: f.brief(id, config), ...extra,
  };
}

test('policy.json validates persistent spec on codex tiers only', () => {
  assert.deepEqual(policyProblems(policy), []);
  assert.equal(typeof minCli, 'string');
  const badAgent = {
    ...policy,
    claude: { ...policy.claude, tiers: { ...policy.claude.tiers, complex: { ...policy.claude.tiers.complex, persistent: { minCli: '0.177.1' } } } },
  };
  assert.match(policyProblems(badAgent).join('\n'), /claude\.tiers\.complex\.persistent is only supported on codex tiers/);
  const badVer = {
    ...policy,
    codex: { ...policy.codex, tiers: { ...policy.codex.tiers, complex: { ...policy.codex.tiers.complex, persistent: { minCli: 'bad' } } } },
  };
  assert.match(policyProblems(badVer).join('\n'), /codex\.tiers\.complex\.persistent must be \{ minCli: "X\.Y\.Z" \}/);

  // Even when strong and complex share the same model id, persistent is allowed by policy marker only (complex),
  // and persistent tasks do not count as ordinary complex tasks in tierSummary.
  const sharedModelPolicy = {
    ...policy,
    codex: {
      ...policy.codex,
      tiers: {
        ...policy.codex.tiers,
        strong: { ...policy.codex.tiers.strong, model: 'gpt-6.3-astra', effort: 'medium' },
        complex: { ...policy.codex.tiers.complex, model: 'gpt-6.3-astra', effort: 'high', persistent: { minCli: '0.177.1' } },
      },
    },
  };
  assert.equal(persistentRefusal('codex', 'complex', sharedModelPolicy), null);
  assert.match(persistentRefusal('codex', 'strong', sharedModelPolicy), /codex strong does not/);
  const summary = tierSummary([
    {
      first: { agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent', tier: 'complex' },
      accepted: true, reviewed: true, firstAttemptAccepted: true, tokensIn: 1000, costUsd: 500, firstMs: 1000,
    },
    {
      first: { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high', tier: 'complex' },
      accepted: true, reviewed: true, firstAttemptAccepted: true, tokensIn: 1000, costUsd: 10, firstMs: 1000,
    },
  ], sharedModelPolicy);
  assert.equal(summary.find((e) => e.agent === 'codex' && e.tier === 'complex').tasks, 1);
  assert.equal(summary.find((e) => e.agent === 'codex' && e.tier === 'complex').costPerAccepted, 10);
  assert.equal(summary.find((e) => e.agent === 'codex' && e.tier === 'strong').tasks, 0);
});

test('start --persistent succeeds on Codex complex and shows persistent in status, result, cost, and dashboard', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);
  const started = await f.start(run, 'long-codex', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only'],
    config: { hold: true },
    env: { PATH },
  });
  await f.ready(started);
  assert.equal(started.tier, 'complex');
  assert.equal(started.model, codexComplexModel);
  assert.equal(started.effort, 'persistent');
  assert.equal(started.persistent, true);

  const saved = readJson(f.taskFile(run, 'long-codex'));
  assert.equal(saved.persistent, true);
  assert.equal(saved.effort, 'persistent');

  const { argv } = readJson(path.join(started.outDir, 'invocation.json'));
  assert.equal(argv[argv.indexOf('--model') + 1], codexComplexModel);
  assert.equal(argv[argv.indexOf('--effort') + 1], 'persistent');

  // status (JSON + text) shows persistent
  const statusJson = await f.json(['status', run.id]);
  const runningRow = statusJson.tasks.find((r) => r.id === 'long-codex');
  assert.equal(runningRow.persistent, true);
  assert.match(runningRow.modelLabel, /persistent$/);
  assert.match(runningRow.now, /^persistent · /);
  const statusText = (await f.command(['status', run.id])).stdout;
  assert.match(statusText, /persistent/);

  // dashboard (/api/state + /app.js) shows persistent
  const board = await f.dashboard();
  const state = await board.json('/api/state');
  const sec = state.find((s) => s.runs.some((r) => r.id === run.id));
  const dashRow = sec.tasks.find((r) => r.id === 'long-codex');
  assert.equal(dashRow.persistent, true);
  assert.match(dashRow.modelLabel, /persistent$/);
  assert.match(dashRow.now, /^persistent · /);
  const app = await (await board.get('/app.js')).text();
  assert.ok(app.includes('t.persistent'), 'app.js renders persistent in details');
  await board.checkScript(app);

  // Finish the task and check result and cost
  f.release(started);
  await f.finished(run, 'long-codex');

  const resultJson = await f.json(['result', run.id, 'long-codex']);
  assert.equal(resultJson.persistent, true);
  const resultText = (await f.command(['result', run.id, 'long-codex'])).stdout;
  assert.match(resultText, /read-only, persistent/);
  assert.match(resultText, /model .* \(persistent\)/);

  const costJson = await f.json(['cost', run.id, 'long-codex']);
  assert.equal(costJson.persistent, true);
  assert.equal(costJson.budget, codexComplexBudget);
  const costText = (await f.command(['cost', run.id, 'long-codex'])).stdout;
  assert.match(costText, /codex complex, persistent/);
});

test('start --persistent is refused with one clear line on other agents, tiers, commands, coordinators, and older Codex CLI', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const okPath = fakeCodexPath(f, `codex-cli ${minCli}`);

  const refusedCases = [
    ['claude-complex', ['--agent', 'claude', '--tier', 'complex', '--persistent'], /--persistent needs Codex complex .*claude complex does not/],
    ['claude-strong', ['--agent', 'claude', '--tier', 'strong', '--persistent'], /--persistent needs Codex complex .*claude strong does not/],
    ['claude-frontier', ['--agent', 'claude', '--tier', 'frontier', '--persistent'], /--persistent needs Codex complex .*claude frontier does not/],
    ['gemini-complex', ['--agent', 'gemini', '--tier', 'complex', '--persistent'], /--persistent needs Codex complex .*gemini complex does not/],
    ['codex-light', ['--agent', 'codex', '--tier', 'light', '--persistent'], /--persistent needs Codex complex .*codex light does not/],
    ['codex-standard', ['--agent', 'codex', '--tier', 'standard', '--persistent'], /--persistent needs Codex complex .*codex standard does not/],
    ['codex-strong', ['--agent', 'codex', '--tier', 'strong', '--persistent'], /--persistent needs Codex complex .*codex strong does not/],
  ];
  for (const [id, flags, pattern] of refusedCases) {
    const res = await f.command(['start', run.id, id, ...flags, '--why', 'Persistent refusal test', '--brief', f.brief(id)], { code: 2, env: { PATH: okPath } });
    const lines = res.stderr.trim().split('\n');
    assert.equal(lines.length, 1, res.stderr);
    assert.match(lines[0], pattern);
  }

  // Command task refusal
  const cmdRes = await f.command(['start', run.id, 'cmd-task', '--agent', 'command', '--persistent', '--why', 'Refuse command', '--', 'true'], { code: 2, env: { PATH: okPath } });
  assert.equal(cmdRes.stderr.trim().split('\n').length, 1, cmdRes.stderr);
  assert.match(cmdRes.stderr, /--persistent needs Codex complex .*a command task does not/);

  // Coordinator refusal
  const coordRes = await f.command(['start', run.id, 'coord-task', '--coordinator', '--persistent', '--why', 'Refuse coordinator', '--brief', f.brief('coord')], { code: 2, env: { PATH: okPath } });
  assert.equal(coordRes.stderr.trim().split('\n').length, 1, coordRes.stderr);
  assert.match(coordRes.stderr, /--persistent needs Codex complex .*a coordinator does not/);

  // Older Codex CLI refusal
  const oldPath = fakeCodexPath(f, 'codex-cli 0.176.0');
  const oldRes = await f.command(['start', run.id, 'old-cli', '--agent', 'codex', '--tier', 'complex', '--persistent', '--why', 'Old CLI test', '--brief', f.brief('old-cli')], { code: 2, env: { PATH: oldPath } });
  assert.equal(oldRes.stderr.trim().split('\n').length, 1, oldRes.stderr);
  assert.match(oldRes.stderr, new RegExp(`--persistent requires codex ${minCli.replace(/\./g, '\\.')} or newer; found codex-cli 0\\.176\\.0`));

  // Nothing was started
  assert.deepEqual(fs.readdirSync(path.join(run.dir, 'tasks')), []);
});

test('plan validates persistent the same way as start, and dispatch starts persistent tasks with --effort persistent', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const okPath = fakeCodexPath(f, `codex-cli ${minCli}`);
  const oldPath = fakeCodexPath(f, 'codex-cli 0.176.0');

  const badPlan = path.join(f.root, 'bad-plan.json');
  writeJson(badPlan, {
    goal: 'Validate persistent in plans',
    tasks: [
      planEntry(f, 'bad-claude', { agent: 'claude', tier: 'complex', persistent: true }),
      planEntry(f, 'bad-gemini', { agent: 'gemini', tier: 'complex', persistent: true }),
      planEntry(f, 'bad-codex-strong', { agent: 'codex', tier: 'strong', persistent: true }),
      planEntry(f, 'bad-type', { agent: 'codex', tier: 'complex', persistent: 'yes' }),
    ],
  });
  for (const flags of [['--check'], []]) {
    const r = await f.command(['plan', run.id, badPlan, ...flags], { code: 1, env: { PATH: okPath } });
    assert.match(r.stderr, /task bad-claude: --persistent needs Codex complex .*claude complex does not/);
    assert.match(r.stderr, /task bad-gemini: --persistent needs Codex complex .*gemini complex does not/);
    assert.match(r.stderr, /task bad-codex-strong: --persistent needs Codex complex .*codex strong does not/);
    assert.match(r.stderr, /task bad-type: persistent must be true or false/);
  }

  const goodPlan = path.join(f.root, 'good-plan.json');
  writeJson(goodPlan, {
    goal: 'Dispatch a persistent task',
    tasks: [
      planEntry(f, 'deep-work', { agent: 'codex', tier: 'complex', persistent: true, whole: 'One tightly coupled deep task' }),
    ],
  });
  // Older CLI refused by plan too
  const oldPlan = await f.command(['plan', run.id, goodPlan, '--check'], { code: 1, env: { PATH: oldPath } });
  assert.match(oldPlan.stderr, new RegExp(`task deep-work: --persistent requires codex ${minCli.replace(/\./g, '\\.')} or newer`));

  await f.command(['plan', run.id, goodPlan], { env: { PATH: okPath } });
  const dry = await f.command(['dispatch', run.id, '--dry-run'], { env: { PATH: okPath } });
  assert.match(dry.stdout, /would start deep-work → codex \(complex tier, persistent\)/);

  await f.command(['dispatch', run.id], { env: { PATH: okPath } });
  await f.finished(run, 'deep-work');
  const saved = readJson(f.taskFile(run, 'deep-work'));
  assert.equal(saved.persistent, true);
  assert.equal(saved.effort, 'persistent');
  const { argv } = readJson(path.join(saved.outDir, 'invocation.json'));
  assert.equal(argv[argv.indexOf('--effort') + 1], 'persistent');
});

test('later attempts of a persistent task (resume, rework, automatic retry, park wake) stay persistent', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);

  // 1) Manual resume without repeating --persistent
  await f.start(run, 'resumed', { agent: 'codex', flags: ['--tier', 'complex', '--persistent'], env: { PATH } });
  await f.finished(run, 'resumed');
  const att2 = await f.json(['start', run.id, 'resumed', '--agent', 'codex', '--brief', f.brief('resumed-2')], { env: { PATH } });
  assert.equal(att2.attempt, 2);
  assert.equal(att2.persistent, true);
  assert.equal(att2.effort, 'persistent');
  await f.finished(run, 'resumed');
  const inv2 = readJson(path.join(att2.outDir, 'invocation.json'));
  assert.equal(inv2.argv[inv2.argv.indexOf('--effort') + 1], 'persistent');

  // 2) Rework after a review task with VERDICT: changes stays persistent
  fs.writeFileSync(path.join(att2.cd, 'change.txt'), 'work\n');
  const rev = await f.json(['review', run.id, 'resumed', '--agent', 'claude', '--tier', 'light'], { env: { PATH } });
  await f.finished(run, rev.started.id);
  const revResult = path.join(rev.started.outDir, 'result.json');
  writeJson(revResult, { ...readJson(revResult), finalMessage: 'VERDICT: changes\n- handle edge case\n' });
  const reworked = (await f.json(['rework', run.id, 'resumed', '--note', 'fix edge case'], { env: { PATH } })).started;
  assert.equal(reworked.attempt, 3);
  assert.equal(reworked.persistent, true);
  assert.equal(reworked.effort, 'persistent');
  await f.finished(run, 'resumed');
  const inv3 = readJson(path.join(reworked.outDir, 'invocation.json'));
  assert.equal(inv3.argv[inv3.argv.indexOf('--effort') + 1], 'persistent');

  // 3) Automatic retry on transient failure stays persistent
  await f.start(run, 'retried', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only'],
    config: { status: 'failed', error: 'HTTP 503 provider unavailable' },
    env: { PATH },
  });
  await f.finished(run, 'retried');
  const waited = await f.json(['wait', run.id, 'retried', '--timeout', '10s'], { env: { PATH } });
  assert.equal(waited.finished, true);
  const savedRetry = readJson(f.taskFile(run, 'retried'));
  assert.equal(savedRetry.attempt, 2);
  assert.equal(savedRetry.persistent, true);
  assert.equal(savedRetry.effort, 'persistent');
  const retryInv = readJson(path.join(savedRetry.outDir, 'invocation.json'));
  assert.equal(retryInv.argv[retryInv.argv.indexOf('--effort') + 1], 'persistent');

  // 4) Park wake stays persistent
  const parkedMsg = 'PARKED: waits for build\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const parked = await f.start(run, 'parked', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only'],
    config: { hold: true, finalMessage: parkedMsg },
    env: { PATH },
  });
  await f.ready(parked);
  await f.command(['park-until', '--every', '30s', '--why', 'build ready', '--', process.execPath, '-e', 'process.exit(0)'], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'parked', PATH },
  });
  const parkFile = path.join(parked.outDir, 'park-until.json');
  writeJson(parkFile, { ...readJson(parkFile), every: 500 });
  f.release(parked);
  await eventually(async () => {
    const row = (await f.json(['status', run.id], { env: { PATH } })).tasks.find((r) => r.id === 'parked');
    return row?.attempt === 2 && row.state === 'completed' ? row : null;
  }, 'parked persistent task did not wake and finish', 15_000);
  const savedParked = readJson(f.taskFile(run, 'parked'));
  assert.equal(savedParked.attempt, 2);
  assert.equal(savedParked.persistent, true);
  assert.equal(savedParked.effort, 'persistent');
  const parkInv = readJson(path.join(savedParked.outDir, 'invocation.json'));
  assert.equal(parkInv.argv[parkInv.argv.indexOf('--effort') + 1], 'persistent');

  // 5) Persistent task starting a command task does not fail on effort ceiling
  const as = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'resumed', PATH };
  const childRun = await f.newRun('from-persistent', as);
  const cmdTask = await f.json(['start', childRun.id, 'cmd', '--agent', 'command', '--why', 'Run a check', '--', process.execPath, '-e', 'console.log("ok")'], { env: as });
  assert.equal(cmdTask.agent, 'command');
  await f.finished(childRun, 'cmd');
});

test('a long-quiet alive persistent task is never silent, never held, and never wakes wait exit 5, while non-persistent and dead tasks still do', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);

  await f.json(['worktree', run.id, 'deep-writer', '--no-prep']);
  await f.json(['worktree', run.id, 'normal-writer', '--no-prep']);
  const planFile = path.join(f.root, 'hold-plan.json');
  writeJson(planFile, {
    goal: 'Compare persistent vs normal aging',
    tasks: [
      planEntry(f, 'deep-writer', { persistent: true, checkpoint: 'first slice committed' }, { hold: true }),
      planEntry(f, 'normal-writer', { checkpoint: 'normal slice committed' }, { hold: true }),
    ],
  });
  await f.command(['plan', run.id, planFile], { env: { PATH } });

  const deep = await f.start(run, 'deep-writer', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent'],
    config: { hold: true },
    env: { PATH },
  });
  await f.ready(deep);

  // Backdate deep-writer by 30 hours (past QUIET_AFTER_MS, QUIET_MS, HOLD_AFTER_MS, and 24h)
  const thirtyHoursAgo = new Date(Date.now() - 30 * 60 * 60_000);
  writeJson(f.taskFile(run, 'deep-writer'), { ...readJson(f.taskFile(run, 'deep-writer')), startedAt: thirtyHoursAgo.toISOString() });
  const deepEvents = path.join(deep.outDir, 'events.jsonl');
  fs.utimesSync(deepEvents, thirtyHoursAgo, thirtyHoursAgo);

  const deepRow = (await f.json(['status', run.id])).tasks.find((r) => r.id === 'deep-writer');
  assert.equal(deepRow.state, 'running');
  assert.equal(deepRow.health, 'ok');
  assert.equal('held' in deepRow, false);
  assert.equal(deepRow.persistent, true);
  assert.match(deepRow.now, /^persistent · quiet 1d6h/);

  const statusOut = (await f.command(['status', run.id])).stdout;
  assert.match(statusOut, /persistent · quiet 1d6h/);
  assert.doesNotMatch(statusOut, /held /);

  const recoverOut = (await f.command(['recover', run.id])).stdout;
  assert.match(recoverOut, /deep-writer \(codex, persistent,/);
  assert.doesNotMatch(recoverOut, /held /);

  // wait returns exit 3 (wait timeout), NOT exit 5 (attention)
  const waited = await f.json(['wait', run.id, 'deep-writer', '--timeout', '150ms'], { code: 3 });
  assert.deepEqual(waited.attention, []);

  // Dashboard shows health ok and empty attention lane
  const board = await f.dashboard();
  const state = await board.json('/api/state');
  const sec = state.find((s) => s.runs.some((r) => r.id === run.id));
  assert.deepEqual(sec.attention, []);
  const dashDeep = sec.tasks.find((r) => r.id === 'deep-writer');
  assert.equal(dashDeep.health, 'ok');
  assert.equal(dashDeep.attention, null);

  // Pure classifier guard: even synthetic persistent rows do not raise silent or held
  assert.equal(attentionOf({ id: 'x', state: 'running', health: 'silent', persistent: true, quietMs: 99999999 }, false), null);
  assert.equal(heldAttention({ id: 'x', state: 'running', persistent: true, held: { ms: 99999999 } }, false), null);

  // A non-persistent task aged 50m still becomes silent & held and wakes wait with exit 5
  const normal = await f.start(run, 'normal-writer', {
    agent: 'codex',
    flags: ['--tier', 'complex'],
    config: { hold: true },
    env: { PATH },
  });
  await f.ready(normal);
  const fiftyMinAgo = new Date(Date.now() - 50 * 60_000);
  writeJson(f.taskFile(run, 'normal-writer'), { ...readJson(f.taskFile(run, 'normal-writer')), startedAt: fiftyMinAgo.toISOString() });
  fs.utimesSync(path.join(normal.outDir, 'events.jsonl'), fiftyMinAgo, fiftyMinAgo);

  const normalRow = (await f.json(['status', run.id])).tasks.find((r) => r.id === 'normal-writer');
  assert.equal(normalRow.health, 'silent');
  assert.ok(normalRow.held, 'non-persistent task is still flagged held');

  const normalWait = await f.command(['wait', run.id, 'normal-writer', '--timeout', '200ms'], { code: 5 });
  assert.match(normalWait.stdout, /normal-writer: held/);

  // A dead persistent task (process gone without result.json) IS still flagged dead and wakes wait with exit 5
  const deadWait = await f.waitAfterPoll([run.id, 'deep-writer', '--timeout', '0'], async () => {
    process.kill(deep.pid, 'SIGKILL');
    await eventually(() => { try { process.kill(deep.pid, 0); return false; } catch { return true; } }, 'deep relay did not die');
    fs.rmSync(path.join(deep.outDir, 'result.json'), { force: true });
  }, { code: 5 });
  assert.match(deadWait.stdout, /deep-writer: dead/);
  const deadRow = (await f.json(['status', run.id])).tasks.find((r) => r.id === 'deep-writer');
  assert.equal(deadRow.health, 'dead');

  f.release(normal);
  await f.finished(run, 'normal-writer');
});

test('explicit --timeout still terminates a persistent Codex attempt via the real Codex relay', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);

  // 1) start passes both --effort persistent and --timeout to the relay
  const started = await f.start(run, 'bounded', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only', '--timeout', '2m'],
    env: { PATH },
  });
  await f.finished(run, 'bounded');
  const { argv } = readJson(path.join(started.outDir, 'invocation.json'));
  assert.equal(argv[argv.indexOf('--effort') + 1], 'persistent');
  assert.equal(argv[argv.indexOf('--timeout') + 1], '2m');

  // 2) Real codex-delegate relay passes -c model_reasoning_effort=persistent and enforces --timeout
  const recordFile = path.join(f.root, 'codex-args.json');
  const sleepCodexPath = fakeCodexPath(
    f,
    `codex-cli ${minCli}`,
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(args));
setTimeout(() => {}, 60_000);`,
  );
  const outDir = path.join(f.root, 'real-relay-timeout');
  const briefFile = path.join(f.root, 'timeout-brief.md');
  fs.writeFileSync(briefFile, 'Reply ok.\n');
  const relayRun = spawnSync(
    process.execPath,
    [REAL_CODEX_RELAY, '--cd', f.repo, '--out-dir', outDir, '--brief', briefFile, '--read-only', '--model', codexComplexModel, '--effort', 'persistent', '--timeout', '1s'],
    { env: { ...f.env, PATH: sleepCodexPath }, encoding: 'utf8', timeout: 15_000 },
  );
  assert.notEqual(relayRun.status, 0);
  const res = readJson(path.join(outDir, 'result.json'));
  assert.equal(res.status, 'timeout');
  assert.equal(res.effort, 'persistent');
  const codexArgs = readJson(recordFile);
  assert.ok(codexArgs.includes('model_reasoning_effort=persistent'), `expected model_reasoning_effort=persistent in ${JSON.stringify(codexArgs)}`);
});

test('the tier budget warning still applies to a persistent task', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);

  // 1M output tokens on Codex complex exceeds the tier's default budget ($15).
  const started = await f.start(run, 'expensive', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only'],
    config: {
      extraEvents: [{ type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 1_000_000 } }],
    },
    env: { PATH },
  });
  await f.finished(run, 'expensive');

  const costJson = await f.json(['cost', run.id, 'expensive']);
  assert.equal(costJson.persistent, true);
  assert.equal(costJson.budget, codexComplexBudget);
  assert.equal(costJson.over, true);
  assert.ok(costJson.usd > codexComplexBudget, `expected spend > ${codexComplexBudget}, got ${costJson.usd}`);

  const costText = (await f.command(['cost', run.id, 'expensive'])).stdout;
  assert.match(costText, /codex complex, persistent/);
  assert.match(costText, /over budget\. Stop and judge before you spend more/);
});

test('a Codex sub-agent rollout with persistent effort does not stay running past 30m after its parent ended', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);

  await f.start(run, 'parent', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only'],
    env: { PATH },
  });
  await f.finished(run, 'parent');

  const parentRow = (await f.json(['status', run.id])).tasks.find((r) => r.id === 'parent');
  assert.ok(parentRow.session, 'expected fake codex relay to record a session id');

  const fortyMinAgo = new Date(Date.now() - 40 * 60_000);
  const ts = fortyMinAgo.toISOString();
  const date = ts.slice(0, 10).replaceAll('-', '/');
  const childId = '019a0000-0000-7000-8000-000000000099';
  const childFile = jsonl(path.join(f.codex, 'sessions', date, `rollout-${childId}.jsonl`), [
    {
      type: 'session_meta',
      timestamp: ts,
      payload: {
        id: childId,
        timestamp: ts,
        cwd: f.repo,
        parent_thread_id: parentRow.session,
        thread_source: 'subagent',
        agent_path: 'sub-worker',
      },
    },
    { type: 'turn_context', timestamp: ts, payload: { turn_id: 't1', cwd: f.repo, model: codexComplexModel, effort: 'persistent' } },
    { type: 'event_msg', timestamp: ts, payload: { type: 'task_started', turn_id: 't1' } },
  ]);
  fs.utimesSync(childFile, fortyMinAgo, fortyMinAgo);

  const statusOut = (await f.command(['status', run.id])).stdout;
  const subLine = statusOut.split('\n').find((l) => l.includes('sub-worker'));
  assert.ok(subLine, `expected sub-worker row in status output:\n${statusOut}`);
  assert.match(subLine, /\bcompleted\b/);
  assert.doesNotMatch(subLine, /\brunning\b/);
  assert.doesNotMatch(subLine, /persistent · quiet/);
});

test('later attempts of a retired persistent task upgrade the model and stay on effort persistent across resume, rework, retry, park wake, and steer', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);
  const OLD_MODEL = 'gpt-6.2-astra';
  const attemptDir = (id, n) => path.join(run.dir, 'tasks', id, `attempt-${n}`);
  const val = (argv, flag) => argv[argv.indexOf(flag) + 1];
  const stampRetired = (id) => {
    const file = f.taskFile(run, id);
    const task = readJson(file);
    const argv = (task.argv || []).map((w) => (w === codexComplexModel ? OLD_MODEL : w));
    writeJson(file, { ...task, model: OLD_MODEL, argv });
    const resFile = path.join(task.outDir, 'result.json');
    if (fs.existsSync(resFile)) writeJson(resFile, { ...readJson(resFile), model: OLD_MODEL });
  };

  // 1) Resume
  await f.start(run, 'ret-resumed', { agent: 'codex', flags: ['--tier', 'complex', '--persistent', '--read-only'], env: { PATH } });
  await f.finished(run, 'ret-resumed');
  stampRetired('ret-resumed');
  const resumed = await f.json(['start', run.id, 'ret-resumed', '--agent', 'codex', '--brief', f.brief('ret-resumed-2'), '--', '--session', 'fixture-codex'], { env: { PATH } });
  await f.finished(run, 'ret-resumed');
  assert.equal(resumed.model, codexComplexModel);
  assert.equal(resumed.effort, 'persistent');
  assert.equal(resumed.persistent, true);
  const resArgv = readJson(path.join(resumed.outDir, 'invocation.json')).argv;
  assert.equal(val(resArgv, '--model'), codexComplexModel);
  assert.equal(val(resArgv, '--effort'), 'persistent');

  // 2) Rework
  const wt = await f.json(['worktree', run.id, 'ret-reworked']);
  await f.start(run, 'ret-reworked', { agent: 'codex', flags: ['--tier', 'complex', '--persistent', '--cd', wt.path], env: { PATH } });
  await f.finished(run, 'ret-reworked');
  fs.writeFileSync(path.join(wt.path, 'draft.txt'), 'draft\n');
  stampRetired('ret-reworked');
  await f.start(run, 'review-ret', {
    agent: 'claude',
    flags: ['--tier', 'standard', '--read-only'],
    config: { finalMessage: 'One issue.\n\nVERDICT: changes\n```orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":["fix draft.txt"]}\n```' },
    env: { PATH },
  });
  await f.finished(run, 'review-ret');
  writeJson(f.taskFile(run, 'review-ret'), { ...readJson(f.taskFile(run, 'review-ret')), reviews: { task: 'ret-reworked', attempt: 1, round: 1 } });
  const reworked = await f.json(['rework', run.id, 'ret-reworked', '--from', 'review-ret'], { env: { PATH } });
  await f.finished(run, 'ret-reworked');
  assert.equal(reworked.started.model, codexComplexModel);
  assert.equal(reworked.started.effort, 'persistent');
  assert.equal(reworked.started.persistent, true);
  const rewArgv = readJson(path.join(reworked.started.outDir, 'invocation.json')).argv;
  assert.equal(val(rewArgv, '--model'), codexComplexModel);
  assert.equal(val(rewArgv, '--effort'), 'persistent');

  // 3) Automatic retry
  await f.start(run, 'ret-retry', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only'],
    config: { status: 'failed', error: 'HTTP 503 provider unavailable' },
    env: { PATH },
  });
  await f.finished(run, 'ret-retry');
  stampRetired('ret-retry');
  const waited = await f.json(['wait', run.id, 'ret-retry', '--timeout', '10s'], { env: { PATH } });
  assert.equal(waited.tasks.find((r) => r.id === 'ret-retry').attempt, 2);
  const retTask = readJson(f.taskFile(run, 'ret-retry'));
  assert.equal(retTask.model, codexComplexModel);
  assert.equal(retTask.effort, 'persistent');
  assert.equal(retTask.persistent, true);
  const retryArgv = readJson(path.join(retTask.outDir, 'invocation.json')).argv;
  assert.equal(val(retryArgv, '--model'), codexComplexModel);
  assert.equal(val(retryArgv, '--effort'), 'persistent');

  // 4) Park wake (relayFrom with retired model)
  const PARKED = 'PARKED: waits for wake\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const parked = await f.start(run, 'ret-parked', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only'],
    config: { hold: true, finalMessage: PARKED },
    env: { PATH },
  });
  await f.ready(parked);
  const wakeFlag = path.join(f.root, 'ret-wake-now');
  await f.command(['park-until', '--every', '30s', '--why', 'wake', '--', process.execPath, '-e', `process.exit(require("node:fs").existsSync(${JSON.stringify(wakeFlag)}) ? 0 : 1)`], {
    env: { AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'ret-parked', PATH },
  });
  const condFile = path.join(parked.outDir, 'park-until.json');
  writeJson(condFile, { ...readJson(condFile), every: 500 });
  f.release(parked);
  await eventually(async () => {
    const row = (await f.json(['status', run.id])).tasks.find((r) => r.id === 'ret-parked');
    return row?.phase === 'parked' && row.parked.watcher === 'alive' ? row : null;
  }, 'ret-parked did not park with a live watcher', 20_000);
  stampRetired('ret-parked');
  fs.writeFileSync(wakeFlag, 'go');
  await eventually(async () => {
    const row = (await f.json(['status', run.id])).tasks.find((r) => r.id === 'ret-parked');
    return row?.attempt === 2 && row.state === 'completed' ? row : null;
  }, 'ret-parked did not wake and complete on attempt 2', 20_000);
  const parkedTask = readJson(f.taskFile(run, 'ret-parked'));
  assert.equal(parkedTask.model, codexComplexModel);
  assert.equal(parkedTask.effort, 'persistent');
  assert.equal(parkedTask.persistent, true);
  const parkArgv = readJson(path.join(attemptDir('ret-parked', 2), 'invocation.json')).argv;
  assert.equal(val(parkArgv, '--model'), codexComplexModel);
  assert.equal(val(parkArgv, '--effort'), 'persistent');

  // 5) Steer interrupt (relayFrom with retired model)
  const steered = await f.start(run, 'ret-steered', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--persistent', '--read-only'],
    config: { hold: true },
    env: { PATH },
  });
  await f.ready(steered);
  stampRetired('ret-steered');
  await f.command(['send', run.id, 'ret-steered', 'Stay persistent on current model.', '--steer'], {
    env: { PATH, FAKE_RELAY_CONFIG: JSON.stringify({ hold: true }) },
  });
  await eventually(() => fs.existsSync(path.join(attemptDir('ret-steered', 2), 'ready')), 'ret-steered attempt 2 did not start');
  const steeredTask = readJson(f.taskFile(run, 'ret-steered'));
  assert.equal(steeredTask.model, codexComplexModel);
  assert.equal(steeredTask.effort, 'persistent');
  assert.equal(steeredTask.persistent, true);
  const steerArgv = readJson(path.join(attemptDir('ret-steered', 2), 'invocation.json')).argv;
  assert.equal(val(steerArgv, '--model'), codexComplexModel);
  assert.equal(val(steerArgv, '--effort'), 'persistent');
  f.release({ outDir: attemptDir('ret-steered', 2) });
  await f.finished(run, 'ret-steered');
});

test('persistent tasks do not feed codex complex measured budget or pick record, while staying visible in stats', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const PATH = fakeCodexPath(f, `codex-cli ${minCli}`);

  // 6 expensive accepted persistent implement tasks ($400+ each) + 1 ordinary complex task.
  for (let i = 1; i <= 6; i++) {
    const id = `persist-${i}`;
    await f.start(run, id, {
      agent: 'codex',
      flags: ['--tier', 'complex', '--persistent', '--read-only'],
      config: {
        extraEvents: [{ type: 'turn.completed', usage: { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 10_000_000 } }],
      },
      env: { PATH },
    });
    await f.finished(run, id);
    writeJson(f.taskFile(run, id), { ...readJson(f.taskFile(run, id)), plan: { type: 'implement' } });
    await f.command(['accept', run.id, id, '--note', 'accepted persistent task', '--unverified', 'test fixture']);
  }

  await f.start(run, 'ordinary', {
    agent: 'codex',
    flags: ['--tier', 'complex', '--read-only'],
    config: {
      extraEvents: [{ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 50_000 } }],
    },
    env: { PATH },
  });
  await f.finished(run, 'ordinary');
  writeJson(f.taskFile(run, 'ordinary'), { ...readJson(f.taskFile(run, 'ordinary')), plan: { type: 'implement' } });
  await f.command(['accept', run.id, 'ordinary', '--note', 'accepted ordinary task', '--unverified', 'test fixture']);

  // cost tier table counts only the 1 ordinary complex task (< 5 needed -> default budget, not $400+).
  const costTable = await f.json(['cost']);
  const complexTier = costTable.tiers.find((r) => r.agent === 'codex' && r.tier === 'complex');
  assert.equal(complexTier.tasks, 1);
  assert.equal(complexTier.costPerAccepted, null);
  assert.equal(complexTier.budget, codexComplexBudget);

  // Per-task cost budget for ordinary complex stays at the default ($15).
  const ordCost = await f.json(['cost', run.id, 'ordinary']);
  assert.equal(ordCost.budget, codexComplexBudget);

  // pick excludes persistent tasks from codex complex's finished count and first-try record.
  const pickJson = await f.json(['pick', '--type', 'implement', '--tier', 'complex']);
  const codexCand = pickJson.candidates.find((c) => c.agent === 'codex');
  assert.equal(codexCand.finished, 1);

  // stats still shows persistent tasks in their own modelLabel row (separate from 6.3-astra high).
  const statsJson = await f.json(['stats']);
  const persistRow = statsJson.byAgent.find((g) => g.agent === 'codex' && g.modelLabel === '6.3-astra persistent');
  const highRow = statsJson.byAgent.find((g) => g.agent === 'codex' && g.modelLabel === '6.3-astra high');
  assert.equal(persistRow.tasks, 6);
  assert.equal(highRow.tasks, 1);
});
