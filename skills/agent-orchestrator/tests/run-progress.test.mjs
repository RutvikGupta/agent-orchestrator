import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { usualTimes, workedMs } from '../scripts/lib/usual-times.mjs';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';

const app = fs.readFileSync(new URL('../scripts/dashboard/app.js', import.meta.url), 'utf8');
const asTask = (run, task) => ({ AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: task, AGENT_ORCH_DEPTH: '1' });

// A run that a live session launched, so that its agents' items wait for that session, not the user.
async function sessionRun(f, name) {
  const run = await f.newRun(name);
  const env = f.launchingSession(run, 'progress-0001', 'claude');
  writeJson(path.join(run.dir, 'main-wait.json'), { pid: process.pid, at: new Date().toISOString() });
  return { run, env };
}
// The `work` of each run on the board, by run id, once `ready` accepts it.
const boardWork = (dash, ready) => eventually(async () => {
  const work = Object.fromEntries((await dash.json('/api/state')).flatMap((s) => s.runs).map((r) => [r.id, r.work]));
  return ready(work) ? work : null;
}, 'the board did not show the expected work', 20_000);

test("a run's counts cover its plan and the tasks outside it, and a review task moves the task it reviews", async (t) => {
  const f = await fixture(t);
  const { run, env } = await sessionRun(f, 'work-counts');
  const planned = (id, dependsOn) => ({ id, goal: `Build ${id}`, type: 'implement', owns: [`src/${id}`], dependsOn,
    agent: 'claude', tier: 'complex', why: 'Fixture plan', checkpoint: 'Fixture checkpoint', brief: f.brief(id) });
  writeJson(path.join(f.root, 'plan-input.json'), { goal: 'Two planned tasks', tasks: [planned('first', []), planned('second', ['first'])] });
  await f.command(['plan', run.id, path.join(f.root, 'plan-input.json')], { env });

  await f.start(run, 'reader', { flags: ['--read-only', '--unplanned'], env });
  await f.start(run, 'broken', { config: { status: 'failed', error: 'It broke' }, flags: ['--read-only', '--unplanned'], env });
  const writer = await f.start(run, 'writer', { flags: ['--unplanned'], env });
  for (const id of ['reader', 'broken', 'writer']) await f.finished(run, id);
  const runner = await f.start(run, 'runner', { config: { hold: true }, flags: ['--read-only', '--unplanned'], env });
  await f.ready(runner);
  // A worktree prepared outside the plan is no work yet.
  await f.command(['worktree', run.id, 'spare', '--no-prep'], { env });

  const dash = await f.dashboard();
  const counts = ({ done, review, running, needs, waiting }) => ({ done, review, running, needs, waiting });
  const before = await boardWork(dash, (w) => w[run.id]?.running === 1);
  assert.deepEqual(counts(before[run.id]), { done: 1, review: 1, running: 1, needs: 1, waiting: 2 });

  // A rejected task needs someone, until a running review task takes it into review again. The review
  // task itself is counted nowhere.
  await f.command(['verdict', run.id, 'writer', 'reject', '--note', 'Not yet'], { env });
  const rejected = await boardWork(dash, (w) => w[run.id]?.needs === 2);
  assert.deepEqual(counts(rejected[run.id]), { done: 1, review: 0, running: 1, needs: 2, waiting: 2 });
  const reviewer = await f.start(run, 'review-writer', { config: { hold: true }, flags: ['--read-only', '--unplanned'], env });
  await f.ready(reviewer);
  await boardWork(dash, (w) => w[run.id]?.running === 2); // it counts as a task until it names what it reviews
  const file = f.taskFile(run, 'review-writer');
  const review = (attempt) => writeJson(file, { ...readJson(file), reviews: { task: 'writer', attempt, round: 1 } });
  // A review of another attempt than the current one leaves the task where it is.
  review(writer.attempt + 1);
  const other = await boardWork(dash, (w) => w[run.id]?.running === 1);
  assert.deepEqual(counts(other[run.id]), counts(rejected[run.id]));
  review(writer.attempt);
  const reviewing = await boardWork(dash, (w) => w[run.id]?.review === 1);
  assert.deepEqual(counts(reviewing[run.id]), counts(before[run.id]));

  // The page gets start times and usual times: the write task is built, and its review runs now.
  const item = (id) => reviewing[run.id].items.find((i) => i.id === id);
  assert.deepEqual(item('writer').stages.map((s) => [s.done, s.since.length, s.usual > 0]), [[true, 0, true], [false, 1, true]]);
  assert.equal(item('writer').stages[1].since[0], Date.parse(readJson(file).startedAt));
  assert.deepEqual([item('review-writer').part, item('review-writer').reviews], [null, 'writer']);
  assert.deepEqual([item('second').part, item('second').after], ['waiting', ['first']]);
  // A lead is no piece of work while the run has others.
  const lead = f.taskFile(run, 'runner');
  writeJson(lead, { ...readJson(lead), coordinator: true });
  const led = await boardWork(dash, (w) => w[run.id]?.running === 0);
  assert.equal(led[run.id].items.find((i) => i.id === 'runner').part, null);

  // A write task reports while its background work runs, then wakes: it stays built.
  const { run: second, env: secondEnv } = await sessionRun(f, 'work-wake');
  const server = await f.start(second, 'server', { env: secondEnv, config: { hold: true, reportWhileHeld: true,
    finalMessage: 'Built.\n```orch-result\n{"outcome":"done","decisions":[]}\n```',
    extraEvents: [
      { type: 'assistant', message: { id: 'start', content: [{ type: 'tool_use', id: 'bg', name: 'Bash', input: { command: 'node server.mjs', run_in_background: true } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bg', content: 'Command running in background with ID: b1' }] }, tool_use_result: { backgroundTaskId: 'b1' } },
    ] } });
  await f.ready(server);
  const built = (w) => w[second.id].items[0].stages.map((s) => s.done);
  const reported = await boardWork(dash, (w) => w[second.id]?.review === 1);
  assert.deepEqual(built(reported), [true, false]);
  fs.appendFileSync(path.join(server.outDir, 'events.jsonl'), `${JSON.stringify({ type: 'assistant', message: { id: 'wake', content: [{ type: 'text', text: 'The server ended.' }] } })}\n`);
  const woken = await boardWork(dash, (w) => w[second.id]?.running === 1);
  assert.deepEqual(built(woken), [true, false]);
});

test('a run says who must act, and a run started inside another belongs to it', async (t) => {
  const f = await fixture(t);
  const [asks, works, waits, finished] = await Promise.all(['asks', 'works', 'waits', 'finished'].map((name) => sessionRun(f, name)));

  // The user: a question for the user, asked in a run that this run's own task started.
  await f.ready(await f.start(asks.run, 'lead', { config: { hold: true }, flags: ['--read-only'], env: asks.env }));
  const inner = await f.newRun('inner', asTask(asks.run, 'lead'));
  await f.json(['ask', '--user', '--run', inner.id, 'Which window?']);
  // Nobody while a task runs; the session that started it, once its result is there.
  await f.ready(await f.start(works.run, 'busy', { config: { hold: true }, flags: ['--read-only'], env: works.env }));
  await f.start(waits.run, 'reported', { flags: ['--read-only'], env: waits.env });
  // Nobody: the result was read.
  await f.start(finished.run, 'reader', { flags: ['--read-only'], env: finished.env });
  await f.finished(finished.run, 'reader');
  await f.command(['result', finished.run.id, 'reader'], { env: finished.env });
  await f.finished(waits.run, 'reported');
  // A run started from a terminal has no session, and the run inside it still counts in it.
  const terminal = await f.newRun('terminal');
  f.launchingSession(terminal, null, 'terminal');
  const child = await f.newRun('child', asTask(terminal, 'outer'));
  for (const [run, id] of [[terminal, 'outer'], [child, 'nested']]) {
    await f.start(run, id, { flags: ['--read-only'] });
    await f.finished(run, id);
    await f.command(['result', run.id, id]);
  }
  await f.json(['ask', '--user', '--run', child.id, 'Which region?']);
  // A malformed plan leaves its run with the recorded tasks, and the rest of the board as it is.
  const badPlan = path.join(finished.run.dir, 'plan.json');
  writeJson(badPlan, { tasks: [{ id: 'client', dependsOn: 'api' }] });

  const dash = await f.dashboard();
  const work = await boardWork(dash, (w) => [asks, works, waits, finished].every(({ run }) => w[run.id]) && w[terminal.id])
    .finally(() => fs.rmSync(badPlan));
  const acts = Object.fromEntries(Object.entries({ asks, works, waits, finished }).map(([name, { run }]) => [name, work[run.id].waits]));
  assert.deepEqual(acts, { asks: 'you', works: null, waits: 'the main session', finished: null });
  assert.equal(work[inner.id], undefined);
  assert.deepEqual([work[terminal.id].waits, work[terminal.id].done, work[child.id]], ['you', 2, undefined]);
});

test('a run with open goals waits for its main session while that lives, and then for the user', async (t) => {
  const f = await fixture(t);
  const goalOf = (r, ...flags) => f.command(['goal', r.id, ...flags], { env: r.env ?? {} });
  const [alive, met, none, old] = await Promise.all(['alive', 'met', 'none', 'old'].map(async (name) => { const { run, env } = await sessionRun(f, name); return { ...run, env }; }));
  const terminal = await f.newRun('terminal');
  f.launchingSession(terminal, null, 'terminal');
  for (const r of [alive, met, none, terminal, old]) {
    await f.start(r, 'reader', { flags: ['--read-only'], env: r.env });
    await f.finished(r, 'reader');
    await f.command(['result', r.id, 'reader'], { env: r.env });
  }
  for (const r of [alive, met, terminal]) await goalOf(r, '--add', 'The guide is current', '--add', 'The tests pass');
  for (const n of ['1', '2']) await goalOf(met, '--met', n, '--evidence', 'seen');
  // Planned before goals were recorded: today's rule, until its session records the first one.
  writeJson(path.join(old.dir, 'plan.json'), { goal: 'Old', acceptance: ['The page loads'], tasks: [{ id: 'reader', serves: [1] }] });
  // The transcript of the session that launched them, whose turn has ended.
  jsonl(path.join(f.claude, 'projects', 'fixture', 'progress-0001.jsonl'), [
    { type: 'user', timestamp: new Date().toISOString(), message: { content: 'Go' } },
    { type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done for now.' }] } }]);

  const dash = await f.dashboard();
  const all = [alive, met, none, terminal, old];
  const work = await boardWork(dash, (w) => all.every((r) => w[r.id]));
  const seen = (r) => { const w = work[r.id]; return [w.waits, w.goals?.map((g) => g.state) ?? null, Boolean(w.unrecorded)]; };
  assert.deepEqual(seen(alive), ['the main session', ['open', 'open'], false]);
  assert.deepEqual(seen(met), [null, ['met', 'met'], false]);
  assert.deepEqual(seen(none), [null, null, false]);
  assert.deepEqual(seen(terminal), ['you', ['open', 'open'], false]);
  assert.deepEqual(seen(old), [null, null, true]);
  assert.equal(work[terminal.id].main, null);
  assert.deepEqual(work[old.id].items[0].serves, [1]);

  // Its session records the first one: the bar starts, with what the plan already listed.
  await goalOf(old, '--met', '1', '--evidence', 'seen');
  const started = await boardWork(dash, (w) => w[old.id]?.goals);
  assert.deepEqual([started[old.id].goals[0].state, started[old.id].unrecorded, started[old.id].main], ['met', undefined, 'idle']);

  // Once that session has ended, nobody goes on with the open goals but the user.
  fs.mkdirSync(path.join(f.claude, 'sessions'), { recursive: true }); // Claude Code lists no live session
  const gone = spawn(process.execPath, ['-e', '']);
  await once(gone, 'exit');
  for (const r of [alive, met, none, old]) {
    const file = path.join(r.dir, 'run.json'), record = readJson(file);
    writeJson(file, { ...record, orchestrator: { ...record.orchestrator, pid: gone.pid } });
    fs.rmSync(path.join(r.dir, 'main-wait.json'), { force: true });
  }
  const ended = await boardWork(dash, (w) => w[alive.id]?.main === 'ended');
  assert.deepEqual([alive, met, none].map((r) => ended[r.id].waits), ['you', null, null]);
});

test('a run without goals of its own shows those of the runs that its lead started, in order, and none of a worker\'s run', async (t) => {
  const f = await fixture(t);
  const { run: top, env } = await sessionRun(f, 'outer');
  await f.ready(await f.start(top, 'lead', { config: { hold: true }, flags: ['--read-only'], env }));
  const inner = [];
  for (const name of ['first', 'second']) {
    const run = await f.newRun(name, asTask(top, 'lead'));
    await f.command(['goal', run.id, '--add', `The ${name} check`], { env });
    inner.push(run);
  }
  writeJson(f.taskFile(top, 'lead'), { ...readJson(f.taskFile(top, 'lead')), coordinator: true, handover: false });
  // A worker's run: its goals, met or not, say nothing about the run that the worker is in.
  await f.ready(await f.start(top, 'worker', { config: { hold: true }, flags: ['--read-only'], env }));
  const own = await f.newRun('own', asTask(top, 'worker'));
  await f.command(['goal', own.id, '--add', 'All is well'], { env });
  await f.command(['goal', own.id, '--met', '1', '--evidence', 'seen'], { env });
  const dash = await f.dashboard();
  const goals = (work) => work[top.id].goals.map((g) => [g.run, g.text, Boolean(g.of)]);
  assert.deepEqual(goals(await boardWork(dash, (w) => w[top.id]?.goals?.length === 2)), [[inner[0].id, 'The first check', true], [inner[1].id, 'The second check', true]]);
  await f.command(['goal', top.id, '--add', 'The user\'s own check'], { env });
  assert.deepEqual(goals(await boardWork(dash, (w) => w[top.id]?.goals?.length === 1)), [[top.id, 'The user\'s own check', false]]);
});

test('a parked task counts as worked on while a task in a run it started works, and serves a run\'s only goal unasked', async (t) => {
  const f = await fixture(t);
  const { run: top, env } = await sessionRun(f, 'parks');
  await f.command(['goal', top.id, '--add', 'The tests pass'], { env });
  const report = 'PARKED: waits for the tests\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
  const writer = await f.start(top, 'writer', { config: { hold: true, finalMessage: report }, env });
  await f.ready(writer);
  const inner = await f.newRun('tests', asTask(top, 'writer'));
  const suite = await f.start(inner, 'suite', { config: { hold: true }, flags: ['--read-only'], env: asTask(top, 'writer') });
  await f.ready(suite);
  await f.command(['park-until', '--every', '1h', '--why', 'the tests', '--', 'false'], { env: asTask(top, 'writer') });
  f.release(writer);
  const dash = await f.dashboard();
  const item = (w) => w[top.id]?.items.find((i) => i.id === 'writer');
  const parked = item(await boardWork(dash, (w) => item(w)?.helped));
  assert.deepEqual([parked.serves, parked.is, parked.stages[0].since], [[1], 'running', []]);
  // A damaged goal is left out, and does not stop the board.
  const file = path.join(top.dir, 'goals.json'), kept = readJson(file);
  writeJson(file, { ...kept, goals: [null, ...kept.goals] });
  assert.deepEqual(item(await boardWork(dash, (w) => item(w)?.helped)).serves, [1]);
  writeJson(file, kept);
  // Its tests are over, and it is still parked: nobody works on it.
  f.release(suite);
  await f.finished(inner, 'suite');
  assert.equal(item(await boardWork(dash, (w) => item(w) && !item(w).helped)).is, 'running');
});

test('usual times are medians per kind and tier, and count the work of a task up to its result', () => {
  const at = (from, to, more = {}) => ({ status: 'completed', startedAt: new Date(from * 1000).toISOString(), finishedAt: new Date(to * 1000).toISOString(), ...more });
  // The wait while it was parked, and the rework after its result, are no part of its time.
  assert.equal(workedMs({ agent: 'claude' }, [at(0, 60, { finalMessage: 'PARKED: waits for CI' }), at(500, 560), at(900, 990)]), 120_000);
  assert.equal(workedMs({ agent: 'claude', readOnly: true }, [at(0, 60), at(100, 130)]), 90_000);
  assert.equal(workedMs({ agent: 'claude' }, [at(0, 60, { status: 'failed' })]), null);
  assert.equal(workedMs({ agent: 'claude', coordinator: true }, [at(0, 60)]), null);
  const item = (tier) => (ms) => ({ kind: 'write', tier, ms });
  const times = usualTimes([...[5, 1, 3, 2, 4].map(item('light')), ...[100, 200].map(item('strong'))]);
  assert.deepEqual([...times], [['write', 4], ['write/light', 3]]); // two strong tasks are too few
});

// The page's progress code, in a context of its own.
const pageCode = (context) => {
  vm.runInContext(`${app.slice(app.indexOf('const WORK_PARTS='), app.indexOf('function digestNode('))}`, context);
  return context;
};

const MIN = 60_000;
const stage = (usual, more = {}) => ({ usual: usual * MIN, spent: 0, since: [], done: false, ...more });
const run = (items, more = {}) => ({ done: 0, review: 0, running: 0, needs: 0, waiting: 0, waits: null, goals: null, main: 'idle',
  items: items.map((i) => ({ run: 'r', kind: 'write', is: i.part, ...i })), ...more });
const goal = (n, state = 'open', more = {}) => ({ run: 'r', n, text: `Check ${n}`, state, ...more });
const shower = () => {
  const context = pageCode(vm.createContext({}));
  return (work, now = 0) => { Object.assign(context, { work, now }); return JSON.parse(vm.runInContext('JSON.stringify(progressAt(work,now))', context)); };
};

test('the line under the bar says what agents work on, how many are done, and the time left for them', () => {
  const show = shower();
  const line = (work, minute) => show(work, minute * MIN).line.split(' · ');
  const building = run([{ id: 'skill', part: 'running', stages: [stage(8, { since: [0] }), stage(4)] }], { running: 1 });
  assert.deepEqual(line(building, 1), ['building skill', 'agents 0 of 1 done', 'agents: about 11 min left', 'main session is idle']);
  // Until twice its usual time, 0.65 of it is still left, and then its review.
  for (const minute of [4, 8, 15]) assert.equal(line(building, minute)[2], 'agents: about 9 min left');
  assert.equal(line(building, 16)[2], 'agents: taking longer than usual');

  // Its review goes on from there, and so does a rework.
  const built = stage(8, { done: true });
  const review = { id: 'check', part: null, is: 'running', kind: 'review', reviews: 'skill', stages: [stage(4, { since: [0] })] };
  assert.equal(line(run([{ id: 'skill', part: 'review', stages: [built, stage(4, { since: [0] })] }, review], { review: 1 }), 1)[0], 'review of skill');
  assert.equal(line(run([{ id: 'skill', part: 'review', stages: [built, stage(4, { spent: MIN, since: [0] })] }], { review: 1 }), 1)[0], 'reworking skill');

  // The time left follows what waits for what, and leaves out a lead.
  const lead = { id: 'lead', part: null, is: 'running', lead: true, stages: [stage(10, { since: [0] })] };
  const mixed = run([
    { id: 'check', part: 'done', kind: 'command', stages: [stage(2, { done: true })] },
    { id: 'first', part: 'running', kind: 'read-only', stages: [stage(8, { since: [0] })] },
    { id: 'second', part: 'waiting', kind: 'read-only', after: ['first'], stages: [stage(10)] }, lead,
  ], { done: 1, running: 1, waiting: 1, main: 'working' });
  assert.deepEqual(line(mixed, 0), ['working on first', 'agents 1 of 3 done', 'agents: about 18 min left', 'main session is working']);

  // Without goals: no bar, no count of goals, and only this line, also once everything is done.
  const over = show(run([{ id: 'skill', part: 'done', stages: [built, stage(4)] }], { done: 1, main: 'ended' }));
  assert.deepEqual([over.goals, over.said, over.next, over.line], [[], '', '', 'agents 1 of 1 done · main session has ended']);
  assert.equal(show(run([], { goals: null, unrecorded: true, waiting: 1 })).said, 'goals not recorded');
});

test('only a goal recorded as met is a full block, whatever its agents did', () => {
  const show = shower();
  const looks = (p) => p.goals.map((g) => g.look);
  const goals = [goal(1, 'met', { evidence: 'npm test' }), goal(2), goal(3), goal(4, 'dropped', { note: 'Not needed' }), goal(5)];
  const task = (id, part, serves, stages) => ({ id, part, serves, kind: 'read-only', stages });
  const done = task('read', 'done', [2], [stage(8, { done: true })]);
  const busy = task('write', 'running', [3], [stage(8, { since: [0] })]);
  const work = run([done, busy], { goals, done: 1, running: 1, main: 'working' });
  const now = show(work, 4 * MIN);
  assert.deepEqual(looks(now), ['met', 'check', 'work', 'open']);
  assert.equal(now.said, '1 of 4 goals met · 1 dropped');
  assert.equal(now.next, '');
  assert.equal(now.line, 'working on: goal 3 · goal 2 done, waiting for proof · agents 1 of 2 done · agents: about 5 min left · main session is working');
  assert.equal(now.label, '1 of 4 goals met · 1 dropped. goal 1: met. goal 2: agents done, waiting for proof. goal 3: in work. goal 5: not reached yet. goal 4 dropped: Check 4 (Not needed)');

  // The block fills ever slower and never looks met, however long the work takes.
  let last = -1;
  for (const minute of [0, 0.1, 1, 4, 8, 30, 600, 60_000]) {
    const { fill } = show(work, minute * MIN).goals[2];
    assert.ok(fill > last && fill <= 0.9, `${fill} at ${minute} min`);
    last = fill;
  }

  // Every agent is done: nothing is full but the goal that was met, and the line says who has to act.
  const over = { ...work, items: [done, { ...busy, part: 'done', is: 'done' }].map((i) => ({ run: 'r', is: i.part, ...i })), done: 2, running: 0, waits: 'the main session' };
  assert.deepEqual(looks(show(over)), ['met', 'check', 'check', 'open']);
  assert.equal(show(over).next, 'goals 2 and 3 done, waiting for proof; goal 5 not reached yet: the main session has to act');
  assert.equal(show(over).line, 'agents 2 of 2 done · main session is working');
  const ended = show({ ...over, waits: 'you', main: 'ended' });
  assert.match(ended.next, /: you have to act, the main session has ended$/);
  assert.equal(ended.line, 'agents 2 of 2 done');
  const met = show({ ...over, waits: null, goals: goals.map((g) => (g.state === 'open' ? { ...g, state: 'met', evidence: 'seen' } : g)) });
  assert.deepEqual([looks(met), met.said, met.next], [['met', 'met', 'met', 'met'], '4 of 4 goals met · 1 dropped', '']);

  // Between two tasks of a goal no agent works on it: an outline, as for one whose only task failed.
  const next = task('later', 'waiting', [2], [stage(8)]);
  const [between] = show(run([done, next], { goals: [goal(2)], done: 1, waiting: 1 })).goals;
  assert.deepEqual([between.look, between.fill], ['open', 0]);
  const again = show(run([done, { ...next, part: 'running', is: 'running', stages: [stage(8, { since: [0] })] }], { goals: [goal(2)], done: 1, running: 1 })).goals[0];
  assert.deepEqual([again.look, again.fill], ['work', 0.45]);
  assert.deepEqual(looks(show(run([{ ...done, part: 'needs' }], { goals: [goal(2)], needs: 1 }))), ['open']);
  // A parked task does not work on it now. A task of another run serves that run's goals, not this one's.
  assert.deepEqual(looks(show(run([{ ...done, part: 'needs', is: 'running' }], { goals: [goal(2)], needs: 1 }))), ['open']);
  // Parked for a task that it started itself, it does: as far as it was, and no further.
  const parked = run([task('write', 'running', [2], [stage(8, { spent: 4 * MIN })])], { goals: [goal(2)], running: 1 });
  assert.deepEqual(looks(show(parked)), ['open']);
  parked.items[0].helped = true;
  const [early, late] = [1, 60].map((minute) => show(parked, minute * MIN).goals[0]);
  assert.deepEqual([early.look, early.fill > 0, early.fill === late.fill], ['work', true, true]);
  assert.deepEqual(looks(show(run([{ ...done, run: 'inner' }], { goals: [goal(2)], done: 1 }))), ['open']);
  // Goals of several runs inside this one name their run.
  assert.match(show(run([], { goals: [goal(1, 'open', { of: 'Parser' }), goal(1, 'open', { run: 's', of: 'Guide' })], waits: 'the main session' })).next, /^goal 1 of Parser, goal 1 of Guide not reached yet/);
});

const $ = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat().filter((k) => k != null) });
const find = (node, cls) => (typeof node === 'string' ? [] : [...((node.attrs.class || '').split(' ').includes(cls) ? [node] : []), ...node.kids.flatMap((k) => find(k, cls))]);
const text = (node) => (typeof node === 'string' ? node : node.kids.map(text).join(''));

test('a run shows one block per goal with its text and proof, or only the line when it has no goals', () => {
  const parts = { done: 7, review: 2, running: 1, needs: 1, waiting: 1 };
  const tasks = Object.entries(parts).flatMap(([part, n]) => Array.from({ length: n }, (_, i) => (
    { run: 'busy', id: `${part}-${i}`, part, is: part, serves: [2], kind: 'read-only', stages: [{ usual: 60_000, spent: 0, since: part === 'running' ? [Date.now()] : [], done: part === 'done' }] })));
  const work = run([], { ...parts, items: tasks, main: 'working',
    goals: [goal(1, 'met', { evidence: 'npm test: 12 passed' }), goal(2), goal(3, 'dropped', { note: 'Not needed' })].map((g) => ({ ...g, run: 'busy' })) });
  const context = pageCode(vm.createContext({ $ }));
  const node = (w) => { context.work = w; return vm.runInContext('progressNode(work)', context); };
  const progress = node(work);

  assert.equal(text(find(progress, 'pdone')[0]), '1 of 2 goals met · 1 dropped');
  assert.match(text(find(progress, 'pdoing')[0]), /^working on: goal 2 · agents 7 of 12 done · agents: .* · main session is working$/);
  const [bar] = find(progress, 'pbar');
  assert.equal(bar.attrs['aria-label'], '1 of 2 goals met · 1 dropped. goal 1: met. goal 2: in work. goal 3 dropped: Check 3 (Not needed)');
  assert.deepEqual(bar.kids.map((b) => [b.attrs.class, b.attrs.tabindex, b.attrs['data-full']]), [
    ['pgoal g-met', '0', 'Goal 1: Check 1\nMet, 100% done. Proof: npm test: 12 passed\nAll 2 goals together: about 76% done.'],
    ['pgoal g-work', '0', 'Goal 2: Check 2\nIn work, about 53% done.\nAll 2 goals together: about 76% done.']]);
  assert.ok(bar.kids.every((b) => b.attrs['aria-label'] === b.attrs['data-full']));
  // A run without goals has no bar.
  const plain = node(run([], { done: 1 }));
  assert.deepEqual([find(plain, 'pbar').length, find(plain, 'pdone').length, text(find(plain, 'pline')[0])], [0, 0, 'agents 1 of 1 done · main session is idle']);
});

test('the hover text says how far a goal and its whole bar are, only a met goal is 100%, and the open box follows', () => {
  const context = pageCode(vm.createContext({ $ }));
  const says = (work, now = 0) => { Object.assign(context, { work, now }); return [...vm.runInContext('(({goals})=>goals.map(e=>goalText(e,goals)))(progressAt(work,now))', context)].map((s) => s.split('\n').slice(1)); };
  const task = (id, part, serves, more = {}) => ({ id, part, serves, stages: [stage(8)], ...more });
  const [done, busy] = [task('a', 'done', [2]), task('b', 'running', [3], { stages: [stage(8, { since: [0] })] })];
  const goals = [goal(1, 'met', { evidence: 'seen' }), goal(2), goal(3), goal(4)];
  const all = 'All 4 goals together: about 63% done.';
  assert.deepEqual(says(run([done, busy], { goals }), 8 * MIN), [['Met, 100% done. Proof: seen', all],
    ['Agents done, waiting for proof, about 90% done.', all], ['In work, about 60% done.', all], ['Not reached yet, 0% done.', all]]);
  // Between two of its tasks the block is empty, and the text still says what is done. One goal has no second line.
  assert.deepEqual(says(run([done, task('later', 'waiting', [2])], { goals: [goal(2)] })), [['Not reached yet, about 45% done.']]);

  // A failed attempt's time is no progress. A review that starts does not lower the number.
  const failed = { ...busy, part: 'needs', is: 'needs', stages: [stage(8, { spent: 8 * MIN })] };
  assert.deepEqual(says(run([failed], { goals: [goal(3)] })), [['Not reached yet, 0% done.']]);
  const built = (more) => says(run([task('w', 'review', [3], { stages: [stage(10, { done: true }), stage(5, more)] })], { goals: [goal(3)] }))[0][0];
  assert.deepEqual([built({}), built({ since: [0] })], ['Agents done, waiting for proof, about 60% done.', 'In work, about 60% done.']);
  // However many goals are met, all together are 100% only when every one is.
  const many = Array.from({ length: 30 }, (_, i) => goal(i + 1, i < 29 ? 'met' : 'open', { evidence: 'seen' }));
  assert.equal(says(run([task('a', 'done', [30])], { goals: many }))[29][1], 'All 30 goals together: about 99% done.');

  // The open box moves on between redraws, also right after one has drawn the block anew; a hidden one is left alone.
  const work = run([busy], { goals: [goal(3)] }), key = 'pgoal busy r/3';
  const block = { dataset: {}, style: { setProperty() {} }, setAttribute(k, v) { this[k] = v; } }, tip = { hidden: false, textContent: '' };
  const line = () => ({ textContent: '' });
  const bar = { dataset: { run: 'busy' }, querySelectorAll: () => [block], querySelector: line };
  Object.assign(context, { state: [{ runs: [{ id: 'busy', work }] }], tipFor: key, tipKey: () => key, showTip: () => { tip.textContent = block.dataset.full; },
    document: { getElementById: () => tip, querySelectorAll: (s) => (s.startsWith('.progress') ? [bar] : []) } });
  const move = (minute) => vm.runInContext(`moveProgress(${minute * MIN})`, context);
  move(8);
  assert.equal(tip.textContent, 'Goal 3: Check 3\nIn work, about 60% done.');
  assert.deepEqual([block.dataset.full, block['aria-label']], [tip.textContent, tip.textContent]);
  tip.textContent = 'old';
  move(8);
  assert.match(tip.textContent, /about 60% done/);
  tip.hidden = true;
  move(30);
  assert.match(tip.textContent, /about 60% done/);
  assert.match(block.dataset.full, /about 77% done/);
});

test('with several runs in a section each bar has its own title, and the repository where the runs differ in it', () => {
  const titles = app.slice(app.indexOf('const sectionTitle='), app.indexOf('\n', app.indexOf('const TITLE_MAX=')));
  const context = pageCode(vm.createContext({ $ }));
  vm.runInContext(titles, context);
  const at = (id, title, repo) => ({ id, goal: title, repo, work: run([], { goals: [goal(1), goal(2)] }) });
  const shown = (runs, heading) => { Object.assign(context, { runs, heading }); return vm.runInContext('runWorkNodes(runs,heading)', context).map((n) => find(n, 'rtitle').map(text)[0] ?? null); };
  const [bot, notes] = [at('a', 'The bot fixes its comments', 'bot'), at('b', 'The notes share a line', 'site')];
  assert.deepEqual(shown([bot, notes], bot.goal), ['bot · The bot fixes its comments', 'site · The notes share a line']);
  assert.deepEqual(shown([bot, { ...notes, repo: 'bot' }], bot.goal), ['The bot fixes its comments', 'The notes share a line']);
  // The heading already names a single run, unless it is another run's title.
  assert.deepEqual([shown([bot], bot.goal), shown([notes], bot.goal)], [[null], ['The notes share a line']]);
});

test('a section shows the goals of its newest run, and of an earlier one only while an agent works in it or it waits for the user', () => {
  const context = pageCode(vm.createContext({}));
  const at = (id, is, more = {}) => ({ id, work: run([{ id: 't', part: is, stages: [] }], { goals: [goal(1)], ...more }) });
  context.worked = [at('newest', 'done'), at('finished', 'done', { waits: 'the main session' }), at('busy', 'running'), at('asks', 'done', { waits: 'you' })];
  assert.equal(vm.runInContext('currentRuns(worked).map((r) => r.id).join()', context), 'newest,busy,asks');
});
