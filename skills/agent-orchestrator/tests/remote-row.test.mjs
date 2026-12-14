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
    'orch-remote-event: {not json',
    'orch-remote-event: {"where":"VM","event":"not-an-object"}',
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

test('remote-follow --events mirrors remote events in order across polls, survives a failed event poll, avoids double-counting, and renders in log and dashboard', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('remote-events');
  const dir = path.join(f.root, 'rem-ev');
  fs.mkdirSync(dir);
  const pollFile = path.join(dir, 'poll.txt');
  const offsetsFile = path.join(dir, 'offsets.json');
  const statusScript = path.join(dir, 'status.mjs');
  const eventsScript = path.join(dir, 'events.mjs');
  const finalScript = path.join(dir, 'final.mjs');

  const remoteEvents = [
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        usage: { input_tokens: 999_999, output_tokens: 888_888, cache_read_input_tokens: 111_111 },
        content: [
          { type: 'thinking', thinking: 'Checking the parser edge cases' },
          { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok 1 - parser passes' }],
      },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        usage: { input_tokens: 555_555, output_tokens: 444_444 },
        content: [
          { type: 'thinking', thinking: 'Summarizing the final fix' },
          { type: 'text', text: 'Updated the parser and verified all tests pass.' },
        ],
      },
    },
  ];

  fs.writeFileSync(statusScript, `
import fs from 'node:fs';
const f = ${JSON.stringify(pollFile)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
const polls = [
  { state: 'running', steps: 2, tokensIn: 100000, tokensOut: 10000, tokensCached: 20000, elapsed: '20s', now: 'running tests' },
  { state: 'running', steps: 4, tokensIn: 250000, tokensOut: 30000, tokensCached: 80000, elapsed: '45s', now: 'reviewing results' },
  { state: 'completed', steps: 7, tokensIn: 500000, tokensOut: 60000, tokensCached: 200000, elapsed: '1m30s', now: 'done' },
];
const p = polls[Math.min(n - 1, polls.length - 1)];
console.log(JSON.stringify({
  run: 'vm-run-1',
  tasks: [{ id: 'main', attempt: 1, agent: 'gemini', model: 'gemini-4-neon', effort: 'xhigh', tier: 'complex', ...p }],
}));
`);

  fs.writeFileSync(eventsScript, `
import fs from 'node:fs';
const poll = Number(fs.readFileSync(${JSON.stringify(pollFile)}, 'utf8'));
const offset = Number(process.argv[2]);
const logFile = ${JSON.stringify(offsetsFile)};
const seen = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
seen.push({ poll, offset });
fs.writeFileSync(logFile, JSON.stringify(seen));
if (poll === 2) {
  console.error('transient ssh reset');
  process.exit(255);
}
const all = ${JSON.stringify(remoteEvents)};
const available = poll === 1 ? all.slice(0, 2) : all;
const out = available.slice(offset).map((e) => JSON.stringify(e)).join('\\n');
if (out) process.stdout.write(out + '\\n');
`);

  fs.writeFileSync(finalScript, `console.log('wait finished cleanly');`);

  const task = await startCommand(f, run, 'vm-ev', [
    process.execPath, CLI, 'remote-follow', '--where', 'VM', '--every', '0ms', '--',
    process.execPath, statusScript,
    '--events', process.execPath, eventsScript, '{offset}',
    '--then', process.execPath, finalScript,
  ]);
  const done = await f.finished(run, 'vm-ev');

  // Numbers come solely from the remote marker, never double-counted from mirrored events.
  const expectedCost = (300_000 * 3 + 200_000 * 0.15 + 60_000 * 15) / 1e6;
  assert.equal(done.state, 'completed');
  assert.equal(done.modelLabel, '4-neon xhigh (VM)');
  assert.equal(done.steps, 7);
  assert.equal(done.tokensIn, 500_000);
  assert.equal(done.tokensCached, 200_000);
  assert.equal(done.tokensOut, 60_000);
  close(done.costUsd, expectedCost, 'mirrored events must not inflate cost');
  assert.equal(done.session, null, 'mirrored events must not set a local session');

  // Offsets show poll 2 failed without advancing offset, then poll 3 resumed from offset 2.
  assert.deepEqual(readJson(offsetsFile), [
    { poll: 1, offset: 0 },
    { poll: 2, offset: 2 },
    { poll: 3, offset: 2 },
  ]);

  // Local events.jsonl contains mirrored events in relay format, in order, each once.
  const rawEvents = lines(path.join(task.outDir, 'events.jsonl'));
  const mirrored = rawEvents.filter((e) => e.orch_remote);
  assert.equal(mirrored.length, 3);
  assert.deepEqual(mirrored.map((e) => e.orch_remote.seq), [0, 1, 2]);
  assert.deepEqual(mirrored.map((e) => e.type), ['assistant', 'user', 'assistant']);

  // Dashboard /api/state and /api/events show the mirrored thinking, tool calls and assistant text marked as remote.
  const board = await f.dashboard();
  const state = await board.json('/api/state');
  const section = state.find((s) => s.runs.some((r) => r.id === run.id));
  const dashRow = section.tasks.find((x) => x.id === 'vm-ev');
  assert.equal(dashRow.steps, 7);
  assert.equal(dashRow.tokensIn, 500_000);
  close(dashRow.costUsd, expectedCost, 'dashboard cost from marker only');

  const evBody = await board.json(`/api/events?run=${run.id}&task=vm-ev`);
  const remoteEntries = evBody.events.filter((e) => e.remote === 'VM');
  assert.deepEqual(remoteEntries, [
    { kind: 'thinking', text: 'Checking the parser edge cases', remote: 'VM' },
    { kind: 'tool', text: '$ npm test', remote: 'VM' },
    { kind: 'output', text: 'ok 1 - parser passes', remote: 'VM' },
    { kind: 'thinking', text: 'Summarizing the final fix', remote: 'VM' },
    { kind: 'says', text: 'Updated the parser and verified all tests pass.', remote: 'VM' },
  ]);

  // `orch.mjs log` also renders the mirrored remote events marked as remote.
  const logOut = (await f.command(['log', run.id, 'vm-ev'])).stdout;
  assert.match(logOut, /== remote events \(VM\)/);
  assert.match(logOut, /\[VM · thinking\] Checking the parser edge cases/);
  assert.match(logOut, /\[VM · tool\] \$ npm test/);
  assert.match(logOut, /\[VM · says\] Updated the parser and verified all tests pass\./);

  // Dashboard page eventView renders remote entries with their kind styling and "<where> · <kind>" label.
  const start = APP_JS.indexOf('const saysText=');
  const end = APP_JS.indexOf('// The agents that a task', start);
  const $ = (tag, attrs, ...children) => ({ tag, attrs, children });
  const ctx = vm.createContext({ $, REPORT_BLOCK: /^$/m, rich: (x) => x });
  vm.runInContext(`${APP_JS.slice(start, end)};this.eventView=eventView;`, ctx);
  const thinkingNode = ctx.eventView({ kind: 'thinking', text: 'Checking', remote: 'VM' });
  assert.equal(thinkingNode.attrs.class, 'ev thinking remote');
  assert.equal(thinkingNode.children[0].children[0], 'VM · thinking');
  const localNode = ctx.eventView({ kind: 'says', text: 'Local' });
  assert.equal(localNode.attrs.class, 'ev says');
  assert.equal(localNode.children[0].children[0], 'says');
});

