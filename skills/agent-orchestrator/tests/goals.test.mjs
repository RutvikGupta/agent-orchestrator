import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock } from '../scripts/lib/command-group.mjs';
import { fixture, jsonl, readJson, writeJson } from './helpers.mjs';

// A run's goals: the checks that must be true at the end, and which of them are met (lib/goals.mjs).

const cli = fileURLToPath(new URL('../scripts/orch.mjs', import.meta.url));
const OWNER = { CLAUDE_CODE_SESSION_ID: 'owner', CODEX_THREAD_ID: 'owner' };
// The shell of the agent that `start` launched as task `id` of `run`.
const as = (run, id, extra = {}) => ({ AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: id, ...extra });
const CHECKS = ['The parser reads the example file', 'The tests pass', 'The guide is current'];

const entry = (id, extra = {}) => ({ id, serves: [1], goal: 'Read one part', agent: 'claude', tier: 'complex', why: 'One bounded look', scores: { scope: 1, knowledge: 1, ambiguity: 1 }, brief: `briefs/${id}.md`, owns: [], readOnly: true, check: 'read it', ...extra });
async function plan(f, run, acceptance, tasks = [entry('one')], { check, ...opts } = {}) {
  const file = path.join(f.root, 'plan-input.json');
  writeJson(file, { goal: 'Clean up the example parser', ...(acceptance ? { acceptance } : {}), tasks });
  return f.command(['plan', run.id, file, ...(check ? ['--check'] : []), '--json'], { env: OWNER, ...opts });
}
const goals = async (f, run) => (await f.json(['goal', run.id])).goals;
const states = async (f, run) => (await goals(f, run)).map((g) => `${g.n} ${g.state}`);

test('a plan starts the record with its checks, and each is met, opened, dropped or added by its number', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('goals', OWNER);
  await plan(f, run, CHECKS);
  assert.deepEqual(await states(f, run), ['1 open', '2 open', '3 open']);

  await f.command(['goal', run.id, '--met', '2', '--evidence', 'npm test: 12 passed'], { env: OWNER });
  await f.command(['goal', run.id, '--drop', '3', '--note', 'The guide moved elsewhere'], { env: OWNER });
  await f.command(['goal', run.id, '--add', 'The old parser is gone', '--add', 'No warning is left'], { env: OWNER });
  assert.deepEqual(await states(f, run), ['1 open', '2 met', '3 dropped', '4 open', '5 open']);
  const met = (await goals(f, run))[1];
  assert.equal(met.evidence, 'npm test: 12 passed');
  assert.equal(met.by.sessionId, 'owner');
  const text = (await f.command(['goal', run.id])).stdout;
  assert.match(text, /1 of 4 goals met, 1 dropped/);
  assert.match(text, /npm test: 12 passed/);
  assert.match(text, /The guide moved elsewhere/);

  // Taken back: the proof goes with it, and the reason stays.
  await f.command(['goal', run.id, '--open', '2', '--note', 'One test was skipped'], { env: OWNER });
  const back = (await goals(f, run))[1];
  assert.equal(back.state, 'open');
  assert.equal(back.evidence, undefined);
  assert.equal(back.note, 'One test was skipped');
});

test('a change without its proof or reason, or of a goal that is not there, is refused and changes nothing', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('refused', OWNER);
  await plan(f, run, CHECKS);
  await f.command(['goal', run.id, '--drop', '3', '--note', 'Not needed'], { env: OWNER });
  const file = path.join(run.dir, 'goals.json');
  const before = fs.readFileSync(file, 'utf8');
  const refused = async (flags, code, message) => {
    const { stderr } = await f.command(['goal', run.id, ...flags], { code, env: OWNER });
    assert.match(stderr, message);
    assert.equal(fs.readFileSync(file, 'utf8'), before, flags.join(' '));
  };
  await refused(['--met', '1'], 2, /--met needs --evidence/);
  await refused(['--met', '1', '--evidence', '  '], 2, /--met needs --evidence/);
  await refused(['--open', '1'], 2, /--open needs --note/);
  await refused(['--drop', '1'], 2, /--drop needs --note/);
  await refused(['--met', '1', '--note', 'x'], 2, /--note goes with/);
  await refused(['--met', 'one', '--evidence', 'x'], 2, /number of a goal/);
  await refused(['--met', '9', '--evidence', 'x'], 1, /no goal 9; its goals are 1, 2, 3/);
  await refused(['--met', '3', '--evidence', 'x'], 1, /goal 3 was dropped/);
  await refused(['--met', '1', '--evidence', 'x', '--add', 'y'], 2, /one of --met/);
  await refused(['--add', CHECKS[0]], 1, /goal 1 already says that/);
  await refused(['--add', ' '], 2, /--add needs the check/);
});

