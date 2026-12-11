import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, jsonl } from './helpers.mjs';

// A coordinator started in a run whose launcher already runs tasks takes those tasks over: their
// questions, finish notices, notes and unread results go to the coordinator while it runs, and back
// to the launcher once it ends (references/coordinator.md, "Handing running tasks over").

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

// The environment of a task's own agent, as `start` gives it.
const taskEnv = (run, id) => ({ AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: id });

const inboxOf = (run, id) => {
  const file = path.join(run.dir, 'tasks', id, 'inbox.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};

// A run whose launcher started `builders` (held, each writing in its own folder, as in its own
// worktree), then a coordinator (held) in the same run.
async function handedOver(f, name, builders = ['builder']) {
  const run = await f.newRun(name);
  const env = launcher(f, run, `claude-${name}`);
  const tasks = {};
  for (const id of builders) {
    const cd = path.join(f.root, `checkout-${id}`);
    fs.mkdirSync(cd, { recursive: true });
    tasks[id] = await f.start(run, id, { config: { hold: true }, flags: ['--cd', cd], env });
    await f.ready(tasks[id]);
  }
  const coord = await f.json(['start', run.id, 'coord', '--coordinator', '--why', 'Takes over the running builders',
    '--brief', f.brief(`${name}-coord`, { hold: true, finalMessage: 'Coordinator hand-back.' })], { env });
  await f.ready(coord);
  return { run, env, coord, tasks };
}

test('a question from a task started before the coordinator goes to the running coordinator', async (t) => {
  const f = await fixture(t);
  const { run } = await handedOver(f, 'handover-ask');

  const asked = await f.json(['ask', 'Which schema should the migration use?', '--options', 'a|b', '--recommend', 'a'], { env: taskEnv(run, 'builder') });
  assert.equal(asked.to, `agent:${run.id}/coord`, 'the question went to the launcher, not to the running coordinator');
  const question = inboxOf(run, 'coord').find((m) => m.kind === 'question' && m.about?.task === 'builder');
  assert.ok(question, 'the coordinator has no question in its inbox');
  assert.match(question.text, /Which schema should the migration use\?/);
});
