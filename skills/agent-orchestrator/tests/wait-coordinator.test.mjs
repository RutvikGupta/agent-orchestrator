import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';

const hook = fileURLToPath(new URL('../scripts/hooks/orch-stop.mjs', import.meta.url));
const SLOW = 20_000;

function launcher(f, run, sessionId) {
  const env = f.launchingSession(run, sessionId, 'claude');
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', `${sessionId}.jsonl`), [{
    type: 'assistant', timestamp: new Date().toISOString(),
    message: { id: `msg-${sessionId}`, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'working' }] },
  }]);
  return env;
}

const taskEnv = (run, id) => ({ AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: id });
const coordinatorEnv = (run, coord) => ({
  ...taskEnv(run, coord.id), AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: String(coord.attempt),
});

const inboxOf = (run, id) => {
  const file = path.join(run.dir, 'tasks', id, 'inbox.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};

function stopHook(f, sessionId, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook], { cwd: f.repo, env: { ...f.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    child.on('error', reject);
    child.on('close', () => resolve(stdout ? JSON.parse(stdout).reason : null));
    child.stdin.end(JSON.stringify({ session_id: sessionId, stop_hook_active: false, transcript_path: '/dev/null', cwd: '/' }));
  });
}

const parkedMessage = [
  'PARKED: waits for its child task',
  '```orch-result',
  '{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}',
  '```',
].join('\n');

test('default coordinator without --handover: launcher wait exits for its own tasks (before and after coordinator) while coordinator keeps its own', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('side-coord-wait');
  const env = launcher(f, run, 'claude-side-coord');

  // 1. Launcher starts a task before the coordinator.
  const preTask = await f.start(run, 'pre-task', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(preTask);

  // 2. Launcher starts a coordinator in the same run without --handover; it prints its ownership line.
  const coordStart = await f.command([
    'start', run.id, 'coord', '--coordinator', '--why', 'Coordinates a side workstream',
    '--brief', f.brief('side-coord', { hold: true, finalMessage: parkedMessage }),
  ], { env });
  assert.match(coordStart.stdout, /owns: only the tasks it starts \(pass --handover to take over the whole run\)/, coordStart.stdout);
  const coord = readJson(f.taskFile(run, 'coord'));
  await f.ready(coord);
  const coordEnv = coordinatorEnv(run, coord);

  // Neither run.json nor status records handover without --handover.
  assert.equal(readJson(path.join(run.dir, 'run.json')).handover, undefined);
  const statusPlain = (await f.command(['status', run.id], { env })).stdout;
  assert.doesNotMatch(statusPlain, /handed over to coordinator/);
  assert.equal((await f.json(['status', run.id], { env })).handover, undefined);

  // 3. Coordinator starts two child tasks in the same run; launcher also starts a task beside it.
  const coordChild1 = await f.start(run, 'coord-child-1', { config: { hold: true }, flags: ['--read-only'], env: coordEnv });
  const coordChild2 = await f.start(run, 'coord-child-2', { config: { hold: true }, flags: ['--read-only'], env: coordEnv });
  const postTask = await f.start(run, 'post-task', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(coordChild1);
  await f.ready(coordChild2);
  await f.ready(postTask);

  // 4. Coordinator's own child finishes: its notice goes to the coordinator; launcher's wait ignores it,
  // while coordinator's wait wakes for it.
  f.release(coordChild1);
  await f.finished(run, 'coord-child-1');
  await eventually(
    () => inboxOf(run, 'coord').find((m) => m.kind === 'finished' && m.about?.task === 'coord-child-1'),
    'coord-child-1 finish notice did not reach coordinator',
    SLOW,
  );
  const quiet = await f.json(['wait', run.id, '--timeout', '1s'], { code: 3, env });
  assert.deepEqual(quiet.tasks.map((x) => x.id).sort(), ['coord', 'post-task', 'pre-task']);
  const coordWoke = await f.json(['wait', run.id, '--timeout', '10s'], { code: 0, env: coordEnv });
  assert.deepEqual(coordWoke.tasks.map((x) => x.id).sort(), ['coord-child-1', 'coord-child-2']);
  await f.command(['inbox', run.id, 'coord', '--ack'], { env: coordEnv });
  await f.command(['result', run.id, 'coord-child-1'], { env: coordEnv });

  // 5. Coordinator parks on coord-child-2 (state stays "running", phase "parked", as in the reported run).
  f.release(coord);
  await eventually(async () => {
    const row = (await f.json(['status', run.id], { env })).tasks.find((x) => x.id === 'coord');
    return row?.phase === 'parked' ? row : null;
  }, 'coordinator did not park on its child', SLOW);

  // 6. Launcher's task started BEFORE the coordinator finishes while coordinator is parked:
  // launcher's wait --timeout 0 exits 0 naming it, and coordinator receives no notice.
  const preWait = await f.waitAfterPoll([run.id, '--timeout', '0'], async () => {
    f.release(preTask);
    await f.finished(run, 'pre-task');
  }, { env, code: 0 });
  assert.match(preWait.stdout, /pre-task finished and nobody has read its result/, preWait.stdout);
  assert.equal(inboxOf(run, 'coord').filter((m) => m.about?.task === 'pre-task').length, 0, 'pre-task notice must not reach coordinator');
  await f.command(['result', run.id, 'pre-task'], { env });

  // 7. Launcher's task started AFTER the coordinator asks a question: goes to orchestrator, not coordinator.
  const asked = await f.json(['ask', 'Which output format?'], { env: taskEnv(run, 'post-task') });
  assert.equal(asked.to, 'orchestrator');
  assert.equal(inboxOf(run, 'coord').filter((m) => m.about?.task === 'post-task').length, 0, 'post-task question must not reach coordinator');
  const askWake = await f.json(['wait', run.id, '--timeout', '10s'], { code: 5, env });
  assert.deepEqual(askWake.questions.map((q) => q.task), ['post-task']);
  await f.command(['send', run.id, 'post-task', 'Use JSON.'], { env });

  // 8. post-task finishes while coordinator is still parked: launcher's wait --timeout 0 exits 0 naming it,
  // and if left unread past review reminder, wait exits 5 with a review reminder.
  const postWait = await f.waitAfterPoll([run.id, '--timeout', '0'], async () => {
    f.release(postTask);
    await f.finished(run, 'post-task');
  }, { env, code: 0 });
  assert.match(postWait.stdout, /post-task finished and nobody has read its result/, postWait.stdout);
  assert.equal(inboxOf(run, 'coord').filter((m) => m.about?.task === 'post-task').length, 0, 'post-task finish must not reach coordinator');

  const reminded = await f.json(['wait', run.id, '--timeout', '10s'], { code: 5, env: { ...env, AGENT_ORCH_REVIEW_REMIND: '1ms' } });
  assert.deepEqual(reminded.reminders.map((r) => r.task), ['post-task']);
  await f.command(['result', run.id, 'post-task'], { env });

  // 9. Taking over the coordinator hands coord-child-2 back to the launcher's wait.
  await f.json(['takeover', run.id, 'coord'], { env });
  const reverted = await f.waitAfterPoll([run.id, '--timeout', '0'], async () => {
    f.release(coordChild2);
    await f.finished(run, 'coord-child-2');
  }, { env, code: 0 });
  assert.match(reverted.stdout, /coord-child-2 finished and nobody has read its result/, reverted.stdout);
});

test('default coordinator without --handover owns only the tasks it started: wait, Stop hook, result, close --all, and guarded commands', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('side-coord-scope');
  const session = 'claude-side-scope';
  const env = launcher(f, run, session);

  const own = await f.start(run, 'own', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(own);
  const ownNested = await f.newRun('from-own', taskEnv(run, 'own'));
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--why', 'Coordinates side work',
    '--brief', f.brief('side-scope-coord', { hold: true }),
  ], { env });
  await f.ready(coord);
  const coordEnv = coordinatorEnv(run, coord);
  const child = await f.start(run, 'child', { config: { hold: true }, flags: ['--read-only'], env: coordEnv });
  await f.ready(child);

  // Launcher's task finishes unread: coord's wait and Stop hook ignore it; launcher's Stop hook blocks on it.
  f.release(own);
  await f.finished(run, 'own');
  const coordQuiet = await f.json(['wait', run.id, '--timeout', '1s'], { code: 3, env: coordEnv });
  assert.deepEqual(coordQuiet.tasks.map((x) => x.id), ['child']);
  assert.equal(await stopHook(f, 'coord-session', coordEnv), null, 'coord Stop hook must not block on launcher task');
  const launcherStop = await stopHook(f, session);
  assert.match(launcherStop ?? '', new RegExp(`${run.id}/own finished`), launcherStop ?? '');
  assert.doesNotMatch(launcherStop ?? '', /\bchild\b/, launcherStop ?? '');

  // Reading launcher's task from coord does not close it; guarded commands on launcher's task or sibling run exit 4.
  await f.command(['result', run.id, 'own'], { env: coordEnv });
  assert.equal(readJson(f.taskFile(run, 'own')).closedAt ?? null, null, 'coord reading launcher task must not close it');
  await f.command(['accept', run.id, 'own', '--note', 'not mine'], { code: 4, env: coordEnv });
  await f.command(['close', run.id, 'own'], { code: 4, env: coordEnv });
  await f.command(['worktree', ownNested.id, 'nope', '--no-prep'], { code: 4, env: coordEnv });
  await f.command(['cleanup', run.id], { code: 4, env: coordEnv });

  // Coordinator's close --all closes only its own task and leaves launcher's task and itself open.
  const closed = await f.json(['close', run.id, '--all'], { env: coordEnv });
  assert.deepEqual(closed.closed, ['child']);
  assert.ok(readJson(f.taskFile(run, 'child')).closedAt);
  assert.equal(readJson(f.taskFile(run, 'own')).closedAt ?? null, null);
  assert.equal(readJson(f.taskFile(run, 'coord')).closedAt ?? null, null);

  f.release(coord);
  await f.finished(run, 'coord');
});