test('a plan recorded again keeps what is known about a check whose text did not change', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('again', OWNER);
  await plan(f, run, CHECKS);
  await f.command(['goal', run.id, '--met', '2', '--evidence', 'npm test: 12 passed'], { env: OWNER });
  await f.command(['goal', run.id, '--add', 'The old parser is gone'], { env: OWNER });

  // `--check` records nothing.
  const before = fs.readFileSync(path.join(run.dir, 'goals.json'), 'utf8');
  await plan(f, run, ['Something else'], undefined, { check: true });
  assert.equal(fs.readFileSync(path.join(run.dir, 'goals.json'), 'utf8'), before);

  // Reordered, the first reworded: the met one keeps its number and proof, the reworded one is new,
  // the one no longer listed is dropped, and the one added by hand stays.
  await plan(f, run, [CHECKS[1], 'The parser reads both example files', CHECKS[2]]);
  assert.deepEqual(await states(f, run), ['1 dropped', '2 met', '3 open', '4 open', '5 open']);
  assert.equal((await goals(f, run))[1].evidence, 'npm test: 12 passed');
  // Listed again, it is open again under its old number. A plan without checks changes nothing.
  await plan(f, run, CHECKS);
  assert.deepEqual(await states(f, run), ['1 open', '2 met', '3 open', '4 open', '5 dropped']);
  await plan(f, run, null);
  assert.deepEqual(await states(f, run), ['1 open', '2 met', '3 open', '4 open', '5 dropped']);
});

test('goals recorded at once by several commands all count', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('at-once', OWNER);
  await plan(f, run, CHECKS);
  await Promise.all([1, 2, 3].map((n) => f.command(['goal', run.id, '--met', String(n), '--evidence', `proof ${n}`], { env: OWNER })));
  assert.deepEqual((await goals(f, run)).map((g) => g.evidence), ['proof 1', 'proof 2', 'proof 3']);
});

test('a plan and its goals change together: while another command changes the goals, a plan replaces neither', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('together', OWNER);
  await plan(f, run, CHECKS);
  await f.command(['goal', run.id, '--met', '2', '--evidence', 'npm test: 12 passed'], { env: OWNER });
  const files = () => ['plan.json', 'goals.json'].map((name) => fs.readFileSync(path.join(run.dir, name), 'utf8'));
  const before = files();
  const next = path.join(f.root, 'next-plan.json');
  writeJson(next, { goal: 'Clean up the example parser', acceptance: ['Something else'], tasks: [entry('two')] });
  let result;
  withFileLock(path.join(run.dir, 'goals.json'), () => {
    result = spawnSync(process.execPath, [cli, 'plan', run.id, next], { cwd: f.repo, env: { ...f.env, ...OWNER }, encoding: 'utf8' });
  });
  assert.deepEqual(files(), before);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /another command is changing the goals or the plan/);
});

test('a worker records no goals, not even in a run it started', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('parent');
  const env = f.launchingSession(run, 'owner');
  await f.ready(await f.start(run, 'worker', { config: { hold: true }, flags: ['--read-only'], env }));
  const its = as(run, 'worker');
  const nested = await f.newRun('nested', its);
  const refused = await f.command(['goal', nested.id, '--add', 'All is well'], { code: 4, env: its });
  assert.match(refused.stderr, /only a main session or a running lead records goals/);
  // It may still plan its run: the checks stay the plan's own, and no goals are recorded.
  const planned = JSON.parse((await plan(f, nested, CHECKS, [entry('one', { serves: [2] })], { env: its })).stdout);
  assert.equal(planned.recorded, true);
  assert.equal(fs.existsSync(path.join(nested.dir, 'goals.json')), false);
  await f.command(['goal', nested.id, '--met', '1', '--evidence', 'I say so'], { code: 4, env: its });
  assert.equal((await f.json(['goal', nested.id], { env: its })).recorded, false);
});