test('remote-follow --events holds back a truncated last line until complete, and log --events-after skips partial lines', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('truncated-events');
  const dir = path.join(f.root, 'trunc');
  fs.mkdirSync(dir);
  const pollFile = path.join(dir, 'poll.txt');
  const statusScript = path.join(dir, 'status.mjs');
  const eventsScript = path.join(dir, 'events.mjs');
  const finalScript = path.join(dir, 'final.mjs');

  const e0 = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'First thought' }] } });
  const e1 = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Completed answer' }] } });
  const e2 = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Second thought' }] } });

  fs.writeFileSync(statusScript, `
import fs from 'node:fs';
const f = ${JSON.stringify(pollFile)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
const state = n < 3 ? 'running' : 'completed';
console.log(JSON.stringify({
  run: 'vm-trunc',
  tasks: [{ id: 'main', attempt: 1, agent: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', state, steps: n, tokensIn: 1000, tokensOut: 100, elapsed: '10s', now: 'poll ' + n }],
}));
`);
  // Poll 1: line 0 complete + line 1 truncated with NO newline.
  // Poll 2: line 1 truncated WITH newline (incomplete JSON).
  // Poll 3: lines 1 and 2 complete.
  fs.writeFileSync(eventsScript, `
import fs from 'node:fs';
const poll = Number(fs.readFileSync(${JSON.stringify(pollFile)}, 'utf8'));
const offset = Number(process.argv[2]);
const e0 = ${JSON.stringify(e0)};
const e1 = ${JSON.stringify(e1)};
const e2 = ${JSON.stringify(e2)};
if (poll === 1) {
  const lines = [e0];
  process.stdout.write(lines.slice(offset).join('\\n') + '\\n' + e1.slice(0, 35));
} else if (poll === 2) {
  const lines = [e0, e1.slice(0, 40)];
  process.stdout.write(lines.slice(offset).join('\\n') + '\\n');
} else {
  const lines = [e0, e1, e2];
  process.stdout.write(lines.slice(offset).join('\\n') + '\\n');
}
`);
  fs.writeFileSync(finalScript, `console.log('ok');`);

  await startCommand(f, run, 'trunc-job', [
    process.execPath, CLI, 'remote-follow', '--where', 'VM', '--every', '0ms', '--',
    process.execPath, statusScript,
    '--events', process.execPath, eventsScript, '{offset}',
    '--then', process.execPath, finalScript,
  ]);
  await f.finished(run, 'trunc-job');

  const board = await f.dashboard();
  const evBody = await board.json(`/api/events?run=${run.id}&task=trunc-job`);
  assert.deepEqual(evBody.events.filter((e) => e.remote === 'VM'), [
    { kind: 'thinking', text: 'First thought', remote: 'VM' },
    { kind: 'says', text: 'Completed answer', remote: 'VM' },
    { kind: 'thinking', text: 'Second thought', remote: 'VM' },
  ]);

  // `orch.mjs log RUN TASK --events-after N` skips an incomplete trailing line without a newline.
  const local = await f.start(run, 'src', { flags: ['--read-only'] });
  await f.finished(run, 'src');
  const srcEvents = path.join(local.outDir, 'events.jsonl');
  fs.writeFileSync(srcEvents, `${e0}\n${e1.slice(0, 24)}`);
  const firstRead = (await f.command(['log', run.id, 'src', '--events-after', '0'])).stdout;
  assert.equal(firstRead, `${e0}\n`, 'partial line without newline is not emitted');
  fs.writeFileSync(srcEvents, `${e0}\n${e1}\n${e2}\n`);
  const secondRead = (await f.command(['log', run.id, 'src', '--events-after', '1'])).stdout;
  assert.equal(secondRead, `${e1}\n${e2}\n`, 'resumes at offset 1 once complete');
});

