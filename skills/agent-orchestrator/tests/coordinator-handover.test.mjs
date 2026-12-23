import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';

const cli = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../scripts/hooks/orch-stop.mjs', import.meta.url));
const finishWatcher = fileURLToPath(new URL('../scripts/lib/finish-notice.mjs', import.meta.url));
const SLOW = 20_000; // a watcher's check is a fresh Node process, slow on a loaded machine

// A coordinator started with `--handover` in a run whose launcher already runs tasks takes those
// tasks over: their questions, finish notices, notes and unread results go to the coordinator while
// it runs, and back to the launcher once it ends (references/coordinator.md, "Handing running tasks over").

// A run launched by a fake main Claude session whose transcript names a model, as `start
// --coordinator` needs; returns that session's environment.
function launcher(f, run, sessionId) {
  const env = f.launchingSession(run, sessionId, 'claude');
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', `${sessionId}.jsonl`), [{
    type: 'assistant', timestamp: new Date().toISOString(),
    message: { id: `msg-${sessionId}`, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'working' }] },
  }]);
  return env;
}

// The environment of a task's own agent, and of a coordinator's, as `start` gives them.
const taskEnv = (run, id) => ({ AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: id });
const coordinatorEnv = (run, coord) => ({ ...taskEnv(run, coord.id), AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: String(coord.attempt) });

const inboxOf = (run, id) => {
  const file = path.join(run.dir, 'tasks', id, 'inbox.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};

// A run whose launcher started `builders` (held, each writing in its own folder, as in its own
// worktree), then a coordinator (held) in the same run.
async function handedOver(f, name, builders = ['builder'], coordConfig = {}) {
  const run = await f.newRun(name);
  const env = launcher(f, run, `claude-${name}`);
  const tasks = {};
  for (const id of builders) {
    const cd = path.join(f.root, `checkout-${id}`);
    fs.mkdirSync(cd, { recursive: true });
    tasks[id] = await f.start(run, id, { config: { hold: true }, flags: ['--cd', cd], env });
    await f.ready(tasks[id]);
  }
  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--handover', '--why', 'Takes over the running builders',
    '--brief', f.brief(`${name}-coord`, { hold: true, finalMessage: 'Coordinator hand-back.', ...coordConfig })], { env });
  await f.ready(coord);
  return { run, env, coord, tasks };
}

test('a question from a task started before the coordinator goes to the running coordinator', async (t) => {
  const f = await fixture(t);
  const { run } = await handedOver(f, 'handover-ask');

  const asked = await f.json(['ask', 'Which schema should the migration use?', '--options', 'a|b', '--recommend', 'a'], { env: taskEnv(run, 'builder') });
  assert.equal(asked.to, `agent:${run.id}/coord`, 'the question went to the launcher, not to the running coordinator');
  const question = inboxOf(run, 'coord').find((m) => m.kind === 'question' && m.about?.task === 'builder');
  assert.ok(question, 'the coordinator has no question in its inbox');
  assert.match(question.text, /Which schema should the migration use\?/);
});

// The launcher's Stop hook, run as Claude Code runs it: the reason it blocked with, or null.
function stopHook(f, sessionId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook], { cwd: f.repo, env: f.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    child.on('error', reject);
    child.on('close', () => resolve(stdout ? JSON.parse(stdout).reason : null));
    child.stdin.end(JSON.stringify({ session_id: sessionId, stop_hook_active: false, transcript_path: '/dev/null', cwd: '/' }));
  });
}

