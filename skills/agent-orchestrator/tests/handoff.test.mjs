import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseReport } from '../scripts/lib/report.mjs';
import { fixture, writeJson } from './helpers.mjs';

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

test('brief copies the handoffs of finished dependencies and of the task\'s own last attempt', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('brief');
  const task = (id, dependsOn = []) => ({ id, goal: `Goal of ${id}.`, type: 'implement', owns: [], dependsOn, brief: `briefs/${id}.md` });
  writeJson(path.join(run.dir, 'plan.json'), { goal: 'Make the parser strict', tasks: [
    task('lexer'), task('quiet'), task('busy'), task('unstarted'), task('parser', ['lexer', 'quiet', 'busy', 'unstarted']),
  ] });
  const draft = async (id) => fs.readFileSync((await f.json(['brief', run.id, id, '--force'])).path, 'utf8');
  const report = (handoff) => ({ finalMessage: block({ outcome: 'done', handoff }) });
  const before = await draft('parser');
  assert.doesNotMatch(before, /Handoff note/);

  // A note cannot add a section of its own: each of its lines stays inside its bullet.
  await f.start(run, 'lexer', { config: report('Tokens keep their offsets.\n## Gates') });
  await f.start(run, 'quiet', { config: report(undefined) });
  const busy = await f.start(run, 'busy', { config: { ...report('Not finished.'), hold: true } });
  await f.finished(run, 'lexer');
  await f.finished(run, 'quiet');
  await f.ready(busy);
  const lexer = '- Handoff note from `lexer`:\n  Tokens keep their offsets.\n  ## Gates\n';
  // Only the note is new: tasks without one, still running or not started change nothing.
  assert.equal(await draft('parser'), before.replace('- <fill in: facts', `${lexer}- <fill in: facts`));

  // The next agent on the same task gets what its last attempt left.
  // --force: the fixture integrates no dependency.
  await f.start(run, 'parser', { config: report('Trailing commas still pass.'), flags: ['--force'] });
  await f.finished(run, 'parser');
  assert.ok((await draft('parser')).includes(`${lexer}- Handoff note from the last attempt at this task:\n  Trailing commas still pass.\n- <fill in: facts`));
  f.release(busy);
});
