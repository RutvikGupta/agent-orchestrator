import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { usualTimes, workedMs } from '../scripts/lib/usual-times.mjs';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';

const app = fs.readFileSync(new URL('../scripts/dashboard/app.js', import.meta.url), 'utf8');
const asTask = (run, task) => ({ AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: task, AGENT_ORCH_DEPTH: '1' });

// A run that a live session launched, so that its agents' items wait for that session, not the user.
async function sessionRun(f, name) {
  const run = await f.newRun(name);
  const env = f.launchingSession(run, 'workboard-0001', 'claude');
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

test('each run lands in one column, and a run started inside another belongs to it', async (t) => {
  const f = await fixture(t);
  const link = 'https://example.org/example-org/example-repo/pull/7', second = link.replace('7', '8');
  const [asks, works, waits, opened, finished] = await Promise.all(['asks', 'works', 'waits', 'opened', 'finished'].map((name) => sessionRun(f, name)));

  // Needs you: a question for the user, asked in a run that this run's own task started.
  await f.ready(await f.start(asks.run, 'lead', { config: { hold: true }, flags: ['--read-only'], env: asks.env }));
  const inner = await f.newRun('inner', asTask(asks.run, 'lead'));
  await f.json(['ask', '--user', '--run', inner.id, 'Which window?']);
  // Working: a running task, and a result that waits for the session that started it.
  await f.ready(await f.start(works.run, 'busy', { config: { hold: true }, flags: ['--read-only'], env: works.env }));
  await f.start(waits.run, 'reported', { flags: ['--read-only'], env: waits.env });
  // In review: the result was read, and its pull request is not recorded as merged.
  await f.start(opened.run, 'writer', { config: { finalMessage: `Opened ${link} and ${second}. See ${link}` }, env: opened.env });
  // Done: the same link in the report of a task that changes nothing is not a pull request it opened.
  await f.start(finished.run, 'reader', { config: { finalMessage: `Read ${link}` }, flags: ['--read-only'], env: finished.env });
  for (const [{ run, env }, id] of [[opened, 'writer'], [finished, 'reader']]) {
    await f.finished(run, id);
    await f.command(['result', run.id, id], { env });
  }
  await f.finished(waits.run, 'reported');
  // A run started from a terminal has no session, and the run inside it still shares its card.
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
  const work = await boardWork(dash, (w) => [asks, works, waits, opened, finished].every(({ run }) => w[run.id]) && w[terminal.id])
    .finally(() => fs.rmSync(badPlan));
  const columns = Object.fromEntries(Object.entries({ asks, works, waits, opened, finished }).map(([name, { run }]) => [name, work[run.id].column]));
  assert.deepEqual(columns, { asks: 'needs', works: 'working', waits: 'working', opened: 'review', finished: 'done' });
  assert.equal(work[inner.id], undefined);
  assert.deepEqual([work[terminal.id].column, work[terminal.id].done, work[child.id]], ['needs', 2, undefined]);
  assert.deepEqual(work[opened.run.id].prs, [link, second]);
  assert.deepEqual(work[finished.run.id].prs, []);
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
  vm.runInContext(`${app.slice(app.indexOf('const WORK_PARTS='), app.indexOf('function redrawWork('))};function redrawWork(){redrawn++}`, context);
  return context;
};

test('the bar moves while work runs, never fills or goes back before the end, and says what goes on', () => {
  const context = pageCode(vm.createContext({ clock: String }));
  const show = (work, now) => { Object.assign(context, { work, now }); return vm.runInContext('progressAt(work,now)', context); };
  const MIN = 60_000;
  const stage = (usual, more = {}) => ({ usual: usual * MIN, spent: 0, since: [], done: false, ...more });
  const run = (items, more = {}) => ({ done: 0, review: 0, running: 0, needs: 0, waiting: 0, column: 'working', waits: null, items: items.map((i) => ({ run: 'r', kind: 'write', ...i })), ...more });
  const filled = (p) => p.parts.filter(([k]) => k !== 'waiting').reduce((n, [, v]) => n + v, 0);

  const building = run([{ id: 'skill', part: 'running', stages: [stage(8, { since: [0] }), stage(4)] }], { running: 1 });
  let last = -1;
  for (const minute of [0, 0.1, 1, 4, 8, 30, 600]) {
    const now = filled(show(building, minute * MIN));
    assert.ok(now > last && now < 8 / 12, `${now} at ${minute} min`);
    last = now;
  }
  assert.match(show(building, 1 * MIN).head, /^about \d+% · about 11 min left$/);
  assert.equal(show(building, 4 * MIN).doing, 'building skill');
  // Until twice its usual time, 0.65 of it is still left, and then its review.
  for (const minute of [4, 8, 15]) assert.match(show(building, minute * MIN).head, /% · about 9 min left$/);
  assert.match(show(building, 16 * MIN).head, /% · taking longer than usual$/);
  assert.match(show({ ...building, waits: 'you' }, 4 * MIN).head, /% · waits for you$/);

  // Its review goes on from there, and so does a rework.
  const built = stage(8, { done: true });
  const review = { id: 'check', part: null, kind: 'review', reviews: 'skill', stages: [stage(4, { since: [0] })] };
  const reviewing = show(run([{ id: 'skill', part: 'review', stages: [built, stage(4, { since: [0] })] }, review], { review: 1 }), MIN);
  assert.equal(reviewing.doing, 'review of skill');
  assert.ok(filled(reviewing) > last);
  const rework = show(run([{ id: 'skill', part: 'review', stages: [built, stage(4, { spent: MIN, since: [0] })] }], { review: 1 }), MIN);
  assert.equal(rework.doing, 'reworking skill');
  assert.ok(filled(rework) > filled(reviewing) && filled(rework) < 1);

  // Only its own tasks' states finish a run: neither a collected result nor a failure fills the bar,
  // so the review and the retry after them go on from there.
  const collected = show(run([{ id: 'skill', part: 'review', stages: [built, stage(4)] }], { review: 1, column: 'done' }), 0);
  assert.match(collected.head, /^about 67%$/);
  assert.ok(filled(collected) < filled(reviewing));
  const command = (part, more) => show(run([{ id: 'gate', part, kind: 'command', stages: [stage(2, { spent: 2 * MIN, ...more })] }], { [part]: 1, column: part === 'needs' ? 'done' : 'working' }), MIN);
  assert.ok(filled(command('needs')) < filled(command('running', { since: [0] })));

  // Tasks weigh by their usual time, and the time left follows what waits for what.
  const mixed = run([
    { id: 'check', part: 'done', kind: 'command', stages: [stage(2, { done: true })] },
    { id: 'first', part: 'running', kind: 'read-only', stages: [stage(8, { since: [0] })] },
    { id: 'second', part: 'waiting', kind: 'read-only', after: ['first'], stages: [stage(10)] },
    { id: 'lead', part: null, lead: true, stages: [stage(10, { since: [0] })] },
  ], { done: 1, running: 1, waiting: 1 });
  assert.equal(show(mixed, 0).head, 'about 10% · about 18 min left');
  assert.deepEqual([show(mixed, 0).doing, show(mixed, 0).said], ['working on first', '1 of 3 done']);

  const over = show(run([{ id: 'skill', part: 'done', stages: [built, stage(4)] }], { done: 1, column: 'done' }), 0);
  assert.deepEqual([JSON.stringify(over.parts), over.head, over.doing], ['[["done",1]]', '', '']);
});

test('the page draws the bar in parts with the same counts for a screen reader, and folds the board', () => {
  const $ = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat().filter((k) => k != null) });
  const find = (node, cls) => (typeof node === 'string' ? [] : [...((node.attrs.class || '').split(' ').includes(cls) ? [node] : []), ...node.kids.flatMap((k) => find(k, cls))]);
  const text = (node) => (typeof node === 'string' ? node : node.kids.map(text).join(''));
  const work = (column, activeMs, more = {}) => ({ done: 0, review: 0, running: 0, needs: 0, waiting: 0, column, prs: [], activeMs, waits: null, items: [], ...more });
  const link = 'https://example.org/example-org/example-repo/pull/7';
  const parts = { done: 7, review: 2, running: 1, needs: 1, waiting: 1 };
  const tasks = Object.entries(parts).flatMap(([part, n]) => Array.from({ length: n }, (_, i) => (
    { run: 'busy', id: `${part}-${i}`, part, kind: 'read-only', stages: [{ usual: 60_000, spent: 0, since: part === 'running' ? [Date.now()] : [], done: part === 'done' }] })));
  const runs = [
    { id: 'busy', goal: 'Busy run', work: work('working', 5, { done: 7, review: 2, running: 1, needs: 1, waiting: 1, prs: [link], items: tasks }) },
    { id: 'inner', goal: 'Started inside', parent: { run: 'busy', task: 'lead' } },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `old-${i}`, goal: `Old ${i}`, work: work('done', i, { done: 1 }) })),
  ];
  const stored = new Map();
  const localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: (k) => stored.delete(k) };
  const context = vm.createContext({ $, localStorage, state: [{ id: 'sec', runs }], sectionTitle: (r) => r.goal, clock: String, redrawn: 0 });
  pageCode(context);
  const board = vm.runInContext('workNode()', context);

  const [needs, working, review, done] = find(board, 'wcol');
  assert.deepEqual([needs, working, review, done].map((c) => find(c, 'wcard').length), [0, 1, 0, 4]);
  assert.deepEqual(find(done, 'wc-goal').map(text), [9, 8, 7, 6].map((i) => `Old ${i}`));
  assert.equal(text(find(done, 'wmore')[0]), '6 more');
  const [bar] = find(working, 'progress');
  assert.deepEqual(find(bar, 'pp').map((p) => p.attrs.class), ['pp p-done', 'pp p-review', 'pp p-running', 'pp p-needs', 'pp p-waiting']);
  assert.equal(text(bar), 'about 58% · about 1 min left7 of 12 doneworking on running-0');
  assert.equal(bar.attrs['aria-label'], 'about 58%, about 1 min left, working on running-0, 7 of 12 done, 2 in review or rework, 1 running, 1 needs someone, 1 not started');
  assert.deepEqual(find(working, 'wc-pr').map((a) => [a.attrs.href, text(a)]), [[link, 'PR #7']]);

  // Folded, it keeps its counts, and the browser's storage remembers it.
  find(board, 'work-fold')[0].attrs.onclick();
  const folded = vm.runInContext('workNode()', context);
  assert.equal(context.redrawn, 1);
  assert.equal(find(folded, 'wcol').length, 0);
  assert.equal(find(folded, 'work-fold')[0].attrs['aria-expanded'], 'false');
  assert.match(text(folded), /1 working · 10 done/);
});
