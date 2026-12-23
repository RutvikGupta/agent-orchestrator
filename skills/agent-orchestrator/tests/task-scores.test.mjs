// Task scores (scope, knowledge, ambiguity, each 1..3): pure tier mapping, `pick`, `start`,
// `plan`/`dispatch`, `result`/`status`, `tier-evidence.json`, and `stats` "By task scores".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseScoreFlags, scoreTierReason, scoresProblem, tierForScores } from '../scripts/lib/policy.mjs';
import { taskStats } from '../scripts/lib/stats.mjs';
import { fixture, jsonl, readJson, writeJson } from './helpers.mjs';

test('tierForScores maps every combination of scope, knowledge, and ambiguity (all 27 triples)', () => {
  const expected = {
    '1/1/1': 'light',
    '2/1/1': 'standard', '1/2/1': 'standard', '1/1/2': 'standard',
    '2/2/1': 'strong', '2/1/2': 'strong', '1/2/2': 'strong', '2/2/2': 'strong',
    '3/1/1': 'complex', '3/2/1': 'complex', '3/1/2': 'complex', '3/2/2': 'complex',
    '1/3/1': 'complex', '2/3/1': 'complex', '1/3/2': 'complex', '2/3/2': 'complex',
    '3/3/1': 'complex', '3/3/2': 'complex',
    '1/1/3': 'complex', '2/1/3': 'complex', '1/2/3': 'complex', '2/2/3': 'complex',
    '3/1/3': 'frontier', '3/2/3': 'frontier', '1/3/3': 'frontier', '2/3/3': 'frontier', '3/3/3': 'frontier',
  };
  let seen = 0;
  for (const scope of [1, 2, 3]) {
    for (const knowledge of [1, 2, 3]) {
      for (const ambiguity of [1, 2, 3]) {
        const key = `${scope}/${knowledge}/${ambiguity}`;
        const scores = { scope, knowledge, ambiguity };
        assert.equal(tierForScores(scores), expected[key], key);
        const reason = scoreTierReason(scores);
        assert.equal(typeof reason, 'string');
        assert.ok(reason.length > 0, `reason for ${key}`);
        seen++;
      }
    }
  }
  assert.equal(seen, 27);

  // Invalid inputs are rejected cleanly.
  for (const bad of [
    undefined, null, '2/1/2', [2, 1, 2],
    { scope: 2, knowledge: 1 },
    { scope: 0, knowledge: 1, ambiguity: 1 },
    { scope: 4, knowledge: 1, ambiguity: 1 },
    { scope: 1.5, knowledge: 1, ambiguity: 1 },
    { scope: '2', knowledge: 1, ambiguity: 1 },
    { scope: 2, knowledge: 1, ambiguity: 1, extra: 1 },
  ]) {
    assert.throws(() => tierForScores(bad), RangeError);
  }
  assert.equal(scoresProblem(undefined), null);
  assert.equal(scoresProblem({ scope: 2, knowledge: 1, ambiguity: 2 }), null);
  assert.deepEqual(parseScoreFlags({}), { ok: true, scores: null });
  assert.deepEqual(parseScoreFlags({ scope: '2', knowledge: '1', ambiguity: '3' }), {
    ok: true, scores: { scope: 2, knowledge: 1, ambiguity: 3 },
  });
});

