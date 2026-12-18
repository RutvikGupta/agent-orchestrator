import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, jsonl, readJson } from './helpers.mjs';

const report = (checks, changed = []) => `Done.\n\n\`\`\`orch-result\n${JSON.stringify({ outcome: 'done', changed, checks, decisions: [], unresolved: [] })}\n\`\`\`\n`;
const pass = (cmd) => ({ cmd, result: 'pass' });
const runEvent = (id, command, result = 'ok', isError = false) => [
  { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: isError }] } },
];
const codexEvent = (id, command, exitCode) => ({
  type: 'item.completed',
  item: { type: 'command_execution', id, command: `/bin/zsh -lc '${command}'`, exit_code: exitCode, status: exitCode === 0 ? 'completed' : 'failed' },
});

async function start(f, run, id, checks, { agent = 'claude', flags = [], events = [], changed = [], touchedFiles = [] } = {}) {
  const config = {
    ...(checks !== null && { finalMessage: report(checks, changed) }),
    extraEvents: events,
    ...(touchedFiles.length ? { touchedFiles } : {}),
  };
  await f.start(run, id, { agent, flags, config });
  await f.finished(run, id);
}

async function peerReview(f, run, id, verdict = 'clean', reviewerId = `peer-${id}`) {
  if (!fs.existsSync(f.taskFile(run, reviewerId))) {
    await f.start(run, reviewerId, { agent: 'codex', flags: ['--read-only', '--unplanned'] });
    await f.finished(run, reviewerId);
  }
  await f.command(['verdict', run.id, id, verdict, '--reviewer', reviewerId]);
}

test('a removed working folder requires an unverified reason, records no commit, and shows in result and status', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const cwd = path.join(f.root, 'removed');
  fs.mkdirSync(cwd);
  await start(f, run, 'writer', null, { flags: ['--cd', cwd] });
  fs.rmSync(cwd, { recursive: true });
  const denied = await f.command(['accept', run.id, 'writer'], { code: 1 });
  assert.ok(denied.stderr.includes(cwd));
  assert.match(denied.stderr, /--unverified "<reason>"/);
  const accepted = await f.json(['accept', run.id, 'writer', '--unverified', 'folder removed after review']);
  assert.equal(accepted.acceptedCommit, null);
  assert.equal(accepted.acceptedCheckoutGone, true);
  assert.equal(accepted.unverifiedReason, 'folder removed after review');
  const statusJson = await f.json(['status', run.id]);
  const row = statusJson.tasks.find((task) => task.id === 'writer');
  assert.equal(row.acceptance.checkoutGone, true);
  assert.equal(row.acceptance.unverifiedReason, 'folder removed after review');
  assert.equal(row.unverifiedReason, 'folder removed after review');
  assert.match((await f.command(['status', run.id])).stdout, /writer: accepted \(unverified: folder removed after review\)/);
  assert.match((await f.command(['result', run.id, 'writer'])).stdout, /accepted unverified: folder removed after review/);
});

test('a failed matching check refuses even alongside success and clean peer review; override is saved and must be nonblank', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await start(f, run, 'writer', [pass('npm test'), pass('npm run lint')], { events: [...runEvent('test', 'npm test'), ...runEvent('lint', 'npm run lint', 'Exit code 2', true)] });
  await peerReview(f, run, 'writer');
  const denied = await f.command(['accept', run.id, 'writer'], { code: 1 });
  assert.match(denied.stderr, /passing check matched a failed run/);
  assert.match(denied.stderr, /npm run lint.*exited 2/);
  assert.match(denied.stderr, /rework /);
  assert.match(denied.stderr, /--unverified "<reason>"/);
  assert.equal(readJson(f.taskFile(run, 'writer')).acceptedAt, undefined);
  await f.command(['accept', run.id, 'writer', '--unverified', '   '], { code: 2 });
  const override = await f.command(['accept', run.id, 'writer', '--unverified', ' reviewed elsewhere ', '--json']);
  assert.match(override.stderr, /npm run lint.*exited 2/);
  assert.equal(JSON.parse(override.stdout).unverifiedReason, 'reviewed elsewhere');
  assert.equal(readJson(f.taskFile(run, 'writer')).unverifiedReason, 'reviewed elsewhere');
  assert.match((await f.command(['result', run.id, 'writer'])).stdout, /accepted unverified: reviewed elsewhere/);
  assert.match((await f.command(['status', run.id])).stdout, /writer: accepted \(unverified: reviewed elsewhere\)/);
});