test('remote-follow --events has no duplicates after a helper restart and mirrors Codex events', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('restart-events');
  const dir = path.join(f.root, 'restart');
  fs.mkdirSync(dir);
  const phaseFile = path.join(dir, 'phase.txt');
  const offsetsFile = path.join(dir, 'offsets.json');
  const statusScript = path.join(dir, 'status.mjs');
  const eventsScript = path.join(dir, 'events.mjs');
  const finalScript = path.join(dir, 'final.mjs');
  const wrapperScript = path.join(dir, 'wrapper.mjs');

  const codexEvents = [
    { type: 'item.completed', item: { id: 'i1', type: 'reasoning', text: 'Checking Codex rollout' } },
    { type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'First Codex reply' } },
    { type: 'item.completed', item: { id: 'i3', type: 'file_change', changes: [{ kind: 'update', path: 'src/a.mjs' }] } },
    { type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: 'Final Codex reply' } },
  ];

  // Phase 1: poll 1 succeeds (running), then 3 failures cause helper #1 to fall through and exit.
  // Phase 2: helper #2 restarts (resuming from task cursor), poll 1 completes.
  // Phase 3: helper #3 restarts with a fresh --state file (re-emitting from 0), proving command-relay also deduplicates by seq.
  fs.writeFileSync(statusScript, `
import fs from 'node:fs';
const p = JSON.parse(fs.readFileSync(${JSON.stringify(phaseFile)}, 'utf8'));
p.poll += 1;
fs.writeFileSync(${JSON.stringify(phaseFile)}, JSON.stringify(p));
if (p.phase === 1 && p.poll > 1) { console.error('dropped'); process.exit(1); }
const state = p.phase === 1 ? 'running' : 'completed';
console.log(JSON.stringify({
  run: 'vm-codex-1',
  tasks: [{ id: 'main', attempt: 1, agent: 'codex', model: 'gpt-6.3-astra', effort: 'high', tier: 'complex', state, steps: 4, tokensIn: 10000, tokensOut: 2000, tokensCached: 0, elapsed: '30s', now: 'codex step' }],
}));
`);
  fs.writeFileSync(eventsScript, `
import fs from 'node:fs';
const p = JSON.parse(fs.readFileSync(${JSON.stringify(phaseFile)}, 'utf8'));
const offset = Number(process.argv[2]);
const logFile = ${JSON.stringify(offsetsFile)};
const seen = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
seen.push({ phase: p.phase, offset });
fs.writeFileSync(logFile, JSON.stringify(seen));
const all = ${JSON.stringify(codexEvents)};
const slice = (p.phase === 1 ? all.slice(0, 2) : all).slice(offset);
if (slice.length) process.stdout.write(slice.map((e) => JSON.stringify(e)).join('\\n') + '\\n');
`);
  fs.writeFileSync(finalScript, `process.exit(0);`);
  fs.writeFileSync(wrapperScript, `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const runHelper = (extra = []) => {
  const r = spawnSync(process.execPath, [
    ${JSON.stringify(CLI)}, 'remote-follow', '--where', 'VM', '--every', '0ms', ...extra, '--',
    process.execPath, ${JSON.stringify(statusScript)},
    '--events', process.execPath, ${JSON.stringify(eventsScript)}, '{offset}',
    '--then', process.execPath, ${JSON.stringify(finalScript)},
  ], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
fs.writeFileSync(${JSON.stringify(phaseFile)}, JSON.stringify({ phase: 1, poll: 0 }));
runHelper();
fs.writeFileSync(${JSON.stringify(phaseFile)}, JSON.stringify({ phase: 2, poll: 0 }));
runHelper();
fs.writeFileSync(${JSON.stringify(phaseFile)}, JSON.stringify({ phase: 3, poll: 0 }));
runHelper(['--state', ${JSON.stringify(path.join(dir, 'fresh-state.json'))}]);
`);

  await startCommand(f, run, 'restart-job', [process.execPath, wrapperScript]);
  await f.finished(run, 'restart-job');

  // Helper #2 automatically resumed at offset 2; helper #3 started at 0 with a fresh state file.
  assert.deepEqual(readJson(offsetsFile), [
    { phase: 1, offset: 0 },
    { phase: 2, offset: 2 },
    { phase: 3, offset: 0 },
  ]);

  // Dashboard /api/events has all 4 Codex events ONCE each, in order, with zero duplicates.
  const board = await f.dashboard();
  const evBody = await board.json(`/api/events?run=${run.id}&task=restart-job`);
  assert.deepEqual(evBody.events.filter((e) => e.remote === 'VM'), [
    { kind: 'thinking', text: 'Checking Codex rollout', remote: 'VM' },
    { kind: 'says', text: 'First Codex reply', remote: 'VM' },
    { kind: 'edit', text: 'update src/a.mjs', remote: 'VM' },
    { kind: 'says', text: 'Final Codex reply', remote: 'VM' },
  ]);
});