test('start --handover validates --coordinator, records handover on run.json, prints scope line, shows in status, and clears on takeover', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('handover-flag');
  const env = launcher(f, run, 'claude-handover-flag');

  // --handover without --coordinator is refused with exit 2.
  const refused = await f.command([
    'start', run.id, 'plain', '--agent', 'claude', '--tier', 'light', '--read-only', '--handover',
    '--why', 'Bad flag', '--brief', f.brief('plain'),
  ], { code: 2, env });
  assert.match(refused.stderr, /--handover applies to --coordinator only/, refused.stderr);

  const started = await f.command([
    'start', run.id, 'coord', '--coordinator', '--handover', '--why', 'Takes over the run',
    '--brief', f.brief('handover-coord', { hold: true }),
  ], { env });
  assert.match(started.stdout, /owns: whole run \(--handover\): every other task of this run reports to it while it runs/, started.stdout);
  const coord = readJson(f.taskFile(run, 'coord'));
  await f.ready(coord);
  assert.equal(coord.handover, true);
  assert.equal(readJson(path.join(run.dir, 'run.json')).handover?.task, 'coord');

  const statusText = (await f.command(['status', run.id], { env })).stdout;
  assert.match(statusText, /handed over to coordinator coord/, statusText);
  const statusJson = await f.json(['status', run.id], { env });
  assert.equal(statusJson.handover?.task, 'coord');
  assert.equal(statusJson.handover?.active, true);

  // Ending the coordinator makes handover inactive in status; resuming it makes it active again.
  f.release(coord);
  await f.finished(run, 'coord');
  const endedText = (await f.command(['status', run.id], { env })).stdout;
  assert.doesNotMatch(endedText, /handed over to coordinator coord/, endedText);
  const endedJson = await f.json(['status', run.id], { env });
  assert.equal(endedJson.handover?.active, false);

  const resumed = await f.json([
    'start', run.id, 'coord', '--brief', f.brief('handover-coord-2', { hold: true }),
  ], { env });
  await f.ready(resumed);
  assert.equal(resumed.handover, true);
  assert.equal((await f.json(['status', run.id], { env })).handover?.active, true);

  // takeover permanently clears handover on run.json.
  await f.json(['takeover', run.id, 'coord'], { env });
  assert.equal(readJson(path.join(run.dir, 'run.json')).handover, undefined);
  assert.equal((await f.json(['status', run.id], { env })).handover, undefined);
});

