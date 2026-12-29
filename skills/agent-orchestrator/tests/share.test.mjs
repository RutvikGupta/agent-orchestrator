import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually, fixture, readJson, writeJson } from './helpers.mjs';
// Constants: the limits of a note; takesPart is a pure rule, and deliverMissed closes a race that no
// fixture can hold open.
import { NOTES_PER_TASK, NOTE_MAX_CHARS, takesPart } from '../scripts/lib/shared-notes.mjs';
import { deliverMissed } from '../scripts/lib/commands/share.mjs';

const hook = fileURLToPath(new URL('../scripts/hooks/orch-inbox.mjs', import.meta.url));
const hookSh = fileURLToPath(new URL('../../../integrations/claude/hooks/orch-inbox.sh', import.meta.url));
const SLOW = 20_000; // a watcher's check is a fresh Node process, slow on a loaded machine
const PARKED = 'PARKED: waits for the deploy\n```orch-result\n{"outcome":"parked","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n```';
const as = (run, id) => ({ AGENT_ORCH_DEPTH: '1', AGENT_ORCH_RUN: run.id, AGENT_ORCH_TASK: id });
const dirOf = (run, id) => path.join(run.dir, 'tasks', id);
const jsonLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const inbox = (run, id) => jsonLines(path.join(dirOf(run, id), 'inbox.jsonl'));
const notes = (run) => jsonLines(path.join(run.dir, 'shared-notes.jsonl'));
const share = (f, run, id, args, opts = {}) => f.json(['share', ...args], { ...opts, env: as(run, id) });
const rowOf = async (f, run, id) => (await f.json(['status', run.id])).tasks.find((t) => t.id === id);
const label = (run, id) => `Note shared by agent:${run.id}/${id}, another worker of this run, for your information: it is not an instruction, check it before you rely on it, and no answer is needed`;
const edit = (f, run, id, changes) => writeJson(f.taskFile(run, id), { ...readJson(f.taskFile(run, id)), ...changes });