test('remote-follow --events and log --events-after cap each poll at 500 lines or 1 MB', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('cap-events');
  const dir = path.join(f.root, 'cap');
  fs.mkdirSync(dir);
  const pollFile = path.join(dir, 'poll.txt');
  const offsetsFile = path.join(dir, 'offsets.json');
  const statusScript = path.join(dir, 'status.mjs');
  const eventsScript = path.join(dir, 'events.mjs');
  const finalScript = path.join(dir, 'final.mjs');
  const bigEventsFile = path.join(dir, 'many.jsonl');

  const many = Array.from({ length: 505 }, (_, i) =>
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `msg-${i}` }] } }),
  );
  fs.writeFileSync(bigEventsFile, `${many.join('\n')}\n`);

  fs.writeFileSync(statusScript, `
import fs from 'node:fs';
const f = ${JSON.stringify(pollFile)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
console.log(JSON.stringify({
  run: 'vm-cap',
  tasks: [{ id: 'main', attempt: 1, agent: 'claude', model: 'claude-sonnet-4-6', state: n === 1 ? 'running' : 'completed', steps: 505, tokensIn: 1000, tokensOut: 100, elapsed: '10s', now: 'poll ' + n }],
}));
`);
  fs.writeFileSync(eventsScript, `
import fs from 'node:fs';
const offset = Number(process.argv[2]);
const logFile = ${JSON.stringify(offsetsFile)};
const seen = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
seen.push(offset);
fs.writeFileSync(logFile, JSON.stringify(seen));
const all = fs.readFileSync(${JSON.stringify(bigEventsFile)}, 'utf8').trim().split('\\n');
const slice = all.slice(offset);
if (slice.length) process.stdout.write(slice.join('\\n') + '\\n');
`);
  fs.writeFileSync(finalScript, `process.exit(0);`);

  const task = await startCommand(f, run, 'cap-job', [
    process.execPath, CLI, 'remote-follow', '--where', 'VM', '--every', '0ms', '--',
    process.execPath, statusScript,
    '--events', process.execPath, eventsScript, '{offset}',
    '--then', process.execPath, finalScript,
  ]);
  await f.finished(run, 'cap-job');

  // Poll 1 copied 500 lines (0..499); poll 2 resumed at 500 and copied the remaining 5.
  assert.deepEqual(readJson(offsetsFile), [0, 500]);
  const mirrored = lines(path.join(task.outDir, 'events.jsonl')).filter((e) => e.orch_remote);
  assert.equal(mirrored.length, 505);
  assert.equal(mirrored[0].orch_remote.seq, 0);
  assert.equal(mirrored[504].orch_remote.seq, 504);

  // `log --events-after` enforces both the 500-line cap and the 1 MB byte cap.
  const src = await f.start(run, 'src-cap', { flags: ['--read-only'] });
  await f.finished(run, 'src-cap');
  const srcFile = path.join(src.outDir, 'events.jsonl');
  fs.writeFileSync(srcFile, `${many.join('\n')}\n`);
  const batch1 = (await f.command(['log', run.id, 'src-cap', '--events-after', '0'])).stdout.trim().split('\n');
  const batch2 = (await f.command(['log', run.id, 'src-cap', '--events-after', '500'])).stdout.trim().split('\n');
  assert.equal(batch1.length, 500);
  assert.equal(batch2.length, 5);

  // Byte cap: six 250 KB lines -> first call returns 4 lines (<= 1 MB), second returns 2 lines.
  const bigLine = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(250_000) }] } });
  fs.writeFileSync(srcFile, `${Array.from({ length: 6 }, () => bigLine).join('\n')}\n`);
  const byteBatch1 = (await f.command(['log', run.id, 'src-cap', '--events-after', '0'])).stdout;
  assert.ok(Buffer.byteLength(byteBatch1, 'utf8') <= 1024 * 1024, 'first batch fits within 1 MB');
  const count1 = byteBatch1.trim().split('\n').length;
  assert.equal(count1, 4);
  const byteBatch2 = (await f.command(['log', run.id, 'src-cap', '--events-after', String(count1)])).stdout.trim().split('\n');
  assert.equal(byteBatch2.length, 2);
});