test('default coordinator can plan when no foreign plan exists, update its own plan, and dispatch; refuses replacing another owner\'s plan', async (t) => {
  const f = await fixture(t);

  // Part 1: no plan exists yet -> default coordinator can record a plan, update it, and dispatch.
  const run1 = await f.newRun('coord-plan-own');
  const env1 = launcher(f, run1, 'claude-plan-own');
  const coord1 = await f.json([
    'start', run1.id, 'coord', '--coordinator', '--why', 'Plans and dispatches its own tasks',
    '--brief', f.brief('coord-plan-own', { hold: true }),
  ], { env: env1 });
  await f.ready(coord1);
  const coord1Env = coordinatorEnv(run1, coord1);

  const planEntry = (id) => ({
    id, goal: `Check ${id}`, type: 'research', agent: 'claude', tier: 'light',
    why: 'Fixture planned task', readOnly: true, owns: [], brief: f.brief(id),
  });
  const planFile1 = path.join(f.root, 'coord-plan-1.json');
  writeJson(planFile1, { goal: 'Coord plan v1', tasks: [planEntry('p1')] });
  await f.command(['plan', run1.id, planFile1], { env: coord1Env });
  assert.deepEqual(readJson(path.join(run1.dir, 'run.json')).planBy, {
    agent: 'delegated-agent', run: run1.id, task: 'coord',
  });

  // Coordinator can replace its own plan and dispatch ready tasks (which record it as startedBy).
  const planFile2 = path.join(f.root, 'coord-plan-2.json');
  writeJson(planFile2, { goal: 'Coord plan v2', tasks: [planEntry('p1'), planEntry('p2')] });
  await f.command(['plan', run1.id, planFile2], { env: coord1Env });
  const dispatched1 = await f.json(['dispatch', run1.id], { env: coord1Env });
  assert.deepEqual(dispatched1.started.map((s) => s.id).sort(), ['p1', 'p2']);
  await f.finished(run1, 'p1');
  await f.finished(run1, 'p2');
  assert.deepEqual(readJson(f.taskFile(run1, 'p1')).startedBy, { run: run1.id, task: 'coord' });
  // Dispatched tasks report to the coordinator, not to the launcher's wait.
  await f.command(['wait', run1.id, '--timeout', '1s'], { code: 3, env: env1 });
  const coordWoke = await f.json(['wait', run1.id, '--timeout', '10s'], { code: 0, env: coord1Env });
  assert.deepEqual(coordWoke.tasks.map((x) => x.id).sort(), ['p1', 'p2']);
  f.release(coord1);
  await f.finished(run1, 'coord');

  // Part 2: launcher recorded a plan -> default coordinator cannot replace it, but can dispatch ready tasks.
  const run2 = await f.newRun('coord-plan-foreign');
  const env2 = launcher(f, run2, 'claude-plan-foreign');
  const foreignPlan = path.join(f.root, 'foreign-plan.json');
  writeJson(foreignPlan, { goal: 'Launcher plan', tasks: [planEntry('existing'), planEntry('next')] });
  await f.command(['plan', run2.id, foreignPlan], { env: env2 });
  const existing = await f.start(run2, 'existing', { config: { hold: true }, flags: ['--read-only'], env: env2 });
  await f.ready(existing);
  const coord2 = await f.json([
    'start', run2.id, 'coord', '--coordinator', '--unplanned', '--why', 'Dispatches beside existing task',
    '--brief', f.brief('coord-plan-foreign', { hold: true }),
  ], { env: env2 });
  await f.ready(coord2);
  const coord2Env = coordinatorEnv(run2, coord2);

  const attemptPlan = path.join(f.root, 'coord-override.json');
  writeJson(attemptPlan, { goal: 'Should be refused', tasks: [planEntry('existing')] });
  const refused = await f.command(['plan', run2.id, attemptPlan], { code: 4, env: coord2Env });
  assert.match(refused.stderr, /plan recorded by someone else/, refused.stderr);
  assert.equal(readJson(path.join(run2.dir, 'plan.json')).goal, 'Launcher plan');
  await f.command(['cleanup', run2.id], { code: 4, env: coord2Env });

  // Dispatching the remaining ready task works and attributes it to the coordinator.
  const dispatched2 = await f.json(['dispatch', run2.id], { env: coord2Env });
  assert.deepEqual(dispatched2.started.map((s) => s.id), ['next']);
  await f.finished(run2, 'next');
  assert.deepEqual(readJson(f.taskFile(run2, 'next')).startedBy, { run: run2.id, task: 'coord' });
  f.release(existing);
  f.release(coord2);
  await f.finished(run2, 'existing');
  await f.finished(run2, 'coord');
});

