import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { eventually, fixture, jsonl, readJson } from './helpers.mjs';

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

const coordinatorEnv = (run, coord) => ({
  AGENT_ORCH_DEPTH: '1', AGENT_ORCH_COORDINATOR: '1', AGENT_ORCH_COORDINATOR_ATTEMPT: String(coord.attempt),
  AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: coord.id,
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const row = async (f, run, id, env) => (await f.json(['status', run.id], { env })).tasks.find((t) => t.id === id);

// A coordinator holding one running child in its own run and one in a run it created.
async function coordinatorWithChildren(f, name, sessionId) {
  const run = await f.newRun(name);
  const env = launcher(f, run, sessionId);
  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--why', 'Coordinates a multi-task job',
    '--brief', f.brief(`${name}-coord`, { hold: true, finalMessage: 'Coordinator hand-back.' })], { env });
  await f.ready(coord);
  const coordEnv = coordinatorEnv(run, coord);
  const sibling = await f.json(['start', run.id, 'sibling', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'A child in the coordinator run', '--brief', f.brief(`${name}-sibling`, { hold: true })], { env: coordEnv });
  const nested = await f.newRun(`${name}-nested`, coordEnv);
  const sub = await f.json(['start', nested.id, 'sub', '--agent', 'codex', '--tier', 'standard', '--read-only',
    '--why', 'A child in a nested run', '--brief', f.brief(`${name}-sub`, { hold: true })], { env: coordEnv });
  await f.ready(sibling);
  await f.ready(sub);
  return { run, env, coord, coordEnv, sibling, nested, sub };
}

test('takeover refuses a caller that is not the launcher and a task that is not a coordinator', async (t) => {
  const f = await fixture(t);
  const { run, env, coord, coordEnv, sibling, sub } = await coordinatorWithChildren(f, 'to-refuse', 'claude-to-refuse');
  const other = { CLAUDE_CODE_SESSION_ID: 'claude-someone-else', CODEX_THREAD_ID: 'claude-someone-else' };
  const siblingEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'sibling' };

  const refused = await f.command(['takeover', run.id, 'coord'], { code: 4, env: other });
  assert.match(refused.stderr, /only the session that launched the run/);
  assert.match(refused.stderr, /Nothing was changed/);
  // The running coordinator owns its run, but is not its launcher.
  await f.command(['takeover', run.id, 'coord'], { code: 4, env: coordEnv });
  await f.command(['hijack', run.id, 'coord'], { code: 4, env: siblingEnv });
  const notCoordinator = await f.command(['takeover', run.id, 'sibling'], { code: 2, env });
  assert.match(notCoordinator.stderr, /not a coordinator/);

  const record = readJson(f.taskFile(run, 'coord'));
  assert.ok(!record.takenOver && !record.stoppedAt && !record.closedAt);
  assert.ok(alive(coord.pid) && alive(sibling.pid) && alive(sub.pid));
  assert.equal((await row(f, run, 'coord', env)).state, 'running');
});

test('takeover ends the coordinator alone: its children keep running and the launcher owns them', async (t) => {
  const f = await fixture(t);
  const { run, env, coord, sibling, nested, sub } = await coordinatorWithChildren(f, 'to-main', 'claude-to-main');

  const handover = await f.json(['takeover', run.id, 'coord'], { env });
  assert.equal(handover.stopped, true);
  assert.deepEqual(handover.reparented, [nested.id]);
  assert.deepEqual(handover.tasks.map((x) => `${x.run}/${x.id}:${x.state}`).sort(), [`${nested.id}/sub:running`, `${run.id}/sibling:running`].sort());
  assert.ok(handover.next.some((n) => n.includes(`wait ${run.id}`)));

  // The coordinator has ended, marked; its children still run.
  await eventually(() => !alive(coord.pid), 'the coordinator relay did not exit');
  const record = readJson(f.taskFile(run, 'coord'));
  assert.ok(record.takenOver?.at);
  assert.equal(record.takenOver.by.sessionId, 'claude-to-main');
  assert.ok(record.stoppedAt && record.closedAt);
  assert.ok(alive(sibling.pid), 'the child in the coordinator run was stopped');
  assert.ok(alive(sub.pid), 'the child in the nested run was stopped');
  const coordRow = await row(f, run, 'coord', env);
  assert.equal(coordRow.state, 'stopped');
  assert.match(coordRow.now, /^taken over by \w+ session claude-t/);
  assert.equal((await row(f, run, 'sibling', env)).state, 'running');
  assert.match((await f.command(['result', run.id, 'coord'], { env })).stdout, /: stopped( \(exit \d+\))?; taken over by/);
  assert.match((await f.command(['recover', run.id], { env })).stdout, /taken over \(1\): coord/);

  // Nothing starts the coordinator again.
  const restart = await f.command(['start', run.id, 'coord', '--coordinator', '--brief', f.brief('again')], { code: 2, env });
  assert.match(restart.stderr, /was taken over/);
  await f.command(['send', run.id, 'coord', 'are you there?'], { code: 2, env });

  // The nested run is the launcher's now, on disk and in `status`.
  const runJson = readJson(path.join(nested.dir, 'run.json'));
  assert.equal(runJson.orchestrator.sessionId, 'claude-to-main');
  assert.equal(runJson.takenOverFrom.parentRun, run.id);
  assert.equal(runJson.takenOverFrom.parentTask, 'coord');
  const nestedStatus = await f.json(['status', nested.id], { env });
  assert.equal(nestedStatus.ownership.mine, true);
  assert.match(nestedStatus.ownership.owner, /session claude-to-main/);
  assert.match((await f.command(['status', nested.id], { env })).stdout, /launched by \w+ session claude-t.*taken over from coordinator coord/);

  // The launcher manages both children with no refusal.
  await f.command(['send', run.id, 'sibling', 'keep going'], { env });
  await f.command(['send', nested.id, 'sub', 'keep going'], { env });

  // A child's finish wakes the launcher's wait on its own run: first the one in its run...
  f.release(sibling);
  const woke = await f.json(['wait', run.id, '--timeout', '20s'], { env });
  assert.ok(woke.tasks.some((x) => x.id === 'sibling' && x.state === 'completed'));
  await f.command(['accept', run.id, 'sibling', '--note', 'read-only check'], { env });

  // ...then the one in the re-parented run, whose finish notice no longer goes to the coordinator.
  const nestedWake = JSON.parse((await f.waitAfterPoll([run.id, '--timeout', '20s', '--json'], () => f.release(sub), { code: 5, env })).stdout);
  assert.ok(nestedWake.attention.some((a) => a.run === nested.id && a.task === 'sub'), JSON.stringify(nestedWake.attention));
  const notice = await eventually(() => {
    const file = path.join(nested.dir, 'tasks', 'sub', 'attempt-1', 'parent-notice.json');
    const value = fs.existsSync(file) ? readJson(file) : null;
    return value?.skipped || value?.sentAt ? value : null;
  }, 'the finish notice of the nested child was not recorded');
  assert.equal(notice.to, undefined);
  assert.match(notice.skipped, /the user's own session is the parent/);
  await f.command(['close', nested.id, 'sub'], { env });
  assert.ok(readJson(f.taskFile(nested, 'sub')).closedAt);
});
