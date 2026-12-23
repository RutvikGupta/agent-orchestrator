import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, readJson, writeJson } from './helpers.mjs';
import { commandGroup } from '../scripts/lib/slow.mjs';

const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const MIN = 60000;
// One Claude command that started `from` minutes ago and ran `minutes`.
let ids = 0;
function claudeCommand(command, from, minutes, { code = 0, timed = true } = {}) {
  const id = `c${++ids}`;
  const stamp = (m) => (timed ? { timestamp: at(m) } : {});
  return [
    { type: 'assistant', ...stamp(from), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
    { type: 'user', ...stamp(from - minutes), message: { content: [{ type: 'tool_result', tool_use_id: id, content: code ? `Exit code ${code}\nPRIVATE OUTPUT` : 'PRIVATE OUTPUT', is_error: Boolean(code) }] } },
  ];
}
const about = (actual, minutes) => assert.ok(Math.abs(actual - minutes * MIN) < 20000, `${actual} is not about ${minutes}m`);

async function finished(f, run, id, extraEvents, agent = 'claude', config = {}) {
  const started = await f.start(run, id, { agent, config: { extraEvents, ...config } });
  await f.finished(run, id);
  return started;
}

test('commands are grouped by what they are, without paths, ids, numbers, text or secrets', () => {
  const same = (a, b) => assert.equal(commandGroup(a, '/repo'), commandGroup(b, '/repo'));
  same('node --test tests/a.test.mjs', 'env FOO=1 node --test /repo/tests/b.test.mjs | tail -5');
  same('cd /elsewhere && npm test', 'npm test');
  same('git show 1a2b3c4d5e', 'git show 99887766aabb');
  same('npm test a/1.js a/2.js a/3.js', 'npm test a/1.js');
  same("cat > /tmp/x <<'EOF'\nsecret body\nEOF\ncd sub; grep -n x y; npm test && git status", 'npm test');
  same('for i in 1 2 3; do bash tools/test.sh a/b; done', 'bash tools/test.sh a/b');
  same('cat a/b | wc -l', 'cat c/d | wc -l');
  for (const login of ['-u alice:samplepass', '-su alice:samplepass', '-ualice:samplepass', '--user alice:samplepass', '--user=alice:samplepass', '-u samplepass']) {
    assert.doesNotMatch(commandGroup(`curl ${login} https://example.org`), /alice|samplepass/, login);
  }
  assert.doesNotMatch(commandGroup('python3 fetch.py -u alice:samplepass'), /alice|samplepass/);
  assert.equal(commandGroup('git push -u origin topic'), 'git push -u origin topic');
  for (const wait of ['sleep 60', 'caffeinate -dimsu', 'caffeinate -t 3600', 'caffeinate -dimsu sleep 43200', 'node /x/orch.mjs nap 5m; tail -3 /tmp/log', 'node $O wait run-1 --any']) assert.equal(commandGroup(wait), null, wait);
  assert.equal(commandGroup('sleep 5; npm test'), 'npm test');
  assert.equal(commandGroup('caffeinate -i npm test'), 'caffeinate -i npm test');
  assert.equal(commandGroup('bash tools/test.sh tests/a.mjs'), 'bash test.sh <path>');
  assert.equal(commandGroup('node /opt/x/orch.mjs log run-12'), 'node orch.mjs log run-N');
  assert.equal(commandGroup('git commit -m "a private message"'), 'git commit -m <text>');
  for (const secret of ['curl -H "Authorization: Bearer abcdefghijklmnop" https://example.org/x', 'deploy --token hunter2hunter', 'deploy --api-key=hunter2hunter', `gh auth ghp_${'a1'.repeat(15)}`, 'API_TOKEN=hunter2hunter deploy', 'deploy "unclosed hunter2hunter']) {
    assert.doesNotMatch(commandGroup(secret), /hunter|abcdef|ghp_|example/, secret);
  }
});

test('slow --json ranks shell commands by total time over a run', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await finished(f, run, 'one', [...claudeCommand('npm test -- tests/a.mjs', 50, 4), ...claudeCommand('git status', 40, 1)]);
  await finished(f, run, 'two', [...claudeCommand('npm test -- tests/b.mjs', 30, 6, { code: 1 })]);
  // Anyone may read it, so a session that does not own the run gets the same answer.
  f.launchingSession(run, 'owner');
  const entries = (await f.json(['slow', run.id], { env: { CLAUDE_CODE_SESSION_ID: 'other' } })).entries.filter((e) => e.kind === 'command');
  assert.deepEqual(entries.map((e) => [e.kind, e.what, e.count, e.failed]), [['command', 'npm test -- <path>', 2, 1], ['command', 'git status', 1, 0]]);
  about(entries[0].ms, 10);
  about(entries[0].longestMs, 6);
  assert.deepEqual(entries[0].worst, { run: run.id, task: 'two', attempt: 1 });
  writeJson(path.join(run.dir, 'run.json'), { ...readJson(path.join(run.dir, 'run.json')), orchestrator: null });
});