test('migration: a running coordinator with no handover marker keeps old whole-run scope until it ends, and new starts record explicit boolean handover', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-legacy-migration');
  const env = launcher(f, run, 'claude-legacy-migration');

  const builder = await f.start(run, 'builder', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(builder);
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--why', 'Legacy coordinator simulation',
    '--brief', f.brief('legacy-coord', { hold: true }),
  ], { env });
  await f.ready(coord);
  // Every new coordinator start explicitly records boolean handover (false here).
  assert.equal(readJson(f.taskFile(run, 'coord')).handover, false);

  // Strip the handover field to simulate a coordinator started before this change was installed.
  const coordFile = f.taskFile(run, 'coord');
  const { handover: _stripped, ...legacyRecord } = readJson(coordFile);
  writeJson(coordFile, legacyRecord);
  assert.equal('handover' in readJson(coordFile), false);

  // While running, the legacy coordinator keeps whole-run scope: ask, status, wait, and ownership.
  const asked = await f.json(['ask', 'Which schema?'], { env: taskEnv(run, 'builder') });
  assert.equal(asked.to, `agent:${run.id}/coord`);
  assert.match((await f.command(['status', run.id], { env })).stdout, /handed over to coordinator coord/);
  assert.equal((await f.json(['status', run.id], { env })).handover?.active, true);

  f.release(builder);
  await f.finished(run, 'builder');
  const quiet = await f.json(['wait', run.id, '--timeout', '1s'], { code: 3, env });
  assert.deepEqual(quiet.tasks.map((x) => x.id), ['coord']);
  const coordEnv = coordinatorEnv(run, coord);
  const coordWoke = await f.json(['wait', run.id, '--timeout', '10s'], { code: 0, env: coordEnv });
  assert.ok(coordWoke.tasks.some((x) => x.id === 'builder' && x.state === 'completed'));

  // Once the legacy coordinator ends, builder's unread result reverts to the launcher.
  f.release(coord);
  await f.finished(run, 'coord');
  const back = await f.json(['wait', run.id, '--timeout', '10s'], { code: 0, env });
  assert.ok(back.tasks.some((x) => x.id === 'builder' && x.state === 'completed'));
  await f.command(['result', run.id, 'builder'], { env });
  await f.command(['result', run.id, 'coord'], { env });

  // A manual start of that coordinator after it ended records explicit handover: false (new default).
  const restarted = await f.json([
    'start', run.id, 'coord', '--brief', f.brief('legacy-coord-2', { hold: true }),
  ], { env });
  await f.ready(restarted);
  assert.equal(readJson(coordFile).handover, false);
  const after = await f.start(run, 'after', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(after);
  assert.equal((await f.json(['ask', 'Who gets this?'], { env: taskEnv(run, 'after') })).to, 'orchestrator');
  f.release(after);
  f.release(restarted);
  await f.finished(run, 'after');
  await f.finished(run, 'coord');
});