test('only the owner of the run records goals: a worker and another session are refused, a lead records its own', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('owned');
  const env = f.launchingSession(run, 'owner');
  await plan(f, run, CHECKS);
  const worker = await f.start(run, 'worker', { config: { hold: true }, flags: ['--unplanned', '--read-only'], env });
  await f.ready(worker);
  const met = ['goal', run.id, '--met', '1', '--evidence', 'I say so'];
  await f.command(met, { code: 4, env: as(run, 'worker') });
  await f.command(met, { code: 4, env: { CLAUDE_CODE_SESSION_ID: 'other', CODEX_THREAD_ID: 'other' } });
  assert.deepEqual(await states(f, run), ['1 open', '2 open', '3 open']);
  // Anyone may read them.
  assert.equal((await f.json(['goal', run.id], { env: as(run, 'worker') })).goals.length, 3);

  // A lead without `--handover` leaves the goals of a plan it did not record to who recorded it. In a
  // run with neither plan nor goals it records its own.
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', 'owner.jsonl'), [{ type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'msg-owner', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'working' }] } }]);
  const lead = async (where, id, flags = []) => {
    const task = await f.json(['start', where.id, id, '--coordinator', '--agent', 'claude', '--why', 'Leads the work', '--brief', f.brief(id, { hold: true }), ...flags], { env });
    await f.ready(task);
    return as(where, id, { AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: String(task.attempt) });
  };
  const refused = await f.command(met, { code: 4, env: await lead(run, 'lead', ['--unplanned']) });
  assert.match(refused.stderr, /refusing to run `goal`.*recorded by someone else/);
  const bare = await f.newRun('bare');
  f.launchingSession(bare, 'owner');
  const its = await lead(bare, 'lead');
  await f.command(['goal', bare.id, '--add', 'The lead\'s own check'], { env: its });
  await f.command(['goal', bare.id, '--met', '1', '--evidence', 'seen'], { env: its });
  assert.deepEqual(await states(f, bare), ['1 met']);
  // The session that owns the run may always record them.
  await f.command(['goal', bare.id, '--add', 'The session\'s check'], { env });
  assert.deepEqual(await states(f, bare), ['1 met', '2 open']);

  // A lead that records the first plan of a run does not take over the goals its session recorded there.
  const kept = await f.newRun('kept');
  f.launchingSession(kept, 'owner');
  await f.command(['goal', kept.id, '--add', 'The page loads'], { env });
  await f.command(['goal', kept.id, '--met', '1', '--evidence', 'seen'], { env });
  const before = fs.readFileSync(path.join(kept.dir, 'goals.json'), 'utf8');
  const planner = await lead(kept, 'lead');
  await plan(f, kept, CHECKS, [entry('one', { serves: [1] })], { env: planner });
  assert.equal(readJson(path.join(kept.dir, 'plan.json')).tasks[0].id, 'one');
  const drop = await f.command(['goal', kept.id, '--drop', '1', '--note', 'Not needed'], { code: 4, env: planner });
  assert.match(drop.stderr, /goals recorded by someone else already exist/);
  assert.equal(fs.readFileSync(path.join(kept.dir, 'goals.json'), 'utf8'), before);
});

test('a run without a plan can have goals, and a run planned before goals were recorded keeps its checks', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('unplanned', OWNER);
  assert.match((await f.command(['goal', run.id])).stdout, /has no goals; add one with/);
  await f.command(['goal', run.id, '--add', 'The page loads'], { env: OWNER });
  assert.deepEqual(await states(f, run), ['1 open']);

  const old = await f.newRun('old', OWNER);
  await plan(f, old, CHECKS);
  fs.rmSync(path.join(old.dir, 'goals.json'));
  const listed = await f.json(['goal', old.id]);
  assert.equal(listed.recorded, false);
  assert.deepEqual(listed.goals.map((g) => g.text), CHECKS);
  await f.command(['goal', old.id, '--met', '1', '--evidence', 'seen'], { env: OWNER });
  assert.deepEqual(await states(f, old), ['1 met', '2 open', '3 open']);
});