test('a handed-over task\'s finish notice goes to the coordinator, and the launcher hears only of the coordinator until it ends', async (t) => {
  const f = await fixture(t);
  const { run, env, coord, tasks } = await handedOver(f, 'handover-finish', ['builder', 'asker']);
  const session = 'claude-handover-finish';
  assert.equal((await f.json(['ask', 'Which index name?'], { env: taskEnv(run, 'asker') })).to, `agent:${run.id}/coord`);

  f.release(tasks.builder);
  await f.finished(run, 'builder');
  await eventually(() => inboxOf(run, 'coord').find((m) => m.kind === 'finished' && m.about?.task === 'builder'),
    'the builder\'s finish notice did not reach the coordinator');

  // The launcher's Stop hook says nothing of the builder: only that the coordinator runs with no wait.
  const reason = await stopHook(f, session);
  assert.ok(reason, 'the coordinator runs and no wait is live');
  assert.doesNotMatch(reason, /builder/, reason);
  assert.match(reason, /has coord running/, reason);
  // Its wait on the run watches the coordinator alone, and does not wake for the builder's result.
  const quiet = JSON.parse((await f.command(['wait', run.id, '--timeout', '1s', '--json'], { code: 3, env })).stdout);
  assert.deepEqual(quiet.tasks.map((x) => x.id), ['coord']);
  // The coordinator's own wait on the run wakes for it, and for the question the asker left it open.
  const woke = JSON.parse((await f.command(['wait', run.id, '--timeout', '10s', '--json'], { code: 5, env: coordinatorEnv(run, coord) })).stdout);
  assert.ok(woke.tasks.some((x) => x.id === 'builder' && x.state === 'completed'), JSON.stringify(woke.tasks.map((x) => x.id)));
  assert.deepEqual(woke.questions.map((q) => q.task), ['asker']);

  // Once the coordinator ends, the builder's unread result and the question it left open are the
  // launcher's again, at once.
  f.release(coord);
  await f.finished(run, 'coord');
  const back = JSON.parse((await f.command(['wait', run.id, '--timeout', '10s', '--json'], { code: 5, env })).stdout);
  assert.deepEqual(back.tasks.map((x) => x.id).sort(), ['asker', 'builder', 'coord']);
  assert.deepEqual(back.questions.map((q) => q.task), ['asker']);
  const after = await stopHook(f, session);
  assert.match(after, new RegExp(`${run.id}/builder finished`), after);
  assert.match(after, new RegExp(`${run.id}/coord finished`), after);
  assert.match(after, new RegExp(`${run.id}/asker asked a question`), after);
});

test('a note and a later task\'s question go to the running coordinator; after takeover they go to the launcher again', async (t) => {
  const f = await fixture(t);
  const { run, env } = await handedOver(f, 'handover-tell');

  const told = await f.json(['tell', 'The schema is in place.'], { env: taskEnv(run, 'builder') });
  assert.equal(told.to, `agent:${run.id}/coord`);
  assert.ok(inboxOf(run, 'coord').some((m) => m.kind === 'note' && m.about?.task === 'builder'));

  // A task the launcher starts while the coordinator runs reports to the coordinator too.
  const cd = path.join(f.root, 'checkout-late');
  fs.mkdirSync(cd, { recursive: true });
  const late = await f.start(run, 'late', { config: { hold: true }, flags: ['--cd', cd], env });
  await f.ready(late);
  const asked = await f.json(['ask', 'Shall I add the index?'], { env: taskEnv(run, 'late') });
  assert.equal(asked.to, `agent:${run.id}/coord`);

  // The launcher takes the job back: the questions come to it again, and its wait wakes for them.
  await f.json(['takeover', run.id, 'coord'], { env });
  const again = await f.json(['ask', 'Still there?'], { env: taskEnv(run, 'builder') });
  assert.equal(again.to, 'orchestrator');
  const woke = JSON.parse((await f.command(['wait', run.id, '--timeout', '10s', '--json'], { code: 5, env })).stdout);
  assert.deepEqual(woke.questions.map((q) => q.task).sort(), ['builder', 'late']);
});

test('a question the launcher was asked before the coordinator started is the coordinator\'s while it runs', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('handover-open');
  const env = launcher(f, run, 'claude-handover-open');
  const cd = path.join(f.root, 'checkout-builder');
  fs.mkdirSync(cd, { recursive: true });
  const builder = await f.start(run, 'builder', { config: { hold: true }, flags: ['--cd', cd], env });
  await f.ready(builder);
  assert.equal((await f.json(['ask', 'Which table name?'], { env: taskEnv(run, 'builder') })).to, 'orchestrator');
  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--handover', '--why', 'Takes over the running builder',
    '--brief', f.brief('handover-open-coord', { hold: true })], { env });
  await f.ready(coord);

  // The launcher's wait no longer wakes for it; the coordinator's does, until it answers.
  await f.command(['wait', run.id, '--timeout', '1s'], { code: 3, env });
  const coordEnv = coordinatorEnv(run, coord);
  const woke = JSON.parse((await f.command(['wait', run.id, '--timeout', '10s', '--json'], { code: 5, env: coordEnv })).stdout);
  assert.deepEqual(woke.questions.map((q) => q.task), ['builder']);
  await f.command(['send', run.id, 'builder', 'Use facility_accounts.'], { env: coordEnv });
  await f.command(['wait', run.id, '--timeout', '1s'], { code: 3, env: coordEnv });
});