test('a resumed default coordinator receives one-time finish notices for its own children that ended while it was stopped, and none for launcher tasks', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-resume-notices');
  const env = launcher(f, run, 'claude-resume-notices');

  const own = await f.start(run, 'own', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(own);
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--why', 'Resumes to collect its own child',
    '--brief', f.brief('resume-coord-1', { hold: true }),
  ], { env });
  await f.ready(coord);
  const coordEnv = coordinatorEnv(run, coord);
  const child = await f.start(run, 'child', { config: { hold: true }, flags: ['--read-only'], env: coordEnv });
  await f.ready(child);

  // Coordinator ends before either child or own finishes.
  f.release(coord);
  await f.finished(run, 'coord');
  f.release(child);
  f.release(own);
  await f.finished(run, 'child');
  await f.finished(run, 'own');
  await eventually(() => {
    const file = path.join(child.outDir, 'parent-notice.json');
    return fs.existsSync(file) ? readJson(file)?.skipped : null;
  }, 'child finish notice was not skipped while coordinator was ended', SLOW);
  assert.equal(inboxOf(run, 'coord').filter((m) => m.kind === 'finished').length, 0);

  // Resuming the coordinator delivers child's finish notice once, and leaves own's result alone.
  const coord2 = await f.json([
    'start', run.id, 'coord', '--brief', f.brief('resume-coord-2', { hold: true }),
  ], { env });
  await f.ready(coord2);
  const childNotices = inboxOf(run, 'coord').filter((m) => m.kind === 'finished' && m.about?.task === 'child');
  assert.equal(childNotices.length, 1, JSON.stringify(inboxOf(run, 'coord')));
  assert.equal(inboxOf(run, 'coord').filter((m) => m.about?.task === 'own').length, 0);
  f.release(coord2);
  await f.finished(run, 'coord');
});