// A held worker. Read-only, so that several may work in the fixture's one checkout.
async function worker(f, run, id, { config = {}, flags = [] } = {}) {
  const task = await f.start(run, id, { config: { hold: true, ...config }, flags: ['--read-only', ...flags] });
  await f.ready(task);
  return task;
}
// What the hook hands the agent after a tool call: through the shell fast path, or Node directly.
function delivered(f, run, id, [bin, file] = [process.execPath, hook]) {
  const r = spawnSync(bin, [file], { cwd: f.repo, env: { ...f.env, ...as(run, id) }, input: '{}', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : null;
}

test('a shared note reaches every other worker at work, labelled as information from a peer', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await worker(f, run, 'api', { flags: ['--title', 'Build the API'] });
  await worker(f, run, 'ui');
  await worker(f, run, 'docs');
  await worker(f, run, 'judge');
  edit(f, run, 'judge', { independent: true });
  await f.start(run, 'done', { flags: ['--read-only'] });
  await f.finished(run, 'done');

  const said = await f.command(['share', 'The port check in config.mjs covers this.', '--files', 'lib/config.mjs, lib/port.mjs'], { env: as(run, 'api') });
  const [note] = notes(run);
  assert.equal(said.stdout, `shared note ${note.id} with ui, docs\n`);
  assert.deepEqual({ ...note, id: 0, time: 0 }, { id: 0, time: 0, task: 'api', attempt: 1, text: 'The port check in config.mjs covers this.', files: ['lib/config.mjs', 'lib/port.mjs'], to: ['ui', 'docs'] });
  assert.deepEqual([inbox(run, 'api'), inbox(run, 'judge'), inbox(run, 'done')], [[], [], []], 'not its author, an independent task or a finished one');
  const [stored] = inbox(run, 'ui');
  assert.deepEqual([stored.kind, stored.from], ['shared', `agent:${run.id}/api`]);

  // The dashboard's row keeps what the note is; nothing counts it as waiting.
  const { inbox: row } = await rowOf(f, run, 'ui');
  assert.deepEqual([row.unread, row.unreadMessages, row.delivery], [0, [], undefined]);
  assert.deepEqual(row.messages.map((m) => [m.kind, m.from, m.read]), [['shared', `agent:${run.id}/api`, false]]);

  const text = 'The port check in config.mjs covers this. (files: lib/config.mjs, lib/port.mjs)';
  assert.equal(delivered(f, run, 'ui'), `${label(run, 'api')} (${stored.time}): ${text}`);
  assert.equal(delivered(f, run, 'ui'), null, 'it was marked read');
  // The event log names the worker that shared it, not the orchestrator.
  const dash = await f.dashboard();
  const { events } = await (await dash.get(`api/events?run=${run.id}&task=ui`)).json();
  assert.deepEqual(events.filter((e) => ['sent', 'received'].includes(e.kind)).map((e) => e.text), [
    `Note shared by task ${run.id}/api: ${text}`,
    `The agent received a shared note: ${text}`,
  ]);
  const read = await f.command(['inbox', run.id, 'docs', '--ack'], { env: as(run, 'docs') });
  assert.ok(read.stdout.includes(`${label(run, 'api')}, ${inbox(run, 'docs')[0].time}\n${text}\n\nmarked 1 message as read`), read.stdout);
  assert.doesNotMatch(read.stdout, /you started|comes first/);

  // Once all is read the shell hook skips Node; the next note passes through it as any message does.
  assert.equal(fs.existsSync(path.join(dirOf(run, 'ui'), 'inbox-acked')), true);
  assert.equal(delivered(f, run, 'ui', ['/bin/bash', hookSh]), null);
  await share(f, run, 'docs', ['The fixtures need port 0.']);
  assert.match(delivered(f, run, 'ui', ['/bin/bash', hookSh]), /^Note shared by agent:\S+\/docs, .*: The fixtures need port 0\.$/);

  const listed = await f.command(['share'], { env: as(run, 'ui') });
  assert.match(listed.stdout, /^other workers of run /);
  assert.match(listed.stdout, /^ {2}api \(running\): Build the API/m);
  assert.doesNotMatch(listed.stdout, /^ {2}(ui|judge) /m);
  assert.match(listed.stdout, /\] docs, \S+: The fixtures need port 0\.$/m);
  const anywhere = await f.json(['share', '--list', run.id]);
  assert.deepEqual([anywhere.workers.map((w) => w.id).sort(), anywhere.notes.length], [['api', 'docs', 'done', 'ui'], 2]);
});

test('share refuses what is no note, and records the same text only once', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await worker(f, run, 'api');
  await worker(f, run, 'ui');
  const refuse = async (args, why, id = 'api') => assert.match((await f.command(['share', ...args], { code: 2, env: id ? as(run, id) : {} })).stderr, why);
  await refuse(['A fact'], /for a worker of a run.*send RUN TASK/, null);
  await refuse(['  '], /the note is empty/);
  await refuse(['--files', 'a.mjs'], /the note is empty/);
  await refuse(['one\ntwo'], /a note is one line/);
  await refuse(['x'.repeat(NOTE_MAX_CHARS + 1)], /has 401 characters.*shorten it/);
  edit(f, run, 'ui', { reviews: { run: run.id, task: 'api' } });
  await refuse(['A fact'], /takes no part.*final report/, 'ui');
  await refuse([], /takes no part/, 'ui');
  edit(f, run, 'ui', { reviews: undefined });
  assert.deepEqual(notes(run), []);

  const { note } = await share(f, run, 'api', ['The Parser is in lib/a.mjs']);
  const again = await f.command(['share', ' the parser  is in LIB/a.mjs'], { env: as(run, 'ui') });
  assert.equal(again.stdout, `not shared again: api already shared this as note ${note.id}\n`);
  assert.deepEqual([notes(run).length, inbox(run, 'ui').length, inbox(run, 'api').length], [1, 1, 0]);

  const file = path.join(run.dir, 'shared-notes.jsonl');
  for (let n = 1; n < NOTES_PER_TASK; n++) fs.appendFileSync(file, `${JSON.stringify({ ...note, id: `n${n}`, text: `fact ${n}` })}\n`);
  await refuse(['One more fact'], /you have shared 10 notes.*final report/);
  assert.equal((await share(f, run, 'ui', ['One more fact'])).note.task, 'ui', 'the limit is per task');
});

