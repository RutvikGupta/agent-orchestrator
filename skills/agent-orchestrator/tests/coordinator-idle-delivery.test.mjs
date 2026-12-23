import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, jsonl, readJson, writeJson } from './helpers.mjs';

const SKILL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOLD = { FAKE_RELAY_CONFIG: JSON.stringify({ hold: true }) };
const attemptDir = (run, id, n) => path.join(run.dir, 'tasks', id, `attempt-${n}`);
const ready = (f, run, id, n) => eventually(
  () => fs.existsSync(path.join(attemptDir(run, id, n), 'ready')),
  `attempt ${n} of ${id} did not start`,
);
const rowOf = async (f, run, id, env = {}) => (await f.json(['status', run.id], { env })).tasks.find((t) => t.id === id);

const idleEvents = (command = 'node browser.mjs --headless') => [
  { type: 'assistant', message: { id: 'm-bg', content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Bash', input: { command, run_in_background: true } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Command running in background with ID: b1' }] }, tool_use_result: { backgroundTaskId: 'b1' } },
  { type: 'assistant', message: { id: 'm-end', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Waiting on background command.' }] } },
  { type: 'result', subtype: 'success', is_error: false, result: 'Waiting on background command.', session_id: 'fixture-claude' },
];

const hookOn = (f) => writeJson(path.join(f.claude, 'settings.json'), {
  hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'node orch-inbox.mjs' }] }] },
});