const parkedMessage = ['PARKED: waits for its wake condition', '```orch-result', '{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}', '```'].join('\n');
const readMaybe = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

test('a coordinator\'s wake condition only tests: a command in it that changes the run is refused and told so', async (t) => {
  const f = await fixture(t);
  const { run, coord } = await handedOver(f, 'handover-park', ['builder'], { finalMessage: parkedMessage });
  await f.command(['park-until', '--why', 'the review start', '--', process.execPath, cli, 'start', run.id, 'review-builder',
    '--agent', 'claude', '--tier', 'light', '--read-only', '--why', 'Reviews the builder', '--brief', f.brief('review-builder')], { env: coordinatorEnv(run, coord) });
  f.release(coord);
  await eventually(() => readMaybe(path.join(coord.outDir, 'park-check.json'))?.condition?.ranAt, 'the wake condition did not run', SLOW);
  const log = fs.readFileSync(path.join(coord.outDir, 'park-condition.log'), 'utf8');
  assert.match(log, /refusing to .*belongs to/s, log);
  assert.match(log, /wake condition only tests/, log);
  assert.equal(fs.existsSync(f.taskFile(run, 'review-builder')), false);
});

test('a coordinator starts beside running tasks of the plan without --force; a second running coordinator is refused', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('handover-plan');
  const env = launcher(f, run, 'claude-handover-plan');
  const entry = (id) => ({ id, goal: `Build ${id}`, type: 'implement', owns: [`src/${id}`], dependsOn: [],
    agent: 'claude', tier: 'complex', why: 'Fixture plan', checkpoint: 'Fixture checkpoint', brief: f.brief(id, { hold: true }) });
  const planFile = path.join(f.root, 'plan-input.json');
  writeJson(planFile, { goal: 'Build two parts', tasks: [entry('first'), entry('second')] });
  await f.command(['plan', run.id, planFile], { env });
  const cd = path.join(f.root, 'checkout-first');
  fs.mkdirSync(cd, { recursive: true });
  const first = await f.start(run, 'first', { config: { hold: true }, flags: ['--cd', cd], env });
  await f.ready(first);

  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--handover', '--unplanned', '--why', 'Takes over the planned job',
    '--brief', f.brief('handover-plan-coord', { hold: true })], { env });
  await f.ready(coord);
  // The coordinator holds no owned path: the next planned task starts beside it.
  const cd2 = path.join(f.root, 'checkout-second');
  fs.mkdirSync(cd2, { recursive: true });
  const second = await f.start(run, 'second', { config: { hold: true }, flags: ['--cd', cd2], env: coordinatorEnv(run, coord) });
  await f.ready(second);
  // A second coordinator in the same run is refused, even with --force.
  for (const force of [[], ['--force']]) {
    const refused = await f.command(['start', run.id, 'coord2', '--coordinator', '--unplanned', ...force, '--why', 'A second coordinator',
      '--brief', f.brief('handover-plan-coord2')], { code: 1, env });
    assert.match(refused.stderr, /coordinator coord already runs in run/, refused.stderr);
  }
});

test('dispatch starts planned write tasks beside the coordinator that runs it', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('handover-dispatch');
  const env = launcher(f, run, 'claude-handover-dispatch');
  const planFile = path.join(f.root, 'plan-input.json');
  writeJson(planFile, { goal: 'Build two parts', tasks: ['first', 'second'].map((id) => ({ id, goal: `Build ${id}`, type: 'implement', owns: [`src/${id}`],
    dependsOn: [], agent: 'claude', tier: 'complex', why: 'Fixture plan', checkpoint: 'Fixture checkpoint', brief: f.brief(id) })) });
  await f.command(['plan', run.id, planFile], { env });
  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--handover', '--unplanned', '--why', 'Runs the planned job',
    '--brief', f.brief('handover-dispatch-coord', { hold: true })], { env });
  await f.ready(coord);
  const wave = await f.json(['dispatch', run.id], { env: coordinatorEnv(run, coord) });
  assert.deepEqual([wave.started.map((x) => x.id), wave.waitingForConflict], [['first', 'second'], []]);
  for (const id of ['first', 'second']) await f.finished(run, id);
});

