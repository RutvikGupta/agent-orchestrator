import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';

const SLOW = 20_000; // a watcher's check is a fresh Node process, slow on a loaded machine
const PARKED = (what) => [
  `PARKED: waits for ${what}`,
  '```orch-result',
  '{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}',
  '```',
].join('\n');
const inTask = (run, id) => ({ AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: id, AGENT_ORCH_DEPTH: '1' });
const rowOf = async (f, run, id) => (await f.json(['status', run.id])).tasks.find((t) => t.id === id);
const attemptDir = (run, id, n) => path.join(run.dir, 'tasks', id, `attempt-${n}`);
const watchers = (run, id, n) => spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n')
  .filter((line) => line.includes(' park-watch ') && line.includes(` ${attemptDir(run, id, n)} `)).length;
const parkedRow = (f, run, id, attempt = 1) => eventually(async () => {
  const row = await rowOf(f, run, id);
  return row?.phase === 'parked' && row.attempt === attempt && row.parked.watcher === 'alive' ? row : null;
}, `${id} did not park with a live watcher`, SLOW);
const attempt = (f, run, id, n) => eventually(() => {
  const task = readJson(f.taskFile(run, id));
  return task.attempt === n ? task : null;
}, `${id}'s attempt ${n} did not start`, SLOW);
// A condition the watcher runs: prints two lines, and exits 0 once `file` exists, else 1.
const condition = (file) => [process.execPath, '-e', `console.log('checked the deploy'); console.log('state: ' + (require('fs').existsSync(${JSON.stringify(file)}) ? 'done' : 'running')); process.exit(require('fs').existsSync(${JSON.stringify(file)}) ? 0 : 1)`];
// Check a recorded condition every second: --every refuses less than 30s, so the test edits it.
function everySecond(task) {
  const file = path.join(task.outDir, 'park-until.json');
  writeJson(file, { ...readJson(file), every: 1000 });
}

test('park-until refuses outside a task, in a command task, and with bad options; inside a task it records the condition and says what to do', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const outside = await f.command(['park-until', '--', 'true'], { code: 2 });
  assert.match(outside.stderr, /park-until runs inside a task/);
  const task = await f.start(run, 'deployer', { config: { hold: true } });
  await f.ready(task);
  const env = inTask(run, 'deployer');
  assert.match((await f.command(['park-until'], { code: 2, env })).stderr, /give the command to check after --/);
  assert.match((await f.command(['park-until', '--every', '10s', '--', 'true'], { code: 2, env })).stderr, /--every must be at least 30s/);
  assert.match((await f.command(['park-until', '--for', '25h', '--', 'true'], { code: 2, env })).stderr, /--for must be more than 0 and at most 24h/);
  assert.match((await f.command(['park-until', '--', 'no-such-program-here'], { code: 2, env })).stderr, /cannot run `no-such-program-here`/);
  assert.equal(fs.existsSync(path.join(task.outDir, 'park-until.json')), false);

  const out = await f.command(['park-until', '--why', 'the deploy', '--', 'true', 'arg'], { env });
  assert.match(out.stdout, /recorded a wake condition for attempt 1 of deployer: `true arg` in .*, every 2m, for at most 6h/);
  assert.match(out.stdout, /next: end your turn now, with a final message whose first line is `PARKED: waits for the deploy`.*Do not run the command yourself, and do not sleep, nap or poll/);
  const record = readJson(path.join(task.outDir, 'park-until.json'));
  assert.deepEqual([record.command, record.every, record.for, record.why, record.cwd, record.attempt], [['true', 'arg'], 120000, 6 * 3600000, 'the deploy', f.repo, 1]);
  assert.equal(Date.parse(record.until) - Date.parse(record.at), 6 * 3600000);
  // A later call replaces it; and the task, which nothing started, now has a finish watcher.
  assert.match((await f.command(['park-until', '--every', '30s', '--', 'true'], { env })).stdout, /^replaced the wake condition/);
  assert.ok(fs.existsSync(path.join(task.outDir, 'finish-watcher.json')));
  f.release(task);
  await f.finished(run, 'deployer');

  const cmd = JSON.parse((await f.command(['start', run.id, 'script', '--agent', 'command', '--why', 'A script', '--json', '--', process.execPath, '-e', 'setTimeout(() => {}, 20000)'])).stdout);
  assert.match((await f.command(['park-until', '--', 'true'], { code: 2, env: inTask(run, 'script') })).stderr, /a command task never parks/);
  assert.equal(fs.existsSync(path.join(cmd.outDir, 'park-until.json')), false);
  await f.command(['stop', run.id, 'script']);
});