test('a default coordinator waiting before starting any task waits instead of dying, and wakes on inbox messages', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-empty-wait');
  const env = launcher(f, run, 'claude-empty-wait');

  const own = await f.start(run, 'own', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(own);
  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--why', 'Waits before starting tasks',
    '--brief', f.brief('empty-wait-coord', { hold: true }),
  ], { env });
  await f.ready(coord);
  const coordEnv = coordinatorEnv(run, coord);

  // Even with launcher's own task running, coord's wait watches no tasks yet and times out (exit 3), not exit 1.
  const timedOut = await f.json(['wait', run.id, '--timeout', '300ms'], { code: 3, env: coordEnv });
  assert.equal(timedOut.finished, false);
  assert.deepEqual(timedOut.tasks, []);

  // An incoming message wakes the empty wait with exit 6.
  const msgWake = await f.waitAfterPoll([run.id, '--timeout', '20s', '--json'], async () => {
    await f.command(['send', run.id, 'coord', 'Start task alpha now.'], { env });
  }, { code: 6, env: coordEnv });
  const parsed = JSON.parse(msgWake.stdout);
  assert.match(parsed.message.text, /Start task alpha now\./);

  f.release(own);
  f.release(coord);
  await f.finished(run, 'own');
  await f.finished(run, 'coord');
});