// The hand-over covers the coordinator's own run. In another run, a task reports to whoever started
// it, as before a coordinator could take a run over.
test('in another run, a task the coordinator started reports to it, and to nobody else once it has ended', async (t) => {
  const f = await fixture(t);
  const { run, coord } = await handedOver(f, 'handover-nested');
  const coordEnv = coordinatorEnv(run, coord);
  // One run the coordinator created, and one a builder created; the coordinator starts a job in each.
  const runs = [await f.newRun('handover-inner', coordEnv), await f.newRun('handover-below', taskEnv(run, 'builder'))];
  for (const nested of runs) {
    await f.ready(await f.start(nested, 'job', { config: { hold: true }, flags: ['--read-only'], env: coordEnv }));
    assert.equal((await f.json(['ask', 'Who reads this?'], { env: taskEnv(nested, 'job') })).to, `agent:${run.id}/coord`);
  }
  // Its wait on such a run wakes for the question it was asked there, though its notice was read.
  await f.command(['inbox', run.id, 'coord', '--ack'], { env: coordEnv });
  const woke = JSON.parse((await f.command(['wait', runs[1].id, '--timeout', '1s', '--json'], { code: 5, env: coordEnv })).stdout);
  assert.deepEqual(woke.questions.map((q) => q.task), ['job']);

  f.release(coord);
  await f.finished(run, 'coord');
  for (const nested of runs) {
    // The ended coordinator reads nothing: the question falls back to the user, and the note is refused.
    assert.equal((await f.json(['ask', 'Which table?'], { env: taskEnv(nested, 'job') })).to, 'user');
    await f.command(['tell', 'The table is in place.'], { code: 1, env: taskEnv(nested, 'job') });
  }
});

// A Stop hook run inside a task: the coordinator's own session.
function taskStopHook(f, sessionId, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook], { cwd: f.repo, env: { ...f.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    child.on('error', reject);
    child.on('close', () => resolve(stdout ? JSON.parse(stdout).reason : null));
    child.stdin.end(JSON.stringify({ session_id: sessionId, stop_hook_active: false, transcript_path: '/dev/null', cwd: '/' }));
  });
}

test('a result left unread before the coordinator started reaches it once, and its Stop hook holds it until it reads it', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('handover-unread');
  const env = launcher(f, run, 'claude-handover-unread');
  const cd = path.join(f.root, 'checkout-builder');
  fs.mkdirSync(cd, { recursive: true });
  const builder = await f.start(run, 'builder', { config: { hold: true }, flags: ['--cd', cd], env });
  await f.ready(builder);
  f.release(builder);
  await f.finished(run, 'builder');

  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--handover', '--why', 'Takes over the finished builder',
    '--brief', f.brief('handover-unread-coord', { hold: true })], { env });
  await f.ready(coord);
  const notices = () => inboxOf(run, 'coord').filter((m) => m.kind === 'finished' && m.about?.task === 'builder');
  assert.equal(notices().length, 1, JSON.stringify(inboxOf(run, 'coord')));
  // The builder's own finish watcher, running only now, sends no second notice for that attempt.
  const late = spawnSync(process.execPath, [finishWatcher, run.dir, 'builder', '1', String(builder.pid)], { env: f.env, encoding: 'utf8' });
  assert.equal(late.status, 0, late.stderr);
  assert.equal(notices().length, 1, JSON.stringify(notices()));

  const coordEnv = coordinatorEnv(run, coord);
  const blocked = await taskStopHook(f, 'claude-handover-unread-coord', coordEnv);
  assert.match(blocked ?? '(allowed)', new RegExp(`${run.id}/builder finished`));
  await f.command(['result', run.id, 'builder'], { env: coordEnv });
  assert.equal(await taskStopHook(f, 'claude-handover-unread-coord', coordEnv), null);
  // A task that is not a coordinator keeps no Stop check.
  assert.equal(await taskStopHook(f, 'claude-handover-unread-builder', taskEnv(run, 'builder')), null);
});