test('missing, invalid, empty, unlogged, prose, unknown-exit, and missing-log checks all refuse write tasks without --unverified', async (t) => {
  const f = await fixture(t), run = await f.newRun();

  // Missing orch-result block.
  await start(f, run, 'no-report', null);
  await peerReview(f, run, 'no-report');
  const noReport = await f.command(['accept', run.id, 'no-report'], { code: 1 });
  assert.match(noReport.stderr, /missing orch-result report/);
  assert.match(noReport.stderr, /rework /);
  assert.match(noReport.stderr, /--unverified "<reason>"/);
  const noReportOk = await f.command(['accept', run.id, 'no-report', '--unverified', 'verified manually']);
  assert.match(noReportOk.stderr, /WARNING: missing orch-result report/);
  assert.match(noReportOk.stdout, /unverified: verified manually/);

  // Invalid orch-result JSON.
  await f.start(run, 'invalid', { config: { finalMessage: '```orch-result\n{bad json}\n```' } });
  await f.finished(run, 'invalid');
  await peerReview(f, run, 'invalid');
  const invalid = await f.command(['accept', run.id, 'invalid'], { code: 1 });
  assert.match(invalid.stderr, /invalid orch-result report/);
  assert.match(invalid.stderr, /--unverified "<reason>"/);
  const invalidOk = await f.command(['accept', run.id, 'invalid', '--unverified', 'checked output']);
  assert.match(invalidOk.stderr, /WARNING:.*invalid orch-result report/);

  // Empty checks and no passing checks.
  for (const [id, checks] of [
    ['empty', []],
    ['no-pass', [{ cmd: 'npm test', result: 'fail' }, { cmd: 'npm run lint', result: 'not-run' }]],
  ]) {
    await start(f, run, id, checks);
    await peerReview(f, run, id);
    const denied = await f.command(['accept', run.id, id], { code: 1 });
    assert.match(denied.stderr, /no check whose passing run is in the task's log/);
    assert.match(denied.stderr, /no passing checks/);
    const ok = await f.command(['accept', run.id, id, '--unverified', 'verified outside']);
    assert.match(ok.stderr, /WARNING:.*no passing checks/);
  }

  // Reported pass with no run in log and prose check.
  await start(f, run, 'missing', [pass('npm test'), pass('manual inspection')]);
  await peerReview(f, run, 'missing');
  const missing = await f.command(['accept', run.id, 'missing'], { code: 1 });
  assert.match(missing.stderr, /no check whose passing run is in the task's log/);
  assert.match(missing.stderr, /npm test.*no matching run/);
  assert.match(missing.stderr, /manual inspection.*not a command/);
  const missingOk = await f.command(['accept', run.id, 'missing', '--unverified', 'rerun locally']);
  assert.match(missingOk.stderr, /WARNING:.*npm test.*no matching run/);
  assert.match(missingOk.stderr, /WARNING:.*manual inspection/);

  // Unknown exit code does not prove a passing run.
  await start(f, run, 'unknown', [pass('npm test')], { events: runEvent('test', 'npm test; echo done') });
  await peerReview(f, run, 'unknown');
  const unknown = await f.command(['accept', run.id, 'unknown'], { code: 1 });
  assert.match(unknown.stderr, /npm test.*no exit code/);
  const unknownOk = await f.command(['accept', run.id, 'unknown', '--unverified', 'checked output']);
  assert.match(unknownOk.stderr, /WARNING:.*npm test.*no exit code/);
});

for (const agent of ['claude', 'codex', 'gemini']) test(`${agent} missing event log refuses write tasks without --unverified`, async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await f.start(run, 'missing-log', { agent, config: { finalMessage: report([pass('npm test')]) } });
  const finished = await f.finished(run, 'missing-log');
  await peerReview(f, run, 'missing-log');
  fs.unlinkSync(path.join(finished.outDir, 'events.jsonl'));
  const denied = await f.command(['accept', run.id, 'missing-log'], { code: 1 });
  assert.match(denied.stderr, /npm test.*(?:evidence unavailable|no events log)/i);
  const accepted = await f.command(['accept', run.id, 'missing-log', '--unverified', 'log rotated']);
  assert.match(accepted.stderr, /WARNING:.*npm test.*(?:evidence unavailable|no events log)/i);
});

for (const [id, extra, warning] of [
  ['prose', 'manual inspection', /WARNING:.*manual inspection/],
  ['missing', 'npm run missing', /WARNING:.*npm run missing.*no matching run/],
]) test(`${id} alongside a matched success and clean peer review accepts with a warning`, async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await start(f, run, id, [pass('npm test'), pass(extra)], { events: runEvent('test', 'npm test') });
  await peerReview(f, run, id);
  const accepted = await f.command(['accept', run.id, id]);
  assert.match(accepted.stderr, warning);
});