function seedClaudeLauncher(f, run, sessionId) {
  const env = f.launchingSession(run, sessionId, 'claude');
  const file = path.join(f.claude, 'projects', 'fixture-proj', `${sessionId}.jsonl`);
  jsonl(file, [
    { type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-5-5' },
    {
      type: 'assistant',
      timestamp: new Date().toISOString(),
      perTurnEffort: 'high',
      message: { id: 'msg-1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'launching' }] },
    },
  ]);
  return { env, file };
}

test('plain send to an idle coordinator resumes its session at once with no unreachable attention', async (t) => {
  const f = await fixture(t);
  hookOn(f);
  const run = await f.newRun('coord-idle-send');
  const { env } = seedClaudeLauncher(f, run, 'claude-coord-idle-1');

  const coord = await f.json([
    'start', run.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Coordinates multi-task work',
    '--brief', f.brief('coord', { hold: true, extraEvents: idleEvents() }),
  ], { env });
  await f.ready(coord);

  const before = await rowOf(f, run, 'coord', env);
  assert.equal(before.coordinator, true);
  assert.equal(before.state, 'running');
  assert.equal(before.idle.background, 'node browser.mjs --headless');

  // Main session's wait runs while plain send arrives: must not exit 5 unreachable.
  const waited = await f.waitAfterPoll([run.id, '--timeout', '60s'], async () => {
    const sent = await f.json(['send', run.id, 'coord', 'Check the latest PR comment.'], { env: { ...env, ...HOLD } });
    assert.equal(sent.steer?.was, 'idle');
    assert.equal(sent.steer?.resumed, 2);
    await ready(f, run, 'coord', 2);
    const brief = fs.readFileSync(path.join(attemptDir(run, 'coord', 2), 'orch-brief.md'), 'utf8');
    assert.match(brief, /Check the latest PR comment\./);
    const after = await rowOf(f, run, 'coord', env);
    assert.deepEqual([after.state, after.attempt, after.idle, after.inbox.unread], ['running', 2, undefined, 0]);
    f.release({ outDir: attemptDir(run, 'coord', 2) });
  }, { env, code: 0 });
  assert.doesNotMatch(waited.stdout, /unreachable/);
});

test('a child task question and finish notice both resume an idle coordinator without main-session action', async (t) => {
  const f = await fixture(t);
  hookOn(f);
  const parent = await f.newRun('coord-idle-child');
  const { env } = seedClaudeLauncher(f, parent, 'claude-coord-idle-2');

  const coord = await f.json([
    'start', parent.id, 'coord', '--coordinator', '--agent', 'claude',
    '--why', 'Coordinates child tasks',
    '--brief', f.brief('coord', { hold: true, extraEvents: idleEvents() }),
  ], { env });
  await f.ready(coord);
  assert.ok((await rowOf(f, parent, 'coord', env)).idle);

  // Coordinator starts a nested run and a child task.
  const asCoord = {
    AGENT_ORCH_DEPTH: '1',
    AGENT_ORCH_RUN: parent.id,
    AGENT_ORCH_TASK: 'coord',
    AGENT_ORCH_COORDINATOR: '1',
  };
  const nested = await f.newRun('nested', asCoord);
  const child = await f.start(nested, 'worker', { config: { hold: true }, env: { ...asCoord, ...HOLD } });
  await f.ready(child);

  // 1. Child asks a question: must deliver and resume the idle coordinator in attempt 2.
  const asChild = { AGENT_ORCH_DEPTH: '2', AGENT_ORCH_RUN: nested.id, AGENT_ORCH_TASK: 'worker' };
  const holdIdle = { FAKE_RELAY_CONFIG: JSON.stringify({ hold: true, extraEvents: idleEvents('node server.mjs') }) };
  const asked = await f.command(['ask', 'Which schema version should I target?'], { env: { ...asChild, ...holdIdle } });
  assert.equal(asked.code, 0);
  await ready(f, parent, 'coord', 2);
  const brief2 = fs.readFileSync(path.join(attemptDir(parent, 'coord', 2), 'orch-brief.md'), 'utf8');
  assert.match(brief2, /Which schema version should I target\?/);
  assert.equal(fs.existsSync(path.join(parent.dir, 'owner-notices.jsonl')), false, 'automatic delivery must not record an owner notice');

  // Attempt 2 is also idle on a background command.
  const row2 = await rowOf(f, parent, 'coord', env);
  assert.equal(row2.attempt, 2);
  assert.equal(row2.idle?.background, 'node server.mjs');

  // 2. Child finishes: its finish notice must resume the idle coordinator in attempt 3.
  const waited = await f.waitAfterPoll([parent.id, '--timeout', '60s'], async () => {
    f.release(child);
    await f.finished(nested, 'worker');
    await ready(f, parent, 'coord', 3);
    const brief3 = fs.readFileSync(path.join(attemptDir(parent, 'coord', 3), 'orch-brief.md'), 'utf8');
    assert.match(brief3, new RegExp(`Agent ${nested.id}/worker \\(attempt 1\\) completed`));
    const row3 = await rowOf(f, parent, 'coord', env);
    assert.deepEqual([row3.state, row3.attempt, row3.inbox.unread], ['running', 3, 0]);
    await f.command(['close', nested.id, 'worker'], { env: asCoord });
    f.release({ outDir: attemptDir(parent, 'coord', 3) });
  }, { env, code: 0 });
  assert.doesNotMatch(waited.stdout, /unreachable/);
  assert.equal(fs.existsSync(path.join(parent.dir, 'owner-notices.jsonl')), false, 'finish-notice delivery must not record an owner notice');
});

test('a non-coordinator idle task is unchanged: plain send does not interrupt it and wait exits 5 unreachable', async (t) => {
  const f = await fixture(t);
  hookOn(f);
  const run = await f.newRun('worker-idle-unchanged');
  const task = await f.start(run, 'worker', { config: { hold: true, extraEvents: idleEvents() } });
  await f.ready(task);

  const waited = await f.waitAfterPoll([run.id, '--timeout', '60s'], async () => {
    const sent = await f.json(['send', run.id, 'worker', 'Plain message to regular worker.']);
    assert.equal(sent.steer, undefined);
    assert.match(sent.delivery, /does not read this message until that wait ends/);
  }, { code: 5 });
  assert.match(waited.stdout, /worker: unreachable/);

  const row = await rowOf(f, run, 'worker');
  assert.deepEqual([row.attempt, row.inbox.unread], [1, 1]);
  assert.ok(row.idle);
  f.release(task);
  await f.finished(run, 'worker');
});

test('coordinator note and references/coordinator.md forbid leaving long-lived background commands across a turn end', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('coord-note-bg');
  const { env } = seedClaudeLauncher(f, run, 'claude-coord-note');
  const started = await f.json([
    'start', run.id, 'coord', '--coordinator',
    '--why', 'Checks coordinator brief wording',
    '--brief', f.brief('coord'),
  ], { env });
  await f.finished(run, 'coord');
  const brief = fs.readFileSync(path.join(started.outDir, 'orch-brief.md'), 'utf8');
  assert.match(brief, /background command[\s\S]*--agent command/i);
  assert.match(brief, /reads no message/i);

  const doc = fs.readFileSync(path.join(SKILL, 'references', 'coordinator.md'), 'utf8');
  assert.match(doc, /background command[\s\S]*--agent command/i);
  assert.match(doc, /reads no message/i);
});