test('pick derives the tier from scores, notes disagreement with --tier, validates flags, and is unchanged without scores', async (t) => {
  const f = await fixture(t);

  // Without scores: output is unchanged (no tier:/note: header, no --scope flags, no score fields in JSON).
  const plainHuman = (await f.command(['pick', '--type', 'implement', '--tier', 'strong'])).stdout;
  const plainJson = await f.json(['pick', '--type', 'implement', '--tier', 'strong']);
  assert.ok(plainHuman.startsWith('pick: claude strong '), plainHuman);
  assert.doesNotMatch(plainHuman, /^tier:|^note:|--scope|scores \d\/\d\/\d/m);
  assert.match(plainHuman, /^--why "claude strong: its turn /m);
  assert.equal('scores' in plainJson, false);
  assert.equal('derivedTier' in plainJson, false);
  assert.equal('scoreFlags' in plainJson, false);
  const missingTier = await f.command(['pick', '--type', 'implement'], { code: 2 });
  assert.match(missingTier.stderr, /--tier is required/);

  // Without --tier: derives tier for each branch, picks the same agent as `--tier <derived>`,
  // prints tier + reason + ready-to-paste flags + scores in --why. With no
  // record, Claude has the first turn at every tier (policy.json tierFirst lists it first).
  for (const [s, k, a, tier, agent] of [
    ['1', '1', '1', 'light', 'claude'],
    ['2', '1', '1', 'standard', 'claude'],
    ['2', '1', '2', 'strong', 'claude'],
    ['3', '1', '2', 'complex', 'claude'],
    ['3', '1', '3', 'frontier', 'claude'],
  ]) {
    const baseline = await f.json(['pick', '--type', 'implement', '--tier', tier]);
    const out = (await f.command(['pick', '--type', 'implement', '--scope', s, '--knowledge', k, '--ambiguity', a])).stdout;
    const data = await f.json(['pick', '--type', 'implement', '--scope', s, '--knowledge', k, '--ambiguity', a]);
    const label = `${s}/${k}/${a}`;
    const flags = `--scope ${s} --knowledge ${k} --ambiguity ${a}`;
    assert.equal(data.tier, tier, label);
    assert.equal(data.derivedTier, tier, label);
    assert.equal(data.agent, agent, label);
    assert.equal(data.agent, baseline.agent, `matches --tier ${tier}`);
    assert.deepEqual(data.candidates, baseline.candidates, `candidates match --tier ${tier}`);
    assert.deepEqual(data.scores, { scope: Number(s), knowledge: Number(k), ambiguity: Number(a) });
    assert.equal(data.scoreFlags, flags);
    assert.ok(data.why.includes(`scores ${label}`), data.why);
    assert.equal('tierDisagrees' in data, false);
    const lines = out.trim().split('\n');
    assert.match(lines[0], new RegExp(`^tier: ${tier} \\(scores ${label}: .+\\)$`));
    assert.match(lines[1], new RegExp(`^pick: ${agent} ${tier} `));
    assert.match(lines.at(-1), new RegExp(`^${flags} --why ".*scores ${label}.*"$`));
  }

  // With --tier agreeing with derived tier: no disagreement note, scores still in --why and flags printed.
  const agrees = (await f.command(['pick', '--type', 'implement', '--tier', 'strong', '--scope', '2', '--knowledge', '1', '--ambiguity', '2'])).stdout;
  assert.ok(agrees.startsWith('pick: claude strong '), agrees);
  assert.doesNotMatch(agrees, /^note:|^tier:/m);
  assert.match(agrees, /^--scope 2 --knowledge 1 --ambiguity 2 --why "claude strong: scores 2\/1\/2; /m);

  // With --tier differing from derived tier: keeps given tier, prints one note line naming both (no refusal).
  const overrideOut = (await f.command(['pick', '--type', 'implement', '--tier', 'complex', '--scope', '2', '--knowledge', '1', '--ambiguity', '2'])).stdout;
  const overrideJson = await f.json(['pick', '--type', 'implement', '--tier', 'complex', '--scope', '2', '--knowledge', '1', '--ambiguity', '2']);
  assert.equal(overrideJson.tier, 'complex');
  assert.equal(overrideJson.derivedTier, 'strong');
  assert.equal(overrideJson.tierDisagrees, true);
  assert.equal(overrideJson.agent, 'claude');
  assert.ok(overrideJson.why.includes('scores 2/1/2'));
  const overrideLines = overrideOut.trim().split('\n');
  assert.match(overrideLines[0], /^note: --tier complex differs from score-derived tier strong \(scores 2\/1\/2: .+\)$/);
  assert.match(overrideLines[1], /^pick: claude complex /);
  assert.match(overrideLines.at(-1), /^--scope 2 --knowledge 1 --ambiguity 2 --why "claude complex: scores 2\/1\/2; /);

  // Validation errors: partial flags and out-of-range values exit 2.
  const partial = await f.command(['pick', '--type', 'implement', '--scope', '2'], { code: 2 });
  assert.match(partial.stderr, /all three score flags.*--knowledge, --ambiguity/);
  const partialTwo = await f.command(['pick', '--type', 'implement', '--scope', '2', '--knowledge', '1'], { code: 2 });
  assert.match(partialTwo.stderr, /missing --ambiguity/);
  const tooHigh = await f.command(['pick', '--type', 'implement', '--scope', '4', '--knowledge', '1', '--ambiguity', '2'], { code: 2 });
  assert.match(tooHigh.stderr, /--scope must be 1, 2 or 3/);
  const tooLow = await f.command(['pick', '--type', 'implement', '--scope', '1', '--knowledge', '0', '--ambiguity', '2'], { code: 2 });
  assert.match(tooLow.stderr, /--knowledge must be 1, 2 or 3/);
  const nonInt = await f.command(['pick', '--type', 'implement', '--scope', '1', '--knowledge', '2', '--ambiguity', '2.5'], { code: 2 });
  assert.match(nonInt.stderr, /--ambiguity must be 1, 2 or 3/);
});

test('pick still checks agent readiness when --tier is derived from scores', async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.root, 'logged-out-gemini');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['sh', 'ps']) {
    const found = ['/bin', '/usr/bin'].map((d) => path.join(d, tool)).find((p) => fs.existsSync(p));
    if (found) fs.symlinkSync(found, path.join(bin, tool));
  }
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\ncase "$1" in --version) echo 2.1.347-fixture ;; auth) echo \'{"loggedIn":true}\' ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\ncase "$1" in --version) echo "codex-cli 0.177.1" ;; login) exit 0 ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\ncase "$1" in --version) echo 1.5.30-fixture ;; login) exit 1 ;; *) exit 1 ;; esac\n', { mode: 0o755 });

  // Scores 2/1/2 derive strong, where gemini is normally picked first; with gemini logged out, claude wins.
  const res = await f.json(['pick', '--type', 'implement', '--scope', '2', '--knowledge', '1', '--ambiguity', '2'], { env: { PATH: bin } });
  assert.equal(res.tier, 'strong');
  assert.equal(res.agent, 'claude');
  assert.ok(res.excluded.some((e) => e.agent === 'gemini' && /logged out/.test(e.reason)));
});

