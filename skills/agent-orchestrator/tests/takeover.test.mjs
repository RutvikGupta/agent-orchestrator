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
  assert.match(refused.stderr, /refusing to take over task coord of run .*: run .* belongs to/);
  assert.match(refused.stderr, /Nothing was changed/);
  // The running coordinator owns its run, but is not its launcher.
  const self = await f.command(['takeover', run.id, 'coord'], { code: 4, env: coordEnv });
  assert.match(self.stderr, /only the session that launched the run/);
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

  // The board draws the nested run under the launching session, as one of its own runs.
  const dash = await f.dashboard();
  const state = await dash.json('/api/state');
  const section = state.find((sec) => sec.tasks.some((x) => x.id === 'coord'));
  assert.ok(section.tasks.some((x) => x.run === nested.id && x.id === 'sub'), 'the nested run is not in the launcher section');
  assert.equal(section.runs.find((r) => r.id === nested.id).parent, null);
  assert.match(section.tasks.find((x) => x.id === 'coord').now, /^taken over by/);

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

test('takeover of an ended coordinator shows its unread messages and open questions, then routes new ones to the launcher', async (t) => {
  const f = await fixture(t);
  const { run, env, coord, sibling, nested, sub } = await coordinatorWithChildren(f, 'to-ended', 'claude-to-ended');
  const subEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: nested.id, AGENT_ORCH_TASK: 'sub' };
  const siblingEnv = { AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: 'sibling' };
  const asked = await f.json(['ask', 'Which schema?', '--options', 'a|b', '--recommend', 'a'], { env: subEnv });
  assert.equal(asked.to, `agent:${run.id}/coord`);
  assert.equal((await f.json(['ask', 'Which name?'], { env: siblingEnv })).to, `agent:${run.id}/coord`);
  f.release(coord);
  assert.equal((await f.finished(run, 'coord')).state, 'completed');

  const handover = await f.json(['takeover', run.id, 'coord'], { env });
  assert.equal(handover.stopped, false);
  assert.equal(handover.stateBefore, 'completed');
  assert.equal(handover.report, 'Coordinator hand-back.');
  assert.deepEqual(handover.questions.map((q) => [q.run, q.task, q.question]).sort(), [[nested.id, 'sub', 'Which schema?'], [run.id, 'sibling', 'Which name?']].sort());
  assert.ok(handover.unread.some((m) => m.kind === 'question'), JSON.stringify(handover.unread));
  assert.ok(handover.next.some((n) => n.includes(`send ${nested.id} sub`)));
  const record = readJson(f.taskFile(run, 'coord'));
  assert.ok(record.takenOver && record.closedAt);
  assert.ok(alive(sibling.pid) && alive(sub.pid));

  // A second call shows the hand-over again; the unread messages were shown once.
  const again = await f.command(['hijack', run.id, 'coord'], { env });
  assert.match(again.stdout, /it was taken over at/);
  assert.doesNotMatch(again.stdout, /unread in its inbox/);
  assert.equal(readJson(f.taskFile(run, 'coord')).takenOver.at, record.takenOver.at);

  // The questions the children asked the coordinator are the launcher's now: on the board, and in
  // every wait until answered, in its run and in the run taken over.
  const asking = await f.json(['wait', run.id, '--timeout', '20s'], { code: 5, env });
  const asks = (woke) => woke.questions.map((q) => `${q.run || run.id}/${q.task}:${q.text}`).sort();
  assert.deepEqual(asks(asking), [`${nested.id}/sub:Which schema?`, `${run.id}/sibling:Which name?`].sort());
  assert.equal((await row(f, run, 'sibling', env)).sessionQuestion.text, 'Which name?');

  // New questions go to the launching session, whose wait wakes for them.
  assert.match((await f.command(['ask', 'Ship it?'], { env: subEnv })).stdout, /asked your orchestrator/);
  assert.match((await f.command(['ask', 'Rename it?'], { env: siblingEnv })).stdout, /asked your orchestrator/);
  await f.command(['tell', 'Schema migrated'], { env: subEnv });
  const woke = await f.json(['wait', run.id, '--timeout', '20s'], { code: 5, env });
  assert.deepEqual(asks(woke), asks(asking));
  assert.deepEqual(woke.questions.map((q) => q.open), [2, 2]);
  assert.deepEqual(woke.notes.map((n) => [n.from, n.text]), [[`agent:${nested.id}/sub`, 'Schema migrated']]);
  assert.ok(woke.attention.some((a) => a.run === nested.id && a.task === 'sub' && a.kind === 'question'), JSON.stringify(woke.attention));
  // One answer from the launcher answers both of a child's questions.
  await f.command(['send', nested.id, 'sub', 'b'], { env });
  await f.command(['send', run.id, 'sibling', 'no'], { env });
  assert.equal((await row(f, run, 'sibling', env)).sessionQuestion, undefined);
  assert.equal((await f.json(['status', nested.id], { env })).tasks.find((x) => x.id === 'sub').sessionQuestion, undefined);

  // A result nobody read in the run taken over ends the launcher's wait, as one in its own run does.
  f.release(sub);
  await f.finished(nested, 'sub');
  const unread = await f.json(['wait', run.id, '--timeout', '20s'], { env });
  assert.deepEqual(unread.unreadBelow.map((x) => `${x.run}/${x.task}`), [`${nested.id}/sub`]);
  assert.equal((await row(f, run, 'sibling', env)).state, 'running');
});