test('remote-follow skips a mirrored event that throws RangeError during serialization and still runs the final command', async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.root, 'deep-event');
  fs.mkdirSync(dir);
  const statusScript = path.join(dir, 'status.mjs');
  const eventsScript = path.join(dir, 'events.mjs');
  const finalScript = path.join(dir, 'final.mjs');
  const finalRan = path.join(dir, 'final-ran.txt');

  fs.writeFileSync(statusScript, `
console.log(JSON.stringify({
  run: 'vm-deep',
  tasks: [{ id: 'main', attempt: 1, agent: 'claude', model: 'claude-sonnet-4-6', state: 'completed', steps: 3, tokensIn: 100, tokensOut: 10, elapsed: '5s', now: 'done' }],
}));
`);
  fs.writeFileSync(eventsScript, `
const offset = Number(process.argv[2]);
const evs = [
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'before deep' }] } }),
  '{"type":"assistant","deep":' + '['.repeat(12000) + ']'.repeat(12000) + '}',
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'after deep' }] } }),
];
const slice = evs.slice(offset);
if (slice.length) process.stdout.write(slice.join('\\n') + '\\n');
`);
  fs.writeFileSync(finalScript, `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(finalRan)}, 'yes');
process.exit(42);
`);

  const r = await f.command([
    'remote-follow', '--where', 'VM', '--every', '0ms', '--state', path.join(dir, 'cursor.json'), '--',
    process.execPath, statusScript,
    '--events', process.execPath, eventsScript, '{offset}',
    '--then', process.execPath, finalScript,
  ], { code: 42 });

  assert.equal(fs.readFileSync(finalRan, 'utf8'), 'yes');
  assert.match(r.stderr, /skipped.*event/i);
  const emitted = r.stdout.split('\n').filter((l) => l.startsWith('orch-remote-event: ')).map((l) => JSON.parse(l.slice('orch-remote-event: '.length)));
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].event.message.content[0].text, 'before deep');
  assert.equal(emitted[1].event.message.content[0].text, 'after deep');
});