test('start stores scores, preserves them on resume, shows them in status/result, and copies them to learning records', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('scored-start');
  const brief = f.brief('scored');

  // Bad score flags on start exit 2 without creating the task.
  const partial = await f.command(['start', run.id, 'bad', '--agent', 'codex', '--tier', 'strong', '--scope', '2', '--why', 'test', '--brief', brief], { code: 2 });
  assert.match(partial.stderr, /all three score flags/);
  const outOfRange = await f.command(['start', run.id, 'bad', '--agent', 'codex', '--tier', 'strong', '--scope', '2', '--knowledge', '5', '--ambiguity', '1', '--why', 'test', '--brief', brief], { code: 2 });
  assert.match(outOfRange.stderr, /--knowledge must be 1, 2 or 3/);
  const cmdTask = await f.command(['start', run.id, 'bad-cmd', '--agent', 'command', '--scope', '1', '--knowledge', '1', '--ambiguity', '1', '--why', 'test', '--', process.execPath, '-e', ''], { code: 2 });
  assert.match(cmdTask.stderr, /a command task runs no model: drop --scope, --knowledge, --ambiguity/);
  const coordTask = await f.command(['start', run.id, 'bad-coord', '--coordinator', '--scope', '1', '--knowledge', '1', '--ambiguity', '1', '--why', 'test', '--brief', brief], { code: 2 });
  assert.match(coordTask.stderr, /--coordinator cannot be combined with score flags/);
  assert.equal(fs.existsSync(f.taskFile(run, 'bad')), false);

  // Start one scored task and one unscored task.
  const started = await f.start(run, 'scored', {
    agent: 'codex',
    flags: ['--tier', 'strong', '--scope', '2', '--knowledge', '1', '--ambiguity', '2'],
  });
  assert.deepEqual(started.scores, { scope: 2, knowledge: 1, ambiguity: 2 });
  await f.finished(run, 'scored');
  assert.deepEqual(readJson(f.taskFile(run, 'scored')).scores, { scope: 2, knowledge: 1, ambiguity: 2 });

  const plain = await f.start(run, 'plain', { agent: 'codex', flags: ['--tier', 'standard'] });
  assert.equal('scores' in plain, false);
  await f.finished(run, 'plain');
  assert.equal('scores' in readJson(f.taskFile(run, 'plain')), false);

  // Visibility in status and result.
  const statusOut = (await f.command(['status', run.id])).stdout;
  assert.match(statusOut, /scored\s+codex strong \[2\/1\/2\]:/);
  assert.match(statusOut, /plain\s+codex standard:/);
  const statusJson = await f.json(['status', run.id]);
  assert.deepEqual(statusJson.tasks.find((r) => r.id === 'scored').scores, { scope: 2, knowledge: 1, ambiguity: 2 });
  assert.equal('scores' in statusJson.tasks.find((r) => r.id === 'plain'), false);

  const scoredResult = (await f.command(['result', run.id, 'scored'])).stdout;
  assert.match(scoredResult, /^scores: 2\/1\/2 \(scope 2, knowledge 1, ambiguity 2; derived strong\)$/m);
  const scoredResultJson = await f.json(['result', run.id, 'scored']);
  assert.deepEqual(scoredResultJson.scores, { scope: 2, knowledge: 1, ambiguity: 2 });

  const plainResult = (await f.command(['result', run.id, 'plain'])).stdout;
  assert.doesNotMatch(plainResult, /^scores:/m);

  // Resuming without new score flags preserves scores; passing new flags updates current task.scores
  // while keeping attempt-1 scores in attemptScores so learning records attribute attempt 1's outcome
  // to the original assessment (2/1/2), not the retry override (3/1/2).
  const resumed = await f.start(run, 'scored', { agent: 'codex' });
  await f.finished(run, 'scored');
  assert.deepEqual(resumed.scores, { scope: 2, knowledge: 1, ambiguity: 2 });
  const updated = await f.start(run, 'scored', { agent: 'codex', flags: ['--scope', '3', '--knowledge', '1', '--ambiguity', '2'] });
  await f.finished(run, 'scored');
  assert.deepEqual(updated.scores, { scope: 3, knowledge: 1, ambiguity: 2 });
  assert.deepEqual(updated.attemptScores, {
    1: { scope: 2, knowledge: 1, ambiguity: 2 },
    2: { scope: 2, knowledge: 1, ambiguity: 2 },
    3: { scope: 3, knowledge: 1, ambiguity: 2 },
  });
  // Accept on attempt 3: first-attempt miss must count under attempt 1's 2/1/2, never 3/1/2.
  writeJson(f.taskFile(run, 'scored'), {
    ...readJson(f.taskFile(run, 'scored')),
    acceptedAt: '2026-01-01T00:10:00Z', acceptedAttempt: 3,
  });

  // An unscored attempt 1 later retried with scores keeps attempt 1 unscored in learning records.
  const plainRetry = await f.start(run, 'plain', { agent: 'codex', flags: ['--scope', '3', '--knowledge', '1', '--ambiguity', '2'] });
  await f.finished(run, 'plain');
  assert.deepEqual(plainRetry.scores, { scope: 3, knowledge: 1, ambiguity: 2 });
  assert.deepEqual(plainRetry.attemptScores, { 2: { scope: 3, knowledge: 1, ambiguity: 2 } });

  // Learning records: tier-evidence.json, taskStats.tasks, and stats byScores all attribute to attempt 1.
  await f.json(['agents']);
  const evidenceCache = readJson(path.join(f.state, 'tier-evidence.json'));
  const cachedScored = evidenceCache.tasks[path.join(run.dir, 'tasks', 'scored')];
  const cachedPlain = evidenceCache.tasks[path.join(run.dir, 'tasks', 'plain')];
  assert.deepEqual(cachedScored.item.scores, { scope: 2, knowledge: 1, ambiguity: 2 });
  assert.equal('scores' in cachedPlain.item, false);

  const pickStats = taskStats([run], { currentTierOnly: true });
  assert.deepEqual(pickStats.tasks.find((item) => item.tier === 'strong').scores, { scope: 2, knowledge: 1, ambiguity: 2 });
  assert.equal('scores' in pickStats.tasks.find((item) => item.tier === 'standard'), false);

  const runStats = await f.json(['stats', run.id]);
  assert.deepEqual(runStats.byScores, [
    { scores: '2/1/2', scope: 2, knowledge: 1, ambiguity: 2, derivedTier: 'strong', finished: 1, accepted: 1, firstAttemptAccepted: 0, firstAttemptAcceptance: 0, failed: 0 },
  ]);
});