test('a live or unfinished command runs until its attempt ends, and a background one until its notice', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const [begin] = claudeCommand('npm run hang', 20, 1);
  const [server] = claudeCommand('npm run serve', 20, 1);
  server.message.content[0].input.run_in_background = true;
  const [build, returned] = claudeCommand('npm run build', 30, 0);
  build.message.content[0].input.run_in_background = true;
  const notice = { type: 'system', subtype: 'task_notification', timestamp: at(23), tool_use_id: build.message.content[0].id, status: 'completed' };
  await finished(f, run, 'one', [begin, server, build, returned, notice]);
  const live = await f.start(run, 'live', { config: { hold: true, extraEvents: claudeCommand('npm run stuck', 15, 1).slice(0, 1) } });
  await f.ready(live);
  const { entries } = await f.json(['slow', run.id]);
  const by = (what) => entries.find((e) => e.what === what);
  about(by('npm run hang').ms, 20);
  about(by('npm run build').ms, 7);
  assert.equal(by('npm run serve').ms, null);
  about(by('npm run stuck').ms, 15);
  assert.equal(entries.some((e) => e.kind === 'attempt'), false);
  f.release(live);
  await f.finished(run, 'live');
});

test('the period clips spans and drops what ended before it', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await finished(f, run, 'one', [...claudeCommand('npm test', 90, 60), ...claudeCommand('make old', 300, 5)]);
  const ranked = async (...flags) => (await f.json(['slow', ...flags])).entries.filter((e) => e.kind === 'command');
  const [test1, ...rest] = await ranked('--since', '1h');
  assert.equal(test1.what, 'npm test');
  about(test1.ms, 30);
  assert.deepEqual(rest, []);
  // A result nobody read counts only in the period it finished in.
  const unread = async () => (await f.json(['slow', '--since', '1h'])).entries.some((e) => /unread/.test(e.what));
  await finished(f, run, 'other', []);
  shift(f, run, 'other', 1, { from: 95, to: 20, task: { closedAt: at(19) } });
  shift(f, run, 'one', 1, { from: 95, to: 30 });
  assert.equal(await unread(), true);
  shift(f, run, 'one', 1, { from: 95, to: 90 });
  assert.equal(await unread(), false);
  assert.equal((await ranked(run.id)).length, 2);
  assert.equal((await f.command(['slow', 'x', 'y'], { code: 2 })).stdout, '');
  await f.command(['slow', '--limit', '0'], { code: 2 });
});

test('one agent repeating a failing command is its own entry', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const fail = (from) => claudeCommand('make check', from, 2, { code: 1 });
  await finished(f, run, 'loop', [...fail(30), ...fail(20), ...fail(10)]);
  await finished(f, run, 'twice', [...fail(30), ...fail(20)]);
  const repeats = (await f.json(['slow', run.id])).entries.filter((e) => e.kind === 'repeat');
  assert.deepEqual(repeats.map((e) => [e.what, e.count, e.failed, e.worst.task]), [['make check', 1, 3, 'loop']]);
  about(repeats[0].ms, 6);
});

for (const agent of ['claude', 'codex', 'gemini']) test(`${agent} failures that only the output shows count`, async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const command = 'npm test | tail -10';
  const events = [1, 2, 3].flatMap((i) => {
    if (agent === 'codex') return [{ type: 'item.completed', item: { type: 'command_execution', id: `x${i}`, command, exit_code: 0, status: 'completed', aggregated_output: 'FAIL suite' } }];
    const pair = claudeCommand(command, 40 - i * 5, 2, { timed: agent === 'claude' });
    pair[1].message.content[0].content = 'FAIL suite';
    return pair;
  });
  await finished(f, run, 'masked', events, agent);
  const { entries } = await f.json(['slow', run.id]);
  assert.deepEqual(entries.filter((e) => e.failed).map((e) => [e.kind, e.what, e.failed]).sort(), [['command', 'npm test', 3], ['repeat', 'npm test', 3]]);
});

// Set an attempt's recorded times, in minutes ago, and fields of its task.
function shift(f, run, id, n, { from, to, result = {}, task = {} }) {
  const file = f.taskFile(run, id);
  const resultFile = path.join(path.dirname(file), `attempt-${n}`, 'result.json');
  writeJson(resultFile, { ...readJson(resultFile), startedAt: at(from), finishedAt: at(to), ...result });
  writeJson(file, { ...readJson(file), ...task });
}

