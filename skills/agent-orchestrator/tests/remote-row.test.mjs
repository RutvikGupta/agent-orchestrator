import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, readJson } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));
const APP_JS = fs.readFileSync(new URL('../scripts/dashboard/app.js', import.meta.url), 'utf8');
const WHY = 'Follows a task running on another machine';

const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const close = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} != ${expected}`);

async function startCommand(f, run, id, argv, { flags = [], env = {}, code = 0 } = {}) {
  const r = await f.command(['start', run.id, id, '--agent', 'command', '--why', WHY, '--json', ...flags, '--', ...argv], { env, code });
  return code === 0 ? JSON.parse(r.stdout) : r;
}

const rowOf = async (f, run, id, env) => (await f.json(['status', run.id], { env })).tasks.find((t) => t.id === id);

test('a command task with no marker keeps its exact existing fields', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('plain-cmd');
  await startCommand(f, run, 'plain', ['sh', '-c', 'echo first; echo second']);
  const done = await f.finished(run, 'plain');

  assert.equal(done.agent, 'command');
  assert.equal(done.state, 'completed');
  assert.equal(done.model, null);
  assert.equal(done.effort, null);
  assert.equal(done.tier, null);
  assert.equal(done.modelLabel, '-');
  assert.equal(done.steps, 2);
  assert.equal(done.tokensIn, 0);
  assert.equal(done.tokensCached, 0);
  assert.equal(done.tokensOut, 0);
  assert.equal(done.tokensExact, true);
  assert.equal(done.costUsd, null);
  assert.equal(done.costExact, null);
  assert.equal(done.quietMs, null);
  assert.equal(done.now, 'second');
  assert.equal(Object.hasOwn(done, 'remote'), false);

  const cost = await f.json(['cost', run.id, 'plain']);
  assert.deepEqual(cost, { task: 'plain', usd: 0 });
});

test('a command printing markers shows the remote model, counts, cost once, and activity in status, result, cost and dashboard', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('remote-markers');
  const m1 = {
    where: 'VM',
    agent: 'gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    tier: 'complex',
    state: 'running',
    steps: 4,
    tokensIn: 500_000,
    tokensOut: 50_000,
    cachedIn: 200_000,
    elapsedMs: 45_000,
    activity: 'editing lib/runs.mjs',
    run: 'remote-run-1',
    task: 'main',
    extraIgnored: 'drop-me',
  };
  const m2 = {
    where: 'VM',
    agent: 'gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    tier: 'complex',
    state: 'completed',
    steps: 9,
    tokensIn: 1_000_000,
    tokensOut: 100_000,
    cachedIn: 400_000,
    elapsedMs: 125_000,
    activity: 'all checks passed',
    run: 'remote-run-1',
    task: 'main',
    unknownField: 123,
  };
  const script = [
    'console.log("starting follow");',
    `console.log("orch-remote: " + ${JSON.stringify(JSON.stringify(m1))});`,
    `console.log("orch-remote: " + ${JSON.stringify(JSON.stringify(m2))});`,
    // Repeat the same marker to verify tokens and cost are counted once, not twice.
    `console.log("orch-remote: " + ${JSON.stringify(JSON.stringify(m2))});`,
    'console.log("wait finished ok");',
  ].join('\n');

  const task = await startCommand(f, run, 'vm-job', [process.execPath, '-e', script]);
  const done = await f.finished(run, 'vm-job');

  // gemini-4-neon: $3 input, $0.15 cacheRead, $15 output.
  // fresh = 1_000_000 - 400_000 = 600_000 -> 1.80 + 0.06 + 1.50 = 3.36
  const expectedCost = (600_000 * 3 + 400_000 * 0.15 + 100_000 * 15) / 1e6;

  assert.equal(done.agent, 'command');
  assert.equal(done.state, 'completed');
  assert.equal(done.modelLabel, '4-neon xhigh (VM)');
  assert.equal(done.model, 'gemini-4-neon');
  assert.equal(done.effort, 'xhigh');
  assert.equal(done.tier, null);
  assert.equal(done.steps, 9);
  assert.equal(done.tokensIn, 1_000_000);
  assert.equal(done.tokensCached, 400_000);
  assert.equal(done.tokensOut, 100_000);
  assert.equal(done.elapsed, '2m05s');
  close(done.costUsd, expectedCost, 'status --json costUsd');
  assert.equal(done.costExact, false);
  assert.equal(done.now, 'VM · all checks passed');
  assert.deepEqual(done.remote, {
    where: 'VM',
    agent: 'gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    tier: 'complex',
    state: 'completed',
    steps: 9,
    tokensIn: 1_000_000,
    tokensOut: 100_000,
    cachedIn: 400_000,
    elapsedMs: 125_000,
    activity: 'all checks passed',
    run: 'remote-run-1',
    task: 'main',
  });

  // Marker lines are excluded from output steps, events.jsonl, and finalMessage.
  const resultFile = readJson(path.join(task.outDir, 'result.json'));
  assert.equal(resultFile.lines, 2, 'only non-marker output lines count as output lines');
  assert.equal(resultFile.finalMessage, 'starting follow\nwait finished ok');
  const events = lines(path.join(task.outDir, 'events.jsonl'));
  const outputLines = events.slice(1).flatMap((e) => e.message.content[0].content.split('\n'));
  assert.deepEqual(outputLines, ['starting follow', 'wait finished ok']);

  // `status` text table shows the remote model label, counts, and activity.
  const statusText = (await f.command(['status', run.id])).stdout;
  assert.match(statusText, /^vm-job\s+command\s+4-neon xhigh \(VM\)\s+read-only\s+completed\s+2m05s\s+9\s+1\.0M\/100k\s+VM · all checks passed$/m);
  assert.match(statusText, /^total: 0 running · 1 finished · 1\.0M in \/ 100k out$/m);

  // `wait` summary shows the same remote model label, counts, and activity.
  const waitText = (await f.command(['wait', run.id, 'vm-job'])).stdout;
  assert.match(waitText, /^vm-job\s+command\s+4-neon xhigh \(VM\)\s+read-only\s+completed\s+2m05s\s+9\s+1\.0M\/100k\s+VM · all checks passed$/m);

  // `cost` prices the remote marker once.
  const costJson = await f.json(['cost', run.id, 'vm-job']);
  close(costJson.usd, expectedCost, 'cost --json usd');
  close(costJson.ownUsd, expectedCost, 'cost --json ownUsd');
  const costText = (await f.command(['cost', run.id, 'vm-job'])).stdout;
  assert.match(costText, /~\$3\.36/);

  // `result` shows the remote model label and token counts.
  const resText = (await f.command(['result', run.id, 'vm-job'])).stdout;
  assert.match(resText, /elapsed 2m05s · 9 steps · tokens 1\.0M in \(400k cached\) \/ 100k out · model 4-neon xhigh \(VM\)/);

  // Dashboard state shows the remote row and counts tokens & cost once in section totals.
  const board = await f.dashboard();
  const state = await board.json('/api/state');
  const section = state.find((s) => s.runs.some((r) => r.id === run.id));
  assert.ok(section, 'dashboard section exists');
  const dashRow = section.tasks.find((x) => x.id === 'vm-job');
  assert.equal(dashRow.agent, 'command');
  assert.equal(dashRow.modelLabel, '4-neon xhigh (VM)');
  assert.equal(dashRow.steps, 9);
  assert.equal(dashRow.tokensIn, 1_000_000);
  assert.equal(dashRow.tokensOut, 100_000);
  assert.equal(dashRow.elapsed, '2m05s');
  assert.equal(dashRow.now, 'VM · all checks passed');
  close(dashRow.costUsd, expectedCost, 'dashboard row costUsd');
  assert.deepEqual(dashRow.remote, done.remote);
  assert.equal(section.totals.tokensIn, 1_000_000);
  assert.equal(section.totals.tokensOut, 100_000);
  close(section.totals.costUsd, expectedCost, 'dashboard section totals costUsd counted once');

  // `stats` does not count the remote command task as a local gemini task.
  const stats = await f.json(['stats', run.id]);
  assert.deepEqual(stats.byAgent, []);
});

test('a parent task cost includes its remote command child once', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('parent-cost');
  const lead = await f.start(parent, 'lead', { flags: ['--read-only'] });
  await f.finished(parent, 'lead');
  const env = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'lead' };
  const child = await f.newRun('child-cost', env);
  const marker = { where: 'VM', agent: 'codex', model: 'gpt-6.3-astra', effort: 'high', tier: 'complex', state: 'completed', steps: 3, tokensIn: 100_000, tokensOut: 10_000, cachedIn: 0, elapsedMs: 15_000, activity: 'done' };
  // gpt-6.3-astra: $8 input, $40 output -> 0.80 + 0.40 = 1.20
  await startCommand(f, child, 'vm-sub', [process.execPath, '-e', `const m = ${JSON.stringify(JSON.stringify(marker))}; console.log("orch-remote: " + m); console.log("orch-remote: " + m);`], { env });
  await f.finished(child, 'vm-sub');

  const report = await f.json(['cost', parent.id, 'lead']);
  close(report.ownUsd, 0.01, 'parent own cost');
  close(report.usd, 0.01 + 1.2, 'parent + remote command child counted once');
  assert.equal(report.tasks, 2);
});

test('marker lines are not counted as steps even when the marker omits steps, and live markers update while running', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('live-marker');
  const dir = path.join(f.root, 'live');
  fs.mkdirSync(dir);
  const ready = path.join(dir, 'ready');
  const release = path.join(dir, 'release');
  const script = `
