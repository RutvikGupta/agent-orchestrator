import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture, readJson } from './helpers.mjs';

test('start --coordinator --agent gemini launches the Gemini relay with the coordinator environment', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('gemini-lead-basic');

  const started = await f.json([
    'start', run.id, 'lead', '--coordinator', '--agent', 'gemini',
    '--why', 'Multi-task job run by a Gemini Neon lead',
    '--brief', f.brief('gemini-lead'),
  ]);
  assert.equal(started.coordinator, true);
  assert.equal(started.agent, 'gemini');
  assert.equal(started.tier, null);
  assert.equal(started.model, 'gemini-4-neon');
  assert.equal(started.effort, 'xhigh');
  assert.match(started.relay, /antigravity-delegate[\\/]scripts[\\/]relay\.mjs$/);

  await f.finished(run, 'lead');
  const inv = readJson(path.join(started.outDir, 'invocation.json'));
  assert.equal(inv.coordinator, '1');
  assert.equal(inv.depth, '1');
  assert.equal(inv.run, run.id);
  assert.equal(inv.task, 'lead');
  assert.ok(inv.envKeys.includes('AGENT_ORCH_COORDINATOR_ATTEMPT'));
  assert.ok(inv.envKeys.includes('AGENT_ORCH_INBOX_HOOK'));
  assert.equal(inv.argv[inv.argv.indexOf('--model') + 1], 'gemini-4-neon');
  assert.equal(inv.argv[inv.argv.indexOf('--effort') + 1], 'xhigh');
});