test('a coordinator that runs again gets back the runs its launcher re-parented while it had ended', async (t) => {
  const f = await fixture(t);
  const { run, env, coord, nested, sub } = await coordinatorWithChildren(f, 'to-back', 'claude-to-back');
  const runJson = () => readJson(path.join(nested.dir, 'run.json'));
  const noticeOf = (id) => eventually(() => {
    const file = path.join(nested.dir, 'tasks', id, 'attempt-1', 'parent-notice.json');
    const value = fs.existsSync(file) ? readJson(file) : null;
    return value?.skipped || value?.sentAt ? value : null;
  }, `the finish notice of ${id} was not recorded`);

  // The coordinator ends a turn; the launcher reads it and acts in the run it created.
  f.release(coord);
  await f.finished(run, 'coord');
  await f.command(['result', run.id, 'coord'], { env });
  assert.equal(runJson().orchestrator.agent, 'delegated-agent', 'result re-parented the run');
  const sent = await f.command(['send', nested.id, 'sub', 'hold on'], { env });
  assert.match(sent.stderr, /it is yours, and its tasks report to you, until the coordinator runs again/);
  assert.equal(runJson().takenOverFrom.auto, true);
  const late = await f.json(['start', nested.id, 'late', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'The launcher adds a check meanwhile', '--brief', f.brief('to-back-late', { hold: true })], { env });
  await f.ready(late);
  assert.equal(readJson(f.taskFile(nested, 'late')).startedBy, null);

  // The launcher resumes the coordinator: the run is its own again.
  const resumed = await f.command(['start', run.id, 'coord', '--brief', f.brief('to-back-again', { hold: true }), '--json'], { env });
  assert.match(resumed.stderr, new RegExp(`run ${nested.id} is coordinator coord's again`));
  const again = JSON.parse(resumed.stdout);
  await f.ready(again);
  assert.equal(again.attempt, 2);
  assert.deepEqual([runJson().orchestrator.agent, runJson().orchestrator.parentRun, runJson().orchestrator.parentTask], ['delegated-agent', run.id, 'coord']);
  assert.equal(runJson().takenOverFrom, undefined);

  // Its child's finish reaches it, and it accepts the child there with no refusal.
  f.release(sub);
  const notice = await noticeOf('sub');
  assert.equal(notice.to, `${run.id}/coord`);
  assert.ok(notice.sentAt, JSON.stringify(notice));
  await f.command(['accept', nested.id, 'sub', '--note', 'checked'], { env: coordinatorEnv(run, again) });
  assert.ok(readJson(f.taskFile(nested, 'sub')).acceptedAt || readJson(f.taskFile(nested, 'sub')).closedAt);

  // The task the launcher started meanwhile still reports to the launcher (startedBy null): its
  // finish wakes the launcher's wait, and nothing about it reaches the coordinator.
  assert.equal(readJson(f.taskFile(nested, 'late')).startedBy, null);
  f.release(late);
  const woke = await f.json(['wait', nested.id, 'late', '--timeout', '20s'], { env });
  assert.equal(woke.tasks.find((x) => x.id === 'late').state, 'completed');
  const coordInbox = fs.readFileSync(path.join(run.dir, 'tasks', 'coord', 'inbox.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(coordInbox.some((m) => m.about?.task === 'sub'), JSON.stringify(coordInbox));
  assert.ok(!coordInbox.some((m) => m.about?.task === 'late'), JSON.stringify(coordInbox));
});

test('a task the coordinator started in a run one of its children created reports to that child after takeover', async (t) => {
  const f = await fixture(t);
  const { run, env, coordEnv, nested, sub } = await coordinatorWithChildren(f, 'to-deep', 'claude-to-deep');
  const subEnv = { AGENT_ORCH_DEPTH: '2', AGENT_ORCH_RUN: nested.id, AGENT_ORCH_TASK: 'sub' };
  const deep = await f.newRun('to-deep-below', subEnv);
  const helper = await f.json(['start', deep.id, 'helper', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'A task the coordinator starts below a child', '--brief', f.brief('to-deep-helper', { hold: true })], { env: coordEnv });
  await f.ready(helper);
  assert.deepEqual(readJson(f.taskFile(deep, 'helper')).startedBy, { run: run.id, task: 'coord' });

  await f.json(['takeover', run.id, 'coord'], { env });
  assert.equal(readJson(path.join(deep.dir, 'run.json')).orchestrator.parentTask, 'sub');
  f.release(helper);
  const notice = await eventually(() => {
    const file = path.join(deep.dir, 'tasks', 'helper', 'attempt-1', 'parent-notice.json');
    const value = fs.existsSync(file) ? readJson(file) : null;
    return value?.skipped || value?.sentAt ? value : null;
  }, 'the finish notice of the helper was not recorded');
  assert.equal(notice.to, `${nested.id}/sub`);
  assert.ok(alive(sub.pid));
});

test('the launcher acting in the run of an ended coordinator re-parents it once, with no takeover', async (t) => {
  const f = await fixture(t);
  const { run, env, coord, nested, sub } = await coordinatorWithChildren(f, 'to-auto', 'claude-to-auto');
  const other = { CLAUDE_CODE_SESSION_ID: 'claude-someone-else', CODEX_THREAD_ID: 'claude-someone-else' };
  const launcherOf = () => readJson(path.join(nested.dir, 'run.json')).orchestrator;

  // Not while the coordinator runs.
  await f.command(['send', nested.id, 'sub', 'hello'], { env });
  assert.equal(launcherOf().agent, 'delegated-agent');
  f.release(coord);
  await f.finished(run, 'coord');
  await f.command(['result', run.id, 'coord'], { env });
  // Not for another session.
  await f.command(['worktree', nested.id, 'elsewhere', '--no-prep'], { code: 4, env: other });
  assert.equal(launcherOf().agent, 'delegated-agent');
  // Nor for a takeover that is refused.
  const refused = await f.command(['takeover', nested.id, 'sub'], { code: 2, env });
  assert.match(refused.stderr, /not a coordinator[\s\S]*Nothing was changed/);
  assert.doesNotMatch(refused.stderr, /which has ended: it is yours/);
  assert.equal(launcherOf().agent, 'delegated-agent');

  const started = await f.command(['start', nested.id, 'late', '--agent', 'claude', '--tier', 'light', '--read-only',
    '--why', 'The launcher continues the job', '--brief', f.brief('late')], { env });
  assert.match(started.stderr, new RegExp(`run ${nested.id} was created by coordinator coord of run ${run.id}, which has ended: it is yours`));
  assert.equal(launcherOf().sessionId, 'claude-to-auto');
  assert.equal(readJson(path.join(nested.dir, 'run.json')).takenOverFrom.parentTask, 'coord');
  assert.equal(readJson(f.taskFile(nested, 'late')).startedBy, null);
  const second = await f.command(['send', nested.id, 'sub', 'second'], { env });
  assert.doesNotMatch(second.stderr, /which has ended: it is yours/);
  assert.match((await f.command(['status', nested.id], { env })).stdout, /launched by \w+ session claude-t.*taken over from coordinator coord/);
  assert.equal(readJson(f.taskFile(run, 'coord')).takenOver, undefined);

  // The task the coordinator started there reports to the launcher.
  await f.finished(nested, 'late');
  await f.command(['result', nested.id, 'late'], { env });
  const woke = JSON.parse((await f.waitAfterPoll([run.id, '--timeout', '20s', '--json'], () => f.release(sub), { code: 5, env })).stdout);
  assert.ok(woke.attention.some((a) => a.run === nested.id && a.task === 'sub'), JSON.stringify(woke.attention));
  const notice = await eventually(() => {
    const file = path.join(nested.dir, 'tasks', 'sub', 'attempt-1', 'parent-notice.json');
    const value = fs.existsSync(file) ? readJson(file) : null;
    return value?.skipped || value?.sentAt ? value : null;
  }, 'the finish notice of the nested child was not recorded');
  assert.equal(notice.to, undefined);
});