test('peer review gate requires another agent clean verdict on the current attempt; hand-set verdict counts', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const passingConfig = { events: runEvent('t1', 'npm test') };

  // No review at all -> refuses, naming `review`.
  await start(f, run, 'feat', [pass('npm test')], passingConfig);
  const first = readJson(f.taskFile(run, 'feat'));
  const unreviewed = await f.command(['accept', run.id, 'feat'], { code: 1 });
  assert.match(unreviewed.stderr, /no other agent's clean review for attempt 1/);
  assert.match(unreviewed.stderr, /review /);
  assert.match(unreviewed.stderr, /--unverified "<reason>"/);

  // Coordinator-only clean verdict does not satisfy peer review.
  await f.command(['verdict', run.id, 'feat', 'clean']);
  const coordOnly = await f.command(['accept', run.id, 'feat'], { code: 1 });
  assert.match(coordOnly.stderr, /no clean review verdict from another agent/);
  assert.match(coordOnly.stderr, /review /);

  // Command-task reviewer does not count as another model agent.
  await f.command(['start', run.id, 'cmd-rev', '--agent', 'command', '--why', 'fixture command', '--', 'true']);
  await f.finished(run, 'cmd-rev');
  await f.command(['verdict', run.id, 'feat', 'clean', '--reviewer', 'cmd-rev']);
  await f.command(['accept', run.id, 'feat'], { code: 1 });

  // Self-review does not count.
  await f.command(['verdict', run.id, 'feat', 'clean', '--reviewer', 'feat']);
  await f.command(['accept', run.id, 'feat'], { code: 1 });

  // Peer `changes` verdict refuses and points to `rework`.
  await peerReview(f, run, 'feat', 'changes', 'peer-rev');
  const changes = await f.command(['accept', run.id, 'feat'], { code: 1 });
  assert.match(changes.stderr, /latest review verdict is "changes", not clean/);
  assert.match(changes.stderr, /rework /);

  // Coordinator `clean` after peer `changes` still refuses: the other agent did not end clean.
  await f.command(['verdict', run.id, 'feat', 'clean']);
  const coordAfterChanges = await f.command(['accept', run.id, 'feat'], { code: 1 });
  assert.match(coordAfterChanges.stderr, /no clean review verdict from another agent/);

  // Hand-set clean verdict attributed to another model agent passes.
  await f.command(['verdict', run.id, 'feat', 'clean', '--reviewer', 'peer-rev']);
  const accepted = await f.json(['accept', run.id, 'feat']);
  assert.equal(accepted.cleanVerdict, true);
  assert.equal(accepted.otherAgentReviewed, true);
  assert.equal(accepted.peerCleanVerdict, true);
  assert.equal(accepted.unverifiedReason, null);

  // A review of attempt 1 does not cover attempt 2.
  const row1 = (await f.json(['status', run.id])).tasks.find((task) => task.id === 'feat');
  await f.start(run, 'feat', {
    flags: ['--json', '--', '--session', row1.session],
    config: { finalMessage: report([pass('npm test')]), extraEvents: runEvent('t2', 'npm test') },
  });
  await f.finished(run, 'feat');
  const stale = await f.command(['accept', run.id, 'feat'], { code: 1 });
  assert.match(stale.stderr, /no other agent's clean review for attempt 2.*earlier attempt reviews do not cover attempt 2/);
  assert.match(stale.stderr, /review /);
  // Attempt 2 also clears attempt 1's unverified override from current status/result once unverified was used.
  await f.command(['accept', run.id, 'feat', '--unverified', 'small follow-up']);
  assert.match((await f.command(['status', run.id])).stdout, /feat: accepted \(unverified: small follow-up\)/);
  await f.start(run, 'feat', {
    flags: ['--json', '--', '--session', row1.session],
    config: { finalMessage: report([pass('npm test')]), extraEvents: runEvent('t3', 'npm test') },
  });
  await f.finished(run, 'feat');
  assert.doesNotMatch((await f.command(['status', run.id])).stdout, /unverified: small follow-up/);
  assert.doesNotMatch((await f.command(['result', run.id, 'feat'])).stdout, /accepted unverified:/);
  assert.ok(first.attempt === 1);

  // Automatic verdict sync from `orch.mjs review` ending with VERDICT: clean also satisfies the gate.
  const wt = await f.json(['worktree', run.id, 'auto-rev', '--no-prep']);
  await start(f, run, 'auto-rev', [pass('npm test')], passingConfig);
  fs.writeFileSync(path.join(wt.path, 'change.txt'), 'clean change\n');
  await f.git(['-C', wt.path, 'add', 'change.txt']);
  await f.git(['-C', wt.path, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add change']);
  await f.command(['accept', run.id, 'auto-rev'], { code: 1 });
  const reviewReply = `Looks good.\n\nVERDICT: clean\n\n\`\`\`orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n\`\`\`\n`;
  await f.json(['review', run.id, 'auto-rev', '--focus', `<!-- fake-relay ${JSON.stringify({ finalMessage: reviewReply })} -->`]);
  await f.finished(run, 'review-auto-rev');
  const autoAccepted = await f.json(['accept', run.id, 'auto-rev']);
  assert.equal(autoAccepted.peerCleanVerdict, true);
  assert.equal(autoAccepted.unverifiedReason, null);
});

test('scope violations refuse without --allow-scope or --unverified; --allow-scope records reason without marking unverified', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const planFile = path.join(f.root, 'plan.json');
  const briefRel = 'briefs/scoped.md';
  fs.mkdirSync(path.join(run.dir, 'briefs'), { recursive: true });
  const cfg = {
    finalMessage: report([pass('npm test')], ['src/owned.js', 'other/extra.js']),
    extraEvents: runEvent('t1', 'npm test'),
  };
  fs.writeFileSync(path.join(run.dir, briefRel), `Scoped task.\n<!-- fake-relay ${JSON.stringify(cfg)} -->\n`);
  fs.writeFileSync(planFile, JSON.stringify({
    goal: 'Scoped change',
    acceptance: ['works'],
    tasks: [{
      id: 'scoped', goal: 'Edit owned file', type: 'implement', owns: ['src/'], files: 1,
      agent: 'claude', tier: 'standard', why: 'Small edit', readOnly: false, brief: briefRel,
    }],
  }));
  await f.command(['plan', run.id, planFile]);
  await f.command(['dispatch', run.id]);
  await f.finished(run, 'scoped');

  // --allow-scope alone does NOT bypass missing peer review.
  const stillNeedsReview = await f.command(['accept', run.id, 'scoped', '--allow-scope', 'needed shared helper'], { code: 1 });
  assert.match(stillNeedsReview.stderr, /no other agent's clean review/);
  assert.doesNotMatch(stillNeedsReview.stderr, /unexplained scope violations/);

  // With peer clean review, unexplained scope violations refuse and name the violating file and --allow-scope.
  await peerReview(f, run, 'scoped');
  const denied = await f.command(['accept', run.id, 'scoped'], { code: 1 });
  assert.match(denied.stderr, /unexplained scope violations \(other\/extra\.js\)/);
  assert.match(denied.stderr, /rework /);
  assert.match(denied.stderr, /--allow-scope "<reason>"/);

  // Blank --allow-scope exits 2.
  await f.command(['accept', run.id, 'scoped', '--allow-scope', '   '], { code: 2 });

  // Nonblank --allow-scope accepts cleanly without setting unverifiedReason, and shows in result & status.
  const allowed = await f.json(['accept', run.id, 'scoped', '--allow-scope', ' shared helper export needed ']);
  assert.equal(allowed.allowScopeReason, 'shared helper export needed');
  assert.equal(allowed.unverifiedReason, null);
  assert.equal(readJson(f.taskFile(run, 'scoped')).allowScopeReason, 'shared helper export needed');
  const statusJson = await f.json(['status', run.id]);
  const row = statusJson.tasks.find((task) => task.id === 'scoped');
  assert.equal(row.allowScopeReason, 'shared helper export needed');
  assert.equal(row.acceptance.allowScopeReason, 'shared helper export needed');
  assert.match((await f.command(['status', run.id])).stdout, /scoped: accepted \(scope allowed: shared helper export needed\)/);
  assert.match((await f.command(['result', run.id, 'scoped'])).stdout, /scope allowed: shared helper export needed/);

  // --unverified also bypasses unexplained scope violations.
  const unverified = await f.json(['accept', run.id, 'scoped', '--unverified', 'override everything']);
  assert.equal(unverified.unverifiedReason, 'override everything');
  assert.equal(unverified.allowScopeReason, null);
});

test('read-only, no-edit, research, and command tasks are unaffected; docs-only write tasks are gated', async (t) => {
  const f = await fixture(t), run = await f.newRun();

  // Read-only with failed check warns without refusal.
  await start(f, run, 'reader', [pass('npm test')], { flags: ['--read-only'], events: runEvent('test', 'npm test', 'Exit code 2', true) });
  const reader = await f.command(['accept', run.id, 'reader']);
  assert.match(reader.stderr, /WARNING:.*npm test.*exited 2/);

  // No-edit task with no report accepts without refusal.
  await start(f, run, 'checker', null, { flags: ['--no-edit'] });
  await f.command(['accept', run.id, 'checker']);

  // Command task accepts without refusal.
  await f.command(['start', run.id, 'cmd', '--agent', 'command', '--why', 'fixture command', '--', 'true']);
  await f.finished(run, 'cmd');
  await f.command(['accept', run.id, 'cmd']);

  // Planned research task (even with readOnly: false) and docs-only write task.
  const planFile = path.join(f.root, 'plan-types.json');
  fs.mkdirSync(path.join(run.dir, 'briefs'), { recursive: true });
  for (const id of ['study', 'docs-only']) {
    fs.writeFileSync(path.join(run.dir, `briefs/${id}.md`), `Task ${id}.\n<!-- fake-relay {} -->\n`);
  }
  fs.writeFileSync(planFile, JSON.stringify({
    goal: 'Research and docs',
    acceptance: ['done'],
    tasks: [
      { id: 'study', goal: 'Investigate options', type: 'research', owns: ['notes/'], agent: 'claude', tier: 'standard', why: 'Research', readOnly: false, brief: 'briefs/study.md' },
      { id: 'docs-only', goal: 'Docs-only README edit', type: 'implement', owns: ['docs/'], agent: 'claude', tier: 'light', why: 'Docs-only update', readOnly: false, brief: 'briefs/docs-only.md' },
    ],
  }));
  await f.command(['plan', run.id, planFile]);
  await f.command(['dispatch', run.id]);
  await f.finished(run, 'study');
  await f.finished(run, 'docs-only');

  // Research task is unaffected.
  await f.command(['accept', run.id, 'study']);

  // Docs-only write task is NOT special-cased: refuses without --unverified, accepts with it.
  const docsDenied = await f.command(['accept', run.id, 'docs-only'], { code: 1 });
  assert.match(docsDenied.stderr, /missing orch-result report/);
  assert.match(docsDenied.stderr, /no other agent's clean review/);
  await f.command(['accept', run.id, 'docs-only', '--unverified', 'docs-only change']);
  assert.match((await f.command(['result', run.id, 'docs-only'])).stdout, /accepted unverified: docs-only change/);
});

test('integrate and dispatch --follow do not deadlock on an unaccepted finished write task', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const planFile = path.join(f.root, 'plan-follow.json');
  fs.mkdirSync(path.join(run.dir, 'briefs'), { recursive: true });
  for (const id of ['first', 'second']) {
    fs.writeFileSync(path.join(run.dir, `briefs/${id}.md`), `Task ${id}.\n<!-- fake-relay {} -->\n`);
  }
  fs.writeFileSync(planFile, JSON.stringify({
    goal: 'Two-step plan',
    acceptance: ['both land'],
    tasks: [
      { id: 'first', goal: 'First step', type: 'implement', owns: ['a/'], agent: 'claude', tier: 'standard', why: 'First', readOnly: false, brief: 'briefs/first.md' },
      { id: 'second', goal: 'Second step', type: 'implement', owns: ['b/'], dependsOn: ['first'], agent: 'claude', tier: 'standard', why: 'Second', readOnly: false, brief: 'briefs/second.md' },
    ],
  }));
  await f.command(['plan', run.id, planFile]);
  // First wave finishes `first`, stops for attention rather than waiting forever.
  const follow1 = await f.json(['dispatch', run.id, '--follow', '--timeout', '10s']);
  assert.equal(follow1.reason, 'attention');
  assert.deepEqual(follow1.attention.map((a) => [a.id, a.phase]), [['first', 'awaiting-review']]);

  // Strict accept refuses `first`.
  await f.command(['accept', run.id, 'first'], { code: 1 });
  // `integrate` refuses cleanly (exit 1, no deadlock).
  const integrated = await f.command(['integrate', run.id, 'first'], { code: 1 });
  assert.match(integrated.stderr, /first is awaiting-review, not accepted/);
  // Re-running `dispatch --follow` returns immediately with attention (no hang/timeout exit 3).
  const follow2 = await f.json(['dispatch', run.id, '--follow', '--timeout', '10s']);
  assert.equal(follow2.reason, 'attention');
  assert.deepEqual(follow2.blocked.map((b) => b.id), ['second']);
});

test('Codex exact failed run refuses despite a later narrower success', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await f.start(run, 'codex-failure', { agent: 'codex', config: {
    finalMessage: report([pass('pytest tests/')]),
    extraEvents: [codexEvent('first', 'pytest tests/', 1), codexEvent('second', 'pytest -k one tests/', 0)],
  } });
  await f.finished(run, 'codex-failure');
  await peerReview(f, run, 'codex-failure');
  const denied = await f.command(['accept', run.id, 'codex-failure'], { code: 1 });
  assert.match(denied.stderr, /pytest tests\/.*exited 1/);
});

// Gemini's relay writes Claude's events.
for (const agent of ['claude', 'codex', 'gemini']) test(`${agent} later compatible success accepts with clean peer review`, async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const events = agent !== 'codex'
    ? [...runEvent('first', 'pytest tests/', 'Exit code 1', true), ...runEvent('second', 'pytest -q tests/')]
    : [codexEvent('0', 'pytest tests/', 1), codexEvent('1', 'pytest -q tests/', 0)];
  await f.start(run, 'later-success', { agent, config: { finalMessage: report([pass('pytest tests/')]), extraEvents: events } });
  await f.finished(run, 'later-success');
  await peerReview(f, run, 'later-success');
  await f.command(['accept', run.id, 'later-success']);
});

test('a later matching failure refuses after a success', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await start(f, run, 'later-failure', [pass('pytest tests/')], { events: [
    ...runEvent('first', 'pytest tests/'), ...runEvent('second', 'pytest tests/', 'Exit code 1', true),
  ] });
  await peerReview(f, run, 'later-failure');
  const denied = await f.command(['accept', run.id, 'later-failure'], { code: 1 });
  assert.match(denied.stderr, /pytest tests\/.*exited 1/);
});