test('plan --check validates scores and dispatch passes them through to start', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('planned-scores');
  const writePlan = (name, tasks) => {
    const file = path.join(f.root, `${name}.json`);
    writeJson(file, { goal: 'Test planned scores', tasks });
    return file;
  };
  const taskEntry = (id, extra = {}) => ({
    id, goal: `Do ${id}`, type: 'implement', owns: [`src/${id}`], dependsOn: [],
    agent: 'codex', tier: 'strong', why: 'Planned task', checkpoint: 'First test passing',
    brief: f.brief(id), ...extra,
  });

  // Invalid score shapes are refused by plan --check.
  for (const [label, badScores, pattern] of [
    ['non-object', '2/1/2', /scores must be an object/],
    ['array', [2, 1, 2], /scores must be an object/],
    ['missing', { scope: 2, knowledge: 1 }, /missing ambiguity/],
    ['extra', { scope: 2, knowledge: 1, ambiguity: 2, extra: 1 }, /unknown field extra/],
    ['range', { scope: 2, knowledge: 4, ambiguity: 2 }, /scores\.knowledge must be 1, 2 or 3/],
    ['string', { scope: '2', knowledge: 1, ambiguity: 2 }, /scores\.scope must be 1, 2 or 3/],
  ]) {
    const file = writePlan(`bad-${label}`, [taskEntry('a', { scores: badScores })]);
    const res = await f.command(['plan', run.id, file, '--check'], { code: 1 });
    assert.match(res.stderr, pattern, label);
  }

  // Valid plan with scored task (including one whose tier differs from derived tier) and unscored task passes --check.
  const okFile = writePlan('valid', [
    taskEntry('scored-dispatch', { scores: { scope: 2, knowledge: 1, ambiguity: 2 } }),
    taskEntry('override-manual', { tier: 'complex', whole: 'Kept whole', scores: { scope: 1, knowledge: 2, ambiguity: 1 } }),
    taskEntry('unscored', { tier: 'standard', checkpoint: undefined }),
  ]);
  const checked = await f.command(['plan', run.id, okFile, '--check']);
  assert.match(checked.stdout, /checked only/);

  // Record plan and dispatch first task; verify scores are stored on task.json.
  await f.command(['plan', run.id, okFile]);
  await f.command(['dispatch', run.id, '--max', '1']);
  await f.finished(run, 'scored-dispatch');
  assert.deepEqual(readJson(f.taskFile(run, 'scored-dispatch')).scores, { scope: 2, knowledge: 1, ambiguity: 2 });

  // Manual start on a planned task without CLI score flags also records the plan's scores.
  await f.command([
    'start', run.id, 'override-manual', '--agent', 'codex', '--tier', 'complex',
    '--why', 'Manual start', '--brief', f.brief('override-manual'),
  ]);
  await f.finished(run, 'override-manual');
  assert.deepEqual(readJson(f.taskFile(run, 'override-manual')).scores, { scope: 1, knowledge: 2, ambiguity: 1 });

  // Unscored planned task stays unscored.
  await f.command(['dispatch', run.id]);
  await f.finished(run, 'unscored');
  assert.equal('scores' in readJson(f.taskFile(run, 'unscored')), false);

  // A saved plan edited by hand with malformed scores is refused by dispatch.
  const badRun = await f.newRun('corrupt-plan');
  writeJson(path.join(badRun.dir, 'plan.json'), {
    goal: 'Corrupt scores',
    tasks: [taskEntry('broken', { scores: { scope: 9, knowledge: 1, ambiguity: 1 } })],
  });
  const refused = await f.command(['dispatch', badRun.id], { code: 1 });
  assert.match(refused.stdout, /could not start broken: scores\.scope must be 1, 2 or 3/);
});