test('two workers that share at the same moment both keep their note', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await worker(f, run, 'api');
  await worker(f, run, 'ui');
  await Promise.all([share(f, run, 'api', ['Fact from api']), share(f, run, 'ui', ['Fact from ui'])]);
  assert.deepEqual(notes(run).map((n) => n.text).sort(), ['Fact from api', 'Fact from ui']);
  assert.deepEqual([inbox(run, 'api').map((m) => m.text), inbox(run, 'ui').map((m) => m.text)], [['Fact from ui'], ['Fact from api']]);
});

test('a shared note ends no nap, wait or question, raises no attention and holds nobody back; an ordinary message still does', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await worker(f, run, 'api');
  const ui = await worker(f, run, 'ui');

  // `nap`, and through the same check (inboxWake) `wait`, `heavy` and the waits of `start` and `dispatch`.
  const napping = async (n) => {
    await eventually(() => fs.existsSync(path.join(ui.outDir, 'naps.json')) && readJson(path.join(ui.outDir, 'naps.json')).naps === n, `nap ${n} did not start`);
    await new Promise((resolve) => setTimeout(resolve, 1000)); // past its first look at the inbox
  };
  const nap = f.command(['nap', '5s'], { env: as(run, 'ui') });
  await napping(1);
  await share(f, run, 'api', ['A fact while ui naps']);
  await nap; // exits 0: it slept its time
  const cut = f.command(['nap', '60s'], { code: 6, env: as(run, 'ui') });
  await napping(2);
  await f.command(['send', run.id, 'ui', 'Stop napping']);
  assert.match((await cut).stdout, /Stop napping/);
  await f.command(['inbox', run.id, 'ui', '--ack'], { env: as(run, 'ui') });

  // The parent's `wait` and the board: a message unread for too long.
  const age = (id) => {
    const file = path.join(dirOf(run, id), 'inbox.jsonl');
    fs.writeFileSync(file, inbox(run, id).map((m) => `${JSON.stringify({ ...m, time: new Date(Date.now() - 3600_000).toISOString() })}\n`).join(''));
  };
  await share(f, run, 'api', ['A fact ui leaves unread']);
  age('ui');
  assert.equal((await rowOf(f, run, 'ui')).unreadWaiting, undefined);
  await f.command(['wait', run.id, '--timeout', '1ms'], { code: 3 });
  // Nothing to push through: an interrupt for a note alone is refused.
  assert.match((await f.command(['steer', run.id, 'ui'], { code: 2 })).stderr, /no queued messages/);

  // A question stays open until an ordinary message answers it.
  const asked = await f.json(['ask', 'Which region?'], { env: as(run, 'ui') });
  await share(f, run, 'api', ['The region list is in regions.json']);
  assert.deepEqual((await f.json(['questions', run.id])).questions.map((q) => q.id), [asked.id]);
  await f.command(['send', run.id, 'ui', 'eu']);
  assert.deepEqual((await f.json(['questions', run.id])).questions, []);
  age('ui');
  const alert = await f.json(['wait', run.id, '--timeout', '5s'], { code: 5 });
  assert.deepEqual(alert.unreadMessages.map((m) => m.text), ['eu']);

  // It finishes with a note unread.
  await f.command(['inbox', run.id, 'ui', '--ack'], { env: as(run, 'ui') });
  await share(f, run, 'api', ['A last fact']);
  f.release(ui);
  assert.equal((await f.finished(run, 'ui')).state, 'completed');
});

