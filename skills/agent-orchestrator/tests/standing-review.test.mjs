import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';

const block = (unresolved = [], checks = []) => `\`\`\`orch-result\n${JSON.stringify({ outcome: 'done', changed: [], checks, decisions: [], unresolved })}\n\`\`\`\n`;
// The standing reviewer's answer on one diff: its heading, its findings, its verdict, its block.
const answer = (task, word, unresolved = []) => `# Review of ${task}\n\nRead ${task}'s diff.\n\nVERDICT: ${word}\n\n${block(unresolved)}`;
// The first fake-relay comment of a turn's brief controls the turn: the --focus of its first diff.
const controls = (config) => `<!-- fake-relay ${JSON.stringify(config)} -->`;
const argvOf = (task) => readJson(path.join(task.outDir, 'invocation.json')).argv;
const sessionOf = (task) => (argvOf(task).includes('--session') ? argvOf(task)[argvOf(task).indexOf('--session') + 1] : null);
const roundsOf = (run, id) => {
  const file = path.join(run.dir, 'tasks', id, 'reviews.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};

// A check that the author's log shows passing, as `accept` requires.
const checked = [
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'check-1', name: 'Bash', input: { command: 'npm test' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'check-1', content: 'ok', is_error: false }] } },
];

// Finished Claude tasks, each in its own worktree with one new committed file to review.
async function authored(f, run, ids, { agent = 'claude', env } = {}) {
  for (const id of ids) {
    const wt = (await f.json(['worktree', run.id, id, '--no-prep'], { env })).path;
    await f.start(run, id, { agent, env, config: { finalMessage: `Wrote ${id}.\n\n${block([], [{ cmd: 'npm test', result: 'pass' }])}`, extraEvents: agent === 'claude' ? checked : [] } });
    await f.finished(run, id);
    fs.writeFileSync(path.join(wt, `${id}.txt`), `${id} content\n`);
    await f.git(['-C', wt, 'add', '-A']);
    await f.git(['-C', wt, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', `Add ${id}`]);
  }
}
const standing = (f, run, id, config, { flags = [], ...opts } = {}) => f.json(['review', run.id, id, '--standing', '--focus', controls(config), ...flags], opts);
const stateOf = async (f, run, id) => (await f.json(['status', run.id])).tasks.find((task) => task.id === id)?.state;

test("two tasks' --standing reviews use one reviewer session, and each records its own verdict", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one', 'two']);
  const finding = 'two.txt:1 (medium): wrong content; fix: write the right content.';

  const first = await standing(f, run, 'one', { hold: true, finalMessage: answer('one', 'clean') });
  assert.deepEqual([first.review, first.agent, first.tier, first.mode, first.queued], ['review-one', 'codex', 'strong', 'standing', 0]);
  await f.ready(first.started);
  assert.ok(argvOf(first.started).includes('--read-only'));
  assert.equal(sessionOf(first.started), null, 'the first call starts the session');

  const second = await standing(f, run, 'two', { finalMessage: answer('two', 'changes', [finding]) });
  assert.deepEqual([second.review, second.queued, second.started], ['review-two', 1, null]);
  f.release(first.started);

  await f.finished(run, 'review-two');
  const reviewer = readJson(f.taskFile(run, first.reviewer));
  assert.equal(reviewer.attempt, 2, 'one reviewer task ran both turns');
  assert.equal(sessionOf(reviewer), 'fixture-codex', 'the second turn resumed the first one\'s session');
  await f.json(['status', run.id]);
  assert.deepEqual(roundsOf(run, 'one').map((r) => [r.verdict, r.reviewer]), [['clean', 'review-one']]);
  assert.deepEqual(roundsOf(run, 'two').map((r) => [r.verdict, r.reviewer, r.note]), [['changes', 'review-two', `1 finding: ${finding}`]]);
});

test('wait --all runs the queue to its end: up to 5 queued diffs share a turn, each with its own verdict', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  const first = await standing(f, run, 'a', { hold: true, finalMessage: answer('a', 'clean') });
  await f.ready(first.started);
  // The first diff of a turn controls it: b's answers the whole second turn, g's the third.
  const together = ['b', 'c', 'd', 'e', 'f'].map((id) => answer(id, id === 'c' ? 'changes' : 'clean', id === 'c' ? ['c.txt:1 (high): wrong; fix: right.'] : [])).join('\n');
  const places = [];
  for (const id of ['b', 'c', 'd', 'e', 'f', 'g']) places.push((await standing(f, run, id, { finalMessage: id === 'b' ? together : answer(id, 'clean') })).queued);
  assert.deepEqual(places, [1, 2, 3, 4, 5, 6]);

  const waited = await f.waitAfterPoll([run.id, '--all', '--json'], () => f.release(first.started));
  const rows = new Map(JSON.parse(waited.stdout).tasks.map((task) => [task.id, task]));
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) assert.equal(rows.get(`review-${id}`)?.state, 'completed', `review-${id}`);
  const reviewer = readJson(f.taskFile(run, first.reviewer));
  assert.equal(reviewer.attempt, 3, 'a, then b to f, then g');
  const second = fs.readFileSync(path.join(run.dir, 'tasks', reviewer.id, 'attempt-2', 'orch-brief.md'), 'utf8');
  assert.deepEqual([...second.matchAll(/^# Review of (\S+)$/gm)].map((m) => m[1]), ['b', 'c', 'd', 'e', 'f']);

  await f.command(['status', run.id]);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) assert.deepEqual(roundsOf(run, id).map((r) => [r.verdict, r.reviewer]), [[id === 'c' ? 'changes' : 'clean', `review-${id}`]]);
  const { stdout } = await f.command(['result', run.id, 'review-c']);
  assert.match(stdout, /Read c's diff/);
  assert.doesNotMatch(stdout, /Read [bd]'s diff/, 'a review holds only its own part of the turn');
});

test('wait on a queued review ends with its verdict, which rework and accept take as from a separate reviewer', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one', 'two']);
  const first = await standing(f, run, 'one', { hold: true, finalMessage: answer('one', 'clean') });
  await f.ready(first.started);
  await standing(f, run, 'two', { finalMessage: answer('two', 'changes', ['two.txt:1 (high): wrong; fix: right.']) });
  assert.match((await f.command(['review', run.id, 'two', '--standing'], { code: 1 })).stderr, /review-two is still reviewing two; .* or close it first/);
  assert.match((await f.command(['accept', run.id, 'one'], { code: 1 })).stderr, /no other agent's clean review/);

  // recover shows the queue as it is, and never suggests start for a review that has its reviewer.
  const recovered = await f.command(['recover', run.id]);
  assert.match(recovered.stdout, /queued for the standing reviewer \(2\): review-one, review-two\n    next: .* wait \S+ review-one review-two\n/);
  assert.doesNotMatch(recovered.stdout, /prepared, not started| start \S+ review-/);
  assert.match((await f.command(['status', run.id])).stdout, /review-two .*waits for the standing reviewer's verdict/);

  const waited = JSON.parse((await f.waitAfterPoll([run.id, 'review-two', '--json'], () => f.release(first.started))).stdout);
  assert.deepEqual(waited.tasks.map((task) => [task.id, task.state]), [['review-two', 'completed']]);
  await f.command(['accept', run.id, 'one']);
  const rework = await f.json(['rework', run.id, 'two']);
  assert.deepEqual([rework.from, rework.started.attempt], ['review-two', 2]);
  assert.match(fs.readFileSync(path.join(rework.started.outDir, 'orch-brief.md'), 'utf8'), /two\.txt:1 \(high\): wrong; fix: right\./);
  assert.match((await f.command(['rework', run.id, 'two', '--from', first.reviewer], { code: 2 })).stderr, /reviews many tasks; use --from review-two/);
});

test("a lead and its launching session share the reviewer: each one's wait watches it for its own queued review", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const main = f.launchingSession(run, 'claude-main', 'claude');
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', 'claude-main.jsonl'), [{
    type: 'assistant', timestamp: new Date().toISOString(),
    message: { id: 'msg-main', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'working' }] },
  }]);
  const coord = await f.json(['start', run.id, 'lead', '--coordinator', '--why', 'Leads workers', '--brief', f.brief('lead', { hold: true })], { env: main });
  await f.ready(coord);
  const lead = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'lead', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: String(coord.attempt) };
  await authored(f, run, ['one', 'three'], { env: main });
  await authored(f, run, ['two', 'four'], { env: lead });
  // `holder` has a review in the turn, and `waiter`'s waits behind it: its wait sees the turn end.
  const waitBehind = async (holder, held, waiter, queued, flags) => {
    const { started } = await standing(f, run, held, { hold: true, finalMessage: answer(held, 'clean') }, { env: holder });
    await f.ready(started);
    assert.equal((await standing(f, run, queued, { finalMessage: answer(queued, 'clean') }, { env: waiter })).queued, 1);
    const { stdout } = await f.waitAfterPoll([run.id, ...flags, '--json'], () => f.release(started), { env: waiter });
    return new Map(JSON.parse(stdout).tasks.map((task) => [task.id, task.state]));
  };

  const leads = await waitBehind(main, 'one', lead, 'two', ['--all']);
  assert.equal(leads.get('review-two'), 'completed');
  assert.ok(!leads.has('review-one'), "the session's review stays the session's");
  await f.command(['close', run.id, 'one', 'three', 'review-one'], { env: main });
  const mains = await waitBehind(lead, 'four', main, 'three', []);
  assert.equal(mains.get('review-three'), 'completed');
  assert.ok(!mains.has('review-four'), "the lead's review stays the lead's");
});