test('dashboard /api/events skips malformed mirrored and local events without returning 500', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('malformed-events');

  const cmdTask = await startCommand(f, run, 'bad-mirror', ['sh', '-c', 'echo ok']);
  await f.finished(run, 'bad-mirror');
  const cmdEvents = path.join(cmdTask.outDir, 'events.jsonl');
  fs.appendFileSync(cmdEvents, [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'good mirrored 1' }] }, orch_remote: { where: 'VM', agent: 'claude', seq: 0 } }),
    JSON.stringify({ type: 'assistant', message: { content: {} }, orch_remote: { where: 'VM', agent: 'claude', seq: 1 } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'good mirrored 2' }] }, orch_remote: { where: 'VM', agent: 'claude', seq: 2 } }),
  ].join('\n') + '\n');

  const localTask = await f.start(run, 'bad-local', { flags: ['--read-only'] });
  await f.finished(run, 'bad-local');
  const localEvents = path.join(localTask.outDir, 'events.jsonl');
  fs.writeFileSync(localEvents, [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'good local 1' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: {} } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'good local 2' }] } }),
  ].join('\n') + '\n');

  const board = await f.dashboard();
  const mirrored = await board.json(`/api/events?run=${run.id}&task=bad-mirror`);
  assert.deepEqual(mirrored.events.filter((e) => e.remote === 'VM'), [
    { kind: 'says', text: 'good mirrored 1', remote: 'VM' },
    { kind: 'says', text: 'good mirrored 2', remote: 'VM' },
  ]);

  const local = await board.json(`/api/events?run=${run.id}&task=bad-local`);
  assert.deepEqual(local.events, [
    { kind: 'says', text: 'good local 1' },
    { kind: 'says', text: 'good local 2' },
  ]);
});