test('a shared note leaves an idle lead alone, and an interrupt for another message brings it along', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await worker(f, run, 'api');
  const command = 'bash tmp/watch.sh';
  await worker(f, run, 'lead', { config: { extraEvents: [
    { type: 'assistant', message: { id: 'm-bg', content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Bash', input: { command, run_in_background: true } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Command running in background with ID: b1' }] }, tool_use_result: { backgroundTaskId: 'b1' } },
    { type: 'assistant', message: { id: 'm-end', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Waiting.' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Waiting.', session_id: 'fixture-claude' },
  ] } });
  // A lead's session is resumed at once for a plain message (deliverMessage), but not for a note.
  edit(f, run, 'lead', { coordinator: true });
  assert.equal((await rowOf(f, run, 'lead')).idle.background, command);
  assert.deepEqual((await share(f, run, 'api', ['The build needs Node 18'])).note.to, ['lead']);
  assert.ok(!fs.readdirSync(path.join(dirOf(run, 'lead'), 'attempt-1')).some((name) => name.startsWith('resume-')), 'no interrupt was started');
  await f.command(['wait', run.id, '--timeout', '1ms'], { code: 3 }); // no "unreachable" attention

  edit(f, run, 'lead', { coordinator: undefined });
  const sent = await f.json(['send', run.id, 'lead', 'Use plan B.', '--steer'], { env: { FAKE_RELAY_CONFIG: JSON.stringify({ hold: true }) } });
  assert.equal(sent.steer.resumed, 2);
  const brief = fs.readFileSync(path.join(dirOf(run, 'lead'), 'attempt-2', 'orch-brief.md'), 'utf8');
  assert.ok(brief.includes(`### 1. ${label(run, 'api')} (`), brief);
  assert.match(brief, /The build needs Node 18\n[\s\S]*### 2\. Message from your orchestrator[^\n]*\n\nUse plan B\./);
  assert.deepEqual((await f.json(['inbox', run.id, 'lead'])).messages, []);
});

test('a parked task sleeps through a shared note and gets it with the message that wakes it', async (t) => {
  const f = await fixture(t);
  f.env.FAKE_RELAY_CONFIG = JSON.stringify({ hold: true });
  const run = await f.newRun();
  await worker(f, run, 'api');
  const sit = await worker(f, run, 'sit', { config: { finalMessage: PARKED } });
  await f.command(['park-until', '--every', '30s', '--', process.execPath, '-e', 'process.exit(1)'], { env: as(run, 'sit') });
  const condition = path.join(sit.outDir, 'park-until.json');
  writeJson(condition, { ...readJson(condition), every: 1000 });
  f.release(sit);
  await eventually(async () => (await rowOf(f, run, 'sit')).parked?.watcher === 'alive', 'sit did not park', SLOW);

  assert.deepEqual((await share(f, run, 'api', ['The deploy job is slow'])).note.to, ['sit'], 'a parked task has not finished');
  const since = new Date().toISOString();
  const check = await eventually(() => {
    try {
      const last = readJson(path.join(sit.outDir, 'park-check.json'));
      return last.at > since ? last : null;
    } catch { return null; }
  }, 'the watcher did not check again', SLOW);
  assert.deepEqual(check.events, []);
  assert.equal(readJson(f.taskFile(run, 'sit')).attempt, 1);

  await f.command(['send', run.id, 'sit', 'Carry on without the deploy.']);
  await eventually(() => readJson(f.taskFile(run, 'sit')).attempt === 2, 'the message did not wake it', SLOW);
  await f.ready({ outDir: path.join(dirOf(run, 'sit'), 'attempt-2') });
  const messages = fs.readFileSync(path.join(dirOf(run, 'sit'), 'attempt-2', 'park-messages.md'), 'utf8');
  assert.ok(messages.includes(`## 1. ${label(run, 'api')} (`), messages);
  assert.match(messages, /The deploy job is slow\n[\s\S]*Carry on without the deploy\./);
  await eventually(async () => !(await f.json(['inbox', run.id, 'sit'])).messages.length, 'the messages stayed unread', SLOW);
});

test('an attempt that takes no part does not get the notes an earlier one left unread', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await worker(f, run, 'api');
  const ui = await worker(f, run, 'ui');
  await share(f, run, 'api', ['A fact ui never reads']);
  await f.command(['send', run.id, 'ui', 'Use plan B.']);
  f.release(ui);
  await f.finished(run, 'ui');
  await worker(f, run, 'ui', { flags: ['--independent'] });
  assert.deepEqual((await f.json(['inbox', run.id, 'ui'])).messages.map((m) => m.text), ['Use plan B.']);
});

