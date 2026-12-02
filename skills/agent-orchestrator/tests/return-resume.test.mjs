import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, readJson, writeJson } from './helpers.mjs';

function sessionFromArgv(argv) {
  const at = argv.indexOf('--session');
  return at >= 0 ? argv[at + 1] : null;
}

function fakeClaudeBin(f, rows) {
  const bin = path.join(f.root, 'fake-claude');
  fs.writeFileSync(bin, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(rows))});\n`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

test('returning to an agent resumes its latest earlier session inside the window', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const a1 = await f.start(run, 'task', { agent: 'claude', flags: ['--read-only', '--', '--session', 'claude-sess-1'] });
  await f.finished(run, 'task');
  const a2 = await f.start(run, 'task', { agent: 'claude', flags: ['--read-only', '--', '--session', 'claude-sess-2'] });
  await f.finished(run, 'task');
  await f.start(run, 'task', { agent: 'codex', flags: ['--read-only'] });
  await f.finished(run, 'task');

  const brief = f.brief('return-brief');
  const started = await f.command([
    'start', run.id, 'task', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Returning to Claude after Codex', '--read-only', '--brief', brief,
  ]);
  assert.match(started.stdout, /note: resuming attempt 2's claude session claude-sess-2 \(ended .*, within the 1h cache window\)/);

  const done = await f.finished(run, 'task');
  const saved = readJson(f.taskFile(run, 'task'));
  assert.equal(saved.attempt, 4);
  assert.equal(saved.resumedFrom, 2);
  assert.equal(saved.attemptResumedFrom['4'], 2);
  assert.equal(done.attempts.find((a) => a.n === 4).resumedFrom, 2);

  const invocation = readJson(path.join(saved.outDir, 'invocation.json'));
  assert.equal(sessionFromArgv(invocation.argv), 'claude-sess-2');
  assert.notEqual(a1.outDir, a2.outDir);

  // The caller's brief text stays intact with nothing added about the resumed session.
  const writtenBrief = fs.readFileSync(path.join(saved.outDir, 'orch-brief.md'), 'utf8');
  assert.ok(writtenBrief.startsWith(fs.readFileSync(brief, 'utf8')));
  assert.doesNotMatch(writtenBrief, /claude-sess-2/);
});

test('returning to an agent starts fresh outside the resume window', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const a1 = await f.start(run, 'task', { agent: 'claude', flags: ['--read-only', '--', '--session', 'claude-old'] });
  await f.finished(run, 'task');
  // Backdate attempt 1's finishedAt to 61 minutes ago (past the default 60m window).
  const resultFile = path.join(a1.outDir, 'result.json');
  writeJson(resultFile, { ...readJson(resultFile), finishedAt: new Date(Date.now() - 61 * 60 * 1000).toISOString() });

  await f.start(run, 'task', { agent: 'codex', flags: ['--read-only'] });
  await f.finished(run, 'task');

  const started = await f.command([
    'start', run.id, 'task', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Returning after the cache cooled', '--read-only', '--brief', f.brief('cold'),
  ]);
  assert.doesNotMatch(started.stdout, /resuming attempt/);

  await f.finished(run, 'task');
  const saved = readJson(f.taskFile(run, 'task'));
  assert.equal(saved.attempt, 3);
  assert.equal(saved.resumedFrom, null);
  const invocation = readJson(path.join(saved.outDir, 'invocation.json'));
  assert.equal(sessionFromArgv(invocation.argv), null);
});

test('AGENT_ORCH_RESUME_WINDOW controls the resume window', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const a1 = await f.start(run, 'task', { agent: 'claude', flags: ['--read-only', '--', '--session', 'claude-win'] });
  await f.finished(run, 'task');
  const resultFile = path.join(a1.outDir, 'result.json');
  writeJson(resultFile, { ...readJson(resultFile), finishedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() });

  await f.start(run, 'task', { agent: 'codex', flags: ['--read-only'] });
  await f.finished(run, 'task');

  // 10m ago is outside a 5m window -> starts fresh.
  const started = await f.command([
    'start', run.id, 'task', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Outside custom window', '--read-only', '--brief', f.brief('short-win'),
  ], { env: { AGENT_ORCH_RESUME_WINDOW: '5m' } });
  assert.doesNotMatch(started.stdout, /resuming attempt/);
  await f.finished(run, 'task');
  const saved = readJson(f.taskFile(run, 'task'));
  assert.equal(saved.resumedFrom, null);
  assert.equal(sessionFromArgv(readJson(path.join(saved.outDir, 'invocation.json')).argv), null);
});

test('a caller-supplied --session wins over automatic return-resume', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  await f.start(run, 'task', { agent: 'claude', flags: ['--read-only', '--', '--session', 'claude-first'] });
  await f.finished(run, 'task');
  await f.start(run, 'task', { agent: 'codex', flags: ['--read-only'] });
  await f.finished(run, 'task');

  const started = await f.command([
    'start', run.id, 'task', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Explicit session', '--read-only', '--brief', f.brief('explicit'),
    '--', '--session', 'caller-chosen',
  ]);
  assert.doesNotMatch(started.stdout, /resuming attempt/);

  await f.finished(run, 'task');
  const saved = readJson(f.taskFile(run, 'task'));
  assert.equal(saved.resumedFrom, null);
  const invocation = readJson(path.join(saved.outDir, 'invocation.json'));
  assert.equal(sessionFromArgv(invocation.argv), 'caller-chosen');
  assert.equal(invocation.argv.filter((w) => w === '--session').length, 1);
});

test('same-agent follow-ups remain unchanged and start fresh without --session', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  await f.start(run, 'task', { agent: 'claude', flags: ['--read-only', '--', '--session', 'claude-one'] });
  await f.finished(run, 'task');

  const started = await f.command([
    'start', run.id, 'task', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Same-agent follow-up', '--read-only', '--brief', f.brief('same'),
  ]);
  assert.doesNotMatch(started.stdout, /resuming attempt/);

  await f.finished(run, 'task');
  const saved = readJson(f.taskFile(run, 'task'));
  assert.equal(saved.attempt, 2);
  assert.equal(saved.resumedFrom, null);
  assert.equal(sessionFromArgv(readJson(path.join(saved.outDir, 'invocation.json')).argv), null);
});

test('returning to a Claude session still running in another process is refused', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();
  const liveId = '3f6c1a90-5b2d-4e7a-9c18-a4d2e6b07f31';

  await f.start(run, 'task', { agent: 'claude', flags: ['--read-only', '--', '--session', liveId] });
  await f.finished(run, 'task');
  await f.start(run, 'task', { agent: 'codex', flags: ['--read-only'] });
  await f.finished(run, 'task');

  const bin = fakeClaudeBin(f, [{ sessionId: liveId, name: 'active-worker', pid: process.pid, state: 'idle' }]);
  const refused = await f.command([
    'start', run.id, 'task', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Returning while session is still live', '--read-only', '--brief', f.brief('live-guard'),
  ], { code: 1, env: { AGENT_ORCH_CLAUDE_BIN: bin } });
  assert.match(refused.stderr, /is still running/);
  assert.equal(readJson(f.taskFile(run, 'task')).attempt, 2);
});

test('a superseded attempt writing its result late does not affect status, wait, or result', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun();

  const a1 = await f.start(run, 'fenced', {
    agent: 'claude',
    flags: ['--read-only'],
    config: { hold: true, finalMessage: 'Attempt 1 initial.' },
  });
  await f.ready(a1);

  // Starting attempt 2 while attempt 1 is still running is refused; stop then start is the supported path.
  const refused = await f.command([
    'start', run.id, 'fenced', '--agent', 'claude', '--tier', 'complex',
    '--why', 'Duplicate while running', '--read-only', '--brief', f.brief('dup'),
  ], { code: 1 });
  assert.match(refused.stderr, /already running/);

  await f.command(['stop', run.id, 'fenced']);
  await f.start(run, 'fenced', {
    agent: 'claude',
    flags: ['--read-only'],
    config: { finalMessage: 'Attempt 2 winner.' },
  });
  const before = await f.finished(run, 'fenced');
  assert.equal(before.attempt, 2);
  assert.equal(before.state, 'completed');
  assert.equal(before.result.finalMessage, 'Attempt 2 winner.');

  // Attempt 1 writes a late result.json after attempt 2 has finished.
  writeJson(path.join(a1.outDir, 'result.json'), {
    schema: 'delegate-relay.result.v1',
    status: 'failed',
    exitCode: 1,
    signal: null,
    finalMessage: 'Late attempt 1 failure.',
    sessionId: 'fixture-claude',
    model: before.model,
    effort: null,
    touchedFiles: ['stale.txt'],
    startedAt: before.startedAt,
    finishedAt: new Date().toISOString(),
    readOnlyViolation: true,
    error: 'late crash from attempt 1',
  });

  const statusAfter = (await f.json(['status', run.id])).tasks.find((row) => row.id === 'fenced');
  assert.equal(statusAfter.attempt, 2);
  assert.equal(statusAfter.state, before.state);
  assert.equal(statusAfter.tokensIn, before.tokensIn);
  assert.equal(statusAfter.tokensCached, before.tokensCached);
  assert.equal(statusAfter.tokensOut, before.tokensOut);
  assert.equal(statusAfter.result.finalMessage, 'Attempt 2 winner.');

  const waited = await f.json(['wait', run.id, '--timeout', '5s']);
  assert.equal(waited.finished, true);
  assert.equal(waited.tasks[0].attempt, 2);
  assert.equal(waited.tasks[0].state, before.state);
  assert.equal(waited.tasks[0].tokensIn, before.tokensIn);
  assert.equal(waited.tasks[0].tokensCached, before.tokensCached);
  assert.equal(waited.tasks[0].tokensOut, before.tokensOut);
  assert.equal(waited.tasks[0].result.finalMessage, 'Attempt 2 winner.');

  const resultAfter = await f.json(['result', run.id, 'fenced']);
  assert.equal(resultAfter.attempt, 2);
  assert.equal(resultAfter.state, before.state);
  assert.equal(resultAfter.tokensIn, before.tokensIn);
  assert.equal(resultAfter.tokensCached, before.tokensCached);
  assert.equal(resultAfter.tokensOut, before.tokensOut);
  assert.equal(resultAfter.result.finalMessage, 'Attempt 2 winner.');
});