test('a task parked on a wake condition shows as parked, holds no slot, and resumes its session once the condition exits 0', async (t) => {
  const f = await fixture(t);
  f.env.FAKE_RELAY_CONFIG = JSON.stringify({ hold: true, finalMessage: 'Deployed and checked.' });
  const run = await f.newRun();
  const done = path.join(f.root, 'deploy-done');
  const task = await f.start(run, 'deployer', { config: { hold: true, finalMessage: PARKED('the deploy') }, flags: ['--timeout', '45m'] });
  await f.ready(task);
  await f.command(['park-until', '--why', 'the deploy', '--', ...condition(done)], { env: inTask(run, 'deployer') });
  everySecond(task);
  f.release(task);
  const row = await parkedRow(f, run, 'deployer');
  assert.equal(row.state, 'running');
  assert.equal(row.parked.waitsFor, 'waits for the deploy');
  assert.equal(row.parked.condition.why, 'the deploy');
  assert.match((await f.command(['status', run.id])).stdout, /^deployer .*parked.*parked · waits for the deploy/m);
  await f.command(['wait', run.id, 'deployer', '--timeout', '1ms'], { code: 3 });
  // It holds no parallel slot: a task starts beside it with a limit of one.
  const reader = await f.json(['start', run.id, 'reader', '--agent', 'claude', '--tier', 'light', '--why', 'Reads alongside', '--read-only', '--max-parallel', '1', '--brief', f.brief('reader')]);
  await f.finished(run, 'reader');
  assert.ok(reader.pid);

  // The condition runs and fails: the task stays parked, and the check records the exit code.
  const check = await eventually(() => {
    try {
      const c = readJson(path.join(attemptDir(run, 'deployer', 1), 'park-check.json'));
      return c.condition?.code === 1 ? c : null;
    } catch {
      return null;
    }
  }, 'the watcher did not run the condition', SLOW);
  assert.deepEqual(check.events, []);
  assert.equal(readJson(f.taskFile(run, 'deployer')).attempt, 1);

  // It exits 0: the same session resumes, with the relay's options, and a brief that says so.
  fs.writeFileSync(done, '');
  const second = await attempt(f, run, 'deployer', 2);
  await f.ready(second);
  const { argv } = readJson(path.join(second.outDir, 'invocation.json'));
  assert.equal(argv[argv.indexOf('--session') + 1], 'fixture-claude');
  assert.equal(argv[argv.indexOf('--timeout') + 1], '45m', 'the relay keeps its options');
  assert.deepEqual([second.tier, second.attemptReason], ['complex', 'resume']);
  const brief = fs.readFileSync(path.join(second.outDir, 'orch-brief.md'), 'utf8');
  assert.match(brief, /## Your parked watcher woke you/);
  assert.match(brief, /You parked \(waits for the deploy\)\. Since then:/);
  assert.match(brief, /- Your wake condition `.*` exited 0 \(/);
  assert.match(brief, /Your watcher has just run your wake condition, so do not run it again to check/);
  // Its output is data, after the brief.
  assert.match(brief, /## The wake condition's output \(last 40 lines\)\n\n {4}checked the deploy\n {4}state: done/);
  assert.equal(watchers(run, 'deployer', 1), 0);
  f.release(second);
  const final = await f.finished(run, 'deployer');
  assert.equal(final.state, 'completed');
});

test('a PARKED: with nothing to wake it ends completed, and result says why it did not park', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'idler', { config: { finalMessage: PARKED('something') } });
  const row = await f.finished(run, 'idler');
  assert.equal(row.state, 'completed');
  assert.equal(row.parked, undefined);
  assert.match(row.notParked, /recorded no wake condition with `park-until` in this attempt, and no task it started was still running/);
  assert.match((await f.command(['result', run.id, 'idler'])).stdout, /^not parked: its final message says PARKED:, but nothing would wake it/m);
});

test('a PARKED: line in the middle of the final message does not park, and result says so', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'middle', { config: { finalMessage: 'The suite is still running.\n\nPARKED: waits for the suite\n\nStatus so far: tests pass.' } });
  const row = await f.finished(run, 'middle');
  assert.equal(row.state, 'completed');
  assert.equal(row.parked, undefined);
  assert.match(row.notParked, /has a `PARKED:` line, but not as the first line or the last line/);
  assert.match((await f.command(['result', run.id, 'middle'])).stdout, /^not parked: its final message has a `PARKED:` line/m);
});