test('stats prints "By task scores" only when finished scored tasks exist and counts first-try rates per triple', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('score-stats');

  // Unscored finished task only -> no "By task scores" section and no byScores in JSON.
  await f.start(run, 'plain', { agent: 'codex', flags: ['--tier', 'standard'] });
  await f.finished(run, 'plain');
  const unscoredText = (await f.command(['stats', run.id])).stdout;
  const unscoredJson = await f.json(['stats', run.id]);
  assert.doesNotMatch(unscoredText, /By task scores/);
  assert.equal('byScores' in unscoredJson, false);

  // A running scored task is not finished yet -> still no "By task scores".
  const live = await f.start(run, 'running-scored', {
    agent: 'codex', config: { hold: true },
    flags: ['--tier', 'light', '--scope', '1', '--knowledge', '1', '--ambiguity', '1'],
  });
  await f.ready(live);
  assert.doesNotMatch((await f.command(['stats', run.id])).stdout, /By task scores/);
  assert.equal('byScores' in (await f.json(['stats', run.id])), false);
  f.release(live);
  await f.finished(run, 'running-scored');
  writeJson(f.taskFile(run, 'running-scored'), {
    ...readJson(f.taskFile(run, 'running-scored')),
    acceptedAt: '2026-01-01T00:05:00Z', acceptedAttempt: 1,
  });

  // Add three 2/1/2 tasks: one accepted attempt 1, one accepted attempt 2 (rework), one failed.
  await f.start(run, 's-first', { agent: 'codex', flags: ['--tier', 'strong', '--scope', '2', '--knowledge', '1', '--ambiguity', '2'] });
  await f.finished(run, 's-first');
  writeJson(f.taskFile(run, 's-first'), {
    ...readJson(f.taskFile(run, 's-first')),
    acceptedAt: '2026-01-01T00:05:00Z', acceptedAttempt: 1,
  });

  await f.start(run, 's-rework', { agent: 'codex', flags: ['--tier', 'strong', '--scope', '2', '--knowledge', '1', '--ambiguity', '2'] });
  await f.finished(run, 's-rework');
  await f.start(run, 's-rework', { agent: 'codex' });
  await f.finished(run, 's-rework');
  writeJson(f.taskFile(run, 's-rework'), {
    ...readJson(f.taskFile(run, 's-rework')),
    acceptedAt: '2026-01-01T00:10:00Z', acceptedAttempt: 2,
  });

  await f.start(run, 's-failed', {
    agent: 'codex', config: { status: 'failed' },
    flags: ['--tier', 'strong', '--scope', '2', '--knowledge', '1', '--ambiguity', '2'],
  });
  await f.finished(run, 's-failed');

  // Add one 3/1/3 frontier task finished without acceptance yet.
  await f.start(run, 's-frontier', { agent: 'claude', flags: ['--tier', 'frontier', '--scope', '3', '--knowledge', '1', '--ambiguity', '3'] });
  await f.finished(run, 's-frontier');

  const statsJson = await f.json(['stats', run.id]);
  assert.deepEqual(statsJson.byScores, [
    { scores: '1/1/1', scope: 1, knowledge: 1, ambiguity: 1, derivedTier: 'light', finished: 1, accepted: 1, firstAttemptAccepted: 1, firstAttemptAcceptance: 1, failed: 0 },
    { scores: '2/1/2', scope: 2, knowledge: 1, ambiguity: 2, derivedTier: 'strong', finished: 3, accepted: 2, firstAttemptAccepted: 1, firstAttemptAcceptance: 0.5, failed: 1 },
    { scores: '3/1/3', scope: 3, knowledge: 1, ambiguity: 3, derivedTier: 'frontier', finished: 1, accepted: 0, firstAttemptAccepted: 0, firstAttemptAcceptance: null, failed: 0 },
  ]);

  const statsText = (await f.command(['stats', run.id])).stdout;
  assert.match(statsText, /By task scores\nSCORES\s+DERIVED TIER\s+FINISHED\s+FIRST ACCEPTED\s+FIRST TRY/);
  assert.match(statsText, /1\/1\/1\s+light\s+1\s+1\/1\s+100%/);
  assert.match(statsText, /2\/1\/2\s+strong\s+3\s+1\/2\s+50%/);
  assert.match(statsText, /3\/1\/3\s+frontier\s+1\s+0\/0\s+-/);
});