test('--standing refuses what the standing reviewer must not do, and names the ordinary command', async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.repo, 'CODEOWNERS'), '/db/ @example-org/data\n');
  await f.git(['add', 'CODEOWNERS']);
  await f.git(['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add owners']);
  const run = await f.newRun();
  await authored(f, run, ['peer'], { agent: 'codex' });
  await authored(f, run, ['one']);
  const ordinary = (id) => new RegExp(`orch\\.mjs review ${run.id} ${id}`);
  const refused = async (id, flags) => (await f.command(['review', run.id, id, '--standing', ...flags], { code: 2 })).stderr;

  const own = await refused('peer', []);
  assert.match(own, /never reviews its own agent's work/);
  assert.match(own, ordinary('peer'));
  const full = await refused('one', ['--full']);
  assert.match(full, /choose either --full or --standing/);
  assert.match(full, ordinary('one'));
  assert.match(await refused('one', ['--agent', 'gemini', '--no-edit']), /drop --agent, --no-edit/);

  const wt = readJson(f.taskFile(run, 'one')).worktree.path;
  fs.mkdirSync(path.join(wt, 'db'));
  fs.writeFileSync(path.join(wt, 'db', 'schema.sql'), 'select 1;\n');
  const risky = await refused('one', []);
  assert.match(risky, /risky paths \(db\/schema\.sql\)/);
  assert.match(risky, ordinary('one'));
  assert.equal((await standing(f, run, 'one', { finalMessage: answer('one', 'clean') }, { flags: ['--fast'] })).queued, 0);
});