const fs = require('node:fs');
console.log('ordinary line one');
console.log('orch-remote: ' + JSON.stringify({ where: 'VM', agent: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', state: 'running', activity: 'inspecting diff' }));
console.log('orch-remote: ' + JSON.stringify({ where: 'VM', agent: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', state: 'running', activity: 'still inspecting' }));
fs.writeFileSync(${JSON.stringify(ready)}, '');
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) {
    clearInterval(timer);
    console.log('orch-remote: ' + JSON.stringify({ where: 'VM', agent: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', state: 'completed', steps: 6, tokensIn: 100000, tokensOut: 5000, cachedIn: 80000, elapsedMs: 62000, activity: 'review done' }));
  }
}, 20);
`;
  await startCommand(f, run, 'live', [process.execPath, '-e', script]);
  await eventually(() => fs.existsSync(ready), 'live script did not become ready');

  const running = await eventually(async () => {
    const r = await rowOf(f, run, 'live');
    return r?.remote?.activity === 'still inspecting' ? r : null;
  }, 'live remote marker did not reach status');
  assert.equal(running.state, 'running');
  assert.equal(running.modelLabel, 'opus-5-5 xhigh (VM)');
  assert.equal(running.steps, 1, 'marker lines were not counted as steps');
  assert.equal(running.now, 'VM · still inspecting');
  assert.equal(running.quietMs, null);

  fs.writeFileSync(release, '');
  const done = await f.finished(run, 'live');
  assert.equal(done.state, 'completed');
  assert.equal(done.steps, 6);
  assert.equal(done.now, 'VM · review done');
  assert.equal(done.elapsed, '1m02s');
});

test('malformed markers are treated as ordinary output and never fail the task', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('malformed');
  const bad = [
    'orch-remote: {not valid json',
    'orch-remote: ["array"]',
    'orch-remote: {"agent":"claude","model":"claude-opus-5-5"}',
    'orch-remote: {"where":"too-long-label-13"}',
    'orch-remote: {"where":"bad space"}',
  ];
  const task = await startCommand(f, run, 'bad', [process.execPath, '-e', `${JSON.stringify(bad)}.forEach((l) => console.log(l));`]);
  const done = await f.finished(run, 'bad');

  assert.equal(done.state, 'completed');
  assert.equal(done.modelLabel, '-');
  assert.equal(done.steps, bad.length);
  assert.equal(done.tokensIn, 0);
  assert.equal(done.tokensOut, 0);
  assert.equal(done.costUsd, null);
  assert.equal(done.now, bad.at(-1));
  assert.equal(Object.hasOwn(done, 'remote'), false);
  const resultFile = readJson(path.join(task.outDir, 'result.json'));
  assert.equal(resultFile.finalMessage, bad.join('\n'));
});

test('dashboard page ticking skips remote elapsedMs and row details say the agent runs on <where>', () => {
  const snippet = (from, until) => {
    const start = APP_JS.indexOf(from);
    assert.notEqual(start, -1, `missing anchor ${from}`);
    const end = until ? APP_JS.indexOf(until, start + from.length) : APP_JS.length;
    assert.notEqual(end, -1, `missing end anchor ${until}`);
    return APP_JS.slice(start, end);
  };
  const ctx = vm.createContext({});
  vm.runInContext(`${snippet('function elapsedText(', "// A section's heading shows")};this.ticking=ticking;`, ctx);
  assert.equal(ctx.ticking({ state: 'running', phase: 'running', startedAt: new Date().toISOString() }), true);
  assert.equal(ctx.ticking({ state: 'running', phase: 'running', startedAt: new Date().toISOString(), remote: { where: 'VM', elapsedMs: 65000 } }), false);

  // Detail panel lists the remote agent and says it runs on <where>.
  const panel = { dataset: {}, children: [], scrollTop: 0, scrollHeight: 0, clientHeight: 200,
    contains: () => false, querySelectorAll: () => [], replaceChildren(...nodes) { this.children = nodes; } };
  const $ = (tag, attrs, ...children) => ({ tag, attrs, children });
  const detailCtx = vm.createContext({
    $,
    document: { getElementById: (id) => (id === 'detail' ? panel : null), activeElement: null },
    state: [{ id: 'sec', tasks: [] }],
    lastDetail: '',
    behind: false,
    logs: new Map(),
    logFailed: new Set(),
    shownAttempt: () => 1,
    logKey: () => 'k',
    logSource: () => null,
    logPrint: () => '',
    briefSig: () => '',
    pendingSig: () => '',
    holding: () => false,
    innerScroll: () => null,
    restoreInner: () => {},
    focusedOn: () => null,
    refocus: () => {},
    closeDetail: () => {},
    cls: (s) => s,
    fmt: (n) => String(n),
    timeText: () => '',
    contextView: () => [],
    briefView: () => [],
    attemptsView: () => [],
    reportView: () => [],
    reviewView: () => [],
    messagesView: () => [],
    showAttempt: () => {},
    startedIn: () => null,
  });
  vm.runInContext(snippet('const atBottom=', '// The receipts of a task'), detailCtx);
  const remoteTask = {
    key: 'vm-job', id: 'vm-job', run: 'r1', agent: 'command', state: 'completed', phase: 'completed', health: 'ok',
    mode: 'read-only', attempt: 1, model: 'gemini-4-neon', effort: 'xhigh', modelLabel: '4-neon xhigh (VM)',
    command: 'orch remote-follow --where VM -- ...', why: WHY, tokensIn: 1000, tokensCached: 200, tokensOut: 100,
    remote: { where: 'VM', agent: 'gemini', model: 'gemini-4-neon', effort: 'xhigh', tier: 'complex', state: 'completed', run: 'remote-run-1', task: 'main' },
    attempts: [],
  };
  detailCtx.paint('sec/vm-job', remoteTask, false, [], false);
  const rendered = JSON.stringify(panel.children);
  assert.ok(rendered.includes('gemini (runs on VM) · gemini-4-neon xhigh · completed · remote-run-1/main'), `detail panel should say runs on VM: ${rendered}`);
  assert.ok(rendered.includes('gemini-4-neon xhigh (complex tier, VM)'), `detail panel model row should include remote label: ${rendered}`);
});

test('remote-follow polls a status command with a counter file, prints markers, runs the final command and passes its exit code', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('follow');
  const dir = path.join(f.root, 'follow');
  fs.mkdirSync(dir);
  const counterFile = path.join(dir, 'count.txt');
  const seenArgs = path.join(dir, 'args.json');
  const statusScript = path.join(dir, 'fake-status.mjs');
  const finalScript = path.join(dir, 'fake-wait.mjs');

  fs.writeFileSync(statusScript, `
import fs from 'node:fs';
const counter = ${JSON.stringify(counterFile)};
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1;
fs.writeFileSync(counter, String(n));
fs.writeFileSync(${JSON.stringify(seenArgs)}, JSON.stringify(process.argv.slice(2)));
const polls = [
  { state: 'running', steps: 2, tokensIn: 100000, tokensOut: 10000, tokensCached: 20000, elapsed: '30s', now: 'reading code' },
  { state: 'running', steps: 5, tokensIn: 300000, tokensOut: 40000, tokensCached: 100000, elapsed: '1m15s', now: 'running tests' },
  { state: 'completed', steps: 7, tokensIn: 500000, tokensOut: 60000, tokensCached: 200000, elapsed: '2m00s', now: 'all tests green' },
];
const p = polls[Math.min(n - 1, polls.length - 1)];
console.log(JSON.stringify({
  run: 'remote-run-99',
  tasks: [{ id: 'main', agent: 'gemini', model: 'gemini-4-neon', effort: 'xhigh', tier: 'complex', ...p }],
}));
`);
  fs.writeFileSync(finalScript, `
console.log('remote wait complete');
process.exit(Number(process.argv[2] || 0));
`);

  // Run inside a command task, passing `--` and `--json` inside the status command (like vmwork task orch).
  await startCommand(f, run, 'follow-ok', [
    process.execPath, CLI, 'remote-follow', '--where', 'VM', '--every', '0ms', '--',
    process.execPath, statusScript, 'task', '--', 'status', 'RUN', '--json',
    '--then', process.execPath, finalScript, '0',
  ]);
  const ok = await f.finished(run, 'follow-ok');
  assert.equal(ok.state, 'completed');
  assert.equal(ok.modelLabel, '4-neon xhigh (VM)');
  assert.equal(ok.steps, 7);
  assert.equal(ok.tokensIn, 500_000);
  assert.equal(ok.tokensCached, 200_000);
  assert.equal(ok.tokensOut, 60_000);
  assert.equal(ok.elapsed, '2m00s');
  assert.equal(ok.now, 'VM · all tests green');
  assert.equal(ok.remote.run, 'remote-run-99');
  assert.equal(ok.remote.task, 'main');
  assert.equal(Number(fs.readFileSync(counterFile, 'utf8')), 3, 'polled 3 times until completed');
  assert.deepEqual(readJson(seenArgs), ['task', '--', 'status', 'RUN', '--json'], 'inner -- and --json preserved');

  // Final command non-zero exit code is passed through.
  fs.rmSync(counterFile, { force: true });
  await startCommand(f, run, 'follow-fail', [
    process.execPath, CLI, 'remote-follow', '--where', 'VM', '--every', '0ms', '--',
    process.execPath, statusScript,
    '--then', process.execPath, finalScript, '7',
  ]);
  const failed = await f.finished(run, 'follow-fail');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.result.exitCode, 7);
  assert.equal(failed.modelLabel, '4-neon xhigh (VM)');
});

test('remote-follow skips transient status failures and falls through after three failures in a row', async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.root, 'flaky');
  fs.mkdirSync(dir);
  const counterFile = path.join(dir, 'count.txt');
  const flakyScript = path.join(dir, 'flaky-status.mjs');
  const finalScript = path.join(dir, 'final.mjs');

  // Transient failures reset on success: fail, garbage, running (resets), fail, fail, completed.
  fs.writeFileSync(flakyScript, `
import fs from 'node:fs';
const c = ${JSON.stringify(counterFile)};
const n = fs.existsSync(c) ? Number(fs.readFileSync(c, 'utf8')) + 1 : 1;
fs.writeFileSync(c, String(n));
if (n === 1 || n === 4) { console.error('ssh timed out'); process.exit(255); }
if (n === 2 || n === 5) { console.log('not json at all'); process.exit(0); }
const state = n === 3 ? 'running' : 'completed';
console.log(JSON.stringify({ run: 'r-flaky', tasks: [{ id: 'worker', agent: 'codex', model: 'gpt-6.3-astra', effort: 'medium', tier: 'strong', state, steps: n, tokensIn: 1000 * n, tokensOut: 100 * n, tokensCached: 0, elapsed: '10s', now: 'step ' + n }] }));
`);
  fs.writeFileSync(finalScript, `console.log('final ran'); process.exit(Number(process.argv[2] || 0));`);

  const transient = await f.command([
    'remote-follow', '--where', 'VM', '--task', 'worker', '--every', '0ms', '--',
    process.execPath, flakyScript, '--then', process.execPath, finalScript, '0',
  ]);
  const markerLines = transient.stdout.trim().split('\n').filter((l) => l.startsWith('orch-remote: '));
  assert.equal(markerLines.length, 2, 'two successful polls printed markers');
  assert.match(transient.stdout, /final ran/);
  const stderrLines = transient.stderr.trim().split('\n').filter(Boolean);
  assert.equal(stderrLines.length, 4, 'one stderr line per skipped poll');
  assert.equal(Number(fs.readFileSync(counterFile, 'utf8')), 6);

  // Three failures in a row fall through to the final command and pass its exit code through.
  const brokenScript = path.join(dir, 'broken-status.mjs');
  const brokenCounter = path.join(dir, 'broken-count.txt');
  fs.writeFileSync(brokenScript, `
import fs from 'node:fs';
const c = ${JSON.stringify(brokenCounter)};
const n = fs.existsSync(c) ? Number(fs.readFileSync(c, 'utf8')) + 1 : 1;
fs.writeFileSync(c, String(n));
if (n === 1) { console.error('network error'); process.exit(1); }
if (n === 2) { console.log('<html>502</html>'); process.exit(0); }
console.log(JSON.stringify({ run: 'r', tasks: [{ id: 'other', state: 'running' }] }));
`);
  const fell = await f.command([
    'remote-follow', '--where', 'VM', '--task', 'main', '--every', '0ms', '--',
    process.execPath, brokenScript, '--then', process.execPath, finalScript, '9',
  ], { code: 9 });
  assert.equal(Number(fs.readFileSync(brokenCounter, 'utf8')), 3, 'stopped after 3 consecutive failures');
  assert.match(fell.stdout, /final ran/);
  assert.doesNotMatch(fell.stdout, /orch-remote:/);
  assert.ok(fell.stderr.trim().split('\n').length >= 3);
});
