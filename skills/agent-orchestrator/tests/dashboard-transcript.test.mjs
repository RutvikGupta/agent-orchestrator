import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { eventually, fixture, jsonl, readJson, sessionHost, writeJson } from './helpers.mjs';

const timestamp = new Date().toISOString();
const prompt = (content, extra = {}) => ({
  type: 'user', timestamp, message: { role: 'user', content }, ...extra,
});
const entry = (text) => ({ time: timestamp, text });
const line = (record) => JSON.stringify(record) + '\n';
const transcriptRoute = (file) => '/api/transcript?file=' + encodeURIComponent(file);

async function mainTranscript(f) {
  const run = await f.newRun('transcript');
  const session = 'dashboard-transcript-fixture';
  f.launchingSession(run, session);
  return { run, file: path.join(f.claude, 'projects', 'fixture-project', session + '.jsonl') };
}

test('a missing main transcript leaves the session and other rows on the board', async (t) => {
  const f = await fixture(t);
  const { run } = await mainTranscript(f);
  await f.start(run, 'other');
  await f.finished(run, 'other');
  const [section] = await (await f.dashboard()).json('/api/state');
  const main = section.tasks.find((row) => row.main);
  assert.equal(main.now, 'transcript not found');
  assert.equal(main.tokensIn, 0);
  assert.ok(section.tasks.some((row) => row.id === 'other' && row.state === 'completed'));
});

