import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, readJson } from './helpers.mjs';

const background = 'node server.mjs';
const report = 'Server ready.\n```orch-result\n{"outcome":"done","decisions":[]}\n```';
const ended = (message, id) => [
  { type: 'assistant', message: { id, stop_reason: 'end_turn', content: [{ type: 'text', text: message }] } },
  { type: 'result', subtype: 'success', is_error: false, result: message, session_id: 'fixture-claude' },
];

async function startServer(f, run, message = report, { shell = true } = {}) {
  const task = await f.start(run, 'server', { config: {
    hold: true, reportWhileHeld: true, finalMessage: message,
    ...(shell ? { shell: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'] } : {}),
    extraEvents: [
      { type: 'assistant', message: { id: 'start', content: [{ type: 'tool_use', id: 'bg', name: 'Bash', input: { command: background, run_in_background: true } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bg', content: 'Command running in background with ID: b1' }] }, tool_use_result: { backgroundTaskId: 'b1' } },
    ],
  } });
  await f.ready(task);
  return task;
}

function append(task, events) {
  fs.appendFileSync(path.join(task.outDir, 'events.jsonl'), events.map((e) => JSON.stringify(e) + '\n').join(''));
}

function stopReason(f, session) {
  const hook = fileURLToPath(new URL('../scripts/hooks/orch-stop.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [hook], {
    env: f.env, encoding: 'utf8', input: JSON.stringify({ session_id: session }),
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).reason : '';
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('wait returns the report from an idle Claude relay with a live background command', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await startServer(f, run);
  const [row] = (await f.json(['status', run.id])).tasks;
  assert.equal(row.state, 'running');
  assert.equal(row.idle.background, background);
  const waited = await f.command(['wait', run.id, '--timeout', '1s']);
  assert.match(waited.stdout, /server.*reported.*background.*close/i);
});

test('wait announces each parent turn once and the Stop hook keeps its result until read', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const session = 'session-with-server';
  const env = f.launchingSession(run, session);
  const task = await startServer(f, run);
  const child = Number(fs.readFileSync(path.join(task.outDir, 'shell.pid'), 'utf8'));
  const wait = () => f.command(['wait', run.id, '--timeout', '250ms'], { env, code: 3 });
  const status = async () => (await f.json(['status', run.id])).tasks[0];
  const first = (await status()).reported.turn;
  await f.command(['wait', run.id, '--timeout', '1s'], { env });
  await wait();
  assert.match(stopReason(f, session), /server reported and nobody has read its result/);
  const result = await f.command(['result', run.id, 'server'], { env });
  assert.ok(result.stdout.includes(report));
  assert.doesNotMatch(result.stdout, /no result.json yet/);
  assert.equal((await status()).reported.read, true);
  assert.ok(!readJson(f.taskFile(run, 'server')).closedAt);
  assert.doesNotMatch(stopReason(f, session), /nobody has read/);
  assert.ok(alive(task.pid) && alive(child));

  append(task, ended('A sub-agent ended.', 'sub').map((e) => ({ ...e, parent_tool_use_id: 'child' })));
  assert.equal((await status()).reported.turn, first);
  await wait();
  append(task, [{ type: 'system', subtype: 'task_notification' }]);
  assert.equal((await status()).reported, undefined);
  append(task, ended('Still watching.', 'watch'));
  assert.equal((await status()).reported, undefined, 'stale final.txt cannot make a later turn report');
  await wait();
  // The result bytes are identical. Only the turn changed. A wait already in flight sees it.
  await f.waitAfterPoll([run.id, '--timeout', '0'], () => append(task, ended(report, 'turn-2')), { env });
  assert.ok((await status()).reported.turn > first);
  assert.match(stopReason(f, session), /server reported and nobody has read its result/);
  await wait();
  await f.command(['close', run.id, 'server'], { env });
  await eventually(() => !alive(task.pid) && !alive(child), 'close left the relay or its background command running');
});

test('a partial outcome or an open decision requests attention once per reported turn', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await startServer(f, run, report.replace('"done"', '"partial"'));
  const wait = () => f.json(['wait', run.id, '--timeout', '1s'], { code: 5 });
  assert.equal((await wait()).attention[0].kind, 'reported');
  await f.command(['wait', run.id, '--timeout', '250ms'], { code: 3 });
  const question = 'Keep the server running?';
  append(task, ended(report.replace('[]', JSON.stringify([{ question }])), 'again'));
  assert.equal((await wait()).attention[0].reason, question);
  const read = await f.json(['result', run.id, 'server']);
  assert.deepEqual(read.decisions, [question]);
  assert.equal(read.state, 'running');
  await f.command(['accept', run.id, 'server'], { code: 1 });
});

test('natural relay exit preserves the receipts for its last reported turn', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const session = 'session-with-two-tasks';
  const env = f.launchingSession(run, session);
  const task = await startServer(f, run, report, { shell: false });
  const other = await f.start(run, 'other', { config: { hold: true }, flags: ['--no-edit'] });
  await f.ready(other);
  await f.command(['wait', run.id, '--timeout', '1s'], { env });
  await f.command(['result', run.id, 'server'], { env });
  f.release(task);
  await f.finished(run, 'server');
  await f.command(['wait', run.id, '--timeout', '250ms'], { env, code: 3 });
  assert.doesNotMatch(stopReason(f, session), /nobody has read/);
});

test('accept uses the current reported turn and verifies its checks while the relay lives', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await startServer(f, run);
  const child = Number(fs.readFileSync(path.join(task.outDir, 'shell.pid'), 'utf8'));
  const checked = report.replace('"decisions":[]', '"checks":[{"cmd":"node check.mjs","result":"pass"}]');
  const check = (id, failed) => [
    { type: 'assistant', message: { id, content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'node check.mjs' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: failed, content: failed ? 'Exit code 1' : 'passed' }] } },
    ...ended(checked, `end-${id}`),
  ];
  append(task, check('first-check', false));
  const first = await f.json(['result', run.id, 'server']);
  assert.equal(first.report.checks[0].evidence.exitCode, 0);
  await f.command(['accept', run.id, 'server']);
  assert.ok(alive(task.pid) && alive(child));
  append(task, check('next-check', true));
  assert.equal((await f.json(['wait', run.id, '--timeout', '1s'])).reported.length, 1);
  const refused = await f.command(['accept', run.id, 'server'], { code: 1 });
  assert.match(refused.stderr, /passing check matched a failed run/);
  assert.ok(alive(task.pid) && alive(child));
});

test('integrate merges the accepted commit of a reported relay', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const tree = await f.json(['worktree', run.id, 'server']);
  const task = await startServer(f, run);
  const child = Number(fs.readFileSync(path.join(task.outDir, 'shell.pid'), 'utf8'));
  fs.writeFileSync(path.join(tree.path, 'new.txt'), 'accepted change\n');
  const dirty = await f.command(['accept', run.id, 'server'], { code: 1 });
  assert.match(dirty.stderr, /uncommitted changes/);
  await f.git(['-C', tree.path, 'add', 'new.txt']);
  await f.git(['-C', tree.path, 'commit', '-m', 'Add accepted change']);
  const head = await f.git(['-C', tree.path, 'rev-parse', 'HEAD']);
  const accepted = await f.json(['accept', run.id, 'server']);
  assert.equal(accepted.acceptedCommit, head);
  assert.ok(alive(task.pid) && alive(child));
  await f.command(['integrate', run.id, 'server', '--dry-run']);
  assert.ok(alive(task.pid) && alive(child));
  await f.command(['integrate', run.id, 'server']);
  await f.git(['merge-base', '--is-ancestor', head, 'HEAD']);
  assert.equal((await f.json(['status', run.id])).tasks[0].phase, 'integrated');
  assert.ok(fs.existsSync(tree.path) && alive(task.pid) && alive(child));
  await f.command(['stop', run.id, 'server']);
  await eventually(() => !alive(task.pid) && !alive(child), 'stop left a process running');
});
