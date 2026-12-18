import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from './helpers.mjs';

// A Claude relay that ended its turn with a report while its own background command runs: the shared
// row has `reported`, and its phase follows the review of that report. `recover` and the dashboard
// must say that it reported and still holds background processes, not only that it runs.
const background = 'node server.mjs';
const report = (outcome = 'done', decisions = []) => `Server ready.\n\`\`\`orch-result\n${JSON.stringify({ outcome, decisions })}\n\`\`\``;

async function startReported(f, run, id, { message = report(), flags = ['--no-edit'], env } = {}) {
  const task = await f.start(run, id, { flags, env, config: {
    hold: true, reportWhileHeld: true, finalMessage: message,
    extraEvents: [
      { type: 'assistant', message: { id: 'start', content: [{ type: 'tool_use', id: 'bg', name: 'Bash', input: { command: background, run_in_background: true } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bg', content: 'Command running in background with ID: b1' }] }, tool_use_result: { backgroundTaskId: 'b1' } },
    ],
  } });
  await f.ready(task);
  return task;
}

const rowOf = async (f, run, id) => (await f.json(['status', run.id])).tasks.find((row) => row.id === id);
const groupLine = (text, label) => text.split('\n').find((line) => line.startsWith(`  ${label} (`));

test('recover lists a reported task under its own heading, with its next command, and not as running or awaiting review', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await startReported(f, run, 'server');
  const busy = await f.start(run, 'busy', { config: { hold: true }, flags: ['--no-edit'] });
  await f.ready(busy);
  await f.start(run, 'done', { config: { finalMessage: 'Docs updated.' }, flags: ['--no-edit'] });
  await f.finished(run, 'done');
  const row = await rowOf(f, run, 'server');
  assert.equal(row.state, 'running');
  assert.equal(row.phase, 'awaiting-review');
  assert.ok(row.reported);

  const text = (await f.command(['recover', run.id])).stdout;
  const lines = text.split('\n');
  const heading = groupLine(text, 'reported, still holding background processes');
  assert.ok(heading, text);
  assert.match(heading, /\(1\): server \(claude, [^,]+, background command `node server\.mjs`/);
  assert.match(lines[lines.indexOf(heading) + 1], new RegExp(`^    next: node \\S+ result ${run.id} server `));
  assert.match(lines[lines.indexOf(heading) + 1], new RegExp(`close ${run.id} server`));
  // The other tasks keep their own groups and next commands, and the reported one is in neither.
  assert.match(groupLine(text, 'running'), /^  running \(1\): busy \(/);
  assert.match(lines[lines.indexOf(groupLine(text, 'running')) + 1], new RegExp(`next: node \\S+ wait ${run.id} --timeout 0`));
  assert.equal(groupLine(text, 'awaiting review').replace(/ \(waited[^)]*\)/, ''), '  awaiting review (1): done');
  assert.ok(lines.indexOf(groupLine(text, 'running')) < lines.indexOf(heading), 'the reported group follows the running one');
  const groupHeadings = lines.filter((line) => /^  \S.* \(\d+\): /.test(line)).join('\n');
  assert.equal((groupHeadings.match(/\bserver \(/g) || []).length, 1, 'the task is listed once');

  const groups = (await f.json(['recover', run.id])).runs[0].groups;
  assert.deepEqual(groups.running, ['busy']);
  assert.deepEqual(groups['awaiting-review'].map((r) => r.id), ['done']);
  assert.deepEqual(groups.reported.map((r) => [r.id, r.turn, r.phase, r.background]), [['server', row.reported.turn, 'awaiting-review', background]]);
});

test('recover names the final report path that the row carries', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await startReported(f, run, 'server');
  const row = await rowOf(f, run, 'server');
  // The shared row says where the reported turn was written; recover shows that, not its own guess.
  assert.equal(row.reported.path, path.join(row.outDir, 'final.txt'));
  assert.equal(fs.readFileSync(row.reported.path, 'utf8'), report());

  const text = (await f.command(['recover', run.id])).stdout;
  assert.match(groupLine(text, 'reported, still holding background processes'), new RegExp(`, final report ${row.reported.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)$`));
  const [listed] = (await f.json(['recover', run.id])).runs[0].groups.reported;
  assert.equal(listed.path, row.reported.path);

  // The relay overwrites final.txt at its next turn end, so the row then points at a copy of the
  // reported turn instead, and recover follows the row.
  fs.writeFileSync(path.join(row.outDir, 'final.txt'), 'A later turn.');
  const moved = (await rowOf(f, run, 'server')).reported.path;
  assert.notEqual(moved, path.join(row.outDir, 'final.txt'));
  assert.equal(fs.readFileSync(moved, 'utf8'), report());
  assert.ok((await f.command(['recover', run.id])).stdout.includes(`, final report ${moved})`));
  assert.equal((await f.json(['recover', run.id])).runs[0].groups.reported[0].path, moved);
});

test('recover keeps a reported task in its group through each phase of its review', async (t) => {
  const f = await fixture(t);
  const parent = await f.newRun('parent');
  await f.start(parent, 'lead', { flags: ['--read-only'] });
  await f.finished(parent, 'lead');
  const env = { AGENT_ORCH_RUN: parent.id, AGENT_ORCH_TASK: 'lead', AGENT_ORCH_DEPTH: '1' };
  const run = await f.newRun('helpers', env);
  await startReported(f, run, 'reviewed', { env });
  await startReported(f, run, 'asks', { env, message: report('partial', [{ question: 'Keep the server running?' }]) });
  await f.json(['accept', run.id, 'reviewed', '--unverified', 'test fixture'], { env });
  assert.equal((await rowOf(f, run, 'reviewed')).phase, 'accepted');
  assert.equal((await rowOf(f, run, 'asks')).phase, 'needs-decision');

  const text = (await f.command(['recover', run.id])).stdout;
  const heading = groupLine(text, 'reported, still holding background processes');
  assert.match(heading, /\(2\): reviewed \(claude, [^)]*, accepted[^)]*\), asks \(claude, [^)]*, needs decision[^)]*\)$/);
  assert.equal(groupLine(text, 'accepted, not integrated'), undefined);
  assert.equal(groupLine(text, 'needs decision'), undefined);
  assert.match(text, new RegExp(`next: node \\S+ result ${run.id} <task> `), 'two tasks share the next command');

  const groups = (await f.json(['recover', run.id])).runs[0].groups;
  assert.deepEqual(groups.reported.map((r) => [r.id, r.phase]), [['reviewed', 'accepted'], ['asks', 'needs-decision']]);
  assert.deepEqual([groups.accepted, groups['needs-decision'], groups.running], [[], [], []]);
  const lead = await f.start(parent, 'lead', { flags: ['--read-only'] });
  assert.match(fs.readFileSync(path.join(lead.outDir, 'orch-brief.md'), 'utf8'), /`asks`.*running, needs your decision/);
  await f.finished(parent, 'lead');
});