function claudeLauncher(f, run, sessionId) {
  const env = f.launchingSession(run, sessionId, 'claude');
  jsonl(path.join(f.claude, 'projects', 'fixture-proj', `${sessionId}.jsonl`), [{
    type: 'assistant', timestamp: new Date().toISOString(),
    message: { id: `msg-${sessionId}`, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'working' }] },
  }]);
  return env;
}

test('manual coordinator and command starts against scored plan entries do not inherit, display, or aggregate plan scores', async (t) => {
  const f = await fixture(t);
  const run = await f.newRun('no-inherit-scores');
  const env = claudeLauncher(f, run, 'coord-session-scores');
  const planFile = path.join(f.root, 'scored-plan.json');
  writeJson(planFile, {
    goal: 'Test coordinator and command score exclusion',
    tasks: [
      {
        id: 'coord-entry', goal: 'Build coord-entry', type: 'implement', owns: ['src/a'], dependsOn: [],
        agent: 'codex', tier: 'strong', why: 'Planned entry', checkpoint: 'First test',
        scores: { scope: 2, knowledge: 1, ambiguity: 2 }, brief: f.brief('coord-entry'),
      },
      {
        id: 'cmd-entry', goal: 'Build cmd-entry', type: 'implement', owns: ['src/b'], dependsOn: [],
        agent: 'codex', tier: 'strong', why: 'Planned entry', checkpoint: 'First test',
        scores: { scope: 2, knowledge: 1, ambiguity: 2 }, brief: f.brief('cmd-entry'),
      },
    ],
  });
  await f.command(['plan', run.id, planFile], { env });

  // Manually start the scored plan entries as a coordinator and as a command task.
  const coord = await f.json([
    'start', run.id, 'coord-entry', '--coordinator', '--why', 'Coordinates instead', '--brief', f.brief('coord-entry'),
  ], { env });
  await f.finished(run, 'coord-entry');
  const cmd = await f.json([
    'start', run.id, 'cmd-entry', '--agent', 'command', '--why', 'Runs fixed command', '--', process.execPath, '-e', '',
  ], { env });
  await f.finished(run, 'cmd-entry');

  // Neither task record inherits scores or attemptScores.
  assert.equal('scores' in coord, false);
  assert.equal('attemptScores' in coord, false);
  assert.equal('scores' in readJson(f.taskFile(run, 'coord-entry')), false);
  assert.equal('attemptScores' in readJson(f.taskFile(run, 'coord-entry')), false);
  assert.equal('scores' in cmd, false);
  assert.equal('attemptScores' in cmd, false);
  assert.equal('scores' in readJson(f.taskFile(run, 'cmd-entry')), false);

  // Neither status nor result displays the plan's scores for coordinator or command tasks.
  const statusOut = (await f.command(['status', run.id], { env })).stdout;
  assert.doesNotMatch(statusOut, /\[2\/1\/2\]/);
  const statusJson = await f.json(['status', run.id], { env });
  for (const id of ['coord-entry', 'cmd-entry']) {
    assert.equal('scores' in statusJson.tasks.find((r) => r.id === id), false, `status --json ${id}`);
    const resOut = (await f.command(['result', run.id, id], { env })).stdout;
    assert.doesNotMatch(resOut, /^scores:/m, `result ${id}`);
    const resJson = await f.json(['result', run.id, id], { env });
    assert.equal('scores' in resJson, false, `result --json ${id}`);
  }

  // Neither task enters stats "By task scores" or tier-evidence.json score records.
  const statsOut = (await f.command(['stats', run.id], { env })).stdout;
  const statsJson = await f.json(['stats', run.id], { env });
  assert.doesNotMatch(statsOut, /By task scores/);
  assert.equal('byScores' in statsJson, false);
  await f.json(['agents'], { env });
  const cache = readJson(path.join(f.state, 'tier-evidence.json'));
  assert.equal(cache.tasks[path.join(run.dir, 'tasks', 'coord-entry')].item, null);
});

