import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReport } from '../scripts/lib/report.mjs';
import { fixture } from './helpers.mjs';

const block = (value) => `\`\`\`orch-result\n${JSON.stringify(value)}\n\`\`\``;

test('parseReport trims and cuts the handoff, and reads none from anything but a string', () => {
  const handoff = (value) => parseReport(block({ outcome: 'done', handoff: value })).handoff;
  assert.equal(handoff('  Port is taken.\nRun setup first.\n '), 'Port is taken.\nRun setup first.');
  assert.equal(handoff(` ${'x'.repeat(1500)}`), 'x'.repeat(1000));
  for (const value of [undefined, null, '', '  \n ', 7, true, ['note'], { note: 'x' }]) assert.equal(handoff(value), null, JSON.stringify(value));
});

test('result shows a handoff under its own heading, and nothing without one', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('result');
  await f.start(run, 'with', { config: { finalMessage: block({ outcome: 'done', handoff: ' Port is taken.\nRun setup first. ' }) } });
  await f.start(run, 'without', { config: { finalMessage: block({ outcome: 'done' }) } });
  await f.finished(run, 'with');
  await f.finished(run, 'without');

  assert.match((await f.command(['result', run.id, 'with'])).stdout, /\n\nHandoff:\n  Port is taken\.\n  Run setup first\.\n/);
  assert.equal((await f.json(['result', run.id, 'with'])).report.handoff, 'Port is taken.\nRun setup first.');

  assert.doesNotMatch((await f.command(['result', run.id, 'without'])).stdout, /Handoff:/);
  assert.equal('handoff' in (await f.json(['result', run.id, 'without'])).report, false);
});
