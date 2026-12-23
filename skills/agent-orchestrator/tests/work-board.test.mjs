import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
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
  const file = f.taskFile(run, 'review-writer');
  writeJson(file, { ...readJson(file), reviews: { task: 'writer', attempt: writer.attempt, round: 1 } });
  const reviewing = await boardWork(dash, (w) => w[run.id]?.review === 1);
  assert.deepEqual(counts(reviewing[run.id]), counts(before[run.id]));
});

test('each run lands in one column, and a run started inside another belongs to it', async (t) => {
  const f = await fixture(t);
  const link = 'https://example.org/example-org/example-repo/pull/7';
  const [asks, works, waits, opened, finished] = await Promise.all(['asks', 'works', 'waits', 'opened', 'finished'].map((name) => sessionRun(f, name)));

  // Needs you: a question for the user, asked in a run that this run's own task started.
  await f.ready(await f.start(asks.run, 'lead', { config: { hold: true }, flags: ['--read-only'], env: asks.env }));
  const inner = await f.newRun('inner', asTask(asks.run, 'lead'));
  await f.json(['ask', '--user', '--run', inner.id, 'Which window?']);
  // Working: a running task, and a result that waits for the session that started it.
  await f.ready(await f.start(works.run, 'busy', { config: { hold: true }, flags: ['--read-only'], env: works.env }));
  await f.start(waits.run, 'reported', { flags: ['--read-only'], env: waits.env });
  // In review: the result was read, and its pull request is not recorded as merged.
  await f.start(opened.run, 'writer', { config: { finalMessage: `Opened ${link}` }, env: opened.env });
  // Done: the same link in the report of a task that changes nothing is not a pull request it opened.
  await f.start(finished.run, 'reader', { config: { finalMessage: `Read ${link}` }, flags: ['--read-only'], env: finished.env });
  for (const [{ run, env }, id] of [[opened, 'writer'], [finished, 'reader']]) {
    await f.finished(run, id);
    await f.command(['result', run.id, id], { env });
  }
  await f.finished(waits.run, 'reported');

  const dash = await f.dashboard();
  const work = await boardWork(dash, (w) => [asks, works, waits, opened, finished].every(({ run }) => w[run.id]));
  const columns = Object.fromEntries(Object.entries({ asks, works, waits, opened, finished }).map(([name, { run }]) => [name, work[run.id].column]));
  assert.deepEqual(columns, { asks: 'needs', works: 'working', waits: 'working', opened: 'review', finished: 'done' });
  assert.equal(work[inner.id], undefined);
  assert.deepEqual(work[opened.run.id].prs, [link]);
  assert.deepEqual(work[finished.run.id].prs, []);
});