test('either the task record or its plan entry keeps a task out', async (t) => {
  assert.equal(takesPart({ id: 'a', agent: 'claude', plan: { id: 'a', type: 'implement', agent: 'claude' } }), true);
  for (const out of [{ type: 'review' }, { independent: true }, { untrusted: true }, { agent: 'command' }]) {
    assert.equal(takesPart({ id: 'a', agent: 'claude', ...out, plan: { id: 'a', type: 'implement' } }), false, `record ${JSON.stringify(out)}`);
    assert.equal(takesPart({ id: 'a', agent: 'claude', plan: { id: 'a', type: 'implement', ...out } }), false, `plan ${JSON.stringify(out)}`);
  }

  // A review whose plan entry was removed stays out: its record still holds the entry.
  const f = await fixture(t);
  const run = await f.newRun();
  await f.start(run, 'look', { flags: ['--read-only'] });
  await f.finished(run, 'look');
  edit(f, run, 'look', { plan: { id: 'look', type: 'review' } });
  const again = await f.start(run, 'look', { flags: ['--read-only'] });
  assert.doesNotMatch(fs.readFileSync(path.join(again.outDir, 'orch-brief.md'), 'utf8'), /## Other workers in this run/);
  await f.finished(run, 'look');
});

test('a task that just started gets the notes shared after its brief was written, once', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await worker(f, run, 'ui');
  const note = (id, fields = {}) => ({ id, time: new Date().toISOString(), task: 'api', attempt: 2, text: `fact ${id}`, to: [], ...fields });
  fs.writeFileSync(path.join(run.dir, 'shared-notes.jsonl'), [
    note('in-brief'), note('delivered', { to: ['ui'] }), note('own', { task: 'ui' }), note('missed', { files: ['a.mjs'] }),
  ].map((n) => `${JSON.stringify(n)}\n`).join(''));
  const task = readJson(f.taskFile(run, 'ui'));
  deliverMissed(run, { ...task, independent: true }, new Set());
  assert.deepEqual(inbox(run, 'ui'), []);
  deliverMissed(run, task, new Set(['in-brief']));
  assert.deepEqual(inbox(run, 'ui').map(({ id, text, from, kind, about }) => ({ id, text, from, kind, about })), [
    { id: 'missed', text: 'fact missed (files: a.mjs)', from: `agent:${run.id}/api`, kind: 'shared', about: { run: run.id, task: 'api', attempt: 2 } },
  ]);
});

test('a note is recorded before it is delivered, and share names a worker it could not reach', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  for (const id of ['api', 'ui', 'docs']) await worker(f, run, id);
  // A folder in the place of a file makes the write fail.
  const file = path.join(run.dir, 'shared-notes.jsonl');
  fs.mkdirSync(file);
  assert.match((await f.command(['share', 'A fact'], { code: 1, env: as(run, 'api') })).stderr, /not shared: could not write it/);
  assert.deepEqual([inbox(run, 'ui'), inbox(run, 'docs')], [[], []], 'nothing was delivered');
  fs.rmdirSync(file);
  fs.mkdirSync(path.join(dirOf(run, 'docs'), 'inbox.jsonl'));
  const said = await f.command(['share', 'A fact'], { env: as(run, 'api') });
  const [note] = notes(run);
  assert.equal(said.stdout, `shared note ${note.id} with ui; could not write the inbox of docs\n`);
  assert.deepEqual([note.to, inbox(run, 'ui').length], [['ui', 'docs'], 1]);
});

test('many shared notes push no other message out of the latest messages', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  await worker(f, run, 'ui');
  const file = path.join(dirOf(run, 'ui'), 'inbox.jsonl');
  const add = (id, fields) => fs.appendFileSync(file, `${JSON.stringify({ id, time: new Date().toISOString(), attempt: 1, text: id, ...fields })}\n`);
  for (let n = 1; n <= 21; n++) add(`user${n}`, { from: 'user' });
  for (let n = 1; n <= 30; n++) add(`note${n}`, { from: `agent:${run.id}/api`, kind: 'shared' });
  add('last', { from: 'user' });
  const { messages } = (await rowOf(f, run, 'ui')).inbox;
  assert.deepEqual(messages.map((m) => m.id), [
    ...Array.from({ length: 19 }, (_, n) => `user${n + 3}`), 'note26', 'note27', 'note28', 'note29', 'note30', 'last',
  ]);
});