test('a transcript that cannot be opened is retried on the next refresh', async (t) => {
  const f = await fixture(t);
  const { file } = await mainTranscript(f);
  jsonl(file, [prompt('Start a turn')]);
  // Simulate permission loss after stat, even when the test runs as root.
  const preload = path.join(f.root, 'deny-open.cjs');
  const denied = path.join(f.root, 'denied');
  fs.writeFileSync(denied, '');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const open = fs.openSync;
    fs.openSync = function (name, ...args) {
      if (name === ${JSON.stringify(file)} && fs.existsSync(${JSON.stringify(denied)})) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return open(name, ...args);
    };
  `);
  f.env.NODE_OPTIONS = `--require=${JSON.stringify(preload)}`;
  const board = await f.dashboard();
  const main = async () => (await board.json('/api/state'))[0].tasks.find((row) => row.main);
  assert.equal((await main()).tokensIn, 0);
  assert.equal((await main()).state, 'idle');
  fs.unlinkSync(denied);
  await eventually(async () => (await main()).state === 'running');
});

test('the dashboard follows a moved Claude transcript and keeps refreshing after deletion', async (t) => {
  const f = await fixture(t);
  const { file } = await mainTranscript(f);
  jsonl(file, [prompt('Start a turn')]);
  const other = await f.newRun('other');
  f.launchingSession(other, 'other-session');
  const second = jsonl(path.join(path.dirname(file), 'other-session.jsonl'), [prompt('Another turn')]);
  const board = await f.dashboard();
  const mains = async () => (await board.json('/api/state')).flatMap((s) => s.tasks.filter((row) => row.main));
  assert.ok((await mains()).some((row) => row.outDir === file && row.state === 'running'));

  const moved = path.join(f.claude, 'projects', 'another-project', path.basename(file));
  fs.mkdirSync(path.dirname(moved));
  fs.renameSync(file, moved);
  fs.appendFileSync(moved, line(prompt('/exit')));
  await eventually(async () => (await mains()).some((row) => row.outDir === moved && row.state === 'idle'),
    'the board did not read the transcript in its new project');

  fs.unlinkSync(moved);
  fs.appendFileSync(second, line(prompt('/exit')));
  await eventually(async () => {
    const rows = await mains();
    return rows.some((row) => row.now === 'transcript not found' && !row.outDir)
      && rows.some((row) => row.outDir === second && row.state === 'idle');
  }, 'the other session stopped updating after deletion');
});

test('the dashboard reads the whole prompt history and follows changes to the transcript', async (t) => {
  const f = await fixture(t);
  const { file } = await mainTranscript(f);
  const large = 'x'.repeat(256 * 1024);
  const filler = Array.from({ length: 13 }, () => ({
    type: 'assistant', timestamp,
    message: { role: 'assistant', content: [{ type: 'text', text: large }] },
  }));
  const long = 'a'.repeat(4100);
  jsonl(file, [
    prompt('First prompt'),
    ...filler.slice(0, 1),
    prompt([{ type: 'text', text: '<system-reminder>Reminder</system-reminder>' }, { type: 'text', text: '  Second prompt' }]),
    ...filler.slice(1),
    prompt(long),
    prompt('Hidden metadata', { isMeta: true }),
    prompt([{ type: 'tool_result', content: 'Tool output' }]),
    prompt('<task-notification>Background work finished</task-notification>'),
    prompt('<local-command-stdout>Local output</local-command-stdout>'),
    prompt('<local-command-caveat>Local command</local-command-caveat>'),
    prompt('<command-name>/status</command-name>'),
    prompt([{ type: 'text', text: '<system-reminder>Reminder</system-reminder>' }]),
    prompt('Sidechain input', { isSidechain: true }),
    prompt('Child agent input', { parent_tool_use_id: 'child-tool' }),
    prompt('<bash-stdout>Shell output</bash-stdout>'),
    prompt([{ type: 'text', text: '<bash-stderr>Shell error</bash-stderr>' }]),
    prompt('Explain tool results', { entryLabel: 'tool_result' }),
  ]);
  const board = await f.dashboard();
  const get = async () => (await board.json(transcriptRoute(file))).prompts;
  const first = await get();
  assert.deepEqual(first, [entry('First prompt'), entry('  Second prompt'), entry(long.slice(0, 4000)), entry('Explain tool results')]);
  t.diagnostic(`${fs.statSync(file).size} bytes, ${first.length} prompts on first request`);

  const added = Buffer.from(line(prompt('Appended café')));
  const split = added.indexOf(Buffer.from('é')) + 1;
  fs.appendFileSync(file, added.subarray(0, split));
  assert.deepEqual(await get(), first, 'an incomplete line does not become a prompt');
  fs.appendFileSync(file, added.subarray(split));
  const appended = await get();
  assert.deepEqual(appended, [...first, entry('Appended café')]);
  t.diagnostic(`${appended.length} prompts after appending one line`);

  const reset = Array.from({ length: 502 }, (_, i) => prompt(`Prompt ${i + 1}`));
  jsonl(file, reset);
  assert.deepEqual(await get(), reset.slice(-500).map((e) => entry(e.message.content)));

  // A replacement can be larger than its predecessor, so size alone cannot detect it.
  const replacement = jsonl(file + '.replacement', [prompt('Replacement'), filler[0]]);
  fs.renameSync(replacement, file);
  assert.deepEqual(await get(), [entry('Replacement')]);
});

test('a dead launcher ends the main row unless the session was resumed', async (t) => {
  const f = await fixture(t);
  const { run, file } = await mainTranscript(f);
  const processThatExited = spawn(process.execPath, ['-e', '']);
  await once(processThatExited, 'exit');
  fs.mkdirSync(path.join(f.claude, 'sessions'));
  const runFile = path.join(run.dir, 'run.json');
  const saved = readJson(runFile);
  writeJson(runFile, { ...saved, orchestrator: { ...saved.orchestrator, pid: processThatExited.pid } });
  jsonl(file, [prompt('A turn left open')]);

  const resumed = await f.newRun('resumed');
  const resumedSession = 'resumed-dashboard-session';
  f.launchingSession(resumed, resumedSession);
  const resumedFile = path.join(resumed.dir, 'run.json');
  const resumedRecord = readJson(resumedFile);
  writeJson(resumedFile, { ...resumedRecord, orchestrator: { ...resumedRecord.orchestrator, pid: processThatExited.pid } });
  jsonl(path.join(path.dirname(file), resumedSession + '.jsonl'), [prompt('Resumed turn')]);
  const host = spawn(process.execPath, ['-e', "process.title = 'claude'; process.on('disconnect', () => {}); process.send('ready')"],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(host, 'exit');
  t.after(async () => { if (host.connected) host.disconnect(); await exited; });
  await once(host, 'message');
  writeJson(path.join(f.claude, 'sessions', host.pid + '.json'), { pid: host.pid, sessionId: resumedSession });

  const sections = await (await f.dashboard()).json('/api/state');
  const state = (session) => sections.find((s) => s.orchestrator.sessionId === session)?.tasks.find((row) => row.main)?.state;
  assert.equal(state(saved.orchestrator.sessionId), 'ended');
  assert.equal(state(resumedSession), 'running');

  await f.start(run, 'status-task', { env: {
    CLAUDE_CODE_SESSION_ID: saved.orchestrator.sessionId, CODEX_THREAD_ID: saved.orchestrator.sessionId,
  } });
  await f.finished(run, 'status-task');
  // The owner command refreshed the launcher's identity. Restore the ended process fixture.
  writeJson(runFile, { ...readJson(runFile), orchestrator: { ...saved.orchestrator, pid: processThatExited.pid } });
  const args = ['status', run.id];
  const { stdout } = await f.command(args, { env: { NODE_OPTIONS: '--import=data:text/javascript,process.stdout.isTTY=true' } });
  assert.match(stdout, /main session.*\x1b\[90mended\x1b\[0m/);
  assert.match((await f.command(args)).stdout, /main session.* · ended · /);
});

test('Claude exit and quit close a main session turn', async (t) => {
  const f = await fixture(t);
  const { file } = await mainTranscript(f);
  jsonl(file, [prompt('Start a turn')]);
  const board = await f.dashboard();
  const state = async () => {
    const [section] = await board.json('/api/state');
    return section.tasks.find((row) => row.main)?.state;
  };
  assert.equal(await state(), 'running');
  for (const exit of [
    '/exit',
    [{ type: 'text', text: '/quit' }],
    '<command-name>/exit</command-name>\n<command-message>exit</command-message>\n<command-args></command-args>',
  ]) {
    fs.appendFileSync(file, line(prompt(exit)));
    await eventually(async () => await state() === 'idle', 'exit did not close the turn');
    fs.appendFileSync(file, line(prompt('Start another turn')));
    await eventually(async () => await state() === 'running', 'the next prompt did not open a turn');
  }
});

// Invented steps in the shape of Antigravity's transcript.jsonl: one line per step, arguments as JSON strings.
const step = (step_index, type, extra = {}) => ({
  step_index, source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL', type, status: 'DONE', created_at: new Date().toISOString(), ...extra,
});
const ask = (n, text) => step(n, 'USER_INPUT', { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nhidden\n</ADDITIONAL_METADATA>` });
const respond = (n, extra) => step(n, 'PLANNER_RESPONSE', { model: 'gemini-4-neon-xhigh', input_tokens: 100, cache_read_tokens: 900, output_tokens: 10, ...extra });
const runCommand = (command) => ({ tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify(command), toolSummary: '"Test"' } }] });
const output = (n, text) => step(n, 'GENERIC', { content: `Created At: 2026-01-01\nCompleted At: 2026-01-01\n${text}`, exit_code: 0 });