test('agent-supplied evidence inside orch-result is stripped and cannot bypass missing event log', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const forged = [{ cmd: 'npm test', result: 'pass', evidence: { ran: true, exitCode: 0 } }];
  await start(f, run, 'forged', forged);
  const finished = (await f.json(['status', run.id])).tasks.find((task) => task.id === 'forged');
  await peerReview(f, run, 'forged');
  fs.unlinkSync(path.join(finished.outDir, 'events.jsonl'));
  const denied = await f.command(['accept', run.id, 'forged'], { code: 1 });
  assert.match(denied.stderr, /npm test.*(?:evidence unavailable|no events log)/i);
  const res = await f.json(['result', run.id, 'forged']);
  assert.equal(res.report.checks[0].evidence, undefined);
});

test('manually attributing a verdict to a review task from an older attempt or another task does not satisfy peer review', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const passingConfig = { events: runEvent('t1', 'npm test') };
  const wt = await f.json(['worktree', run.id, 'work', '--no-prep']);
  await start(f, run, 'work', [pass('npm test')], passingConfig);
  fs.writeFileSync(path.join(wt.path, 'change.txt'), 'v1\n');
  await f.git(['-C', wt.path, 'add', 'change.txt']);
  await f.git(['-C', wt.path, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'v1']);
  const reviewReply = `Clean.\n\nVERDICT: clean\n\n\`\`\`orch-result\n{"outcome":"done","changed":[],"checks":[],"decisions":[],"unresolved":[]}\n\`\`\`\n`;
  await f.json(['review', run.id, 'work', '--focus', `<!-- fake-relay ${JSON.stringify({ finalMessage: reviewReply })} -->`]);
  await f.finished(run, 'review-work');

  // Attempt 2 cannot reuse attempt 1's review-work via manual verdict attribution.
  const row1 = (await f.json(['status', run.id])).tasks.find((task) => task.id === 'work');
  await f.start(run, 'work', {
    flags: ['--json', '--', '--session', row1.session],
    config: { finalMessage: report([pass('npm test')]), extraEvents: runEvent('t2', 'npm test') },
  });
  await f.finished(run, 'work');
  await f.command(['verdict', run.id, 'work', 'clean', '--reviewer', 'review-work']);
  const staleAttr = await f.command(['accept', run.id, 'work'], { code: 1 });
  assert.match(staleAttr.stderr, /no clean review verdict from another agent/);

  // A different task cannot borrow work's review-work via manual verdict attribution.
  await start(f, run, 'other', [pass('npm test')], passingConfig);
  await f.command(['verdict', run.id, 'other', 'clean', '--reviewer', 'review-work']);
  const crossTask = await f.command(['accept', run.id, 'other'], { code: 1 });
  assert.match(crossTask.stderr, /no clean review verdict from another agent/);

  // A hand-started reviewer (no task.reviews metadata) still counts when attributed by hand.
  await peerReview(f, run, 'other', 'clean', 'hand-reviewer');
  const ok = await f.json(['accept', run.id, 'other']);
  assert.equal(ok.peerCleanVerdict, true);
});