test('a result the launcher\'s wait announced but nobody read still reaches the coordinator', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('handover-announced');
  const env = launcher(f, run, 'claude-handover-announced');
  const cd = path.join(f.root, 'checkout-builder');
  fs.mkdirSync(cd, { recursive: true });
  const report = 'Built.\n```orch-result\n{"outcome":"done","decisions":[]}\n```';
  const builder = await f.start(run, 'builder', { config: { hold: true, reportWhileHeld: true, finalMessage: report }, flags: ['--cd', cd], env });
  await f.ready(builder);
  // The launcher's wait announces the report while the relay still runs; nobody reads it.
  const announced = await f.command(['wait', run.id, '--timeout', '10s'], { env });
  assert.match(announced.stdout, /builder reported/, announced.stdout);
  f.release(builder);
  await f.finished(run, 'builder');

  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--handover', '--why', 'Takes over the reported builder',
    '--brief', f.brief('handover-announced-coord', { hold: true })], { env });
  await f.ready(coord);
  const notices = inboxOf(run, 'coord').filter((m) => m.kind === 'finished' && m.about?.task === 'builder');
  assert.equal(notices.length, 1, JSON.stringify(inboxOf(run, 'coord')));
});

test('the coordinator\'s wait wakes for a question it was asked before the wait, until it answers', async (t) => {
  const f = await fixture(t);
  const { run, coord } = await handedOver(f, 'handover-asked');
  const coordEnv = coordinatorEnv(run, coord);
  assert.equal((await f.json(['ask', 'Which column type?'], { env: taskEnv(run, 'builder') })).to, `agent:${run.id}/coord`);
  // Its notice was read already, as the inbox hook delivers it.
  await f.command(['inbox', run.id, 'coord', '--ack'], { env: coordEnv });
  const woke = JSON.parse((await f.command(['wait', run.id, '--timeout', '1s', '--json'], { code: 5, env: coordEnv })).stdout);
  assert.deepEqual(woke.questions.map((q) => q.task), ['builder']);
  await f.command(['send', run.id, 'builder', 'Use text.'], { env: coordEnv });
  await f.command(['wait', run.id, '--timeout', '1s'], { code: 3, env: coordEnv });
});

// A CLI process that runs on in the background, as admission.test.mjs starts one.
function child(t, f, args, env = {}) {
  const proc = spawn(process.execPath, [cli, ...args], { cwd: f.repo, env: { ...f.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (s) => { stdout += s; });
  proc.stderr.on('data', (s) => { stderr += s; });
  const done = new Promise((resolve, reject) => { proc.on('error', reject); proc.on('close', (code) => resolve({ code, stdout, stderr })); });
  t.after(async () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); await done; });
  return { done, output: () => stdout + stderr };
}

test('two coordinators queued for the machine cannot both start in one run', async (t) => {
  const f = await fixture(t);
  f.env.AGENT_ORCH_MAX_TOTAL = '2';
  const run = await f.newRun('handover-race');
  const env = launcher(f, run, 'claude-handover-race');
  const builders = [];
  for (const id of ['b1', 'b2']) {
    const cd = path.join(f.root, `checkout-${id}`);
    fs.mkdirSync(cd, { recursive: true });
    builders.push(await f.start(run, id, { config: { hold: true }, flags: ['--cd', cd], env }));
    await f.ready(builders.at(-1));
  }
  // Both pass the first check while no coordinator runs, and wait for a place on the machine.
  // --force lets both write in the main checkout: only the one-coordinator rule tells them apart.
  const queued = ['one', 'two'].map((id) => child(t, f, ['start', run.id, `coord-${id}`, '--coordinator', '--force', '--why', 'A queued coordinator',
    '--wait', '60s', '--json', '--brief', f.brief(`handover-race-${id}`, { hold: true })], env));
  await eventually(() => queued.every((q) => /waiting:/.test(q.output())), 'the coordinators did not wait for the machine', SLOW);
  for (const b of builders) f.release(b);
  const results = await Promise.all(queued.map((q) => q.done));
  assert.deepEqual(results.map((r) => r.code).sort(), [0, 1], results.map((r) => r.stdout + r.stderr).join('\n---\n'));
  assert.match(results.find((r) => r.code === 1).stderr, /already runs in run/);
});
