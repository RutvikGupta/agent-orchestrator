import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';

const cli = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));
const hook = fileURLToPath(new URL('../scripts/hooks/orch-stop.mjs', import.meta.url));
const SLOW = 20_000; // a watcher's check is a fresh Node process, slow on a loaded machine

// A coordinator started in a run whose launcher already runs tasks takes those tasks over: their
// questions, finish notices, notes and unread results go to the coordinator while it runs, and back
// to the launcher once it ends (references/coordinator.md, "Handing running tasks over").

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
  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--why', 'Takes over the running builders',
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
  // The coordinator's own wait on the run wakes for it.
  const woke = await f.json(['wait', run.id, '--timeout', '10s'], { env: coordinatorEnv(run, coord) });
  assert.ok(woke.tasks.some((x) => x.id === 'builder' && x.state === 'completed'), JSON.stringify(woke.tasks.map((x) => x.id)));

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
  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--why', 'Takes over the running builder',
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

test('a coordinator\'s park-until watcher acts with the coordinator\'s ownership', async (t) => {
  const f = await fixture(t);
  f.env.FAKE_RELAY_CONFIG = JSON.stringify({ finalMessage: 'Coordinator resumed.' });
  const parked = ['PARKED: waits for the review start', '```orch-result', '{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}', '```'].join('\n');
  const { run, coord } = await handedOver(f, 'handover-park', ['builder'], { finalMessage: parked });
  const coordEnv = coordinatorEnv(run, coord);
  // The wake condition starts a review task, as a coordinator does itself, and exits 0 once it did.
  const brief = f.brief('review-builder');
  await f.command(['park-until', '--why', 'the review start', '--', process.execPath, cli, 'start', run.id, 'review-builder',
    '--agent', 'claude', '--tier', 'light', '--read-only', '--why', 'Reviews the builder', '--brief', brief], { env: coordEnv });
  const file = path.join(coord.outDir, 'park-until.json');
  writeJson(file, { ...readJson(file), every: 1000 });
  f.release(coord);
  const review = await eventually(() => (fs.existsSync(f.taskFile(run, 'review-builder')) ? readJson(f.taskFile(run, 'review-builder')) : null),
    'the watcher\'s condition did not start the review (see park-condition.log)', SLOW).catch((error) => {
    const log = path.join(coord.outDir, 'park-condition.log');
    throw new Error(`${error.message}: ${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '(no condition log)'}`);
  });
  assert.deepEqual(review.startedBy, { run: run.id, task: 'coord' });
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

  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--unplanned', '--why', 'Takes over the planned job',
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