test('terminal control characters in remote markers and mirrored events are stripped from status, wait, and log output', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('ctrl-strip');
  const marker = {
    where: 'VM',
    agent: 'gemini',
    model: 'gemini-4-neon\u001b[31m',
    effort: 'xhigh\u0007',
    tier: 'complex\u001b[1m',
    state: 'completed',
    steps: 2,
    tokensIn: 1000,
    tokensOut: 100,
    elapsedMs: 5000,
    activity: 'clear \u001b[2J screen \u001b]0;evil\u0007 done',
    run: 'r1\u001b[2J',
    task: 't1\u0007',
  };
  const ev = {
    where: 'VM',
    agent: 'claude',
    seq: 0,
    stream: 'VM:r1:t1:1',
    event: {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello \u001b[2J world \u001b]0;title\u0007!' }] },
    },
  };
  const script = [
    `console.log("orch-remote: " + ${JSON.stringify(JSON.stringify(marker))});`,
    `console.log("orch-remote-event: " + ${JSON.stringify(JSON.stringify(ev))});`,
  ].join('\n');

  await startCommand(f, run, 'ctrl-job', [process.execPath, '-e', script]);
  const waitOut = (await f.command(['wait', run.id])).stdout;
  const statusOut = (await f.command(['status', run.id])).stdout;
  const logOut = (await f.command(['log', run.id, 'ctrl-job'])).stdout;
  const row = await rowOf(f, run, 'ctrl-job');

  assert.equal(row.remote.activity, 'clear screen done');
  assert.equal(row.remote.model, 'gemini-4-neon');
  assert.equal(row.remote.effort, 'xhigh');
  assert.equal(row.remote.tier, 'complex');
  assert.equal(row.remote.run, 'r1');
  assert.equal(row.remote.task, 't1');
  assert.equal(row.now, 'VM · clear screen done');

  const remoteLogSection = logOut.split('== remote events (VM)')[1] || '';
  for (const [label, out] of [['status', statusOut], ['wait', waitOut], ['log', remoteLogSection]]) {
    assert.equal(/\x1b|\x07/.test(out), false, `${label} output must not contain ESC or BEL`);
    assert.equal(out.includes('[2J'), false, `${label} output must not contain CSI sequence`);
  }
  assert.equal(/\x1b|\x07/.test(logOut), false, 'full log output must not contain ESC or BEL');
  assert.match(remoteLogSection, /\[VM · says\] hello\s+world\s+!/);
});

test('remote-follow drains remaining event pages on an already-finished remote task before the final command', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('drain-finished');
  const dir = path.join(f.root, 'drain');
  fs.mkdirSync(dir);
  const offsetsFile = path.join(dir, 'offsets.json');
  const statusScript = path.join(dir, 'status.mjs');
  const eventsScript = path.join(dir, 'events.mjs');
  const finalScript = path.join(dir, 'final.mjs');
  const bigEventsFile = path.join(dir, 'many.jsonl');

  const many = Array.from({ length: 505 }, (_, i) =>
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `drain-${i}` }] } }),
  );
  fs.writeFileSync(bigEventsFile, `${many.join('\n')}\n`);

  fs.writeFileSync(statusScript, `
console.log(JSON.stringify({
  run: 'vm-drain',
  tasks: [{ id: 'main', attempt: 1, agent: 'claude', model: 'claude-sonnet-4-6', state: 'completed', steps: 505, tokensIn: 1000, tokensOut: 100, elapsed: '10s', now: 'done' }],
}));
`);
  fs.writeFileSync(eventsScript, `
import fs from 'node:fs';
const offset = Number(process.argv[2]);
const logFile = ${JSON.stringify(offsetsFile)};
const seen = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
seen.push(offset);
fs.writeFileSync(logFile, JSON.stringify(seen));
const all = fs.readFileSync(${JSON.stringify(bigEventsFile)}, 'utf8').trim().split('\\n');
const slice = all.slice(offset, offset + 500);
if (slice.length) process.stdout.write(slice.join('\\n') + '\\n');
`);
  fs.writeFileSync(finalScript, 'process.exit(0);');

  const task = await startCommand(f, run, 'drain-job', [
    process.execPath, CLI, 'remote-follow', '--where', 'VM', '--every', '0ms', '--',
    process.execPath, statusScript,
    '--events', process.execPath, eventsScript, '{offset}',
    '--then', process.execPath, finalScript,
  ]);
  await f.finished(run, 'drain-job');

  assert.deepEqual(readJson(offsetsFile), [0, 500]);
  const mirrored = lines(path.join(task.outDir, 'events.jsonl')).filter((e) => e.orch_remote);
  assert.equal(mirrored.length, 505);
  assert.equal(mirrored[0].orch_remote.seq, 0);
  assert.equal(mirrored[504].orch_remote.seq, 504);
});