test('a turn asks for at most 5 behavior-breaking defects per diff; a resumed turn has only the new diff, and a turn over 300k input tokens is the last of its session', async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.repo, 'REVIEW.md'), 'Always check the fixture ledger.\n');
  await f.git(['add', 'REVIEW.md']);
  await f.git(['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add review rules']);
  const run = await f.newRun();
  await authored(f, run, ['one', 'two', 'three']);
  const turn = async (id, config) => {
    const { started } = await standing(f, run, id, { finalMessage: answer(id, 'clean'), ...config });
    await f.finished(run, `review-${id}`);
    return { session: sessionOf(started), brief: fs.readFileSync(path.join(started.outDir, 'orch-brief.md'), 'utf8') };
  };
  const [one, two, three] = [
    await turn('one'),
    await turn('two', { extraEvents: [{ type: 'turn.completed', usage: { input_tokens: 400000, cached_input_tokens: 390000, output_tokens: 10 } }] }),
    await turn('three'),
  ];
  for (const { brief } of [one, two, three]) {
    assert.match(brief, /Report a defect only if it breaks behavior in ordinary use/);
    assert.match(brief, /Report at most 5: that is a limit, not a target\. Do not be pedantic/);
  }
  assert.deepEqual([one.session, two.session, three.session], [null, 'fixture-codex', null]);
  assert.match(two.brief, /two content/);
  assert.doesNotMatch(two.brief, /one content|fixture ledger/, 'the session already knows both');
  for (const fresh of [one, three]) assert.match(fresh.brief, /fixture ledger/, 'a new session gets the review rules');
  assert.equal(readJson(f.taskFile(run, 'standing-reviewer')).attempt, 3);
});