test('replacing plan.json cannot retroactively reclassify a finished task between implement and research', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const planFile = path.join(f.root, 'plan-reclass.json');
  fs.mkdirSync(path.join(run.dir, 'briefs'), { recursive: true });
  for (const id of ['impl', 'study']) {
    fs.writeFileSync(path.join(run.dir, `briefs/${id}.md`), `Task ${id}.\n<!-- fake-relay {} -->\n`);
  }
  const makePlan = (implType, studyType) => ({
    goal: 'Reclassification guard',
    acceptance: ['done'],
    tasks: [
      { id: 'impl', goal: 'Implement change', type: implType, owns: ['src/'], agent: 'claude', tier: 'standard', why: 'Impl', readOnly: false, brief: 'briefs/impl.md' },
      { id: 'study', goal: 'Research options', type: studyType, owns: ['notes/'], agent: 'claude', tier: 'standard', why: 'Study', readOnly: false, brief: 'briefs/study.md' },
    ],
  });
  fs.writeFileSync(planFile, JSON.stringify(makePlan('implement', 'research')));
  await f.command(['plan', run.id, planFile]);
  await f.command(['dispatch', run.id]);
  await f.finished(run, 'impl');
  await f.finished(run, 'study');

  // Swap types in a replacement plan after both tasks completed.
  fs.writeFileSync(planFile, JSON.stringify(makePlan('research', 'implement')));
  await f.command(['plan', run.id, planFile]);

  // `impl` started as implement -> still gated; `study` started as research -> still unaffected.
  const denied = await f.command(['accept', run.id, 'impl'], { code: 1 });
  assert.match(denied.stderr, /missing orch-result report/);
  await f.command(['accept', run.id, 'study']);
});