test('recover groups a task that finished as before, and one that reported before the relay exited', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const task = await startReported(f, run, 'server');
  assert.ok(groupLine((await f.command(['recover', run.id])).stdout, 'reported, still holding background processes'));
  // Once the relay exits, the task has a result and no longer holds background processes.
  f.release(task);
  await f.finished(run, 'server');
  const after = (await f.command(['recover', run.id])).stdout;
  assert.equal(groupLine(after, 'reported, still holding background processes'), undefined);
  assert.match(groupLine(after, 'awaiting review'), /^  awaiting review \(1\): server \(/);
  assert.deepEqual((await f.json(['recover', run.id])).runs[0].groups.reported, []);
});

test('the dashboard says a reported task waits for its launcher and still runs, from the same reported state', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('reported-board');
  f.launchingSession(run, 'session-reported');
  await startReported(f, run, 'server');
  await f.start(run, 'done', { config: { finalMessage: 'Docs updated.' }, flags: ['--no-edit'] });
  await f.finished(run, 'done');
  const row = await rowOf(f, run, 'server');
  const board = await f.dashboard();
  const section = async () => (await board.json('/api/state')).find((s) => s.orchestrator?.sessionId === 'session-reported');
  const s = await section();
  assert.ok(s, 'section for the launching session');

  // The lane item and the digest entry come from the row's reported state, not only from its phase.
  const item = s.attention.find((a) => a.id === 'server');
  assert.deepEqual([item.kind, item.label, item.to], ['awaiting-review', 'awaiting review', 'agent']);
  assert.match(item.reason, /^waiting (\d+m)?\d+s · reported done, still holds its background work$/);
  const finished = s.attention.find((a) => a.id === 'done');
  assert.match(finished.reason, /^waiting (\d+m)?\d+s$/, 'a finished task is described as before');
  const entry = s.digest[0];
  assert.equal(entry.count, 2);
  assert.deepEqual(entry.tasks.map((x) => [x.id, x.reported, x.outcome]).sort(), [['done', false, null], ['server', true, 'done']]);

  // The row keeps running and carries the reported turn, whose message the detail panel shows as its report.
  const shown = s.tasks.find((r) => r.id === 'server');
  assert.equal(shown.state, 'running');
  assert.equal(shown.reported.turn, row.reported.turn);
  assert.equal(shown.finalMessage, report());
  assert.equal(s.tasks.find((r) => r.id === 'done').finalMessage, 'Docs updated.');
});

test('a reported task with an unread message stays in the dashboard digest as reported', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('reported-unreachable');
  const owner = f.launchingSession(run, 'session-unreachable');
  await startReported(f, run, 'server');
  await f.command(['send', run.id, 'server', 'Please also check the port.'], { env: owner });
  assert.equal((await rowOf(f, run, 'server')).inbox.unread, 1);
  const board = await f.dashboard();
  const s = (await board.json('/api/state')).find((x) => x.orchestrator?.sessionId === 'session-unreachable');
  // The lane puts the message first; the report is still waiting for review.
  assert.equal(s.attention.find((a) => a.id === 'server').kind, 'unreachable');
  assert.deepEqual(s.digest[0].tasks.map((x) => [x.id, x.reported]), [['server', true]]);
});