test('`serves` names goals of the run, in a plan and on start', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('serves');
  const env = f.launchingSession(run, 'owner');
  const bad = await plan(f, run, CHECKS, [entry('one', { serves: [4] })], { code: 1 });
  assert.match(bad.stdout + bad.stderr, /serves goal 4, but the run's goals are 1, 2, 3/);
  // Left out, no block of the bar would move: refused when there are several goals, clear when there is one.
  const none = await plan(f, run, CHECKS, [entry('one', { serves: undefined })], { code: 1 });
  assert.match(none.stdout + none.stderr, /task one: serves is missing: name the goals it works on, such as "serves": \[1\] \(1: The parser reads the example file; 2: The tests pass; 3: /);
  assert.match((await plan(f, run, CHECKS, [entry('one', { serves: [] })], { code: 1 })).stderr, /task one: serves is missing/);
  await plan(f, await f.newRun('one-goal', OWNER), CHECKS.slice(0, 1), [entry('one', { serves: undefined })]);
  const word = await plan(f, run, CHECKS, [entry('one', { serves: 'all' })], { code: 1 });
  assert.match(word.stdout + word.stderr, /serves must be a list of goal numbers/);
  assert.equal(fs.existsSync(path.join(run.dir, 'goals.json')), false, 'a refused plan records no goals');
  await plan(f, run, CHECKS, [entry('one', { serves: [1, 3] })]);

  const brief = f.brief('extra', {});
  const start = (serves) => ['start', run.id, 'extra', '--agent', 'claude', '--tier', 'complex', '--why', 'One more', '--brief', brief, '--unplanned', '--read-only', '--serves', serves];
  assert.match((await f.command(start('7'), { code: 2, env })).stderr, /serves goal 7/);
  assert.match((await f.command(start('1,'), { code: 2, env })).stderr, /list of goal numbers/);
  await f.command(start('2, 3'), { env });
  await f.finished(run, 'extra');
  assert.deepEqual(readJson(f.taskFile(run, 'extra')).serves, [2, 3]);
});

test('once the last agent is done, `status`, `wait` and `close --all` name the open goals to the owner', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('left');
  const env = f.launchingSession(run, 'owner');
  await f.command(['goal', run.id, '--add', 'The page loads', '--add', 'The tests pass'], { env });
  await f.command(['goal', run.id, '--met', '1', '--evidence', 'seen'], { env });
  const line = /no agent works any more, and a goal is open: 2\. The tests pass\..* goal \S+ --met N --evidence/;
  const status = async (as) => (await f.command(['status', run.id], { env: as })).stdout;
  assert.doesNotMatch(await status(env), line, 'no agent has started yet');
  const task = await f.start(run, 'reader', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(task);
  assert.doesNotMatch(await status(env), line, 'an agent still works');
  f.release(task);
  await f.finished(run, 'reader');
  assert.match(await status(env), line);
  assert.doesNotMatch(await status({ CLAUDE_CODE_SESSION_ID: 'other', CODEX_THREAD_ID: 'other' }), line);
  assert.match((await f.command(['wait', run.id, '--timeout', '10s'], { env })).stdout, line);
  assert.deepEqual((await f.json(['close', run.id, '--all'], { env })).goalsOpen.map((g) => g.n), [2]);
  await f.command(['goal', run.id, '--met', '2', '--evidence', 'npm test'], { env });
  assert.doesNotMatch(await status(env), /no agent works any more/);
  assert.equal((await f.json(['status', run.id], { env })).goalsOpen, undefined);
});

test('a run without goals names the open ones of a run that its lead started, once nobody works in either', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('top');
  const env = f.launchingSession(run, 'owner');
  await f.start(run, 'lead', { flags: ['--read-only'], env });
  await f.finished(run, 'lead');
  const nested = await f.newRun('nested', as(run, 'lead'));
  await f.command(['goal', nested.id, '--add', 'The tests pass'], { env });
  const task = await f.start(nested, 'reader', { config: { hold: true }, flags: ['--read-only'], env });
  await f.ready(task);
  const file = f.taskFile(run, 'lead');
  const status = async () => (await f.json(['status', run.id], { env })).goalsOpen?.map((g) => [g.run, g.n]);
  assert.equal(await status(), undefined, 'the run of a worker counts nowhere else');
  writeJson(file, { ...readJson(file), coordinator: true, handover: false });
  assert.equal(await status(), undefined, 'an agent still works in the inner run');
  f.release(task);
  await f.finished(nested, 'reader');
  assert.deepEqual(await status(), [[nested.id, 1]]);
  for (const command of [['status', run.id], ['wait', run.id, '--timeout', '10s'], ['close', run.id, '--all']]) {
    const { stdout } = await f.command(command, { env });
    assert.ok(/a goal is open: 1\. The tests pass/.test(stdout) && stdout.includes(` goal ${nested.id} --met N`), stdout);
  }
});