test('unscored pick usage error and coordinator resume error preserve exact original stderr', async (t) => {
  const f = await fixture(t);

  // Unscored `pick` positional-arg usage error stays byte-for-byte identical.
  const unscoredPick = await f.command(['pick', 'implement', '--tier', 'strong'], { code: 2 });
  assert.equal(
    unscoredPick.stderr,
    'orch: usage: pick --type TYPE --tier TIER [--needs web|offline] [--since DUR] [--prefer capability|cost] [--json]\n',
  );

  // Scored `pick` positional-arg usage error includes score flags.
  const scoredPick = await f.command(['pick', 'implement', '--scope', '2', '--knowledge', '1', '--ambiguity', '2'], { code: 2 });
  assert.match(scoredPick.stderr, /--scope 1\|2\|3 --knowledge 1\|2\|3 --ambiguity 1\|2\|3/);

  // Existing coordinator resumed with --tier (no score flags) preserves exact original stderr.
  const run = await f.newRun('coord-resume-stderr');
  const env = claudeLauncher(f, run, 'coord-session-stderr');
  await f.json(['start', run.id, 'coord', '--coordinator', '--agent', 'claude', '--why', 'Coordinates', '--brief', f.brief('coord')], { env });
  await f.finished(run, 'coord');

  const tierResume = await f.command([
    'start', run.id, 'coord', '--tier', 'strong', '--why', 'Resume', '--brief', f.brief('coord-2'),
  ], { code: 2, env });
  assert.equal(
    tierResume.stderr,
    'orch: task coord is a coordinator and follows the main session\'s model; omit --tier, --model and --effort\n',
  );

  // Resuming an existing coordinator with score flags is still refused with exit 2.
  const scoreResume = await f.command([
    'start', run.id, 'coord', '--scope', '2', '--knowledge', '1', '--ambiguity', '2', '--why', 'Resume', '--brief', f.brief('coord-3'),
  ], { code: 2, env });
  assert.match(scoreResume.stderr, /task coord is a coordinator.*omit score flags/);
});