test('a wake condition that cannot run, or whose longest wait passes, wakes the task with what happened', async (t) => {
  const f = await fixture(t);
  f.env.FAKE_RELAY_CONFIG = JSON.stringify({ hold: true, finalMessage: 'Handled.' });
  const run = await f.newRun();

  // The program goes missing after it was recorded.
  const script = path.join(f.root, 'check.sh');
  fs.writeFileSync(script, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const gone = await f.start(run, 'gone', { config: { hold: true, finalMessage: PARKED('a check') } });
  await f.ready(gone);
  await f.command(['park-until', '--', script], { env: inTask(run, 'gone') });
  everySecond(gone);
  fs.rmSync(script);
  f.release(gone);
  const woke = await attempt(f, run, 'gone', 2);
  await f.ready(woke);
  assert.match(fs.readFileSync(path.join(woke.outDir, 'orch-brief.md'), 'utf8'), /- Your wake condition `.*check\.sh` could not run \(.*\): `.*check\.sh` was not found\./);
  f.release(woke);

  // --for has passed: the task wakes with the last run's exit code.
  const late = await f.start(run, 'late', { config: { hold: true, finalMessage: PARKED('a slow job') } });
  await f.ready(late);
  await f.command(['park-until', '--', process.execPath, '-e', 'console.log("still going"); process.exit(3)'], { env: inTask(run, 'late') });
  const file = path.join(late.outDir, 'park-until.json');
  writeJson(file, { ...readJson(file), every: 1000, for: 2000, until: new Date(Date.now() + 2000).toISOString() });
  f.release(late);
  const expired = await attempt(f, run, 'late', 2);
  await f.ready(expired);
  const brief = fs.readFileSync(path.join(expired.outDir, 'orch-brief.md'), 'utf8');
  assert.match(brief, /was not met within the longest wait you gave it \(2s, until .*\): its last run \(.*\) exited 3\./);
  assert.match(brief, /still going/);
  f.release(expired);
  await f.finished(run, 'late');
});

test('a task parks while a task it started runs, and that task\'s finish wakes it; stop ends a park', async (t) => {
  const f = await fixture(t);
  // The attempts its watcher starts park again, on the condition each records.
  f.env.FAKE_RELAY_CONFIG = JSON.stringify({ hold: true, finalMessage: PARKED('the check') });
  const run = await f.newRun();
  const lead = await f.start(run, 'lead', { config: { hold: true, finalMessage: PARKED('my child task') } });
  await f.ready(lead);
  const env = inTask(run, 'lead');
  const nested = await f.newRun('nested', env);
  const child = await f.start(nested, 'child', { config: { hold: true }, env });
  await f.ready(child);
  // The start recorded the child, and gave the lead, which nothing started, a finish watcher.
  assert.match(fs.readFileSync(path.join(run.dir, 'tasks', 'lead', 'children.jsonl'), 'utf8'), new RegExp(`"run":"${nested.id}","task":"child"`));
  assert.ok(fs.existsSync(path.join(lead.outDir, 'finish-watcher.json')));
  f.release(lead);
  const row = await parkedRow(f, run, 'lead');
  assert.deepEqual([row.parked.waitsFor, row.parked.children], ['waits for my child task', [`${nested.id}/child`]]);
  assert.equal(row.parked.condition, undefined);

  // The child finishes: its notice reaches the parked lead, whose watcher resumes it.
  f.release(child);
  const second = await attempt(f, run, 'lead', 2);
  await f.ready(second);
  const brief = fs.readFileSync(path.join(second.outDir, 'orch-brief.md'), 'utf8');
  assert.match(brief, /- A task you started has finished: its notice is among the messages below/);
  assert.match(brief, /Message from agent:.*\/child, an agent you started/);
  assert.doesNotMatch(brief, /wake condition `/);

  // It parks again, on a condition that never holds; stop ends the park and its watcher.
  await f.command(['park-until', '--', process.execPath, '-e', 'process.exit(1)'], { env });
  everySecond(second);
  f.release(second);
  await parkedRow(f, run, 'lead', 2);
  assert.match((await f.command(['stop', run.id, 'lead'])).stdout, /stopped parked lead/);
  assert.equal(watchers(run, 'lead', 2), 0);
  const stopped = await rowOf(f, run, 'lead');
  assert.deepEqual([stopped.state, stopped.parked], ['stopped', undefined]);
});

function killChild(child) {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
}

function spawnSleeper(t) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => killChild(child));
  return child;
}

function exitProcess(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    killChild(child);
  });
}

test('park-until --pid validates PIDs, refuses already-gone PIDs unless the condition holds, and status/wait/recover show watched PIDs', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await f.start(run, 'runner', { config: { hold: true, finalMessage: PARKED('the test run') } });
  await f.ready(task);
  const env = inTask(run, 'runner');

  // Bad --pid values are refused.
  assert.match((await f.command(['park-until', '--pid', 'abc', '--', 'true'], { code: 2, env })).stderr, /bad --pid "abc"/);
  assert.match((await f.command(['park-until', '--pid', '0', '--', 'true'], { code: 2, env })).stderr, /bad --pid "0"/);

  // An already-gone PID is refused when the condition is false, and nothing is written.
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise((resolve) => dead.once('exit', resolve));
  const refused = await f.command(['park-until', '--pid', String(dead.pid), '--', process.execPath, '-e', 'process.exit(1)'], { code: 2, env });
  assert.match(refused.stderr, new RegExp(`PID ${dead.pid} is already gone and the wake condition does not hold yet`));
  assert.equal(fs.existsSync(path.join(task.outDir, 'park-until.json')), false);

  // The same gone PID is allowed when the condition already holds, including with fractional --for durations.
  const allowed = await f.command(['park-until', '--for', '32.2s', '--pid', String(dead.pid), '--', 'true'], { env });
  assert.match(allowed.stdout, new RegExp(`watching PID ${dead.pid}`));

  // A live PID whose start time cannot be read is refused rather than watched without identity.
  const pUnreadable = spawnSleeper(t);
  const badBin = path.join(f.root, 'bad-ps-bin');
  fs.mkdirSync(badBin, { recursive: true });
  fs.writeFileSync(path.join(badBin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.rmSync(path.join(task.outDir, 'park-until.json'), { force: true });
  const unreadable = await f.command(['park-until', '--pid', String(pUnreadable.pid), '--', 'true'], {
    code: 2,
    env: { ...env, PATH: `${badBin}:${process.env.PATH || ''}` },
  });
  assert.match(unreadable.stderr, new RegExp(`could not read the start time for PID ${pUnreadable.pid}`));
  assert.equal(fs.existsSync(path.join(task.outDir, 'park-until.json')), false);

  // Teardown helper does not signal an already-exited child handle.
  await exitProcess(pUnreadable);
  let signaledAfterExit = false;
  pUnreadable.kill = () => {
    signaledAfterExit = true;
    return true;
  };
  killChild(pUnreadable);
  assert.equal(signaledAfterExit, false);

  // Live repeatable --pid (with duplicate deduplicated) records each PID and start time, and shows in status, wait, and recover.
  const p1 = spawnSleeper(t);
  const p2 = spawnSleeper(t);
  const recOut = await f.command(['park-until', '--every', '30s', '--why', 'the test run', '--pid', String(p1.pid), '--pid', String(p2.pid), '--pid', String(p1.pid), '--', process.execPath, '-e', 'process.exit(1)'], { env });
  assert.match(recOut.stdout, new RegExp(`watching PIDs ${p1.pid}, ${p2.pid}`));
  const record = readJson(path.join(task.outDir, 'park-until.json'));
  assert.equal(record.pids.length, 2);
  assert.deepEqual(record.pids.map((p) => p.pid), [p1.pid, p2.pid]);
  assert.ok(record.pids.every((p) => typeof p.started === 'string' && p.started.length > 0));

  f.release(task);
  const row = await parkedRow(f, run, 'runner');
  assert.deepEqual(row.parked.condition.pids, [p1.pid, p2.pid]);
  const pidLabel = `PIDs ${p1.pid}, ${p2.pid}`;
  assert.match((await f.command(['status', run.id])).stdout, new RegExp(`^runner .*parked.*parked · ${pidLabel} · waits for the test run`, 'm'));
  assert.match((await f.command(['wait', run.id, 'runner', '--timeout', '1ms'], { code: 3 })).stdout, new RegExp(`parked · ${pidLabel} · waits for the test run`));
  assert.match((await f.command(['recover', run.id])).stdout, new RegExp(`runner \\(waits for the test run; ${pidLabel}\\)`));
  await f.command(['stop', run.id, 'runner']);
});

test('a parked task with --pid stays parked while alive, wakes at once when every process dies with condition false, and wakes normally when condition holds', async (t) => {
  const f = await fixture(t);
  f.env.AGENT_ORCH_PARK_INTERVAL = '1s';
  f.env.FAKE_RELAY_CONFIG = JSON.stringify({ hold: true, finalMessage: 'Checked log.' });
  const run = await f.newRun();

  // Case 1: two processes; one dies -> still parked; both die with condition false -> woken with PID message.
  const done1 = path.join(f.root, 'done-1');
  const p1 = spawnSleeper(t);
  const p2 = spawnSleeper(t);
  const task1 = await f.start(run, 'runner', { config: { hold: true, finalMessage: PARKED('the test run') } });
  await f.ready(task1);
  await f.command(['park-until', '--every', '24h', '--pid', String(p1.pid), '--pid', String(p2.pid), '--', ...condition(done1)], { env: inTask(run, 'runner') });
  f.release(task1);
  await parkedRow(f, run, 'runner');

  // First check runs the condition (exits 1), both processes alive -> stays parked.
  await eventually(() => {
    try {
      const c = readJson(path.join(attemptDir(run, 'runner', 1), 'park-check.json'));
      return c.condition?.code === 1 ? c : null;
    } catch {
      return null;
    }
  }, 'initial park check did not run', SLOW);
  assert.equal(readJson(f.taskFile(run, 'runner')).attempt, 1);

  // Kill only p1: p2 is still alive, so the task stays parked.
  await exitProcess(p1);
  const afterOne = readJson(path.join(attemptDir(run, 'runner', 1), 'park-check.json')).at;
  await eventually(() => {
    try {
      const c = readJson(path.join(attemptDir(run, 'runner', 1), 'park-check.json'));
      return c.at !== afterOne ? c : null;
    } catch {
      return null;
    }
  }, 'watcher did not check after first process exited', SLOW);
  assert.equal(readJson(f.taskFile(run, 'runner')).attempt, 1, 'task woke while one watched PID was still alive');

  // Kill p2: every watched process is gone and condition is still false -> wakes immediately (despite --every 24h).
  await exitProcess(p2);
  const woke1 = await attempt(f, run, 'runner', 2);
  await f.ready(woke1);
  const brief1 = fs.readFileSync(path.join(woke1.outDir, 'orch-brief.md'), 'utf8');
  assert.match(brief1, new RegExp(`- Processes ${p1.pid}, ${p2.pid} ended without satisfying your wake condition`));
  assert.match(brief1, /Check their logs and decide what to do next/);
  f.release(woke1);
  await f.finished(run, 'runner');

  // Case 2: single process finishes normally (satisfies condition right before exiting) -> normal wake (exited 0).
  const done2 = path.join(f.root, 'done-2');
  const p3 = spawnSleeper(t);
  const task2 = await f.start(run, 'normal', { config: { hold: true, finalMessage: PARKED('the normal run') }, flags: ['--force'] });
  await f.ready(task2);
  await f.command(['park-until', '--every', '24h', '--pid', String(p3.pid), '--', ...condition(done2)], { env: inTask(run, 'normal') });
  f.release(task2);
  await parkedRow(f, run, 'normal');
  fs.writeFileSync(done2, '');
  await exitProcess(p3);
  const woke2 = await attempt(f, run, 'normal', 2);
  await f.ready(woke2);
  const brief2 = fs.readFileSync(path.join(woke2.outDir, 'orch-brief.md'), 'utf8');
  assert.match(brief2, /- Your wake condition `.*` exited 0 \(/);
  assert.doesNotMatch(brief2, /ended without satisfying/);
  f.release(woke2);
  await f.finished(run, 'normal');

  // Case 3: gone PID whose registration probe succeeded delivers that met result even if the marker disappears before the watcher runs.
  const done3 = path.join(f.root, 'done-3');
  fs.writeFileSync(done3, '');
  const dead3 = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise((resolve) => dead3.once('exit', resolve));
  const task3 = await f.start(run, 'probed', { config: { hold: true, finalMessage: PARKED('the finished job') }, flags: ['--force'] });
  await f.ready(task3);
  await f.command(['park-until', '--every', '24h', '--pid', String(dead3.pid), '--', ...condition(done3)], { env: inTask(run, 'probed') });
  fs.rmSync(done3);
  f.release(task3);
  const woke3 = await attempt(f, run, 'probed', 2);
  await f.ready(woke3);
  const brief3 = fs.readFileSync(path.join(woke3.outDir, 'orch-brief.md'), 'utf8');
  assert.match(brief3, /- Your wake condition `.*` exited 0 \(/);
  assert.match(brief3, / {4}checked the deploy\n {4}state: done/);
  assert.doesNotMatch(brief3, /ended without satisfying/);
  f.release(woke3);
  await f.finished(run, 'probed');
});
