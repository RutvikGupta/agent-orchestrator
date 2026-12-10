import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from './helpers.mjs';

const background = 'node server.mjs';
const report = 'Server ready.\n```orch-result\n{"outcome":"done","decisions":[]}\n```';
const ended = (message, id) => [
  { type: 'assistant', message: { id, stop_reason: 'end_turn', content: [{ type: 'text', text: message }] } },
  { type: 'result', subtype: 'success', is_error: false, result: message, session_id: 'fixture-claude' },
];

async function startServer(f, run) {
  const task = await f.start(run, 'server', { config: {
    hold: true, shell: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    extraEvents: [
      { type: 'assistant', message: { id: 'start', content: [{ type: 'tool_use', id: 'bg', name: 'Bash', input: { command: background, run_in_background: true } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bg', content: 'Command running in background with ID: b1' }] }, tool_use_result: { backgroundTaskId: 'b1' } },
      ...ended(report, 'turn-1'),
    ],
  } });
  await f.ready(task);
  fs.writeFileSync(path.join(task.outDir, 'final.txt'), report);
  return task;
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