test('a turn that fails puts its diffs back in the queue once; then their reviews have failed and can be sent again', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one']);
  await standing(f, run, 'one', { status: 'failed', error: 'fixture crash', finalMessage: 'No answer.' });
  assert.equal((await f.finished(run, 'review-one')).state, 'failed');
  assert.equal(readJson(f.taskFile(run, 'standing-reviewer')).attempt, 2);
  assert.match((await f.command(['result', run.id, 'review-one'])).stdout, /ended 2 turns without a verdict on one: fixture crash/);
  assert.deepEqual(roundsOf(run, 'one'), []);

  const again = await standing(f, run, 'one', { finalMessage: answer('one', 'clean') });
  await f.finished(run, again.review);
  assert.deepEqual(roundsOf(run, 'one').map((r) => r.verdict), ['clean']);
});

test('a stopped standing reviewer keeps its queue until the next review --standing; a closed review leaves it', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one', 'two', 'three']);
  const first = await standing(f, run, 'one', { hold: true });
  await f.ready(first.started);
  await standing(f, run, 'two', {});
  await f.command(['stop', run.id, first.reviewer]);
  assert.match((await f.command(['status', run.id])).stderr, /2 reviews still queued for the standing reviewer: standing-reviewer was stopped/);
  assert.equal(readJson(f.taskFile(run, first.reviewer)).attempt, 1, 'status does not undo a stop');
  assert.deepEqual([await stateOf(f, run, 'review-one'), await stateOf(f, run, 'review-two')], ['prepared', 'prepared']);

  await f.command(['close', run.id, 'review-one']);
  const next = await standing(f, run, 'three', {});
  assert.deepEqual(readJson(f.taskFile(run, first.reviewer)).standingBatch, ['review-two', 'review-three']);
  assert.deepEqual([next.queued, next.started.attempt], [0, 2]);
});

test('--validate checks the findings of a standing review with a separate validator', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one']);
  const { review } = await standing(f, run, 'one', { finalMessage: answer('one', 'changes', ['one.txt:1 (high): wrong; fix: right.']) }, { flags: ['--validate'] });
  await f.finished(run, review);
  const validator = await f.finished(run, 'validate-one');
  assert.equal(readJson(f.taskFile(run, validator.id)).validates.reviewer, review);
});

// A relay that has ended, before any command has collected its turn.
const ended = (task) => eventually(() => {
  try { process.kill(task.pid, 0); return false; } catch { return true; }
}, 'the relay did not end');
const currentTurn = (f, run) => readJson(f.taskFile(run, 'standing-reviewer'));

test("a report never carries another diff's verdict, when that review was closed during the turn or its heading is missing", async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['zero', 'a', 'b', 'c', 'd']);
  const first = await standing(f, run, 'zero', { hold: true, finalMessage: answer('zero', 'clean') });
  await f.ready(first.started);
  await standing(f, run, 'a', { hold: true, finalMessage: `${answer('a', 'changes', ['a.txt:1 (high): wrong; fix: right.'])}\n${answer('b', 'clean')}` });
  await standing(f, run, 'b', {});
  f.release(first.started);
  await ended(first.started);
  await f.command(['status', run.id]);
  await f.ready(currentTurn(f, run));
  await f.command(['close', run.id, 'review-b']);
  f.release(currentTurn(f, run));
  await f.finished(run, 'review-a');
  assert.deepEqual(roundsOf(run, 'a').map((r) => [r.verdict, r.note]), [['changes', '1 finding: a.txt:1 (high): wrong; fix: right.']]);
  assert.deepEqual(roundsOf(run, 'b'), []);

  const hold = await standing(f, run, 'c', { hold: true, finalMessage: 'No answer.' });
  await f.ready(hold.started);
  await standing(f, run, 'd', {});
  // c goes back to the queue and shares the next turn with d, whose heading its report lacks.
  fs.writeFileSync(readJson(f.taskFile(run, 'review-c')).briefSource, controls({ finalMessage: `${answer('c', 'changes', ['c.txt:1 (high): wrong; fix: right.'])}\n${answer('d', 'clean').replace('Review of', 'Report on')}` }));
  f.release(hold.started);
  await f.finished(run, 'review-c');
  assert.deepEqual(roundsOf(run, 'c'), [], "d's clean verdict is not c's");
});