test('editing research and coordinator tasks still refuse a passing check whose logged run failed', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  const failedConfig = {
    finalMessage: report([pass('npm test')]),
    extraEvents: runEvent('fail-1', 'npm test', 'Exit code 2', true),
  };

  // Write-enabled planned research task with a matched failed check.
  const planFile = path.join(f.root, 'plan-research-fail.json');
  fs.mkdirSync(path.join(run.dir, 'briefs'), { recursive: true });
  fs.writeFileSync(path.join(run.dir, 'briefs/study.md'), `Study.\n<!-- fake-relay ${JSON.stringify(failedConfig)} -->\n`);
  fs.writeFileSync(planFile, JSON.stringify({
    goal: 'Research check',
    acceptance: ['done'],
    tasks: [{ id: 'study', goal: 'Research', type: 'research', owns: ['notes/'], agent: 'claude', tier: 'standard', why: 'Study', readOnly: false, brief: 'briefs/study.md' }],
  }));
  await f.command(['plan', run.id, planFile]);
  await f.command(['dispatch', run.id]);
  await f.finished(run, 'study');
  const researchDenied = await f.command(['accept', run.id, 'study'], { code: 1 });
  assert.match(researchDenied.stderr, /a passing check matched a failed run/);
  assert.match(researchDenied.stderr, /npm test.*exited 2/);
  await f.command(['accept', run.id, 'study', '--unverified', 'rerun externally']);

  // Coordinator task with a matched failed check.
  const coordRun = await f.newRun('coord-fail');
  const env = f.launchingSession(coordRun, 'claude-coord-fail', 'claude');
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', 'claude-coord-fail.jsonl'), [{
    type: 'assistant', timestamp: new Date().toISOString(),
    message: { id: 'msg-cf', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'working' }] },
  }]);
  await f.json([
    'start', coordRun.id, 'coord', '--coordinator', '--why', 'Coordinate work',
    '--brief', f.brief('coord-fail', failedConfig),
  ], { env });
  await f.finished(coordRun, 'coord');
  const coordDenied = await f.command(['accept', coordRun.id, 'coord'], { code: 1, env });
  assert.match(coordDenied.stderr, /a passing check matched a failed run/);
  assert.match(coordDenied.stderr, /npm test.*exited 2/);
  await f.command(['accept', coordRun.id, 'coord', '--unverified', 'rerun externally'], { env });
});

