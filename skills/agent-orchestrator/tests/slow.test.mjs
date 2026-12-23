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
const about = (actual, minutes) => assert.ok(Math.abs(actual - minutes * MIN) < 5000, `${actual} is not about ${minutes}m`);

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
  assert.equal(commandGroup('bash tools/test.sh tests/a.mjs'), 'bash test.sh <path>');
  assert.equal(commandGroup('node /opt/x/orch.mjs wait run-12'), 'node orch.mjs wait run-N');
  assert.equal(commandGroup('git commit -m "a private message"'), 'git commit -m <text>');
  for (const secret of ['curl -H "Authorization: Bearer abcdefghijklmnop" https://example.org/x', 'deploy --token hunter2hunter', 'deploy --api-key=hunter2hunter', `gh auth ghp_${'a1'.repeat(15)}`, 'API_TOKEN=hunter2hunter deploy', 'deploy "unclosed hunter2hunter']) {
    assert.doesNotMatch(commandGroup(secret), /hunter|abcdef|ghp_|example/, secret);
  }
});

test('slow --json ranks shell commands by total time over a run', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await finished(f, run, 'one', [...claudeCommand('npm test -- tests/a.mjs', 50, 4), ...claudeCommand('git status', 40, 1)]);
  await finished(f, run, 'two', [...claudeCommand('npm test -- tests/b.mjs', 30, 6, { code: 1 })]);
  const { entries } = await f.json(['slow', run.id]);
  assert.deepEqual(entries.map((e) => [e.kind, e.what, e.count, e.failed]), [['command', 'npm test -- <path>', 2, 1], ['command', 'git status', 1, 0]]);
  about(entries[0].ms, 10);
  about(entries[0].longestMs, 6);
  assert.deepEqual(entries[0].worst, { run: run.id, task: 'two', attempt: 1 });
});