test('concurrent --standing calls for one task queue it once', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one']);
  const calls = await Promise.allSettled([1, 2, 3].map(() => standing(f, run, 'one', { finalMessage: answer('one', 'clean') })));
  assert.deepEqual(calls.map((call) => call.status).sort(), ['fulfilled', 'rejected', 'rejected']);
  for (const call of calls.filter((c) => c.reason)) assert.match(call.reason.message, /review-one is still reviewing one/);
  await f.finished(run, 'review-one');
  assert.equal(roundsOf(run, 'one').length, 1);
});

test('the standing reviewer and its reviews take no name that the plan uses for a task', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one']);
  const task = (id, dependsOn = []) => ({ id, type: 'implement', goal: `Do ${id}`, dependsOn, owns: [`${id}.txt`], agent: 'claude', tier: 'complex', why: 'Fixture plan', checkpoint: 'Fixture checkpoint', brief: f.brief(id) });
  const file = path.join(f.root, 'plan.json');
  writeJson(file, { goal: 'Names', tasks: [task('one'), task('standing-reviewer'), task('review-one'), task('after', ['standing-reviewer'])] });
  await f.command(['plan', run.id, file]);

  const sent = await standing(f, run, 'one', { finalMessage: answer('one', 'clean') });
  assert.deepEqual([sent.reviewer, sent.review], ['standing-reviewer-2', 'review-one-2']);
  await f.finished(run, sent.review);
  const planned = new Map((await f.json(['status', run.id])).plannedTasks.map((entry) => [entry.id, entry.status]));
  assert.deepEqual([planned.get('standing-reviewer'), planned.get('after')], ['ready', 'waiting']);
});

test('a turn counts once against a diff it left without a verdict, also when its collection was interrupted', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one']);
  const { started } = await standing(f, run, 'one', { finalMessage: 'No answer.' });
  await ended(started);
  const before = currentTurn(f, run);
  await f.command(['recover', run.id]); // collects the turn and starts none
  // As if the first collection had ended before it saved the reviewer's record.
  writeJson(f.taskFile(run, 'standing-reviewer'), before);
  await f.command(['recover', run.id]);
  assert.equal(await stateOf(f, run, 'review-one'), 'prepared');
  assert.equal((await f.finished(run, 'review-one')).state, 'failed');
  assert.equal(currentTurn(f, run).attempt, 2, 'the diff got its second turn');
});

test('wait keeps a queued review pending while no slot is free for its turn', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one', 'two']);
  const first = await standing(f, run, 'one', { hold: true, finalMessage: answer('one', 'clean') });
  await f.ready(first.started);
  await standing(f, run, 'two', { finalMessage: answer('two', 'clean') });
  const worker = await f.start(run, 'worker', { config: { hold: true }, flags: ['--read-only'] });
  await f.ready(worker);
  f.release(first.started);
  await ended(first.started);

  // One slot, and the worker holds it until wait has polled.
  const { stdout } = await f.waitAfterPoll([run.id, 'review-two', '--json'], async () => {
    assert.equal(currentTurn(f, run).attempt, 1);
    f.release(worker);
  }, { env: { AGENT_ORCH_MAX_PARALLEL: '1' } });
  assert.deepEqual(JSON.parse(stdout).tasks.map((task) => [task.id, task.state]), [['review-two', 'completed']]);
});

test('recover lists the review queue only in a run that has a standing reviewer', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await authored(f, run, ['one']);
  const groups = async () => (await f.json(['recover', run.id])).runs[0].groups;
  assert.ok(!('queued-reviews' in await groups()));
  const { started } = await standing(f, run, 'one', { hold: true });
  await f.ready(started);
  assert.deepEqual((await groups())['queued-reviews'], ['review-one']);
});