test('remote-follow treats missing or unknown state as a failed poll through the three-failures path', async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.root, 'bad-state');
  fs.mkdirSync(dir);

  // Case 1: missing state twice, then valid completed state on poll 3 -> recovers without exiting early.
  const poll1 = path.join(dir, 'poll1.txt');
  const status1 = path.join(dir, 'status1.mjs');
  const finalScript = path.join(dir, 'final.mjs');
  fs.writeFileSync(status1, `
import fs from 'node:fs';
const f = ${JSON.stringify(poll1)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
const row = { id: 'main', agent: 'claude', model: 'claude-sonnet-4-6', steps: n };
if (n >= 3) row.state = 'completed';
console.log(JSON.stringify({ run: 'vm-state', tasks: [row] }));
`);
  fs.writeFileSync(finalScript, 'process.exit(0);');

  const r1 = await f.command([
    'remote-follow', '--where', 'VM', '--every', '0ms', '--',
    process.execPath, status1, '--then', process.execPath, finalScript,
  ]);
  assert.equal(Number(fs.readFileSync(poll1, 'utf8')), 3);
  assert.equal((r1.stderr.match(/poll failed/g) || []).length, 2);
  assert.match(r1.stdout, /orch-remote:.*"state":"completed"/);

  // Case 2: unknown state 3 times in a row -> 3 failed polls, then falls through to final command.
  const poll2 = path.join(dir, 'poll2.txt');
  const status2 = path.join(dir, 'status2.mjs');
  fs.writeFileSync(status2, `
import fs from 'node:fs';
const f = ${JSON.stringify(poll2)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
console.log(JSON.stringify({ run: 'vm-state', tasks: [{ id: 'main', agent: 'claude', state: 'bogus-state' }] }));
`);
  const r2 = await f.command([
    'remote-follow', '--where', 'VM', '--every', '0ms', '--',
    process.execPath, status2, '--then', process.execPath, finalScript,
  ]);
  assert.equal(Number(fs.readFileSync(poll2, 'utf8')), 3);
  assert.equal((r2.stderr.match(/poll failed/g) || []).length, 3);
  assert.match(r2.stderr, /3 polls failed in a row/);
});

test('remote-follow skips an over-long 5 MB events-command line with a stderr note and advances the cursor', async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.root, 'huge-line');
  fs.mkdirSync(dir);
  const statusScript = path.join(dir, 'status.mjs');
  const eventsScript = path.join(dir, 'events.mjs');
  const finalScript = path.join(dir, 'final.mjs');
  const pollFile = path.join(dir, 'poll.txt');

  fs.writeFileSync(statusScript, `
import fs from 'node:fs';
const f = ${JSON.stringify(pollFile)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;
fs.writeFileSync(f, String(n));
console.log(JSON.stringify({
  run: 'vm-huge',
  tasks: [{ id: 'main', attempt: 1, agent: 'claude', model: 'claude-sonnet-4-6', state: n < 3 ? 'running' : 'completed', steps: 3, tokensIn: 100, tokensOut: 10, elapsed: '5s', now: 'poll ' + n }],
}));
`);
  fs.writeFileSync(eventsScript, `
const offset = Number(process.argv[2]);
const lines = [
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'line-0' }] } }),
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(5 * 1024 * 1024) }] } }),
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'line-2' }] } }),
];
const slice = lines.slice(offset);
if (slice.length) process.stdout.write(slice.join('\\n') + '\\n');
`);
  fs.writeFileSync(finalScript, 'process.exit(0);');

  const cursorFile = path.join(dir, 'cursor.json');
  const r = await f.command([
    'remote-follow', '--where', 'VM', '--every', '0ms', '--state', cursorFile, '--',
    process.execPath, statusScript,
    '--events', process.execPath, eventsScript, '{offset}',
    '--then', process.execPath, finalScript,
  ]);

  assert.match(r.stderr, /over-long|too long|skipped/i);
  const emitted = r.stdout.split('\n').filter((l) => l.startsWith('orch-remote-event: ')).map((l) => JSON.parse(l.slice('orch-remote-event: '.length)));
  assert.deepEqual(emitted.map((e) => e.event.message.content[0].text), ['line-0', 'line-2']);
  assert.equal(readJson(cursorFile).offset, 3);
});

test('remoteModelLabel uses the shared policy modelLabel without duplicating its formatter', async () => {
  const { remoteModelLabel } = await import('../scripts/lib/remote.mjs');
  const { modelLabel } = await import('../scripts/lib/policy.mjs');
  const src = fs.readFileSync(new URL('../scripts/lib/remote.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('defaultModelLabel'), false);
  assert.equal(remoteModelLabel({ where: 'VM', model: 'gemini-4-neon', effort: 'xhigh' }), `${modelLabel({ model: 'gemini-4-neon', effort: 'xhigh' })} (VM)`);
});