test('waiting, rework and failed attempts are ranked with their time', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  // Parked 100 to 60 minutes ago, resumed, and read 20 minutes after it finished.
  await finished(f, run, 'parker', [], 'claude', { finalMessage: 'PARKED: waits for the build' });
  await finished(f, run, 'parker', []);
  shift(f, run, 'parker', 1, { from: 110, to: 100 });
  writeJson(path.join(run.dir, 'tasks', 'parker', 'attempt-1', 'park-until.json'), { command: ['true'] });
  shift(f, run, 'parker', 2, { from: 60, to: 50, task: { closedAt: at(25) } });
  writeJson(path.join(run.dir, 'tasks', 'parker', 'attempt-2', 'evidence.json'), { readAt: at(30) });
  // Closed with no recorded read: how long its result waited is not known, so it adds nothing.
  await finished(f, run, 'closed', []);
  shift(f, run, 'closed', 1, { from: 44.5, to: 44, task: { closedAt: at(22) } });
  await finished(f, run, 'reworked', []);
  await finished(f, run, 'reworked', []);
  shift(f, run, 'reworked', 1, { from: 90, to: 80 });
  shift(f, run, 'reworked', 2, { from: 79, to: 64, task: { attemptReasons: { 1: 'first', 2: 'rework' } } });
  await finished(f, run, 'broken', [], 'codex', { status: 'failed', error: 'no' });
  shift(f, run, 'broken', 1, { from: 45, to: 20, task: { closedAt: at(19) } });
  // A command that only waits is no loss, and does not make its run active.
  await f.command(['start', run.id, 'awake', '--agent', 'command', '--why', 'Keeps the machine awake', '--', 'sleep', '0']);
  await f.finished(run, 'awake');
  shift(f, run, 'awake', 1, { from: 64, to: 1 });
  await finished(f, run, 'starter', claudeCommand('node /x/orch.mjs start r t --agent codex --wait 10m', 12, 8));
  const { entries } = await f.json(['slow', run.id, '--limit', '50']);
  const by = (what) => entries.find((e) => e.what.startsWith(what));
  const check = (what, minutes, task) => { about(by(what).ms, minutes); assert.equal(by(what).worst.task, task); };
  check('parked on a condition', 40, 'parker');
  check('finished result, until it was read', 15, 'parker');
  assert.equal(by('finished result, until it was read').count, 1);
  // Read or not, a result waits only while another task of the run runs: not after the run went quiet.
  check('finished result, still unread', 35, 'reworked');
  assert.equal(by('sleep'), undefined);
  check('rework', 15, 'reworked');
  check('attempt ended failed', 25, 'broken');
  check('held at admission (start --wait)', 8, 'starter');
  assert.deepEqual(entries.map((e) => e.ms), entries.map((e) => e.ms).sort((a, b) => b - a));
});

for (const agent of ['codex', 'gemini']) test(`${agent} commands without times are counted and named in a note`, async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const events = agent === 'gemini' ? claudeCommand('npm test', 5, 1, { code: 1, timed: false })
    : [{ type: 'item.completed', item: { type: 'command_execution', id: 'x', command: "/bin/zsh -lc 'npm test'", exit_code: 1, aggregated_output: 'PRIVATE OUTPUT' } }];
  await finished(f, run, 'quiet', events, agent);
  const json = await f.json(['slow', run.id]);
  assert.deepEqual(json.logs, { [agent]: { commands: 1, untimed: 1 } });
  const entry = json.entries.find((e) => e.kind === 'command');
  assert.deepEqual([entry.what, entry.ms, entry.count, entry.failed], ['npm test', null, 1, 1]);
  const { stdout } = await f.command(['slow', run.id]);
  assert.match(stdout, new RegExp(`${agent}: 1 of 1 commands have no times`));
  assert.doesNotMatch(stdout, /PRIVATE OUTPUT/);
});

test('the text output is one line per entry up to the limit, and nothing is written', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await finished(f, run, 'many', Array.from({ length: 14 }, (_, i) => claudeCommand(`tool-${String.fromCharCode(97 + i)} go`, 60, i + 1)).flat());
  const files = () => fs.readdirSync(f.state, { recursive: true }).filter((n) => !/skill|notice|session/.test(n)).sort();
  const before = files();
  const lines = (await f.command(['slow'])).stdout.trim().split('\n');
  assert.deepEqual(files(), before);
  assert.equal(lines.length, 12);
  assert.match(lines[0], /^TIME +KIND/);
  assert.match(lines[1], new RegExp(`^14m0\\ds +command +1 +14m0\\ds +tool-n go +${run.id} many$`));
  assert.match(lines[11], /--limit N/);
  assert.equal((await f.command(['slow', '--limit', '3'])).stdout.trim().split('\n').length, 5);
});