async function agySession(f, id = randomUUID()) {
  const run = await f.newRun('agy');
  const env = f.launchingSession(run, id, 'agy');
  const home = path.join(f.root, 'agy');
  f.env.AGENT_ORCH_AGY_HOME = home;
  return { run, id, env, home, file: path.join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl') };
}

test('an Antigravity session gets a main row that follows its transcript', async (t) => {
  const f = await fixture(t);
  const { run, env, file } = await agySession(f);
  const board = await f.dashboard();
  const main = async () => (await board.json('/api/state'))[0].tasks.find((row) => row.main);
  const missing = await main();
  assert.deepEqual([missing.agent, missing.now, missing.outDir], ['agy', 'transcript not found', null]);

  jsonl(file, [ask(0, 'Fix the parser'), respond(1, runCommand('npm test'))]);
  const running = await eventually(async () => { const row = await main(); return row.state === 'running' && row; });
  assert.deepEqual([running.modelLabel, running.now, running.steps, running.tokensIn, running.tokensCached, running.tokensOut],
    ['4-neon xhigh', '$ npm test', 1, 1000, 900, 10]);

  // The file grows, first by a part of a line: each step counts once.
  const reply = line(respond(3, { content: 'The parser is fixed.' }));
  fs.appendFileSync(file, line(output(2, 'all passed')) + reply.slice(0, 40));
  assert.equal((await main()).tokensIn, 1000);
  fs.appendFileSync(file, reply.slice(40));
  const idle = await eventually(async () => { const row = await main(); return row.state === 'idle' && row; });
  assert.deepEqual([idle.now, idle.finalMessage, idle.steps, idle.tokensIn, idle.tokensOut],
    ['The parser is fixed.', 'The parser is fixed.', 1, 2000, 20]);

  const log = await board.json(transcriptRoute(file));
  assert.deepEqual(log, { prompts: [], events: [
    { kind: 'user', text: 'Fix the parser' }, { kind: 'tool', text: '$ npm test' },
    { kind: 'output', text: 'all passed' }, { kind: 'says', text: 'The parser is fixed.' },
  ] });

  // A notice of finished background work starts a turn; a cancel ends it.
  fs.appendFileSync(file, line(step(4, 'SYSTEM_MESSAGE', { source: 'SYSTEM', content: 'Task finished' })));
  await eventually(async () => (await main()).state === 'running');
  fs.appendFileSync(file, line(step(5, 'PLANNER_RESPONSE', { status: 'CANCELED', model: 'gemini-4-neon-xhigh' })));
  await eventually(async () => (await main()).state === 'idle');

  await f.start(run, 'work', { env });
  await f.finished(run, 'work');
  assert.match((await f.command(['status', run.id])).stdout, /main session .*: 4-neon xhigh · idle · tokens 2\.0k\/20 · The parser is fixed\./);

  // A cut file is read again from its start.
  jsonl(file, [ask(0, 'Again')]);
  await eventually(async () => { const row = await main(); return row.state === 'running' && row.tokensIn === 0; });
});

test('an Antigravity session whose process is gone has ended, until it is resumed by id', async (t) => {
  const f = await fixture(t);
  const { run, id, env, file } = await agySession(f);
  await f.start(run, 'work', { env });
  await f.finished(run, 'work');
  const gone = spawn(process.execPath, ['-e', '']);
  await once(gone, 'exit');
  const runFile = path.join(run.dir, 'run.json');
  const saved = readJson(runFile);
  writeJson(runFile, { ...saved, orchestrator: { ...saved.orchestrator, pid: gone.pid } });
  jsonl(file, [ask(0, 'A turn left open')]);
  assert.match((await f.command(['status', run.id])).stdout, /main session .* · ended · /);
  // Resumed by id, it is live again, before it runs any command.
  sessionHost(t, f, 'agy', {}, [`--conversation=${id}`]);
  const [section] = await (await f.dashboard()).json('/api/state');
  assert.equal(section.tasks.find((row) => row.main).state, 'running');
});

// A conversation of its own: a sub-agent's transcript opens with its brief, a message from its parent.
const message = (n, from, text) => step(n, 'SYSTEM_MESSAGE', { source: 'SYSTEM', content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:00Z sender=${from} priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>` });
const invoke = (...roles) => ({ tool_calls: roles.map((role) => (role ? { name: 'invoke_subagent', args: { Prompt: '"Look"', Role: JSON.stringify(role), TypeName: '"research"' } } : { name: 'run_command', args: { CommandLine: '"ls"' } })) });
const created = (n, id) => output(n, `Created the following subagent:\n{\n  "conversationId":  "${id}",\n  "logAbsoluteUri":  "file:///logs/${id}"\n}\nThe subagent will send you a message.`);

test("a Gemini session's own sub-agents are listed under it, and theirs under them", async (t) => {
  const f = await fixture(t);
  const { run, id, env, home, file } = await agySession(f);
  const [docs, api, nested, stray, late] = Array.from({ length: 5 }, () => randomUUID());
  const of = (child) => path.join(home, 'brain', child, '.system_generated', 'logs', 'transcript.jsonl');
  jsonl(of(docs), [message(0, id, 'Read the docs\nand report'), respond(1, runCommand('ls docs'))]);
  jsonl(of(api), [message(0, id, 'Check the API'), respond(1, invoke('Schema reader')), created(2, nested), respond(3, { content: 'The API is fine.' })]);
  jsonl(of(nested), [message(0, api, 'Read the schema'), respond(1, { status: 'CANCELED' })]);
  jsonl(of(stray), [message(0, id, 'Not started by this session')]);
  // Three calls in one response, the second an ordinary command. That command prints what looks like
  // the result of a start, which starts nothing. The last start has no transcript yet.
  jsonl(file, [ask(0, 'Plan it'), respond(1, invoke('Docs reader', null, 'API checker', 'Late one')), created(2, docs), created(3, stray), created(4, api), created(5, late)]);

  const board = await f.dashboard();
  const rows = async () => (await board.json('/api/state'))[0].tasks.filter((row) => row.native);
  const first = await rows();
  assert.deepEqual(first.map((row) => [row.id, row.agent, row.state, row.modelLabel, row.steps]).sort(), [
    ['api-checker', 'gemini', 'completed', '4-neon xhigh', 1],
    ['docs-reader', 'gemini', 'running', '4-neon xhigh', 1],
    ['schema-reader', 'gemini', 'stopped', '4-neon xhigh', 0],
  ]);
  const by = (list, name) => list.find((row) => row.id === name);
  assert.equal(by(first, 'schema-reader').parentKey, by(first, 'api-checker').key);
  assert.match(by(first, 'docs-reader').why, /Gemini's invoke_subagent, not orch\.mjs: Docs reader/);
  assert.equal(by(first, 'docs-reader').now, '$ ls docs');

  // Its log opens with its brief.
  assert.deepEqual((await board.json(transcriptRoute(of(docs)))).events,
    [{ kind: 'message', text: 'Read the docs\nand report' }, { kind: 'tool', text: '$ ls docs' }]);

  // It ends, and the one without a transcript appears once it writes one.
  fs.appendFileSync(of(docs), line(output(2, 'a.md')) + line(respond(3, { content: 'Two pages.' })));
  jsonl(of(late), [message(0, id, 'Start late')]);
  const then = await eventually(async () => { const list = await rows(); return by(list, 'late-one') && by(list, 'docs-reader').state === 'completed' && list; });
  assert.equal(by(then, 'docs-reader').finalMessage, 'Two pages.');
  assert.equal(by(then, 'late-one').state, 'running');

  await f.start(run, 'work', { env });
  await f.finished(run, 'work');
  assert.match((await f.command(['status', run.id])).stdout, /docs-reader\s+gemini\s.*Two pages/);
});

test('a Gemini session or sub-agent with an open question dialog waits for an answer, until it has one or has ended', async (t) => {
  const f = await fixture(t);
  const { run, id, home, file } = await agySession(f);
  const child = randomUUID();
  const childFile = path.join(home, 'brain', child, '.system_generated', 'logs', 'transcript.jsonl');
  const question = { name: 'ask_question', args: { questions: '[{"question":"Which color?"}]' } };
  // The child asked an hour ago.
  jsonl(childFile, [message(0, id, 'Pick'), respond(1, { tool_calls: [question] })]);
  const hourAgo = new Date(Date.now() - 3_600_000);
  fs.utimesSync(childFile, hourAgo, hourAgo);
  // A command and a question in one response: the command's result leaves the question open.
  jsonl(file, [ask(0, 'Plan it'), respond(1, invoke('Picker')), created(2, child),
    respond(3, { tool_calls: [...runCommand('ls').tool_calls, question] }), output(4, 'a.md')]);

  const board = await f.dashboard();
  const rows = async () => {
    const { tasks } = (await board.json('/api/state'))[0];
    return [tasks.find((row) => row.main), tasks.find((row) => row.native)];
  };
  const shown = (row) => [row.state, row.waiting, row.now, row.closed];
  const waiting = ['needs-decision', true, 'waiting for input', false];
  assert.deepEqual((await rows()).map(shown), [waiting, waiting]);

  fs.appendFileSync(file, line(output(5, 'Blue')));
  const [main] = await eventually(async () => { const both = await rows(); return both[0].state === 'running' && both; });
  assert.equal(main.waiting, false);

  // Nobody can answer the child once the session's process is gone.
  const gone = spawn(process.execPath, ['-e', '']);
  await once(gone, 'exit');
  const runFile = path.join(run.dir, 'run.json');
  const saved = readJson(runFile);
  writeJson(runFile, { ...saved, orchestrator: { ...saved.orchestrator, pid: gone.pid } });
  const [ended, stopped] = await eventually(async () => { const both = await rows(); return both[0].state === 'ended' && both; });
  assert.equal(ended.waiting, false);
  assert.deepEqual([stopped.state, stopped.waiting, stopped.closed, stopped.attention ?? null], ['stopped', false, true, null]);
});

test('sub-agents that share a name, with each other or with their task, keep their place', async (t) => {
  const { treeOrder } = await import('../scripts/lib/views.mjs');
  const f = await fixture(t);
  const { id, home, file } = await agySession(f);
  const kids = Array.from({ length: 4 }, () => randomUUID());
  const of = (child) => path.join(home, 'brain', child, '.system_generated', 'logs', 'transcript.jsonl');
  jsonl(file, [ask(0, 'Go'), respond(1, invoke('Review', 'Review', 'Audit')), created(2, kids[0]), created(3, kids[1]), created(4, kids[2])]);
  jsonl(of(kids[0]), [message(0, id, 'One')]);
  jsonl(of(kids[1]), [message(0, id, 'Two'), respond(1, invoke('Review')), created(2, kids[3])]);
  jsonl(of(kids[2]), [message(0, id, 'Three')]);
  jsonl(of(kids[3]), [message(0, kids[1], 'Four')]);
  const shown = (await (await f.dashboard()).json('/api/state'))[0].tasks.filter((row) => row.native);
  assert.equal(new Set(shown.map((row) => row.key)).size, 4);
  const nested = shown.find((row) => row.session === kids[3]);
  assert.equal(nested.parentKey, shown.find((row) => row.session === kids[1]).key);

  // Under a task named like them, with a host whose sub-agents keep equal names.
  const row = (extra) => ({ run: 'r', native: true, parent: 'review', state: 'running', ...extra });
  const tasks = treeOrder([{ run: 'r', id: 'main', main: true }, { run: 'r', id: 'review', state: 'running' },
    row({ id: 'review', session: 'a' }), row({ id: 'deep', session: 'd', nested: true }),
    row({ id: 'review', session: 'b' }), row({ id: 'deep', session: 'e', nested: true }), row({ id: 'audit', session: 'c' })]);
  const task = tasks.find((x) => !x.native && !x.main).key;
  assert.deepEqual(tasks.filter((x) => 'abc'.includes(x.session)).map((x) => x.parentKey), [task, task, task]);
  const [a, b, d, e] = ['a', 'b', 'd', 'e'].map((session) => tasks.find((x) => x.session === session));
  assert.deepEqual([d.parentKey, e.parentKey], [a.key, b.key]);
  assert.equal(new Set(tasks.map((x) => x.key)).size, tasks.length);
});

test('a summary saved while a line was half written, inside a character, loses nothing', async (t) => {
  const f = await fixture(t);
  const { run, id, home, file } = await agySession(f);
  const child = randomUUID();
  jsonl(path.join(home, 'brain', child, '.system_generated', 'logs', 'transcript.jsonl'), [message(0, id, 'Go')]);
  // Over 1 MB, so each `status` saves the summary for the next process.
  jsonl(file, [ask(0, 'x'.repeat(1_200_000))]);
  const call = Buffer.from(line(respond(1, invoke('Café reader'))));
  const cut = call.indexOf(0xc3) + 1;
  fs.appendFileSync(file, call.subarray(0, cut));
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /native sub-agents/);
  fs.appendFileSync(file, Buffer.concat([call.subarray(cut), Buffer.from(line(created(2, child)))]));
  assert.match((await f.command(['status', run.id])).stdout, /\ncaf\S*reader\s+gemini\s/);
});

test('a long message in a transcript is shown at once', async (t) => {
  const { transcriptLog } = await import('../scripts/lib/event-log.mjs');
  const f = await fixture(t);
  const body = `A${' '.repeat(300_000)}B`;
  const file = jsonl(path.join(f.root, 'long.jsonl'), [message(0, randomUUID(), body)]);
  const started = performance.now();
  const [entry] = transcriptLog(file, false, 10, true);
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual([entry.kind, entry.text[0]], ['message', 'A']);
});

test('the dashboard serves only the transcript from the Antigravity folder', async (t) => {
  const f = await fixture(t);
  const { file, home } = await agySession(f);
  jsonl(file, [ask(0, 'Hello')]);
  const logs = path.dirname(file);
  const put = (name) => { fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, '{}\n'); return name; };
  const tokens = put(path.join(home, 'mcp_oauth_tokens.json'));
  const board = await f.dashboard();
  const status = async (name) => (await fetch(new URL(transcriptRoute(name), board.url))).status;
  assert.equal(await status(file), 200);
  const linked = path.join(home, 'brain', randomUUID(), '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.symlinkSync(put(path.join(home, 'history.jsonl')), linked);
  for (const name of [
    tokens, path.join(home, 'history.jsonl'), linked, put(path.join(logs, 'transcript_full.jsonl')),
    `${logs}/../../../../mcp_oauth_tokens.json`, `${logs}/../../../../history.jsonl`,
    put(path.join(home, 'brain', 'not-a-uuid', '.system_generated', 'logs', 'transcript.jsonl')),
  ]) assert.equal(await status(name), 403, name);
});

const invokeSub = (n, role, childId) => [
  respond(n, { tool_calls: [{ name: 'invoke_subagent', args: { Role: JSON.stringify(role) } }] }),
  output(n + 1, JSON.stringify({ conversationId: childId })),
];
const recordOpens = (f) => {
  const log = path.join(f.root, 'opened.log');
  const preload = path.join(f.root, 'record-opens.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const open = fs.openSync;
    fs.openSync = function (name, ...args) {
      if (typeof name === 'string' && name.endsWith('.jsonl')) fs.appendFileSync(${JSON.stringify(log)}, name + '\\n');
      return open(name, ...args);
    };
  `);
  f.env.NODE_OPTIONS = `--require=${JSON.stringify(preload)}`;
  return () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
};

test('an Antigravity session with sub-agents gets a section without a run, and skips old, run-owning and task sessions', async (t) => {
  const f = await fixture(t);
  const { run, id: runOwnerId, env, home } = await agySession(f);
  const writeAgy = (id, steps, mtime = null) => {
    const file = path.join(home, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    jsonl(file, steps);
    if (mtime) fs.utimesSync(file, mtime, mtime);
    return file;
  };
  const old = new Date(Date.now() - 3 * 3600_000);

  // 1) Main session without a run, with two levels of sub-agents (and a hook step before the sender message).
  const [soloId, sub1Id, sub2Id] = [randomUUID(), randomUUID(), randomUUID()];
  writeAgy(sub2Id, [message(0, sub1Id, 'deep work'), respond(1, { model: 'gemini-4-hydrogen-low', content: 'deep done' })]);
  writeAgy(sub1Id, [step(0, 'SYSTEM_MESSAGE', { source: 'SYSTEM', content: 'hook notice' }), message(1, soloId, 'lead work'), ...invokeSub(2, 'Deep Helper', sub2Id), respond(4, { content: 'lead done' })]);
  writeAgy(soloId, [ask(0, 'Build it'), ...invokeSub(1, 'Lead Helper', sub1Id), respond(3, { content: 'all done' })]);

  // 2) Quiet parent (older than AGENT_ORCH_BOARD_IDLE) with an active child: still gets its section.
  const [quietId, activeKidId] = [randomUUID(), randomUUID()];
  writeAgy(activeKidId, [message(0, quietId, 'active work'), respond(1, { content: 'active done' })]);
  writeAgy(quietId, [ask(0, 'Quiet parent'), ...invokeSub(1, 'Active Helper', activeKidId)], old);

  // 3) Old session and a recent parent with only an old child: neither appears, and old transcripts are never opened.
  const [oldId, oldSubId, recentParentId, staleKidId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const oldSubFile = writeAgy(oldSubId, [message(0, oldId, 'stale'), respond(1, { content: 'stale done' })], old);
  const oldFile = writeAgy(oldId, [ask(0, 'Old work'), ...invokeSub(1, 'Old Helper', oldSubId), respond(3, { content: 'old done' })], old);
  const staleKidFile = writeAgy(staleKidId, [message(0, recentParentId, 'stale kid'), respond(1, { content: 'stale kid done' })], old);
  writeAgy(recentParentId, [ask(0, 'Recent parent'), ...invokeSub(1, 'Stale Helper', staleKidId), respond(3, { content: 'chatted later' })]);

  // 4) Session that launched a run, with a sub-agent: must show once.
  const ownerSubId = randomUUID();
  writeAgy(ownerSubId, [message(0, runOwnerId, 'owner sub'), respond(1, { content: 'owner sub done' })]);
  writeAgy(runOwnerId, [ask(0, 'Run work'), ...invokeSub(1, 'Owner Helper', ownerSubId), respond(3, { content: 'run done' })]);

  // 5) Orchestrator task's own Gemini session, with a sub-agent: must show once (under its task).
  const [taskId, taskSubId] = [randomUUID(), randomUUID()];
  const started = await f.start(run, 'work', { agent: 'gemini', env, flags: ['--read-only'] });
  await f.finished(run, 'work');
  const resultFile = path.join(started.outDir, 'result.json');
  writeJson(resultFile, { ...readJson(resultFile), sessionId: taskId });
  writeAgy(taskSubId, [message(0, taskId, 'task sub'), respond(1, { content: 'task sub done' })]);
  writeAgy(taskId, [ask(0, 'Task brief'), ...invokeSub(1, 'Task Helper', taskSubId), respond(3, { content: 'task done' })]);

  const opened = recordOpens(f);
  const state = await (await f.dashboard()).json('/api/state');
  const ids = state.map((s) => s.id);

  // Solo session gets its own section with two levels of sub-agents nested under main.
  const solo = state.find((s) => s.id === `agy-${soloId}`);
  assert.ok(solo, `expected solo section in ${ids.join(', ')}`);
  const main = solo.tasks.find((r) => r.main);
  const lead = solo.tasks.find((r) => r.id === 'lead-helper');
  const deep = solo.tasks.find((r) => r.id === 'deep-helper');
  assert.ok(main && lead && deep);
  assert.deepEqual([lead.native, lead.agent, lead.parentKey, lead.depth], [true, 'gemini', main.key, 1]);
  assert.deepEqual([deep.native, deep.agent, deep.parentKey, deep.depth], [true, 'gemini', lead.key, 2]);
  assert.ok(!ids.includes(`agy-${sub1Id}`) && !ids.includes(`agy-${sub2Id}`), 'sub-agents must not get their own sections');

  // Quiet parent with an active child still gets its section.
  const quiet = state.find((s) => s.id === `agy-${quietId}`);
  assert.ok(quiet, `expected quiet parent section in ${ids.join(', ')}`);
  assert.equal(quiet.tasks.find((r) => r.id === 'active-helper')?.parentKey, quiet.tasks.find((r) => r.main)?.key);

  // Old session and recent parent with only an old child are excluded, and old transcripts were never opened.
  assert.ok(!ids.includes(`agy-${oldId}`), 'old session must not appear');
  assert.ok(!ids.includes(`agy-${recentParentId}`), 'recent parent with only an old child must not appear');
  const seenFiles = new Set(opened());
  for (const file of [oldFile, oldSubFile, staleKidFile]) {
    assert.ok(!seenFiles.has(file), `old transcript should not be opened: ${file}`);
  }

  // Run-owning session shows once, and task session shows once (nested under the task, not as a section).
  assert.equal(state.filter((s) => s.id === `agy-${runOwnerId}`).length, 1);
  assert.ok(!ids.includes(`agy-${taskId}`), 'task session must not get its own section');
  const ownerSec = state.find((s) => s.id === `agy-${runOwnerId}`);
  const workRow = ownerSec.tasks.find((r) => r.id === 'work' && !r.native);
  const ownerSub = ownerSec.tasks.find((r) => r.id === 'owner-helper');
  const taskSub = ownerSec.tasks.find((r) => r.id === 'task-helper');
  assert.equal(ownerSub.parentKey, ownerSec.tasks.find((r) => r.main).key);
  assert.equal(taskSub.parentKey, workRow.key);
});

test('a Codex session with sub-agents gets a section without a run, at two levels, and skips old and historical rollouts', async (t) => {
  const f = await fixture(t);
  const now = new Date();
  const dir = path.join(f.codex, 'sessions', ...now.toISOString().slice(0, 10).split('-')); // the fixture's zone is UTC
  const writeRollout = (id, meta, mtime = null, folder = dir) => {
    const ts = (mtime || now).toISOString();
    const file = path.join(folder, `rollout-${id}.jsonl`);
    jsonl(file, [
      { type: 'session_meta', timestamp: ts, payload: { id, timestamp: ts, cwd: f.repo, ...meta } },
      { type: 'turn_context', timestamp: ts, payload: { model: 'gpt-5.4', effort: 'high' } },
      { type: 'event_msg', timestamp: ts, payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ text: 'done' }] } } },
    ]);
    if (mtime) fs.utimesSync(file, mtime, mtime);
    return file;
  };

  const [soloId, sub1Id, sub2Id] = [randomUUID(), randomUUID(), randomUUID()];
  writeRollout(soloId, {});
  writeRollout(sub1Id, { parent_thread_id: soloId, thread_source: 'subagent', agent_path: 'lead-worker' });
  writeRollout(sub2Id, { parent_thread_id: sub1Id, thread_source: 'subagent', agent_path: 'deep-worker' });

  const [oldId, oldSubId, histId] = [randomUUID(), randomUUID(), randomUUID()];
  const old = new Date(Date.now() - 3 * 3600_000);
  writeRollout(oldId, {}, old);
  writeRollout(oldSubId, { parent_thread_id: oldId, thread_source: 'subagent', agent_path: 'old-worker' }, old);
  const histDate = new Date('2025-01-01T00:00:00Z');
  const histFile = writeRollout(histId, {}, histDate, path.join(f.codex, 'sessions', '2025', '01', '01'));

  const opened = recordOpens(f);
  const state = await (await f.dashboard()).json('/api/state');
  const ids = state.map((s) => s.id);
  const solo = state.find((s) => s.id === `codex-${soloId}`);
  assert.ok(solo, `expected codex section in ${ids.join(', ')}`);
  const main = solo.tasks.find((r) => r.main);
  const lead = solo.tasks.find((r) => r.id === 'lead-worker');
  const deep = solo.tasks.find((r) => r.id === 'deep-worker');
  assert.ok(main && lead && deep);
  assert.deepEqual([lead.native, lead.agent, lead.parentKey, lead.depth], [true, 'codex', main.key, 1]);
  assert.deepEqual([deep.native, deep.agent, deep.parentKey, deep.depth], [true, 'codex', lead.key, 2]);
  assert.ok(!ids.includes(`codex-${sub1Id}`) && !ids.includes(`codex-${sub2Id}`), 'sub-agents must not get their own sections');
  assert.ok(!ids.includes(`codex-${oldId}`), 'old codex session must not appear');
  assert.ok(!new Set(opened()).has(histFile), `historical rollout should not be opened: ${histFile}`);
});