test('rejecting an accepted attempt suppresses stale acceptance reasons in status and result', async (t) => {
  const f = await fixture(t), run = await f.newRun();
  await start(f, run, 'work', null);
  await f.command(['accept', run.id, 'work', '--note', 'ok initially', '--unverified', 'checked externally']);
  assert.match((await f.command(['status', run.id])).stdout, /work: accepted \(unverified: checked externally\)/);
  assert.match((await f.command(['result', run.id, 'work'])).stdout, /accepted unverified: checked externally/);

  await f.command(['verdict', run.id, 'work', 'reject', '--note', 'found regression']);
  const statusJson = await f.json(['status', run.id]);
  const row = statusJson.tasks.find((task) => task.id === 'work');
  assert.equal(row.rejected, true);
  assert.equal(row.acceptance.verdict, 'rejected');
  assert.equal(row.acceptNote, null);
  assert.equal(row.unverifiedReason, undefined);
  assert.equal(row.allowScopeReason, undefined);
  const statusOut = (await f.command(['status', run.id])).stdout;
  assert.doesNotMatch(statusOut, /work: accepted/);
  assert.doesNotMatch(statusOut, /unverified: checked externally/);
  const resultOut = (await f.command(['result', run.id, 'work'])).stdout;
  assert.doesNotMatch(resultOut, /accepted unverified:/);
  assert.doesNotMatch(resultOut, /accepted: ok initially/);
});
